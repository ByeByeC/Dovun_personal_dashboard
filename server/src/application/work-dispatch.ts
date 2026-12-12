import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { HarnessDispatch, HarnessDispatchPlan, Prisma } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { assertOwner, ownerActor, type Actor } from './security.js';
import { isOnline } from './orchestration/nodes.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { coordinatorWork } from './coordinator-work.js';
import { createHarnessSession, harnessProjection, queueHarnessCommand, supportsHarness } from './harness-sessions.js';
import {
  createWorkRequest, readWorkReceipt, assertWorkDispatchBoundary, attachWorkAttempt, reserveWorkAttempt,
  persistFrozenWorkRequest, resolveTarget, workDispatchText, type FrozenBrief,
} from './work-requests.js';
import { dispatchIntentText, hasExplicitDispatchIntent } from './dispatch-intent.js';
import { dispatchSources } from './work-dispatch-sources.js';
import { HARNESS_TEXT_LIMIT, harnessKind, harnessNames, type HarnessKind } from '../node-agent/harness-protocol.js';
import { isServerMode } from './desktop-paths.js';
import { dispatchRequestId } from './work-dispatch-ids.js';
import { withWorkspaceBindingLock, workRecordBinding } from './sync-replica.js';
import { assertWorkWorkspace, verifyWorkWorkspace } from './work-record-authority.js';
import { desktopOwnerKeyHash, desktopOwnerProofFresh, verifyDesktopOwnerProof, type DesktopOwnerProofHeaders } from './desktop-owner-proof.js';
import { activeDesktopDispatchTrust } from './desktop-dispatch-trust.js';

/**
 * Direct work dispatch from the saved owner chat turn.
 *
 * The saved user message provides the instruction. The owner authorizes its frozen plan.
 * A durable HarnessDispatch row makes session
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

export { dispatchIntentText, hasExplicitDispatchIntent } from './dispatch-intent.js';

function targetView(target: DispatchTarget) {
  return { ...target, label: `${target.nodeName} · ${target.projectName}` };
}

export async function workDispatchTargetCandidates(harness?: HarnessKind, nodeId?: string, locationId?: string, tx: Prisma.TransactionClient = prisma, allDirectories = false): Promise<DispatchTarget[]> {
  const nodes = await tx.agentNode.findMany({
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
      const locations = await tx.projectLocation.findMany({
        where: { nodeId: node.id, status: 'verified', project: { archivedAt: null } },
        include: { project: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      });
      const directories = locationId
        ? await tx.harnessDirectory.findMany({ where: { nodeId: node.id, id: locationId }, orderBy: { id: 'asc' } })
        : locations.length && !allDirectories ? [] : await tx.harnessDirectory.findMany({ where: { nodeId: node.id }, orderBy: { id: 'asc' } });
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

type DesktopOwnerFacts = { deviceId?: string; trustId?: string; trustRevision?: number };

function authorizationFacts(intent: HarnessDispatch): { desktopOwner?: DesktopOwnerFacts } {
  try {
    const parsed = JSON.parse(intent.authorizationJson) as { desktopOwner?: DesktopOwnerFacts };
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

/** A Hub dispatch is runnable only while the approved plan, workspace, source, target and
 * desktop trust still match. This is the lease fence, not a second editable status. */
async function assertHubDispatchAuthority(intent: HarnessDispatch) {
  if (!intent.authorizationId || !intent.authorizationHash || !intent.workspaceId || !intent.authorizedAt) {
    throw new DomainError('DISPATCH_AUTHORIZATION_MISSING', '派发授权不完整，未执行', 409);
  }
  const plan = await prisma.harnessDispatchPlan.findUnique({ where: { id: intent.authorizationId } });
  if (!plan || !plan.usedAt || plan.planHash !== intent.authorizationHash || plan.ownerId !== intent.ownerId
    || plan.operationId !== intent.operationId || plan.workspaceId !== intent.workspaceId
    || plan.conversationId !== intent.conversationId || plan.sourceMessageId !== intent.sourceMessageId
    || plan.usedAt !== intent.authorizedAt) {
    throw new DomainError('DISPATCH_PLAN_CHANGED', '派发授权与当前方案不一致，未执行', 409);
  }
  const ownerFacts = authorizationFacts(intent).desktopOwner;
  if (ownerFacts) {
    if (!ownerFacts.trustId || typeof ownerFacts.trustRevision !== 'number') {
      throw new DomainError('HUB_OWNER_TRUST_REQUIRED', '桌面确认授权不完整，未执行', 403);
    }
    const trust = await prisma.desktopDispatchTrust.findUnique({ where: { id: ownerFacts.trustId } });
    if (!trust || trust.state !== 'active' || trust.ownerId !== plan.ownerId || trust.revision !== ownerFacts.trustRevision) {
      throw new DomainError('DESKTOP_TRUST_REVOKED', '桌面确认授权已撤销或替换，未执行', 409);
    }
  }
  await verifyWorkWorkspace(intent.workspaceId);
  if (intent.conversationId && intent.sourceMessageId) {
    const [conversation, message] = await Promise.all([
      prisma.conversation.findUnique({ where: { id: intent.conversationId }, select: { identityId: true } }),
      prisma.message.findFirst({ where: { id: intent.sourceMessageId, conversationId: intent.conversationId, role: 'user' }, select: { id: true } }),
    ]);
    if (!conversation || conversation.identityId !== 'work' || !message) {
      throw new DomainError('DISPATCH_SOURCE_CHANGED', '派发来源已变化，未执行', 409);
    }
  }
}

async function assertDispatchTarget(intent: HarnessDispatch) {
  const target = JSON.parse(intent.targetJson) as {
    nodeId?: unknown; pairingRevision?: unknown; kind?: unknown; locationId?: unknown; path?: unknown;
  };
  if (typeof target.nodeId !== 'string' || typeof target.locationId !== 'string' || typeof target.path !== 'string') {
    throw new DomainError('DISPATCH_TARGET_CHANGED', '派发目标不完整，未执行', 409);
  }
  const node = await prisma.agentNode.findUnique({ where: { id: target.nodeId } });
  if (!node || node.status !== 'active' || node.deletedAt || !isOnline(node) || node.pairingRevision !== target.pairingRevision) {
    throw new DomainError('HARNESS_OFFLINE', '派发电脑离线或配对已变化，未执行', 409);
  }
  if (target.kind === 'directory') {
    const directory = await prisma.harnessDirectory.findFirst({ where: { id: target.locationId, nodeId: target.nodeId } });
    if (!directory || directory.path !== target.path) throw new DomainError('DISPATCH_TARGET_CHANGED', '派发目录已变化，未执行', 409);
    return;
  }
  const location = await prisma.projectLocation.findFirst({ where: { id: target.locationId, nodeId: target.nodeId }, include: { project: true } });
  if (!location || location.path !== target.path || location.status !== 'verified' || location.project.archivedAt) {
    throw new DomainError('DISPATCH_TARGET_CHANGED', '派发位置已变化或未验证，未执行', 409);
  }
}

/** Hub-side release of one parked confirmation. The row itself is the outbox; this only makes
 * it runnable after the owner/trust/plan/target checks, and never writes a local fallback. */
export async function activateHubDispatch(intentId: string): Promise<'activated' | 'skipped' | 'failed'> {
  if (!isServerMode()) return 'skipped';
  const intent = await prisma.harnessDispatch.findUnique({ where: { id: intentId } });
  if (!intent || intent.state !== 'awaiting_hub_lease') return 'skipped';
  try {
    await assertHubDispatchAuthority(intent);
    await assertDispatchTarget(intent);
  } catch (error) {
    await prisma.harnessDispatch.updateMany({
      where: { id: intent.id, state: 'awaiting_hub_lease' },
      data: { state: 'failed', lastError: error instanceof DomainError ? error.code : 'DISPATCH_LEASE_DENIED', updatedAt: now() },
    });
    return 'failed';
  }
  const at = now();
  const claimed = await prisma.harnessDispatch.updateMany({
    where: { id: intent.id, state: 'awaiting_hub_lease' },
    data: { state: 'pending_session', hubLeaseId: randomUUID(), hubLeaseAt: at, updatedAt: at },
  });
  if (!claimed.count) return 'skipped';
  const outcome = await processWorkDispatch(intent.id);
  return outcome === 'failed' ? 'failed' : 'activated';
}

export async function runHubDispatchLeaseOnce(limit = 10) {
  if (!isServerMode()) return { activated: 0, failed: 0, skipped: 0 };
  const rows = await prisma.harnessDispatch.findMany({
    where: { state: 'awaiting_hub_lease' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: limit, select: { id: true },
  });
  const result = { activated: 0, failed: 0, skipped: 0 };
  for (const row of rows) {
    const outcome = await activateHubDispatch(row.id);
    result[outcome === 'activated' ? 'activated' : outcome === 'failed' ? 'failed' : 'skipped'] += 1;
  }
  return result;
}

/** One outbox item. Safe to call repeatedly: command ids are deterministic and queue/attach are idempotent. */
export function processWorkDispatch(intentId: string) {
  return withWorkspaceBindingLock(() => processWorkDispatchLocked(intentId));
}

async function processWorkDispatchLocked(intentId: string): Promise<'sent' | 'waiting' | 'failed' | 'skipped'> {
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
    if (isServerMode()) {
      // The Hub may only run a parked row after it recorded this activation lease and the
      // owner/plan/workspace/trust/target are still current. It never falls back to a local send.
      if (!current.hubLeaseId || !current.hubLeaseAt) {
        await markFailed(intentId, 'DISPATCH_LEASE_REQUIRED', lease);
        return 'failed';
      }
      await assertHubDispatchAuthority(current);
      await assertDispatchTarget(current);
    } else {
      // A bound replica must not fall through to the generic local dispatch path.
      await requireUnboundDispatch();
      if (current.workspaceId) await verifyWorkWorkspace(current.workspaceId);
    }
    const request = await prisma.workRequest.findUnique({ where: { id: current.workRequestId } });
    if (!request) {
      await markFailed(intentId, 'WORK_REQUEST_NOT_FOUND', lease);
      return 'failed';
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
    await markFailed(intentId, error instanceof DomainError ? error.code : 'DISPATCH_FAILED', lease);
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
  const tick = () => {
    if (stopped) return;
    void runHubDispatchLeaseOnce().then(() => runWorkDispatchOnce()).catch((error) => console.error('Work dispatch worker:', error));
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  void tick();
  return () => { stopped = true; clearInterval(timer); };
}

function assertWorkIdentity(actor: Actor, identityId: string | undefined) {
  assertOwner(actor);
  // The direct path is the local owner's work assistant. Study/personal identities and
  // external connection actors never reach it.
  if (actor.id !== ownerActor.id || (identityId !== undefined && identityId !== 'work')) {
    throw new DomainError('FORBIDDEN', '此操作需要本机工作助手确认', 403);
  }
}

function ensureOperationAllowed(actor: Actor, identityId: string | undefined) {
  assertWorkIdentity(actor, identityId);
  if (isServerMode()) throw new DomainError('WORKSPACE_BOUND', '绑定工作区暂不支持直接派发，请先解除绑定或等待工作区同步完成', 409);
}

async function requireUnboundDispatch() {
  if (isServerMode() || await workRecordBinding()) {
    throw new DomainError('WORKSPACE_BOUND', '绑定工作区暂不支持直接派发，请先解除绑定或等待工作区同步完成', 409);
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


const planProposal = dispatchInput.extend({ attachmentIds: z.array(id).max(20).optional() });
const planConfirmation = z.object({ conversationId: id, planHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const parseWorkDispatchPlanConfirmation = (input: unknown) => planConfirmation.parse(input);
type PlanProposal = z.infer<typeof planProposal>;
type PlanDb = Prisma.TransactionClient;

// Only the dedicated authority entry constructs a Hub scope. A replica can read or replay
// an accepted receipt. A first confirmation needs the bound desktop's local owner session and
// CSRF plus a proof signed by the one workspace key the Hub pinned for that device.
export type WorkDispatchPlanScope = {
  workspaceId: string;
  source: 'hub-owner' | 'replica';
  desktopOwner?: DesktopOwnerProofHeaders & { deviceId: string };
};

async function assertPlanScope(actor: Actor, scope?: WorkDispatchPlanScope) {
  assertWorkIdentity(actor, 'work');
  if (!scope) await requireUnboundDispatch();
  else if (!isServerMode()) throw new DomainError('SCOPE_DENIED', '工作区派发入口无效', 403);
}

async function writeDispatchPlan<T>(
  actor: Actor, scope: WorkDispatchPlanScope | undefined, write: (tx: PlanDb) => Promise<T>,
  { initializeLocalWorkspace = false } = {},
) {
  const run = async () => {
    await assertPlanScope(actor, scope);
    const result = await coordinatorWork(async () => {
      if (!scope && initializeLocalWorkspace) await (await import('./sync-log.js')).syncWorkspaceIdentity();
      return runSerializedCommand(write);
    });
    if (result === undefined) throw new DomainError('WORKSPACE_BOUND', '工作区正在切换，暂不能确认派发', 409);
    return result;
  };
  return scope ? run() : withWorkspaceBindingLock(run);
}

function namedValue(text: string, value: string) {
  if (!value.trim()) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9_./-])${escaped}(?=$|[^a-z0-9_./-])`, 'i').test(text);
}

// An explicit but unknown selector must not fall back to the sole online project.
// Keep the exact ID pair in a suggested selection independent of display names.
function explicitTargetFilter(text: string) {
  const selection = /在电脑\s+(\S+)\s+的位置\s+(\S+)\s+用\s+(\S+)\s+跑/.exec(text);
  const device = /在电脑\s+([^，。\n]{1,200}?)上(?:用|让|执行|跑|\s|，)/.exec(text)?.[1]?.trim()
    ?? /(?<!现)在(?!电脑上)(?:电脑\s+)?([^，。\n]{1,200}?)\s*(?:电脑上|的\s*(?=位置\s|\/|[a-z]:[\\/]))/i.exec(text)?.[1]?.trim();
  const project = /(?<!现)在\s*([^，。\n]{1,200}?)项目(?:里|中|内|下|\s|，|用|让)/.exec(text)?.[1]?.trim();
  const path = /(?:在|的)\s*((?:[a-z]:[\\/]|\/)[^，。\n]{1,1024}?)(?=用|执行|跑|里|中|[，。]|$)/i.exec(text)?.[1]?.trim();
  return (candidate: DispatchTarget) =>
    (!selection || (candidate.nodeId === selection[1] && candidate.locationId === selection[2] && candidate.harness === selection[3].toLowerCase()))
    && (!device || candidate.nodeId === device || candidate.nodeName.toLowerCase() === device.toLowerCase())
    && (!project || candidate.projectName.toLowerCase() === project.toLowerCase())
    && (!path || candidate.path === path);
}

export async function matchDispatchTargets(tx: PlanDb, text: string) {
  const candidates = await workDispatchTargetCandidates(undefined, undefined, undefined, tx, true);
  const namesNode = (candidate: DispatchTarget) => namedValue(text, candidate.nodeId) || namedValue(text, candidate.nodeName);
  const namesLocation = (candidate: DispatchTarget) => namedValue(text, candidate.locationId)
    || namedValue(text, candidate.path) || namedValue(text, candidate.projectName);
  const matchesSelection = explicitTargetFilter(text);
  const namedNodes = candidates.some(namesNode);
  const namedLocations = candidates.some(namesLocation);
  const namedHarnesses = harnessKind.options.filter(kind => namedValue(text, kind) || namedValue(text, harnessNames[kind]));
  const targets = candidates.filter(candidate =>
    matchesSelection(candidate)
    && (!namedHarnesses.length || namedHarnesses.includes(candidate.harness))
    && (!namedNodes || namesNode(candidate))
    && (!namedLocations || namesLocation(candidate)));
  return { targets, namesLocation };
}

async function buildDispatchPlan(
  tx: PlanDb, actor: Actor, proposal: PlanProposal, runId: string, workspaceId: string, capturedAt: string,
) {
  const saved = await dispatchSources(tx, actor, runId, proposal, capturedAt);
  const text = dispatchIntentText(saved.instruction);
  const sessionId = proposal.sessionId;
  const wantsContinuation = /(?:继续|续接|恢复|沿用).{0,10}(?:会话|线程)|\b(?:resume|continue|reuse)\b.{0,24}\b(?:session|thread)\b/i.test(text);
  if ((wantsContinuation || sessionId) && (!sessionId || !wantsContinuation || !namedValue(text, sessionId))) {
    throw new DomainError('HARNESS_SESSION_NOT_SELECTED', '续接原会话必须由用户在原消息明确选择', 409);
  }
  if (!hasExplicitDispatchIntent(saved.instruction)) return { kind: 'needs_intent' as const };
  const session = sessionId ? await tx.harnessSession.findUnique({ where: { id: sessionId } }) : null;
  if (sessionId && (!session || !session.threadId || !session.cwd || session.archivedAt || session.status !== 'ready' || session.activeNodeId !== session.nodeId)) {
    throw new DomainError('HARNESS_SESSION_RETIRED', '选择的会话没有可核对的原生线程或已不可用', 409);
  }
  const { targets, namesLocation } = await matchDispatchTargets(tx, text);
  const bound = saved.sourceBinding?.projectId;
  const eligible = session
    ? targets.filter(candidate => candidate.nodeId === session.nodeId && candidate.locationId === session.locationId && candidate.harness === session.harness)
    : targets.filter(candidate => (candidate.kind !== 'directory' || namesLocation(candidate))
      && (!bound || candidate.projectId === bound || namesLocation(candidate)));
  // Model arguments can check consistency with the resolved target, never reduce ambiguity.
  const choice = eligible.length === 1 ? eligible[0] : undefined;
  if (!choice || (proposal.nodeId && proposal.nodeId !== choice.nodeId)
    || (proposal.locationId && proposal.locationId !== choice.locationId) || (proposal.harness && proposal.harness !== choice.harness)) {
    const reason = choice ? 'mismatch' : eligible.length ? 'ambiguous' : 'unavailable';
    const options = eligible.length || session ? eligible : targets;
    const needsTarget = options.slice(0, 12).map(candidate => ({
      ...targetView(candidate),
      selection: `请在电脑 ${candidate.nodeId} 的位置 ${candidate.locationId} 用 ${candidate.harness} 跑，`,
    }));
    return { kind: 'needs_target' as const, needsTarget, reason, total: options.length };
  }
  const target = await resolveTarget(tx, choice, capturedAt);
  if (session && session.cwd !== target.snapshot.path) {
    throw new DomainError('HARNESS_TARGET_MISMATCH', '原会话已登记的目录与目标位置不一致', 409);
  }
  const continuation = session && { sessionId: session.id, nativeThreadId: session.threadId!, epoch: session.epoch, registeredCwd: session.cwd! };
  const brief: FrozenBrief = {
    version: 1, instruction: saved.instruction, scope: proposal.scope, acceptance: proposal.acceptance,
    attachments: saved.attachments, truncated: false, capturedAt,
  };
  const sendText = workDispatchText(brief);
  if (sendText.length > HARNESS_TEXT_LIMIT) {
    throw new DomainError('BRIEF_TOO_LONG', '交代超过 Harness 单次发送上限，请拆分后再派发', 409);
  }
  const preview = {
    source: {
      conversationId: proposal.conversationId, messageId: proposal.messageId, runId,
      scope: saved.scope, contextMode: saved.contextMode, taskId: saved.sourceTaskId, binding: saved.sourceBinding,
      contentHash: saved.source.dto.contentHash,
    },
    target: { ...targetView(choice), registeredCwd: choice.path, pairingRevision: target.snapshot.pairingRevision },
    continuation, brief, sendText,
  };
  return {
    kind: 'resolved' as const,
    sourceRef: saved.sourceRef, source: saved.source, target, preview,
    proof: { version: 2 as const, ownerId: actor.id, workspaceId, runId,
      operationId: dispatchRequestId(proposal.conversationId, proposal.messageId), proposal, preview },
  };
}

export async function createWorkDispatchPlan(actor: Actor, raw: unknown, authority: { runId: string }, scope?: WorkDispatchPlanScope) {
  const effectiveScope = scope ?? (isServerMode() ? { workspaceId: await existingPlanWorkspace(), source: 'hub-owner' as const } : undefined);
  await assertPlanScope(actor, effectiveScope);
  assertNoSecretDispatchInput(raw);
  const parsed = planProposal.safeParse(raw);
  if (!parsed.success) {
    if (parsed.error.issues.some(issue => ['nodeId', 'locationId', 'harness', 'sessionId'].includes(String(issue.path[0])))) {
      throw new DomainError('INVALID_TOOL_ARGUMENTS', '目标参数格式无效。请核对电脑、完整路径和 Harness，只使用用户明确选择的电脑和位置编号，不要用名称或路径代替编号。', 400);
    }
    throw parsed.error;
  }
  const proposal = parsed.data;
  return writeDispatchPlan(actor, effectiveScope, async tx => {
    const { workspaceId } = await tx.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' } });
    if (effectiveScope) assertWorkWorkspace(effectiveScope.workspaceId, workspaceId);
    const createdAt = now();
    const built = await buildDispatchPlan(tx, actor, proposal, authority.runId, workspaceId, createdAt);
    if (built.kind === 'needs_intent') {
      throw new DomainError('DISPATCH_INTENT_REQUIRED', '请在当前消息明确交代要交给哪个 Harness 执行什么工作。引用、讨论或仅回复确认不会生成方案。', 409);
    }
    if (built.kind === 'needs_target') return { needsTarget: built.needsTarget, reason: built.reason, total: built.total };
    const planHash = commandDigest(built.proof);
    const expiresAt = waitIso(10 * 60_000);
    const plan = await tx.harnessDispatchPlan.create({ data: {
      ownerId: actor.id, operationId: built.proof.operationId, conversationId: proposal.conversationId,
      sourceMessageId: proposal.messageId, workspaceId, planHash, createdAt, expiresAt,
      inputJson: JSON.stringify(built.proof), targetJson: JSON.stringify(built.preview.target),
    } });
    return {
      status: 'pending_authorization' as const, planId: plan.id, operationId: plan.operationId,
      conversationId: plan.conversationId, target: built.preview.target, instruction: built.preview.brief.instruction.slice(0, 500),
      expiresAt, note: '派发方案等待用户确认',
    };
  }, { initializeLocalWorkspace: true });
}

async function existingPlanWorkspace() {
  const workspace = await prisma.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  if (!workspace) throw new DomainError('WORKSPACE_CHANGED', '工作区身份缺失或已变化，请核对绑定', 409);
  return workspace.workspaceId;
}

async function scopedDispatchPlan(tx: PlanDb, actor: Actor, planId: string, conversationId: string, scope?: WorkDispatchPlanScope) {
  const plan = await tx.harnessDispatchPlan.findFirst({ where: { id: planId, ownerId: actor.id, conversationId } });
  const workspace = await tx.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  if (scope) assertWorkWorkspace(scope.workspaceId, workspace?.workspaceId);
  const conversation = plan && await tx.conversation.findFirst({ where: { id: conversationId, identityId: 'work' } });
  if (!plan || plan.workspaceId !== workspace?.workspaceId || !conversation) {
    throw new DomainError('DISPATCH_PLAN_NOT_FOUND', '当前会话和工作区内没有这份派发方案', 404);
  }
  return plan;
}

function frozenDispatchProof(plan: HarnessDispatchPlan) {
  let proof: {
    version?: number; runId?: unknown; proposal?: unknown;
    ownerId?: string; workspaceId?: string; operationId?: string; proposal2?: unknown;
  } | null = null;
  try { proof = JSON.parse(plan.inputJson); } catch { /* Checked below. */ }
  if (proof?.version !== 2 || typeof proof.runId !== 'string' || commandDigest(proof) !== plan.planHash
    || proof.ownerId !== plan.ownerId || proof.workspaceId !== plan.workspaceId || proof.operationId !== plan.operationId) {
    throw new DomainError('DISPATCH_PLAN_INVALID', '派发方案无法核对，请重新提议', 409);
  }
  // prove the frozen proposal is parseable before the preview is rebuilt
  planProposal.parse(proof.proposal);
  return { proposal: planProposal.parse(proof.proposal), runId: proof.runId };
}

async function rebuildDispatchPlan(tx: PlanDb, actor: Actor, plan: HarnessDispatchPlan) {
  const { proposal, runId } = frozenDispatchProof(plan);
  const rebuilt = await buildDispatchPlan(tx, actor, proposal, runId, plan.workspaceId, plan.createdAt);
  if (rebuilt.kind !== 'resolved' || commandDigest(rebuilt.proof) !== plan.planHash
    || rebuilt.proof.operationId !== plan.operationId || proposal.conversationId !== plan.conversationId
    || proposal.messageId !== plan.sourceMessageId) {
    throw new DomainError('DISPATCH_PLAN_CHANGED', '方案的来源、附件、目标或原会话已变化，请重新提议', 409);
  }
  return rebuilt;
}

async function planWorkRequest(tx: PlanDb, plan: HarnessDispatchPlan, hub: boolean) {
  if (!plan.usedAt) return null;
  if (hub) frozenDispatchProof(plan);
  const dispatch = await tx.harnessDispatch.findFirst({
    where: {
      authorizationId: plan.id, ownerId: plan.ownerId, workspaceId: plan.workspaceId, operationId: plan.operationId,
      conversationId: plan.conversationId, sourceMessageId: plan.sourceMessageId, authorizedAt: { not: null },
      request: { ownerId: plan.ownerId, requestId: plan.operationId, sourceConversationId: plan.conversationId, sourceMessageId: plan.sourceMessageId },
    },
    select: { workRequestId: true, requestHash: true, authorizedAt: true, request: { select: { requestHash: true } } },
  });
  if (!dispatch) return null;
  // Earlier valid authorizations predate the request hash binding, but still carry their original plan id.
  const proof = JSON.parse(plan.inputJson) as { version?: number };
  if (proof.version === 2 && (dispatch.requestHash !== plan.planHash || dispatch.request.requestHash !== plan.planHash
    || dispatch.authorizedAt !== plan.usedAt)) return null;
  return dispatch.workRequestId;
}

export async function readWorkDispatchPlan(actor: Actor, planId: string, conversationId: unknown, scope?: WorkDispatchPlanScope) {
  const read = async () => {
    await assertPlanScope(actor, scope);
    return prisma.$transaction(async tx => {
      const plan = await scopedDispatchPlan(tx, actor, planId, id.parse(conversationId), scope);
      const workRequestId = await planWorkRequest(tx, plan, Boolean(scope));
      const status = plan.usedAt ? (workRequestId ? 'used' : 'unverified') : plan.expiresAt <= now() ? 'expired' : 'pending';
      const preview = status === 'pending' ? (await rebuildDispatchPlan(tx, actor, plan)).preview : null;
      return {
        planId: plan.id, operationId: plan.operationId, workspaceId: plan.workspaceId, conversationId: plan.conversationId,
        status, planHash: plan.planHash, expiresAt: plan.expiresAt, workRequestId, preview,
      };
    });
  };
  return scope ? read() : withWorkspaceBindingLock(read);
}

async function assertDesktopOwnerConfirmation(tx: PlanDb, scope: WorkDispatchPlanScope, plan: HarnessDispatchPlan) {
  const proof = scope.desktopOwner;
  if (!proof) throw new DomainError('HUB_OWNER_TRUST_REQUIRED', '请先在 Hub 原会话批准这台桌面的派发确认权限', 403);
  const trust = await activeDesktopDispatchTrust(tx, {
    workspaceId: plan.workspaceId, deviceId: proof.deviceId, ownerId: plan.ownerId, publicKey: proof.publicKey,
  });
  if (!trust) throw new DomainError('HUB_OWNER_TRUST_REQUIRED', '请先在 Hub 原会话批准这台桌面的派发确认权限', 403);
  const facts = {
    planId: plan.id, planHash: plan.planHash, conversationId: plan.conversationId,
    workspaceId: plan.workspaceId, ownerId: plan.ownerId, signedAt: proof.signedAt,
  };
  if (!desktopOwnerProofFresh(proof.signedAt)) {
    throw new DomainError('DESKTOP_OWNER_PROOF_EXPIRED', '桌面确认已过期，请重新确认派发方案', 409);
  }
  if (!verifyDesktopOwnerProof(proof.publicKey, facts, proof.signature)) {
    throw new DomainError('DESKTOP_OWNER_PROOF_INVALID', '桌面确认与派发方案不一致，请重新确认', 409);
  }
  return trust;
}

export async function authorizeWorkDispatchPlan(actor: Actor, planId: string, raw: unknown, scope?: WorkDispatchPlanScope) {
  const confirmation = parseWorkDispatchPlanConfirmation(raw);
  const confirmed = await writeDispatchPlan(actor, scope, async tx => {
    const plan = await scopedDispatchPlan(tx, actor, planId, confirmation.conversationId, scope);
    if (confirmation.planHash !== plan.planHash) {
      throw new DomainError('DISPATCH_PLAN_CHANGED', '当前确认与显示的方案不一致', 409);
    }
    if (plan.usedAt) {
      const existing = await planWorkRequest(tx, plan, Boolean(scope));
      if (existing) return { workRequestId: existing, operationId: plan.operationId };
      throw new DomainError('DISPATCH_PLAN_UNVERIFIED', '历史确认与派发记录无法核对', 409);
    }
    if (plan.expiresAt <= now()) throw new DomainError('DISPATCH_PLAN_EXPIRED', '这份派发方案已过期，请重新提议', 409);
    const { source, sourceRef, target, proof, preview } = await rebuildDispatchPlan(tx, actor, plan);
    const existing = await tx.workRequest.findUnique({
      where: { ownerId_requestId: { ownerId: actor.id, requestId: plan.operationId } },
      select: { id: true, requestHash: true },
    });
    if (existing) {
      throw new DomainError(existing.requestHash === plan.planHash ? 'DISPATCH_PLAN_CONFLICT' : 'REQUEST_CONFLICT',
        '这个用户轮已关联另一份工作请求', 409);
    }
    const desktopTrust = scope?.source === 'replica' ? await assertDesktopOwnerConfirmation(tx, scope, plan) : null;
    const authorizedAt = now();
    const claimed = await tx.harnessDispatchPlan.updateMany({
      where: { id: plan.id, usedAt: null, planHash: confirmation.planHash, expiresAt: { gt: authorizedAt } },
      data: { usedAt: authorizedAt },
    });
    if (!claimed.count) throw new DomainError('DISPATCH_PLAN_EXPIRED', '这份派发方案已过期，请重新提议', 409);

    const { id: requestId } = await persistFrozenWorkRequest(tx, actor, {
      requestId: plan.operationId, source: sourceRef, tracking: 'direct',
      target: { nodeId: target.nodeId, locationId: target.locationId, harness: target.harness },
      brief: {
        instruction: preview.brief.instruction, scope: preview.brief.scope, acceptance: preview.brief.acceptance,
        materialIds: proof.proposal.materialIds, taskIds: proof.proposal.taskIds,
      },
    }, plan.planHash, source, target, preview.brief, null, {
      operationId: plan.operationId, workspaceId: plan.workspaceId,
      sessionId: preview.continuation?.sessionId, pinnedSession: Boolean(preview.continuation),
      authorizationId: plan.id, authorizationHash: plan.planHash, authorizedAt, deferExecution: Boolean(scope),
      authorizationFacts: {
        planHash: plan.planHash, sourceBinding: preview.source.binding, continuation: preview.continuation,
        ...(scope?.desktopOwner && desktopTrust ? { desktopOwner: {
          deviceId: scope.desktopOwner.deviceId, signedAt: scope.desktopOwner.signedAt,
          publicKeyHash: desktopOwnerKeyHash(scope.desktopOwner.publicKey),
          trustId: desktopTrust.id, trustRevision: desktopTrust.revision,
        } } : {}),
      },
    });
    return { workRequestId: requestId, operationId: plan.operationId };
  });
  return { planId, ...confirmed, ...(await readWorkReceipt(actor, confirmed.workRequestId)),
    ...(scope ? { execution: 'awaiting_hub_lease' as const } : {}) };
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
  const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: request.id }, orderBy: { createdAt: 'desc' } });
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
