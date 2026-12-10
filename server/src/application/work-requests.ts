import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { HarnessCommand, HarnessSession, Prisma, WorkAttempt, WorkRequest } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { assertOwner, type Actor } from './security.js';
import { isOnline } from './orchestration/nodes.js';
import { harnessProjection, supportsHarness } from './harness-sessions.js';
import { takeKnowledgeSnapshot } from './knowledge.js';
import { canonical, runSerializedCommand } from './commands.js';
import { harnessKind, type HarnessKind } from '../node-agent/harness-protocol.js';

/**
 * Work requests are the immutable server-side record of a dispatch: the source it came
 * from, the frozen brief it will run, and the target it was sent to. Attempts attach that
 * record to an existing HarnessSession/Command. Execution status is always projected from
 * the Harness rows; nothing here writes a second editable status.
 */

export type ReceiptStatus = 'received' | 'waiting_device' | 'accepted' | 'running' | 'completed' | 'failed' | 'interrupted' | 'expired' | 'unknown';
export type WorkReceipt = {
  status: ReceiptStatus;
  label: string;
  detail: string;
  source: 'request' | 'harness_command' | 'harness_session';
  updatedAt: string;
  attemptId?: string;
  sessionId?: string;
  commandId?: string;
  epoch?: number;
  commandStatus?: string;
  turnId?: string;
  turnStatus?: string;
  approvals?: number;
  queued?: number;
  error?: string;
};

const id = z.string().trim().min(1).max(200);
const now = () => new Date().toISOString();
const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

const briefInput = z.object({
  instruction: z.string().trim().min(1).max(100_000),
  scope: z.string().max(10_000).default(''),
  acceptance: z.string().max(10_000).default(''),
  materialIds: z.array(id).max(100).optional(),
  memoryIds: z.array(id).max(100).optional(),
  taskIds: z.array(id).max(100).optional(),
}).strict();
export type WorkBriefInput = z.infer<typeof briefInput>;

const sourceInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('task'), taskId: id }).strict(),
  z.object({ kind: z.literal('conversation'), conversationId: id, messageId: id }).strict(),
]);
export type WorkSourceInput = z.infer<typeof sourceInput>;

const targetInput = z.object({ nodeId: id, locationId: id, harness: harnessKind }).strict();
export type WorkTargetInput = z.infer<typeof targetInput>;

const createInput = z.object({
  requestId: id,
  source: sourceInput,
  brief: briefInput,
  target: targetInput,
  tracking: z.literal('direct').optional(),
  previousRequestId: id.optional(),
  briefHash: z.string().length(64).optional(),
}).strict();

const activityCreateInput = createInput.extend({
  tracking: z.literal('activity').optional(),
  previousRequestId: z.never().optional(),
});
type WorkTracking = 'direct' | 'activity';

const attemptInput = z.object({ sessionId: id, commandId: id.optional() }).strict();

const queryInput = z.object({
  sourceTaskId: id.optional(), sourceConversationId: id.optional(),
  tracking: z.literal('direct').optional(), cursor: id.optional(), limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict();

const forbiddenSecrets = new Set(['token', 'accesstoken', 'refreshtoken', 'apikey', 'secret', 'password', 'credential', 'authorization', 'privatekey', 'connectiontoken', 'nodetoken', 'sessioncookie', 'cookie']);
const forbiddenElevation = new Set(['permission', 'permissions', 'advancedpermissions', 'sandbox', 'approvalpolicy', 'fullaccess', 'autoapprove', 'bypasspermissions']);
const normalizedKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Reject secrets and permission-elevation keys before schema parsing so the failure is explicit. */
export function assertWorkRequestSafe(value: unknown, path: string[] = []): void {
  if (Array.isArray(value)) { value.forEach((item, index) => assertWorkRequestSafe(item, [...path, String(index)])); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizedKey(key);
    if (forbiddenSecrets.has(normalized)) throw new DomainError('SECRET_FIELD', `工作请求不能携带秘密字段：${[...path, key].join('.')}`, 400);
    if (forbiddenElevation.has(normalized)) throw new DomainError('PERMISSION_ESCALATION', `工作请求不能自行提升权限：${[...path, key].join('.')}`, 400);
    assertWorkRequestSafe(item, [...path, key]);
  }
}

/** The client-side brief hash contract: sha256 over the normalized submitted brief only. */
export function workBriefDigest(raw: unknown): string {
  return digest(briefInput.parse(raw));
}

type Db = Prisma.TransactionClient;
type ResolvedSource = {
  kind: 'task' | 'conversation';
  topicId: string | null;
  revision: number | null;
  sourceTaskId: string | null;
  sourceConversationId: string | null;
  sourceMessageId: string | null;
  snapshot: Record<string, unknown>;
  dto: Record<string, unknown>;
};
type ResolvedTarget = {
  nodeId: string;
  locationId: string;
  harness: HarnessKind;
  snapshot: Record<string, unknown>;
};
type FrozenBrief = {
  version: 1; instruction: string; scope: string; acceptance: string;
  attachments: Array<{ type: string; id: string; revision: number; hash: string; title: string; content: string }>;
  truncated: boolean; capturedAt: string;
};

async function resolveSource(tx: Db, input: WorkSourceInput): Promise<ResolvedSource> {
  const capturedAt = now();
  if (input.kind === 'task') {
    const task = await tx.task.findUnique({ where: { id: input.taskId }, include: { topic: true } });
    if (!task) throw new DomainError('SOURCE_NOT_FOUND', '来源任务不存在', 404);
    if (task.deletedAt) throw new DomainError('SOURCE_UNAVAILABLE', '来源任务已删除', 409);
    if (task.topic?.archivedAt) throw new DomainError('SOURCE_ARCHIVED', '来源清单已归档', 409);
    const content = { title: task.title, description: task.description, status: task.status, dueDate: task.dueDate, resultSummary: task.resultSummary };
    return {
      kind: 'task', topicId: task.topicId, revision: task.revision,
      sourceTaskId: task.id, sourceConversationId: null, sourceMessageId: null,
      snapshot: { version: 1, kind: 'task', taskId: task.id, topicId: task.topicId, revision: task.revision, ...content, capturedAt },
      dto: { kind: 'task', taskId: task.id, topicId: task.topicId, revision: task.revision, title: task.title, status: task.status,
        dueDate: task.dueDate, contentHash: digest(content), capturedAt },
    };
  }
  const conversation = await tx.conversation.findUnique({ where: { id: input.conversationId } });
  if (!conversation) throw new DomainError('SOURCE_NOT_FOUND', '来源会话不存在', 404);
  const message = await tx.message.findUnique({ where: { id: input.messageId } });
  if (!message || message.conversationId !== conversation.id) throw new DomainError('SOURCE_NOT_FOUND', '来源消息不存在', 404);
  // Reuse the saved assistant page context so explicit attachments are checked against the
  // same topic the user was looking at, rather than guessing from message text.
  const run = await tx.agentRun.findFirst({
    where: { sourceUserMessageId: message.id, conversationId: conversation.id },
    orderBy: { createdAt: 'desc' }, select: { contextJson: true },
  });
  let topicId: string | null = null;
  try {
    const context = run ? JSON.parse(run.contextJson) as { scope?: { kind?: string; topicId?: string } } : null;
    if (context?.scope?.kind === 'topic' && typeof context.scope.topicId === 'string') topicId = context.scope.topicId;
  } catch { /* an old or malformed snapshot leaves the source topic unresolved */ }
  const content = { role: message.role, content: message.content, createdAt: message.createdAt };
  return {
    kind: 'conversation', topicId, revision: null,
    sourceTaskId: null, sourceConversationId: conversation.id, sourceMessageId: message.id,
    snapshot: { version: 1, kind: 'conversation', conversationId: conversation.id, messageId: message.id, topicId, ...content, capturedAt },
    dto: { kind: 'conversation', conversationId: conversation.id, messageId: message.id, role: message.role,
      contentHash: digest(content), capturedAt },
  };
}

async function resolveTarget(tx: Db, input: WorkTargetInput): Promise<ResolvedTarget> {
  const capturedAt = now();
  const node = await tx.agentNode.findFirst({ where: { id: input.nodeId, status: 'active', deletedAt: null } });
  if (!node) throw new DomainError('NODE_UNAVAILABLE', '这台电脑已断开或尚未配对', 409);
  if (!isOnline(node)) throw new DomainError('NODE_OFFLINE', '这台电脑当前离线', 409);
  if (!supportsHarness(node, input.harness)) throw new DomainError('HARNESS_UNSUPPORTED', '这台电脑尚未启用所选 Harness', 409);

  const location = await tx.projectLocation.findFirst({ where: { id: input.locationId, nodeId: node.id }, include: { project: true } });
  if (location) {
    if (location.status !== 'verified') throw new DomainError('LOCATION_UNVERIFIED', '这个项目位置还没有通过电脑验证', 409);
    if (location.project.archivedAt) throw new DomainError('PROJECT_ARCHIVED', '项目已归档', 409);
    return {
      nodeId: node.id, locationId: location.id, harness: input.harness,
      snapshot: { version: 1, kind: 'project', nodeId: node.id, nodeName: node.name, nodeVersion: node.version,
        pairingRevision: node.pairingRevision, locationId: location.id, path: location.path,
        projectId: location.projectId, projectName: location.project.name, harness: input.harness, capturedAt },
    };
  }
  // A selected harness directory is an explicitly inspected, authorized folder. Project
  // locations must additionally be verified above.
  const directory = await tx.harnessDirectory.findFirst({ where: { id: input.locationId, nodeId: node.id } });
  if (!directory) throw new DomainError('HARNESS_LOCATION', '请选择这台电脑上已经验证的项目位置', 409);
  return {
    nodeId: node.id, locationId: directory.id, harness: input.harness,
    snapshot: { version: 1, kind: 'directory', nodeId: node.id, nodeName: node.name, nodeVersion: node.version,
      pairingRevision: node.pairingRevision, locationId: directory.id, path: directory.path,
      projectName: directory.name, harness: input.harness, capturedAt },
  };
}

async function ownedRequest(db: Db | typeof prisma, actor: Actor, requestId: string) {
  const row = await db.workRequest.findFirst({ where: { id: requestId, ownerId: actor.id } });
  if (!row) throw new DomainError('WORK_REQUEST_NOT_FOUND', '工作请求不存在', 404);
  return row;
}

function frozenBriefDto(brief: FrozenBrief) {
  return {
    instruction: brief.instruction, scope: brief.scope, acceptance: brief.acceptance,
    attachments: brief.attachments.map(({ type, id: sourceId, revision, hash, title }) => ({ type, id: sourceId, revision, hash, title })),
    truncated: brief.truncated, capturedAt: brief.capturedAt,
  };
}

export const receiptLabels: Record<ReceiptStatus, string> = {
  received: '服务器已收件', waiting_device: '等待电脑', accepted: 'Harness 已受理', running: '执行中',
  completed: '执行完成（未验收）', failed: '执行失败', interrupted: '已中断', expired: '已过期', unknown: '结果未知',
};
export const receiptDetails: Record<ReceiptStatus, string> = {
  received: '服务器已保存冻结交代，尚未关联执行', waiting_device: '命令在服务器排队或已送达电脑，等待 Harness 接收',
  accepted: 'Harness 已接收命令，尚未确认开始执行', running: 'Harness 正在执行',
  completed: 'Harness 已返回结果；这不等于人工验收或任务完成', failed: 'Harness 明确执行失败',
  interrupted: '执行被中断，未得到完整结果', expired: '命令在送达前已过期，未建立执行',
  unknown: '结果未知；需按原命令与原生会话历史核实，不自动重发',
};

type ReceiptCommand = Pick<HarnessCommand, 'commandId' | 'status' | 'error' | 'createdAt' | 'expiresAt'> & { dispatchedAt?: string | null };
type ReceiptSession = Pick<HarnessSession, 'id' | 'epoch' | 'status' | 'error' | 'updatedAt' | 'threadId'>;
export type ReceiptProjection = { epoch: number; turn: { id: string; status: string; error?: string } | null; approvals: number; queued: number } | null;

/**
 * Pure projection used by tests and by the DTO builder. A turn from another epoch is a late
 * snapshot of an older binding and must not overwrite the current attempt.
 */
export function receiptFromHarness(command: ReceiptCommand | null, session: ReceiptSession | null, projection: ReceiptProjection): WorkReceipt {
  if (!command && !session) {
    return { status: 'unknown', label: receiptLabels.unknown, detail: receiptDetails.unknown, source: 'request', updatedAt: now() };
  }
  const base = { source: 'harness_command' as const, updatedAt: session?.updatedAt ?? command?.createdAt ?? now(),
    ...(session ? { sessionId: session.id, epoch: session.epoch } : {}),
    ...(command ? { commandId: command.commandId, commandStatus: command.status } : {}),
    ...(session?.error ? { error: session.error } : {}),
  };
  const currentProjection = projection && projection.epoch === session?.epoch ? projection : null;
  if (!command) {
    if (session!.status === 'creating') return { ...base, source: 'harness_session', status: 'waiting_device', label: receiptLabels.waiting_device, detail: '会话正在创建，等待电脑接收' };
    if (session!.status === 'unavailable') return { ...base, source: 'harness_session', status: 'unknown', label: receiptLabels.unknown, detail: receiptDetails.unknown };
    if (session!.status === 'failed') return { ...base, source: 'harness_session', status: 'failed', label: receiptLabels.failed, detail: session!.error ?? receiptDetails.failed };
    return { ...base, source: 'harness_session', status: 'received', label: receiptLabels.received, detail: '会话已建立，尚未关联命令' };
  }
  const withTurn = (status: ReceiptStatus, detail = receiptDetails[status]): WorkReceipt => ({
    ...base, status, label: receiptLabels[status], detail,
    ...(currentProjection?.turn ? { turnId: currentProjection.turn.id, turnStatus: currentProjection.turn.status } : {}),
    ...(currentProjection ? { approvals: currentProjection.approvals, queued: currentProjection.queued } : {}),
    ...(currentProjection?.turn?.error ?? command.error ? { error: currentProjection?.turn?.error ?? command.error ?? undefined } : {}),
  });
  if (command.status === 'expired') return withTurn('expired');
  // A queued command that missed its delivery window never reached the device. A dispatched
  // command may have arrived even though no acceptance receipt came back, so it stays unknown
  // instead of being silently retried or guessed as terminal.
  const missed = Date.parse(command.expiresAt) <= Date.now();
  if (missed && command.status === 'queued') return withTurn('expired');
  if (missed && command.status === 'dispatched') return withTurn('unknown');
  if (command.status === 'rejected' || command.status === 'failed') return withTurn('failed', command.error ?? receiptDetails.failed);
  if (command.status === 'unknown') return withTurn('unknown');
  if (session?.status === 'failed' && command.status !== 'accepted') return withTurn('failed', session.error ?? receiptDetails.failed);
  if (command.status === 'accepted' && projection && projection.epoch === session?.epoch) {
    const turn = projection.turn;
    if (turn?.status === 'inProgress') return withTurn('running');
    if (turn?.status === 'completed') return withTurn('completed');
    if (turn?.status === 'failed') return withTurn('failed', turn.error ?? receiptDetails.failed);
    if (turn?.status === 'interrupted') return withTurn('interrupted');
    if (turn?.status === 'unknown') return withTurn('unknown');
  }
  if (session?.status === 'unavailable') return withTurn('unknown');
  if (command.status === 'accepted') return withTurn('accepted');
  return withTurn('waiting_device');
}

function requestLevelReceipt(row: WorkRequest): WorkReceipt {
  return { status: 'received', label: receiptLabels.received, detail: receiptDetails.received, source: 'request', updatedAt: row.createdAt };
}

async function attemptDto(attempt: WorkAttempt): Promise<Record<string, unknown>> {
  const session = attempt.sessionId
    ? await prisma.harnessSession.findUnique({ where: { id: attempt.sessionId }, select: { id: true, epoch: true, status: true, error: true, updatedAt: true, threadId: true } })
    : null;
  const command = attempt.sessionId && attempt.commandId
    ? await prisma.harnessCommand.findUnique({
      where: { sessionId_commandId: { sessionId: attempt.sessionId, commandId: attempt.commandId } },
      select: { commandId: true, status: true, error: true, createdAt: true, expiresAt: true, dispatchedAt: true },
    })
    : null;
  const projection = session ? harnessProjection(session.id, session.epoch) : null;
  const receipt = receiptFromHarness(command, session, projection);
  return {
    id: attempt.id, sequence: attempt.sequence, sessionId: attempt.sessionId, commandId: attempt.commandId,
    nativeThreadId: attempt.nativeThreadId, nativeTurnId: attempt.nativeTurnId, createdAt: attempt.createdAt,
    receipt: { ...receipt, attemptId: attempt.id },
  };
}

export async function persistWorkRequest(actor: Actor, raw: unknown, tracking: WorkTracking) {
  assertOwner(actor);
  assertWorkRequestSafe(raw);
  const input = (tracking === 'activity' ? activityCreateInput : createInput).parse(raw);
  if (input.briefHash && input.briefHash !== workBriefDigest(input.brief)) {
    throw new DomainError('BRIEF_HASH_MISMATCH', '交代摘要与提交内容不一致，请重新核对', 409);
  }
  const requestHash = digest({ requestId: input.requestId, source: input.source, brief: input.brief, target: input.target,
    tracking, previousRequestId: input.previousRequestId ?? null });
  return runSerializedCommand(async (tx) => {
    const prior = await tx.workRequest.findUnique({ where: { ownerId_requestId: { ownerId: actor.id, requestId: input.requestId } } });
    if (prior) {
      if (prior.requestHash !== requestHash) throw new DomainError('REQUEST_CONFLICT', '相同请求 ID 不能对应不同内容', 409);
      return { id: prior.id, replayed: true };
    }
    const previous = input.previousRequestId
      ? await tx.workRequest.findFirst({ where: { id: input.previousRequestId, ownerId: actor.id } })
      : null;
    if (input.previousRequestId && !previous) throw new DomainError('PREVIOUS_REQUEST_NOT_FOUND', '找不到要返工的原工作请求', 404);
    const source = await resolveSource(tx, input.source);
    if (previous && (
      previous.sourceKind !== source.kind || previous.sourceTaskId !== source.sourceTaskId
      || previous.sourceConversationId !== source.sourceConversationId || previous.sourceMessageId !== source.sourceMessageId
    )) {
      throw new DomainError('WORK_SOURCE_MISMATCH', '前序请求与本次交代的来源不一致', 409);
    }
    if (previous?.tracking === 'activity') {
      throw new DomainError('ACTIVITY_ATTEMPT_REQUIRES_DISPATCH', '活动的返工需要通过执行入口创建', 409);
    }
    if (tracking === 'activity' && source.kind === 'conversation' && source.snapshot.role !== 'user') {
      throw new DomainError('SOURCE_NOT_FOUND', '找不到已发送的用户消息', 404);
    }
    const target = await resolveTarget(tx, input.target);
    const knowledge = await takeKnowledgeSnapshot(actor, {
      topicId: source.topicId,
      materialIds: input.brief.materialIds ?? [], memoryIds: input.brief.memoryIds ?? [], taskIds: input.brief.taskIds ?? [],
    }, tx);
    const frozen: FrozenBrief = {
      version: 1, instruction: input.brief.instruction, scope: input.brief.scope, acceptance: input.brief.acceptance,
      attachments: knowledge.sources.map((item) => ({ type: item.type, id: item.id, revision: item.revision, hash: item.hash ?? digest(item.content), title: item.title, content: item.content })),
      truncated: knowledge.truncated, capturedAt: now(),
    };
    const row = await tx.workRequest.create({
      data: {
        ownerId: actor.id, requestId: input.requestId, requestHash,
        sourceKind: source.kind, sourceTaskId: source.sourceTaskId, sourceConversationId: source.sourceConversationId,
        sourceMessageId: source.sourceMessageId, sourceRevision: source.revision,
        sourceSnapshotJson: JSON.stringify(source.snapshot), briefJson: JSON.stringify(frozen), briefHash: digest(frozen),
        targetNodeId: target.nodeId, targetLocationId: target.locationId, targetHarness: target.harness,
        targetJson: JSON.stringify(target.snapshot), tracking,
        groupId: previous?.groupId ?? randomUUID(), previousRequestId: previous?.id ?? null, createdAt: now(),
      },
    });
    return { id: row.id, replayed: false };
  });
}

export async function createWorkRequest(actor: Actor, raw: unknown) {
  const result = await persistWorkRequest(actor, raw, 'direct');
  return { ...(await readWorkRequest(actor, result.id)), replayed: result.replayed };
}

export function frozenWorkRequestDto(row: WorkRequest) {
  const brief = JSON.parse(row.briefJson) as FrozenBrief;
  const sourceSnapshot = JSON.parse(row.sourceSnapshotJson) as Record<string, unknown>;
  const target = JSON.parse(row.targetJson) as Record<string, unknown>;
  const sourceDto = sourceSnapshot.kind === 'task'
    ? { kind: 'task', taskId: sourceSnapshot.taskId, topicId: sourceSnapshot.topicId, revision: sourceSnapshot.revision,
      title: sourceSnapshot.title, status: sourceSnapshot.status, dueDate: sourceSnapshot.dueDate,
      contentHash: digest({ title: sourceSnapshot.title, description: sourceSnapshot.description, status: sourceSnapshot.status,
        dueDate: sourceSnapshot.dueDate, resultSummary: sourceSnapshot.resultSummary }), capturedAt: sourceSnapshot.capturedAt }
    : { kind: 'conversation', conversationId: sourceSnapshot.conversationId, messageId: sourceSnapshot.messageId,
      role: sourceSnapshot.role, contentHash: digest({ role: sourceSnapshot.role, content: sourceSnapshot.content, createdAt: sourceSnapshot.createdAt }),
      capturedAt: sourceSnapshot.capturedAt };
  return {
    id: row.id, requestId: row.requestId, ownerId: row.ownerId, tracking: row.tracking,
    requestHash: row.requestHash, briefHash: row.briefHash,
    sourceKind: row.sourceKind, sourceTaskId: row.sourceTaskId, sourceConversationId: row.sourceConversationId,
    sourceMessageId: row.sourceMessageId, sourceRevision: row.sourceRevision,
    source: sourceDto,
    brief: frozenBriefDto(brief), target,
    groupId: row.groupId, previousRequestId: row.previousRequestId, createdAt: row.createdAt,
  };
}

export async function readWorkRequest(actor: Actor, requestId: string) {
  assertOwner(actor);
  const row = await ownedRequest(prisma, actor, requestId);
  const attempts = await prisma.workAttempt.findMany({ where: { requestId: row.id }, orderBy: [{ sequence: 'asc' }, { id: 'asc' }] });
  const attemptRows = await Promise.all(attempts.map(attemptDto));
  const receipt = attemptRows.length ? attemptRows.at(-1)!.receipt as WorkReceipt : requestLevelReceipt(row);
  return { ...frozenWorkRequestDto(row), review: null, attempts: attemptRows, receipt };
}

export async function listWorkRequests(actor: Actor, raw: unknown = {}) {
  assertOwner(actor);
  const query = queryInput.parse(raw);
  const rows = await prisma.workRequest.findMany({
    where: {
      ownerId: actor.id,
      ...(query.sourceTaskId ? { sourceTaskId: query.sourceTaskId } : {}),
      ...(query.sourceConversationId ? { sourceConversationId: query.sourceConversationId } : {}),
      ...(query.tracking ? { tracking: query.tracking } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}), take: query.limit + 1,
  });
  const hasMore = rows.length > query.limit;
  if (hasMore) rows.pop();
  const items = rows.map((row) => ({
    id: row.id, requestId: row.requestId, tracking: row.tracking, sourceKind: row.sourceKind,
    sourceTaskId: row.sourceTaskId, sourceConversationId: row.sourceConversationId,
    targetNodeId: row.targetNodeId, targetLocationId: row.targetLocationId, targetHarness: row.targetHarness,
    groupId: row.groupId, previousRequestId: row.previousRequestId, createdAt: row.createdAt,
  }));
  return { items, nextCursor: hasMore ? rows.at(-1)!.id : null };
}

export async function readWorkReceipt(actor: Actor, requestId: string) {
  const dto = await readWorkRequest(actor, requestId);
  return { id: dto.id, requestId: dto.requestId, tracking: dto.tracking, groupId: dto.groupId,
    receipt: dto.receipt, attempts: dto.attempts };
}

export async function attachWorkAttempt(actor: Actor, requestId: string, raw: unknown) {
  assertOwner(actor);
  const input = attemptInput.parse(raw);
  const result = await runSerializedCommand(async (tx) => {
    const request = await ownedRequest(tx, actor, requestId);
    const session = await tx.harnessSession.findUnique({ where: { id: input.sessionId } });
    if (!session) throw new DomainError('HARNESS_NOT_FOUND', 'Harness 会话不存在', 404);
    if (session.nodeId !== request.targetNodeId || session.locationId !== request.targetLocationId) {
      throw new DomainError('HARNESS_TARGET_MISMATCH', 'Harness 会话不属于这次工作的目标电脑和项目位置', 409);
    }
    if (input.commandId) {
      const command = await tx.harnessCommand.findUnique({ where: { sessionId_commandId: { sessionId: session.id, commandId: input.commandId } } });
      if (!command) throw new DomainError('HARNESS_COMMAND_NOT_FOUND', '未找到这次 Harness 命令', 404);
    }
    const existing = await tx.workAttempt.findFirst({
      where: { requestId: request.id, sessionId: session.id, commandId: input.commandId ?? null },
    });
    if (existing) {
      const other = await tx.workAttempt.findFirst({ where: { sessionId: session.id, commandId: input.commandId ?? null, NOT: { id: existing.id } } });
      if (other) throw new DomainError('ATTEMPT_CONFLICT', '这个 Harness 命令已关联到另一次工作请求', 409);
      return { id: existing.id, replayed: true };
    }
    if (request.tracking === 'activity') {
      throw new DomainError('ACTIVITY_ATTEMPT_REQUIRES_DISPATCH', '活动的新尝试需要通过执行入口创建', 409);
    }
    if (input.commandId) {
      const other = await tx.workAttempt.findFirst({ where: { sessionId: session.id, commandId: input.commandId } });
      if (other) throw new DomainError('ATTEMPT_CONFLICT', '这个 Harness 命令已关联到另一次工作请求', 409);
    }
    const max = await tx.workAttempt.aggregate({ where: { requestId: request.id }, _max: { sequence: true } });
    const projection = harnessProjection(session.id, session.epoch);
    const attempt = await tx.workAttempt.create({ data: {
      requestId: request.id, sequence: (max._max.sequence ?? 0) + 1, sessionId: session.id,
      commandId: input.commandId ?? null, nativeThreadId: session.threadId,
      nativeTurnId: projection?.turn?.id ?? null, createdAt: now(),
    } });
    return { id: attempt.id, replayed: false };
  });
  return { ...(await readWorkRequest(actor, requestId)), attemptReplayed: result.replayed };
}
