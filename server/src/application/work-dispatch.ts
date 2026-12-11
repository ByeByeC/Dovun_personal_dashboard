import { z } from 'zod';
import type { HarnessDispatch, WorkRequest } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { assertOwner, ownerActor, type Actor } from './security.js';
import { isOnline } from './orchestration/nodes.js';
import { canonical } from './commands.js';
import { createHash } from 'node:crypto';
import { createHarnessSession, harnessProjection, queueHarnessCommand, supportsHarness } from './harness-sessions.js';
import { createWorkRequest, readWorkReceipt, assertWorkDispatchBoundary, attachWorkAttempt, reserveWorkAttempt } from './work-requests.js';
import { HARNESS_TEXT_LIMIT, harnessKind, harnessNames, type HarnessKind } from '../node-agent/harness-protocol.js';
import { isServerMode } from './desktop-paths.js';
import { dispatchRequestId } from './work-dispatch-ids.js';

/**
 * Direct work dispatch from the saved owner chat turn.
 *
 * The saved user message is the authorization and the brief instruction. The model may propose
 * a target and organize scope/acceptance, but it cannot invent the instruction, attach sources
 * the user did not select, or reach another owner. A durable HarnessDispatch row makes session
 * creation, command queueing and attempt attachment retryable without sending twice.
 */

const id = z.string().trim().min(1).max(200);
const dispatchInput = z.object({
  conversationId: id,
  messageId: id,
  nodeId: id.optional(),
  locationId: id.optional(),
  harness: harnessKind.optional(),
  sessionId: id.optional(),
  scope: z.string().max(10_000).default(''),
  acceptance: z.string().max(10_000).default(''),
  materialIds: z.array(id).max(100).optional(),
  taskIds: z.array(id).max(100).optional(),
}).strict();
export type WorkDispatchInput = z.infer<typeof dispatchInput>;

export type WorkDispatchAuthority = {
  allowedMaterialIds?: readonly string[];
  allowedTaskIds?: readonly string[];
  identityId?: string;
  /** Present only after an owner explicitly authorizes a stored dispatch plan. */
  authorization?: { planId: string; planHash: string };
};

export type DispatchTarget = {
  nodeId: string;
  nodeName: string;
  locationId: string;
  path: string;
  kind: 'project' | 'directory';
  projectId: string | null;
  projectName: string;
  harness: HarnessKind;
};

export type DispatchTargetResult = { target: DispatchTarget } | { needsTarget: DispatchTarget[]; reason: string };

const now = () => new Date().toISOString();
const waitIso = (ms: number) => new Date(Date.now() + ms).toISOString();

/**
 * A deterministic, conservative reading of the saved user turn. The model's own text is never
 * treated as authorization; only an explicit imperative in the user's message is. Quoted code,
 * blockquotes and quoted spans are reference data, so they are removed before matching.
 */
export function dispatchIntentText(value: string) {
  return value
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]*`/g, '')
    .replace(/^>.*$/gm, '')
    .replace(/["“][^"”]{0,1000}["”]/g, ' ')
    .trim();
}

export function hasExplicitDispatchIntent(value: string) {
  const text = dispatchIntentText(value).toLowerCase();
  if (!text) return false;
  if (/(不要|不用|别|先不|暂不|不需要)/.test(text)) return false;
  if (/(请确认|确认是否|要不要|需不需要)/.test(text)) return false;
  if (/(聊聊|讨论|怎么|如何|是否|能不能|可不可以|该不该|想知道|问问|介绍一下)/.test(text)
    && !/(请|帮我|直接|现在就|立刻|马上|给我|把这件事|把这个)/.test(text)) return false;
  const target = '(harness|codex|claude|zcode|opencode|grok|dsh|kimi|电脑|本机|执行端|机器)';
  const verb = '(执行|跑|做|处理|完成|开工|干)';
  const patterns = [
    new RegExp(`(交给|派给|发给|发到|放到).{0,24}${target}`, 'i'),
    new RegExp(`(交给|派给|发给|发到|放到|用|让|在|到).{0,24}${target}.{0,24}${verb}`, 'i'),
    new RegExp(`${target}.{0,24}${verb}`, 'i'),
  ];
  if (!patterns.some((pattern) => pattern.test(text))) return false;
  const question = /[?？]\s*$/.test(text) || /(吗|么)[。.!！]?\s*$/.test(text);
  if (question && !/(请|帮我|直接|现在就|立刻|马上|给我)/.test(text)) return false;
  return true;
}

function targetView(target: DispatchTarget) {
  return { ...target, label: `${target.nodeName} · ${target.projectName}` };
}

export async function workDispatchTargetCandidates(harness?: HarnessKind, nodeId?: string, locationId?: string): Promise<DispatchTarget[]> {
  const nodes = await prisma.agentNode.findMany({
    where: { status: 'active', deletedAt: null, ...(nodeId ? { id: nodeId } : {}) },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const online = nodes.filter((node) => isOnline(node));
  const kinds = harness ? [harness] : harnessKind.options;
  const targets: DispatchTarget[] = [];
  for (const kind of kinds) {
    for (const node of online) {
      if (!supportsHarness(node, kind)) continue;
      // A verified project location is the normal target. A picked harness folder is used when
      // the node has no verified project, or when the user explicitly selected that folder.
      const locations = await prisma.projectLocation.findMany({
        where: { nodeId: node.id, status: 'verified', project: { archivedAt: null } },
        include: { project: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      });
      const directories = locationId
        ? await prisma.harnessDirectory.findMany({ where: { nodeId: node.id, id: locationId }, orderBy: { id: 'asc' } })
        : locations.length ? [] : await prisma.harnessDirectory.findMany({ where: { nodeId: node.id }, orderBy: { id: 'asc' } });
      targets.push(
        ...locations.map((location) => ({
          nodeId: node.id, nodeName: node.name, locationId: location.id, path: location.path,
          kind: 'project' as const, projectId: location.projectId, projectName: location.project.name, harness: kind,
        })),
        ...directories.map((directory) => ({
          nodeId: node.id, nodeName: node.name, locationId: directory.id, path: directory.path,
          kind: 'directory' as const, projectId: null, projectName: directory.name, harness: kind,
        })),
      );
    }
  }
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.nodeId}\0${target.locationId}\0${target.harness}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function mentionedInUserTurn(target: DispatchTarget, text: string) {
  const value = text.toLowerCase();
  return value.includes(target.nodeName.toLowerCase())
    || value.includes(target.projectName.toLowerCase())
    || value.includes(target.path.toLowerCase())
    || value.includes(harnessNames[target.harness].toLowerCase())
    || value.includes(target.harness);
}

export async function resolveWorkDispatchTarget(input: WorkDispatchInput, userText: string, boundProjectId: string | null = null, allowExplicit = false): Promise<DispatchTargetResult> {
  const candidates = await workDispatchTargetCandidates(input.harness, input.nodeId, input.locationId);
  const filtered = candidates.filter((target) =>
    (!input.nodeId || target.nodeId === input.nodeId)
    && (!input.locationId || target.locationId === input.locationId)
    && (!input.harness || target.harness === input.harness));
  if (filtered.length === 1) {
    const chosen = filtered[0]!;
    // An explicit node/location is still the model's proposal. When more than one target could
    // run, the saved user text must name this target; otherwise ask instead of guessing.
    if (!allowExplicit && (input.nodeId || input.locationId) && candidates.length > 1 && !mentionedInUserTurn(chosen, userText)) {
      return { needsTarget: candidates.slice(0, 12), reason: '有多个可执行目标，请明确选择电脑和项目位置后再派发。' };
    }
    return { target: chosen };
  }
  if (!filtered.length) {
    return { needsTarget: candidates.slice(0, 12), reason: '当前没有唯一可用的已配对目标，请先确认电脑、项目位置和 Harness。' };
  }
  // A target the user chose explicitly is already represented by args; the source task's
  // verified project binding is the next priority and must not be guessed around when absent.
  const explicitChoice = Boolean(input.nodeId || input.locationId);
  if (!explicitChoice && boundProjectId) {
    const bound = filtered.filter((target) => target.projectId === boundProjectId);
    if (bound.length === 1) return { target: bound[0]! };
    if (!bound.length) {
      return { needsTarget: filtered.slice(0, 12), reason: '来源任务绑定的项目当前没有可用的已验证位置，请确认目标。' };
    }
  }
  const named = filtered.filter((target) => mentionedInUserTurn(target, userText));
  if (named.length === 1) return { target: named[0]! };
  return { needsTarget: filtered.slice(0, 12), reason: '有多个可执行目标，请明确选择电脑和项目位置后再派发。' };
}

/** Resolve the saved task/topic context of the user turn to one project binding, if any. */
async function boundProjectForSource(conversationId: string, messageId: string) {
  const run = await prisma.agentRun.findFirst({
    where: { conversationId, sourceUserMessageId: messageId }, orderBy: { createdAt: 'desc' }, select: { contextJson: true },
  });
  if (!run) return null;
  try {
    const context = JSON.parse(run.contextJson) as { taskId?: unknown; scope?: { kind?: string; topicId?: string } };
    const taskId = typeof context.taskId === 'string' ? context.taskId : null;
    const topicId = context.scope?.kind === 'topic' && typeof context.scope.topicId === 'string' ? context.scope.topicId : null;
    for (const [scopeType, scopeId] of [['task', taskId], ['topic', topicId]] as const) {
      if (!scopeId) continue;
      const binding = await prisma.projectBinding.findUnique({ where: { scopeType_scopeId: { scopeType, scopeId } } });
      if (binding) return binding.projectId;
    }
  } catch { /* an old or malformed context leaves the source project unresolved */ }
  return null;
}

let sessionQueue = Promise.resolve();
function serializedSession<T>(run: () => Promise<T>): Promise<T> {
  const result = sessionQueue.then(run);
  sessionQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function ensureDispatchSession(intent: HarnessDispatch) {
  return serializedSession(async () => {
    const current = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } });
    if (current.sessionId) return current.sessionId;
    if (current.pinnedSession) throw new DomainError('HARNESS_SESSION_RETIRED', '明确选择的 Harness 会话已不可用，请重新选择', 409);
    const request = await prisma.workRequest.findUniqueOrThrow({ where: { id: current.workRequestId } });
    const target = JSON.parse(request.targetJson) as { nodeId: string; locationId: string; harness: HarnessKind };
    const created = await createHarnessSession({
      nodeId: target.nodeId, locationId: target.locationId, harness: target.harness, commandId: current.startCommandId,
    });
    await prisma.harnessDispatch.updateMany({ where: { id: current.id, sessionId: null }, data: { sessionId: created.sessionId, updatedAt: now() } });
    return created.sessionId;
  });
}

const transientCodes = new Set(['HARNESS_SESSION_STALE', 'HARNESS_OFFLINE', 'NODE_OFFLINE']);
function retryDelay(attempt: number) {
  return Math.min(30_000, Math.max(500, 2 ** Math.min(attempt, 6) * 250));
}

async function releaseWaiting(intentId: string, attemptCount: number, error: string, lease: string) {
  if (attemptCount >= 20) {
    await markFailed(intentId, `${error} (retry limit)`, lease);
    return;
  }
  await prisma.harnessDispatch.updateMany({
    where: { id: intentId, state: 'sending', leaseUntil: lease },
    data: {
      state: 'pending_session', leaseUntil: null, lastError: error,
      nextTryAt: waitIso(retryDelay(attemptCount)), updatedAt: now(),
    },
  });
}
async function markFailed(intentId: string, error: string, lease: string) {
  await prisma.harnessDispatch.updateMany({
    where: { id: intentId, state: 'sending', leaseUntil: lease },
    data: { state: 'failed', leaseUntil: null, nextTryAt: null, lastError: error, updatedAt: now() },
  });
}

/** One outbox item. Safe to call repeatedly: command ids are deterministic and queue/attach are idempotent. */
export async function processWorkDispatch(intentId: string): Promise<'sent' | 'waiting' | 'failed' | 'skipped'> {
  const at = now();
  const intent = await prisma.harnessDispatch.findUnique({ where: { id: intentId } });
  if (!intent) return 'skipped';
  const claimable = ['pending_session', 'pending_send'].includes(intent.state)
    || (intent.state === 'sending' && intent.leaseUntil !== null && intent.leaseUntil < at);
  if (!claimable) return 'skipped';
  const lease = waitIso(30_000);
  const claimed = await prisma.harnessDispatch.updateMany({
    where: { id: intentId, state: intent.state, ...(intent.state === 'sending' ? { leaseUntil: intent.leaseUntil } : {}) },
    data: { state: 'sending', leaseUntil: lease, attemptCount: { increment: 1 }, updatedAt: at },
  });
  if (!claimed.count) return 'skipped';
  const current = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intentId } });
  try {
    if (!current.authorizedAt) {
      await markFailed(intentId, 'DISPATCH_AUTHORIZATION_MISSING', lease);
      return 'failed';
    }
    // A bound workspace must not fall through to the generic local dispatch path. D owns the
    // authoritative Hub write; until then a pending local send fails safely without a command.
    if ((await import('./sync-replica.js')).activeSyncBinding()) {
      await markFailed(intentId, 'WORKSPACE_BOUND', lease);
      return 'failed';
    }
    const request = await prisma.workRequest.findUnique({ where: { id: current.workRequestId } });
    if (!request) {
      await markFailed(intentId, 'WORK_REQUEST_NOT_FOUND', lease);
      return 'failed';
    }
    if (current.workspaceId) {
      const workspace = (await (await import('./sync-log.js')).syncWorkspaceIdentity()).workspaceId;
      if (workspace !== current.workspaceId) {
        await markFailed(intentId, 'WORKSPACE_CHANGED', lease);
        return 'failed';
      }
    }
    let sessionId = current.sessionId;
    if (!sessionId) {
      if (current.pinnedSession) {
        await markFailed(intentId, 'HARNESS_SESSION_RETIRED', lease);
        return 'failed';
      }
      try {
        sessionId = await ensureDispatchSession(current);
      } catch (error) {
        if (error instanceof DomainError && error.code === 'HARNESS_NOT_FOUND') {
          await prisma.harnessDispatch.updateMany({ where: { id: intentId }, data: { sessionId: null } });
          await releaseWaiting(intentId, current.attemptCount, error.code, lease);
          return 'waiting';
        }
        if (error instanceof DomainError && transientCodes.has(error.code)) {
          await releaseWaiting(intentId, current.attemptCount, error.code, lease);
          return 'waiting';
        }
        await markFailed(intentId, error instanceof Error ? error.message : 'SESSION_CREATE_FAILED', lease);
        return 'failed';
      }
    }
    const session = await prisma.harnessSession.findUnique({ where: { id: sessionId } });
    if (!session) {
      if (current.pinnedSession) {
        await markFailed(intentId, 'HARNESS_SESSION_RETIRED', lease);
        return 'failed';
      }
      await prisma.harnessDispatch.updateMany({ where: { id: intentId, sessionId }, data: { sessionId: null } });
      await releaseWaiting(intentId, current.attemptCount, 'HARNESS_NOT_FOUND', lease);
      return 'waiting';
    }
    if (session.status === 'failed' || session.status === 'unavailable') {
      await markFailed(intentId, 'HARNESS_SESSION_FAILED', lease);
      return 'failed';
    }
    if (session.status !== 'ready' || !harnessProjection(session.id, session.epoch)) {
      await releaseWaiting(intentId, current.attemptCount, 'HARNESS_SESSION_STALE', lease);
      return 'waiting';
    }
    // Last executable boundary: the target, pairing, path, attachment and brief are checked again
    // immediately before the send, not only when the record was frozen.
    const boundary = await assertWorkDispatchBoundary(ownerActor, request.id, sessionId);
    // Own the stable command id before anything is sent. Even if the queue or the later evidence
    // backfill dies, the original attempt already exists and a replay reuses it.
    await reserveWorkAttempt(ownerActor, request.id, { sessionId, commandId: current.sendCommandId });
    await queueHarnessCommand(sessionId, {
      commandId: current.sendCommandId, operation: 'send', text: boundary.text, expectedEpoch: session.epoch,
    });
    try {
      await attachWorkAttempt(ownerActor, request.id, { sessionId, commandId: current.sendCommandId });
    } catch {
      // The reserved attempt is already the durable owner of this command; a missing native
      // message is backfilled by a later replay instead of leaving a sent command unowned.
    }
    await prisma.harnessDispatch.updateMany({
      where: { id: intentId },
      data: { state: 'sent', sessionId, leaseUntil: null, nextTryAt: null, lastError: null, updatedAt: now() },
    });
    return 'sent';
  } catch (error) {
    if (error instanceof DomainError && (transientCodes.has(error.code) || error.code === 'HARNESS_NOT_FOUND')) {
      if (error.code === 'HARNESS_NOT_FOUND') {
        if (current.pinnedSession) {
          await markFailed(intentId, 'HARNESS_SESSION_RETIRED', lease);
          return 'failed';
        }
        await prisma.harnessDispatch.updateMany({ where: { id: intentId }, data: { sessionId: null } });
      }
      await releaseWaiting(intentId, current.attemptCount, error.code, lease);
      return 'waiting';
    }
    await markFailed(intentId, error instanceof Error ? error.message : 'DISPATCH_FAILED', lease);
    return 'failed';
  }
}

export async function runWorkDispatchOnce(limit = 10) {
  const at = now();
  const rows = await prisma.harnessDispatch.findMany({
    where: {
      OR: [
        { state: { in: ['pending_session', 'pending_send'] }, OR: [{ nextTryAt: null }, { nextTryAt: { lte: at } }] },
        { state: 'sending', leaseUntil: { lt: at } },
      ],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: limit, select: { id: true },
  });
  const result = { processed: 0, sent: 0, waiting: 0, failed: 0 };
  for (const row of rows) {
    result.processed += 1;
    const outcome = await processWorkDispatch(row.id);
    if (outcome === 'sent') result.sent += 1;
    else if (outcome === 'waiting') result.waiting += 1;
    else if (outcome === 'failed') result.failed += 1;
  }
  return result;
}

export function startWorkDispatchWorker(intervalMs = 1_000) {
  let stopped = false;
  const tick = () => { if (!stopped) void runWorkDispatchOnce().catch((error) => console.error('Work dispatch worker:', error)); };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  void tick();
  return () => { stopped = true; clearInterval(timer); };
}

function ensureOperationAllowed(actor: Actor, identityId: string | undefined) {
  assertOwner(actor);
  if (isServerMode()) throw new DomainError('WORKSPACE_BOUND', '绑定工作区暂不支持直接派发，请先解除绑定或等待工作区同步完成', 409);
  // The direct path is the local owner's work assistant. Study/personal identities and
  // external connection actors never reach it.
  if (actor.id !== ownerActor.id || (identityId !== undefined && identityId !== 'work')) {
    throw new DomainError('FORBIDDEN', '此操作需要本机工作助手确认', 403);
  }
}

export type WorkDispatchStart = {
  status: 'started' | 'waiting_device' | 'needs_target' | 'failed';
  workRequestId?: string;
  requestId?: string;
  target?: ReturnType<typeof targetView>;
  candidates?: Array<ReturnType<typeof targetView>>;
  instruction?: string;
  receipt?: Awaited<ReturnType<typeof readWorkReceipt>>['receipt'];
  attempts?: Awaited<ReturnType<typeof readWorkReceipt>>['attempts'];
  note: string;
  error?: string;
};

export type WorkDispatchPlanView = {
  status: 'pending_authorization';
  planId: string;
  operationId: string;
  target: ReturnType<typeof targetView>;
  instruction: string;
  expiresAt: string;
  note: string;
};

/**
 * Create a proposal but no WorkRequest, outbox, session or command. The owner must submit/click
 * the plan explicitly; text keywords and model prose are not executable authorization.
 */
export async function createWorkDispatchPlan(actor: Actor, raw: unknown, authority: WorkDispatchAuthority = {}): Promise<WorkDispatchPlanView | { needsTarget: ReturnType<typeof targetView>[]; reason: string }> {
  ensureOperationAllowed(actor, authority.identityId);
  const input = dispatchInput.parse(raw);
  assertNoSecretDispatchInput(raw);
  if ((await import('./sync-replica.js')).activeSyncBinding()) {
    throw new DomainError('WORKSPACE_BOUND', '绑定工作区暂不支持直接派发，请先解除绑定或等待工作区同步完成', 409);
  }
  const conversation = await prisma.conversation.findUnique({ where: { id: input.conversationId } });
  if (!conversation || conversation.identityId !== 'work') throw new DomainError('SOURCE_UNAVAILABLE', '来源会话不是工作助手的会话', 409);
  const message = await prisma.message.findFirst({ where: { id: input.messageId, conversationId: input.conversationId, role: 'user' } });
  if (!message) throw new DomainError('SOURCE_NOT_FOUND', '当前用户消息不存在或不是用户发出的', 404);
  const instruction = message.content.trim();
  if (!instruction) throw new DomainError('BRIEF_INVALID', '当前用户消息没有可执行内容', 409);
  const targetResult = await resolveWorkDispatchTarget(input, instruction, await boundProjectForSource(input.conversationId, input.messageId), true);
  if ('needsTarget' in targetResult) return { needsTarget: targetResult.needsTarget.map(targetView), reason: targetResult.reason };
  const target = targetResult.target;
  if (input.sessionId && !message.content.includes(input.sessionId)) {
    throw new DomainError('HARNESS_SESSION_NOT_SELECTED', '续接原会话必须由用户消息明确给出会话标识', 409);
  }
  const allowedMaterials = new Set(authority.allowedMaterialIds ?? []);
  const allowedTasks = new Set(authority.allowedTaskIds ?? []);
  const materialIds = [...new Set(input.materialIds ?? [])];
  const taskIds = [...new Set(input.taskIds ?? [])];
  if (materialIds.some((item) => !allowedMaterials.has(item))) throw new DomainError('ATTACHMENT_NOT_ALLOWED', '只能引用当前消息已授权选择的资料', 403);
  if (taskIds.some((item) => !allowedTasks.has(item))) throw new DomainError('ATTACHMENT_NOT_ALLOWED', '只能引用当前消息已授权选择的任务', 403);
  if (input.sessionId) {
    const selected = await prisma.harnessSession.findUnique({ where: { id: input.sessionId }, select: { nodeId: true, locationId: true, harness: true } });
    if (!selected) throw new DomainError('HARNESS_NOT_FOUND', '选择的 Harness 会话不存在', 404);
    if (selected.nodeId !== target.nodeId || selected.locationId !== target.locationId || selected.harness !== target.harness) {
      throw new DomainError('HARNESS_TARGET_MISMATCH', '选择的 Harness 会话不属于这个目标电脑和项目位置', 409);
    }
  }
  const operationId = dispatchRequestId(input.conversationId, input.messageId);
  const workspaceId = (await (await import('./sync-log.js')).syncWorkspaceIdentity()).workspaceId;
  const planInput = {
    conversationId: input.conversationId, messageId: input.messageId, instruction,
    nodeId: target.nodeId, locationId: target.locationId, harness: target.harness,
    sessionId: input.sessionId ?? null, scope: input.scope, acceptance: input.acceptance,
    materialIds, taskIds, operationId, workspaceId, pinnedSession: Boolean(input.sessionId),
  };
  const planHash = createHash('sha256').update(canonical(planInput)).digest('hex');
  const createdAt = now();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const plan = await prisma.harnessDispatchPlan.create({ data: {
    ownerId: actor.id, operationId, conversationId: input.conversationId, sourceMessageId: input.messageId,
    workspaceId, inputJson: JSON.stringify(planInput), targetJson: JSON.stringify(targetView(target)),
    planHash, createdAt, expiresAt,
  } });
  return {
    status: 'pending_authorization', planId: plan.id, operationId,
    target: targetView(target), instruction: instruction.slice(0, 500), expiresAt,
    note: '只生成了待授权方案，没有创建会话或发送命令。用户在卡片上确认后才创建冻结请求并交给 Harness。',
  };
}

export async function readWorkDispatchPlan(actor: Actor, planId: string) {
  assertOwner(actor);
  const plan = await prisma.harnessDispatchPlan.findFirst({ where: { id: planId, ownerId: actor.id } });
  if (!plan) throw new DomainError('DISPATCH_PLAN_NOT_FOUND', '派发方案不存在', 404);
  const dispatch = await prisma.harnessDispatch.findFirst({
    where: { ownerId: actor.id, authorizationId: plan.id }, select: { workRequestId: true },
  });
  const status = plan.usedAt ? 'used' : plan.expiresAt <= now() ? 'expired' : 'pending';
  return { planId: plan.id, operationId: plan.operationId, status, expiresAt: plan.expiresAt, workRequestId: dispatch?.workRequestId ?? null };
}

export async function authorizeWorkDispatchPlan(actor: Actor, planId: string) {
  ensureOperationAllowed(actor, 'work');
  if ((await import('./sync-replica.js')).activeSyncBinding()) {
    throw new DomainError('WORKSPACE_BOUND', '绑定工作区暂不支持直接派发，请先解除绑定或等待工作区同步完成', 409);
  }
  const plan = await prisma.harnessDispatchPlan.findFirst({ where: { id: planId, ownerId: actor.id } });
  if (!plan) throw new DomainError('DISPATCH_PLAN_NOT_FOUND', '派发方案不存在', 404);
  if (plan.usedAt) throw new DomainError('DISPATCH_PLAN_USED', '这份派发方案已经确认过', 409);
  if (plan.expiresAt <= now()) throw new DomainError('DISPATCH_PLAN_EXPIRED', '这份派发方案已过期，请重新提议', 409);
  const input = JSON.parse(plan.inputJson) as Record<string, unknown>;
  const expectedHash = createHash('sha256').update(canonical(input)).digest('hex');
  if (expectedHash !== plan.planHash) throw new DomainError('DISPATCH_PLAN_INVALID', '派发方案内容已变化，请重新提议', 409);
  const claimed = await prisma.harnessDispatchPlan.updateMany({
    where: { id: plan.id, ownerId: actor.id, usedAt: null, expiresAt: { gt: now() } },
    data: { usedAt: now() },
  });
  if (!claimed.count) throw new DomainError('DISPATCH_PLAN_USED', '这份派发方案已经确认过', 409);
  const dispatchRaw = {
    conversationId: input.conversationId, messageId: input.messageId,
    ...(typeof input.nodeId === 'string' ? { nodeId: input.nodeId } : {}),
    ...(typeof input.locationId === 'string' ? { locationId: input.locationId } : {}),
    ...(typeof input.harness === 'string' ? { harness: input.harness } : {}),
    ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
    ...(typeof input.scope === 'string' ? { scope: input.scope } : {}),
    ...(typeof input.acceptance === 'string' ? { acceptance: input.acceptance } : {}),
    ...(Array.isArray(input.materialIds) ? { materialIds: input.materialIds as string[] } : {}),
    ...(Array.isArray(input.taskIds) ? { taskIds: input.taskIds as string[] } : {}),
  };
  const result = await startWorkDispatch(actor, dispatchRaw, {
    identityId: 'work', authorization: { planId: plan.id, planHash: plan.planHash },
    allowedMaterialIds: Array.isArray(input.materialIds) ? input.materialIds as string[] : [],
    allowedTaskIds: Array.isArray(input.taskIds) ? input.taskIds as string[] : [],
  });
  return { ...result, planId: plan.id };
}

export async function startWorkDispatch(actor: Actor, raw: unknown, authority: WorkDispatchAuthority = {}): Promise<WorkDispatchStart> {
  ensureOperationAllowed(actor, authority.identityId);
  const input = dispatchInput.parse(raw);
  assertNoSecretDispatchInput(raw);
  // Bound desktop/hub authority is the later D slice. Until the workspace and owner relay are
  // resolved, never let a generic bound chat silently dispatch into one local database.
  if ((await import('./sync-replica.js')).activeSyncBinding()) {
    throw new DomainError('WORKSPACE_BOUND', '绑定工作区暂不支持直接派发，请先解除绑定或等待工作区同步完成', 409);
  }
  const conversation = await prisma.conversation.findUnique({ where: { id: input.conversationId } });
  if (!conversation || conversation.identityId !== 'work') throw new DomainError('SOURCE_UNAVAILABLE', '来源会话不是工作助手的会话', 409);
  const message = await prisma.message.findFirst({ where: { id: input.messageId, conversationId: input.conversationId, role: 'user' } });
  if (!message) throw new DomainError('SOURCE_NOT_FOUND', '当前用户消息不存在或不是用户发出的', 404);
  // Only the user-authored text authorizes and becomes the brief. Quoted attachment/draft text
  // is reference data; it must not manufacture an intent or become executable instructions.
  const instruction = message.content.trim();
  if (!authority.authorization) throw new DomainError('DISPATCH_AUTHORIZATION_REQUIRED', '需要用户明确确认派发方案后才能执行', 409);
  const targetResult = await resolveWorkDispatchTarget(input, instruction, await boundProjectForSource(input.conversationId, input.messageId), Boolean(authority.authorization));
  if ('needsTarget' in targetResult) {
    return {
      status: 'needs_target',
      candidates: targetResult.needsTarget.map(targetView),
      note: targetResult.reason,
    };
  }
  const target = targetResult.target;
  if (input.sessionId && !message.content.includes(input.sessionId)) {
    throw new DomainError('HARNESS_SESSION_NOT_SELECTED', '续接原会话必须由用户消息明确给出会话标识', 409);
  }
  const allowedMaterials = new Set(authority.allowedMaterialIds ?? []);
  const allowedTasks = new Set(authority.allowedTaskIds ?? []);
  const materialIds = [...new Set(input.materialIds ?? [])];
  const taskIds = [...new Set(input.taskIds ?? [])];
  if (materialIds.some((item) => !allowedMaterials.has(item))) throw new DomainError('ATTACHMENT_NOT_ALLOWED', '只能引用当前消息已授权选择的资料', 403);
  if (taskIds.some((item) => !allowedTasks.has(item))) throw new DomainError('ATTACHMENT_NOT_ALLOWED', '只能引用当前消息已授权选择的任务', 403);
  if (!instruction) throw new DomainError('BRIEF_INVALID', '当前用户消息没有可执行内容', 409);
  if (instruction.length > HARNESS_TEXT_LIMIT) throw new DomainError('BRIEF_TOO_LONG', '交代超过 Harness 单次发送上限，请拆分后再派发', 409);
  if (input.sessionId) {
    const selected = await prisma.harnessSession.findUnique({ where: { id: input.sessionId }, select: { nodeId: true, locationId: true, harness: true } });
    if (!selected) throw new DomainError('HARNESS_NOT_FOUND', '选择的 Harness 会话不存在', 404);
    if (selected.nodeId !== target.nodeId || selected.locationId !== target.locationId || selected.harness !== target.harness) {
      throw new DomainError('HARNESS_TARGET_MISMATCH', '选择的 Harness 会话不属于这个目标电脑和项目位置', 409);
    }
  }
  const requestId = dispatchRequestId(input.conversationId, input.messageId);
  const workspaceId = (await (await import('./sync-log.js')).syncWorkspaceIdentity()).workspaceId;
  // The frozen request and its durable send intent are one transaction. A crash cannot leave a
  // dispatchable request without an outbox row; an older request without one stays unverified.
  const created = await createWorkRequest(actor, {
    requestId,
    source: { kind: 'conversation', conversationId: input.conversationId, messageId: input.messageId },
    brief: { instruction, scope: input.scope, acceptance: input.acceptance, materialIds, taskIds, memoryIds: [] },
    target: { nodeId: target.nodeId, locationId: target.locationId, harness: target.harness },
    tracking: 'direct',
  }, { dispatch: {
    operationId: requestId, workspaceId, sessionId: input.sessionId, pinnedSession: Boolean(input.sessionId),
    authorizedAt: authority.authorization ? now() : undefined, authorizationId: authority.authorization?.planId,
    authorizationHash: authority.authorization?.planHash,
  } });
  if (created.orphan) {
    return {
      status: 'failed', workRequestId: created.id, requestId: created.requestId, target: targetView(target),
      instruction: instruction.slice(0, 500), note: '这次派发只有历史工作请求，没有可核对的发送意向；不会自动重发，请重新发起或人工核对。',
      error: 'HISTORICAL_DISPATCH_UNVERIFIED',
    };
  }
  const request = await prisma.workRequest.findUniqueOrThrow({ where: { id: created.id } });
  const intent = await prisma.harnessDispatch.findUniqueOrThrow({ where: { workRequestId: request.id } });
  if (input.sessionId && intent.sessionId && input.sessionId !== intent.sessionId) {
    throw new DomainError('DISPATCH_SESSION_CONFLICT', '同一次派发不能改到另一条 Harness 会话', 409);
  }
  if (input.sessionId && !intent.sessionId) {
    await prisma.harnessDispatch.updateMany({ where: { id: intent.id, sessionId: null }, data: { sessionId: input.sessionId, pinnedSession: true, updatedAt: now() } });
  }
  if (!intent.sessionId) {
    try {
      await ensureDispatchSession(intent);
    } catch (error) {
      if (error instanceof DomainError && transientCodes.has(error.code)) {
        await prisma.harnessDispatch.updateMany({ where: { id: intent.id }, data: { lastError: error.code, nextTryAt: waitIso(retryDelay(intent.attemptCount)), updatedAt: now() } });
      } else {
        await prisma.harnessDispatch.updateMany({ where: { id: intent.id }, data: { state: 'failed', lastError: error instanceof Error ? error.message : 'SESSION_CREATE_FAILED', updatedAt: now() } });
      }
    }
  }
  await processWorkDispatch(intent.id);
  const receipt = await readWorkReceipt(ownerActor, request.id);
  const currentIntent = await prisma.harnessDispatch.findUnique({ where: { id: intent.id } });
  const failed = currentIntent?.state === 'failed' || receipt.receipt.status === 'failed';
  return {
    status: failed ? 'failed' : receipt.receipt.status === 'received' || receipt.receipt.status === 'waiting_device' ? 'waiting_device' : 'started',
    workRequestId: request.id, requestId: request.requestId, target: targetView(target),
    instruction: instruction.slice(0, 500),
    receipt: receipt.receipt, attempts: receipt.attempts,
    ...(failed ? { error: currentIntent?.lastError ?? receipt.receipt.error ?? 'DISPATCH_FAILED' } : {}),
    note: '已保存冻结交代并交给现有 Harness 队列；直接记录不创建任务或清单活动，也不代表人工验收。',
  };
}

function assertNoSecretDispatchInput(raw: unknown) {
  if (!raw || typeof raw !== 'object') return;
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (/token|secret|password|credential|authorization|cookie|api.?key/i.test(key)) {
      throw new DomainError('SECRET_FIELD', '派发参数不能携带秘密字段', 400);
    }
  }
}
