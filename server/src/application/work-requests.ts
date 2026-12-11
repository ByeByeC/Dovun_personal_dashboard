import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { HarnessCommand, HarnessSession, Prisma, WorkAttempt, WorkRequest } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { assertOwner, type Actor } from './security.js';
import { isOnline } from './orchestration/nodes.js';
import { harnessCommandTurn, harnessProjection, recordCachedFinalResults, supportsHarness } from './harness-sessions.js';
import { takeKnowledgeSnapshot } from './knowledge.js';
import { canonical, runSerializedCommand } from './commands.js';
import { HARNESS_TEXT_LIMIT, harnessKind, type HarnessKind } from '../node-agent/harness-protocol.js';
import { dispatchCommandIds } from './work-dispatch-ids.js';
import { isSettledTurnStatus, pickAttemptEvidence, readAttemptEvidence, recordWorkAttemptEvidence, evidenceResultId, type AttemptEvidence } from './work-attempt-evidence.js';
import { finalResultId, readAttemptFinalResult } from './work-final-results.js';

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
  evidenceAt?: string;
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
  tracking: z.literal('direct').default('direct'),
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
  dto: Record<string, unknown> & { contentHash: string };
};
type ResolvedTarget = {
  nodeId: string;
  locationId: string;
  harness: HarnessKind;
  snapshot: Record<string, unknown> & { pairingRevision: number; path: string };
};
export type FrozenBrief = {
  version: 1; instruction: string; scope: string; acceptance: string;
  attachments: Array<{ type: string; id: string; revision: number; hash: string; title: string; content: string; selectionId?: string }>;
  truncated: boolean; capturedAt: string;
};

export async function resolveSource(tx: Db, input: WorkSourceInput, capturedAt = now(), turnTopic?: { topicId: string | null }): Promise<ResolvedSource> {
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
  if (message.role !== 'user') throw new DomainError('SOURCE_NOT_USER', '只有用户发出的消息才能作为派发来源', 409);
  // Reuse the saved assistant page context so explicit attachments are checked against the
  // same topic the user was looking at, rather than guessing from message text.
  const run = turnTopic ? null : await tx.agentRun.findFirst({
    where: { sourceUserMessageId: message.id, conversationId: conversation.id },
    orderBy: { createdAt: 'desc' }, select: { contextJson: true },
  });
  let topicId = turnTopic?.topicId ?? null;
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

export async function resolveTarget(tx: Db, input: WorkTargetInput, capturedAt = now()): Promise<ResolvedTarget> {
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
    attachments: brief.attachments.map(({ type, id: sourceId, revision, hash, title, selectionId }) => ({ type, id: sourceId, revision, hash, title, ...(selectionId ? { selectionId } : {}) })),
    truncated: brief.truncated, capturedAt: brief.capturedAt,
  };
}

const frozenBriefSchema = z.object({
  version: z.literal(1),
  instruction: z.string().trim().min(1),
  scope: z.string(),
  acceptance: z.string(),
  attachments: z.array(z.object({
    type: z.string(), id: z.string(), revision: z.number().int(), hash: z.string(), title: z.string(), content: z.string(), selectionId: z.string().optional(),
  })),
  truncated: z.boolean(),
  capturedAt: z.string(),
});

const targetSnapshotSchema = z.object({
  version: z.literal(1),
  kind: z.enum(['project', 'directory']),
  nodeId: id,
  locationId: id,
  path: z.string().min(1).max(4096),
  pairingRevision: z.number().int(),
  harness: harnessKind,
  projectId: id.optional(),
}).passthrough();

/** The exact text a direct dispatch sends for one frozen brief. The attach check uses this so a
 * command can only be linked to the brief that produced it. Explicit attachments are part of the
 * outgoing payload, not a second side channel. */
export function workDispatchText(brief: Pick<FrozenBrief, 'instruction' | 'scope' | 'acceptance'> & { attachments?: FrozenBrief['attachments'] }) {
  const parts = [brief.instruction];
  if (brief.scope.trim()) parts.push(`范围：${brief.scope.trim()}`);
  if (brief.acceptance.trim()) parts.push(`验收：${brief.acceptance.trim()}`);
  for (const attachment of brief.attachments ?? []) parts.push(`【附件：${attachment.title}】\n${attachment.content}`);
  return parts.join('\n\n');
}

/** Compare executor paths without resolving symlinks on the server; the node already verified
 * the real path, and the server only needs to reject a replaced or re-pointed location. */
function canonicalPath(value: string) {
  const unified = value.replaceAll('\\', '/');
  const absolute = unified.startsWith('/') || /^[A-Za-z]:\//.test(unified);
  const parts: string[] = [];
  for (const part of unified.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length && parts.at(-1) !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(part);
  }
  return (absolute && !/^[A-Za-z]:/.test(unified) ? '/' : '') + parts.join('/');
}
function samePath(a: string, b: string, platform: string) {
  const left = canonicalPath(a);
  const right = canonicalPath(b);
  return platform.toLowerCase() === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function assertFrozenBrief(row: WorkRequest) {
  const raw = (() => { try { return JSON.parse(row.briefJson) as unknown; } catch { return null; } })();
  const parsed = frozenBriefSchema.safeParse(raw);
  if (!parsed.success || digest(parsed.data) !== row.briefHash) {
    throw new DomainError('BRIEF_INVALID', '冻结交代不完整或已被修改，请重新发起', 409);
  }
  const text = workDispatchText(parsed.data);
  if (text.length > HARNESS_TEXT_LIMIT) throw new DomainError('BRIEF_TOO_LONG', '交代超过 Harness 单次发送上限，请拆分后再派发', 409);
  return { brief: parsed.data, text };
}

/** Re-check that the frozen attachments are still authorized at bind time. The frozen content
 * itself stays as history; a retired source only stops a new binding. */
async function assertAttachmentsAuthorized(tx: Db, brief: FrozenBrief) {
  for (const attachment of brief.attachments) {
    if (attachment.type === 'memory') {
      const memory = await tx.memory.findUnique({ where: { id: attachment.id } });
      if (!memory || memory.status !== 'active' || memory.health !== 'current') {
        throw new DomainError('ATTACHMENT_RETIRED', '交代中的附件已被撤回或需要重新核实', 409);
      }
    } else if (attachment.type === 'material') {
      const material = await tx.material.findUnique({ where: { id: attachment.id } });
      if (!material || material.archivedAt) throw new DomainError('ATTACHMENT_RETIRED', '交代中的附件已归档', 409);
    } else if (attachment.type === 'task') {
      const task = await tx.task.findUnique({ where: { id: attachment.id } });
      if (!task || task.deletedAt) throw new DomainError('ATTACHMENT_RETIRED', '交代引用的任务已删除', 409);
    }
  }
}

/**
 * Bind a Harness session/command to the frozen request. The server re-verifies the actual
 * executor, path, pairing revision and authorization instead of trusting the stored ids.
 * A replacement project location with the same project and path is the only accepted alias;
 * a changed path, re-pairing, retired node/location or another owner is rejected.
 */
async function assertTargetBinding(tx: Db, actor: Actor, request: WorkRequest, session: HarnessSession, command: { commandId: string; payload: string } | null) {
  if (request.ownerId !== actor.id) throw new DomainError('WORK_REQUEST_NOT_FOUND', '工作请求不存在', 404);
  const rawTarget = (() => { try { return JSON.parse(request.targetJson) as unknown; } catch { return null; } })();
  const target = targetSnapshotSchema.safeParse(rawTarget);
  if (!target.success) throw new DomainError('TARGET_INVALID', '冻结目标不完整，请重新发起', 409);
  const snapshot = target.data;
  if (request.targetNodeId !== snapshot.nodeId || session.nodeId !== snapshot.nodeId) {
    throw new DomainError('HARNESS_TARGET_MISMATCH', 'Harness 会话不属于这次工作的目标电脑和项目位置', 409);
  }
  if (session.harness !== request.targetHarness || snapshot.harness !== request.targetHarness) {
    throw new DomainError('HARNESS_KIND_MISMATCH', 'Harness 类型与已冻结目标不一致', 409);
  }
  const node = await tx.agentNode.findUnique({ where: { id: snapshot.nodeId } });
  if (!node || node.deletedAt || node.status !== 'active') throw new DomainError('TARGET_RETIRED', '目标电脑已停用或退役', 409);
  if (node.pairingRevision !== snapshot.pairingRevision) throw new DomainError('PAIRING_CHANGED', '这台电脑已重新配对，需重新确认目标', 409);

  if (snapshot.kind === 'project') {
    const current = await tx.projectLocation.findFirst({ where: { id: session.locationId, nodeId: session.nodeId }, include: { project: true } });
    const effective = current ?? (await tx.projectLocation.findMany({
      where: { nodeId: session.nodeId, ...(snapshot.projectId ? { projectId: snapshot.projectId } : {}) }, include: { project: true },
    })).find((location) => samePath(location.path, snapshot.path, node.platform));
    if (!effective) throw new DomainError('TARGET_RETIRED', '目标项目位置已被移除', 409);
    if (snapshot.projectId && effective.projectId !== snapshot.projectId) throw new DomainError('PROJECT_CHANGED', 'Harness 会话属于另一个项目', 409);
    if (effective.project.archivedAt) throw new DomainError('PROJECT_ARCHIVED', '项目已归档', 409);
    if (!samePath(effective.path, snapshot.path, node.platform)) throw new DomainError('LOCATION_CHANGED', '目标项目位置已换到另一个路径，需重新确认', 409);
    if (effective.status !== 'verified') throw new DomainError('LOCATION_UNVERIFIED', '目标项目位置尚未通过电脑验证', 409);
    if (session.cwd && !samePath(session.cwd, snapshot.path, node.platform)) throw new DomainError('HARNESS_CWD_MISMATCH', 'Harness 会话的工作目录与冻结目标不一致', 409);
    if (!session.cwd) throw new DomainError('HARNESS_CWD_MISMATCH', 'Harness 会话缺少可核对的工作目录', 409);
  } else {
    const directory = await tx.harnessDirectory.findFirst({ where: { id: session.locationId, nodeId: session.nodeId } });
    if (!directory) throw new DomainError('TARGET_RETIRED', '目标文件夹已被移除', 409);
    if (!samePath(directory.path, snapshot.path, node.platform)) throw new DomainError('LOCATION_CHANGED', '目标文件夹已换到另一个路径，需重新确认', 409);
    if (session.cwd && !samePath(session.cwd, snapshot.path, node.platform)) throw new DomainError('HARNESS_CWD_MISMATCH', 'Harness 会话的工作目录与冻结目标不一致', 409);
    if (!session.cwd) throw new DomainError('HARNESS_CWD_MISMATCH', 'Harness 会话缺少可核对的工作目录', 409);
  }

  // The source operator must still be the owner's saved user turn, not an assistant or tool message.
  if (request.sourceKind === 'conversation') {
    const conversation = request.sourceConversationId ? await tx.conversation.findUnique({ where: { id: request.sourceConversationId } }) : null;
    const message = conversation && request.sourceMessageId ? await tx.message.findUnique({ where: { id: request.sourceMessageId } }) : null;
    if (!conversation || !message || message.conversationId !== conversation.id || message.role !== 'user') {
      throw new DomainError('SOURCE_UNAVAILABLE', '来源会话或用户轮已不可用', 409);
    }
  }

  const { brief, text } = await assertFrozenBrief(request);
  await assertAttachmentsAuthorized(tx, brief);
  if (command) {
    const payload = (() => { try { return JSON.parse(command.payload) as Record<string, unknown>; } catch { return null; } })();
    if (!payload || payload.commandId !== command.commandId) throw new DomainError('COMMAND_INVALID', 'Harness 命令内容不完整', 409);
    if (payload.operation !== 'send' && payload.operation !== 'enqueue') {
      throw new DomainError('COMMAND_TYPE_MISMATCH', '只有发送交代的命令可以关联工作请求', 409);
    }
    if (payload.text !== text) throw new DomainError('COMMAND_MISMATCH', '这条命令不是由当前冻结交代生成的', 409);
  }
  return { snapshot, brief, text };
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

/**
 * Pure projection used by tests and by the DTO builder. The third argument is evidence that
 * belongs to this attempt's own stable command id. It never reads the session's current turn,
 * so another command or desktop message cannot supply this result. When the process restarted,
 * only terminal evidence is trusted; a non-terminal observation without a live projection is
 * reported as accepted instead of a guessed success or a stale "running".
 */
export function receiptFromHarness(
  command: ReceiptCommand | null, session: ReceiptSession | null, evidence: AttemptEvidence | null = null, live = false,
): WorkReceipt {
  if (!command && !session) {
    return { status: 'unknown', label: receiptLabels.unknown, detail: receiptDetails.unknown, source: 'request', updatedAt: now() };
  }
  const trusted = evidence && (isSettledTurnStatus(evidence.turnStatus) || (live && evidence.epoch === session?.epoch)) ? evidence : null;
  const base = {
    source: 'harness_command' as const, updatedAt: evidence?.observedAt ?? session?.updatedAt ?? command?.createdAt ?? now(),
    ...(session ? { sessionId: session.id, epoch: session.epoch } : {}),
    ...(command ? { commandId: command.commandId, commandStatus: command.status } : {}),
    ...(evidence ? { turnId: evidence.nativeTurnId, evidenceAt: evidence.observedAt } : {}),
    ...(session?.error ? { error: session.error } : {}),
  };
  if (!command) {
    if (session!.status === 'creating') return { ...base, source: 'harness_session', status: 'waiting_device', label: receiptLabels.waiting_device, detail: '会话正在创建，等待电脑接收' };
    if (session!.status === 'unavailable') return { ...base, source: 'harness_session', status: 'unknown', label: receiptLabels.unknown, detail: receiptDetails.unknown };
    if (session!.status === 'failed') return { ...base, source: 'harness_session', status: 'failed', label: receiptLabels.failed, detail: session!.error ?? receiptDetails.failed };
    return { ...base, source: 'harness_session', status: 'received', label: receiptLabels.received, detail: '会话已建立，尚未关联命令' };
  }
  const withTurn = (status: ReceiptStatus, detail = receiptDetails[status]): WorkReceipt => ({
    ...base, status, label: receiptLabels[status], detail,
    ...(trusted ? { turnStatus: trusted.turnStatus } : {}),
    ...(command.error ? { error: command.error } : {}),
  });
  if (command.status === 'expired') return withTurn('expired');
  // A queued command that missed its delivery window never reached the device. A dispatched
  // command may have arrived even though no acceptance receipt came back, so it stays unknown
  // instead of being silently retried or guessed as terminal.
  const missed = Date.parse(command.expiresAt) <= Date.now();
  if (missed && command.status === 'queued') return withTurn('expired');
  if (command.status === 'rejected' || command.status === 'failed') return withTurn('failed', command.error ?? receiptDetails.failed);
  if (trusted) {
    if (trusted.turnStatus === 'inProgress') return withTurn('running');
    if (trusted.turnStatus === 'completed') return withTurn('completed');
    if (trusted.turnStatus === 'failed') return withTurn('failed', command.error ?? receiptDetails.failed);
    if (trusted.turnStatus === 'interrupted') return withTurn('interrupted');
    if (trusted.turnStatus === 'unknown') return withTurn('unknown');
  }
  if (command.status === 'unknown') return withTurn('unknown');
  if (missed && command.status === 'dispatched') return withTurn('unknown');
  if (session?.status === 'failed' && command.status !== 'accepted') return withTurn('failed', session.error ?? receiptDetails.failed);
  if (session?.status === 'unavailable') return withTurn('unknown');
  if (command.status === 'accepted') return withTurn('accepted');
  return withTurn('waiting_device');
}

function requestLevelReceipt(row: WorkRequest): WorkReceipt {
  return { status: 'received', label: receiptLabels.received, detail: receiptDetails.received, source: 'request', updatedAt: row.createdAt };
}

async function attemptDto(attempt: WorkAttempt): Promise<Record<string, unknown>> {
  const session = attempt.sessionId
    ? await prisma.harnessSession.findUnique({ where: { id: attempt.sessionId }, select: { id: true, nodeId: true, harness: true, epoch: true, status: true, error: true, updatedAt: true, threadId: true } })
    : null;
  const command = attempt.sessionId && attempt.commandId
    ? await prisma.harnessCommand.findUnique({
      where: { sessionId_commandId: { sessionId: attempt.sessionId, commandId: attempt.commandId } },
      select: { commandId: true, status: true, error: true, createdAt: true, expiresAt: true, dispatchedAt: true },
    })
    : null;
  const evidence = await readAttemptEvidence(attempt.id);
  const final = await readAttemptFinalResult(attempt.id);
  const node = session ? await prisma.agentNode.findUnique({ where: { id: session.nodeId }, select: { status: true, deletedAt: true, lastSeenAt: true } }) : null;
  const live = Boolean(session && harnessProjection(session.id, session.epoch));
  const receipt = receiptFromHarness(command, session, evidence, live);
  return {
    id: attempt.id, sequence: attempt.sequence, sessionId: attempt.sessionId, commandId: attempt.commandId,
    nativeThreadId: attempt.nativeThreadId, nativeTurnId: attempt.nativeTurnId, createdAt: attempt.createdAt,
    evidence: evidence ? { epoch: evidence.epoch, nativeTurnId: evidence.nativeTurnId, turnStatus: evidence.turnStatus, observedAt: evidence.observedAt, source: evidence.source, resultId: evidenceResultId(attempt.id, evidence) } : null,
    finalResult: final && session ? {
      resultId: finalResultId(final), commandId: final.commandId, sessionId: final.sessionId, epoch: final.epoch,
      nativeThreadId: final.nativeThreadId, nativeTurnId: final.nativeTurnId, nativeMessageId: final.nativeMessageId,
      phase: final.phase, turnStatus: final.turnStatus, text: final.text, contentHash: final.contentHash,
      source: final.source, observedAt: final.observedAt,
      refs: [{ kind: 'native_message', id: final.nativeMessageId, contentHash: final.contentHash }],
      availability: {
        stored: true, ownerOnly: true,
        nodeOnline: Boolean(node && node.status === 'active' && !node.deletedAt && isOnline(node)),
        sessionStatus: session.status, sessionEpoch: session.epoch, harness: session.harness,
      },
    } : null,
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
    let source: ResolvedSource;
    try {
      source = await resolveSource(tx, input.source);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'SOURCE_NOT_USER') {
        throw new DomainError('SOURCE_NOT_FOUND', '找不到已发送的用户消息', 404);
      }
      throw error;
    }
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

export type WorkDispatchIntentOptions = {
  operationId: string;
  workspaceId: string;
  sessionId?: string;
  pinnedSession?: boolean;
  authorizedAt?: string;
  authorizationId?: string;
  authorizationHash?: string;
  authorizationFacts?: { planHash: string; sourceBinding: unknown; continuation: unknown };
};

export async function createWorkRequest(actor: Actor, raw: unknown, options: { dispatch?: WorkDispatchIntentOptions } = {}) {
  assertOwner(actor);
  assertWorkRequestSafe(raw);
  const input = createInput.parse(raw);
  if (input.briefHash && input.briefHash !== workBriefDigest(input.brief)) {
    throw new DomainError('BRIEF_HASH_MISMATCH', '交代摘要与提交内容不一致，请重新核对', 409);
  }
  const requestHash = digest({ requestId: input.requestId, source: input.source, brief: input.brief, target: input.target,
    tracking: input.tracking, previousRequestId: input.previousRequestId ?? null });
  const result = await runSerializedCommand(async (tx) => {
    const prior = await tx.workRequest.findUnique({ where: { ownerId_requestId: { ownerId: actor.id, requestId: input.requestId } } });
    if (prior) {
      if (prior.requestHash !== requestHash) throw new DomainError('REQUEST_CONFLICT', '相同请求 ID 不能对应不同内容', 409);
      const priorDispatch = await tx.harnessDispatch.findUnique({ where: { workRequestId: prior.id } });
      // A historical request without a dispatch row stays unverified. Never invent an outbox
      // (and therefore never send) just because the same operation is replayed.
      return { id: prior.id, replayed: true, dispatch: priorDispatch, orphan: Boolean(options.dispatch && !priorDispatch) };
    }
    const previous = input.previousRequestId
      ? await tx.workRequest.findFirst({ where: { id: input.previousRequestId, ownerId: actor.id } })
      : null;
    if (input.previousRequestId && !previous) throw new DomainError('PREVIOUS_REQUEST_NOT_FOUND', '找不到要返工的原工作请求', 404);
    const source = await resolveSource(tx, input.source);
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
    return persistFrozenWorkRequest(tx, actor, input, requestHash, source, target, frozen, previous, options.dispatch);
  });
  const dto = await readWorkRequest(actor, result.id);
  return { ...dto, replayed: result.replayed, dispatch: result.dispatch, orphan: result.orphan };
}

/** Shared write step. The plan caller supplies the verified snapshot and owns the transaction. */
export async function persistFrozenWorkRequest(
  tx: Db, actor: Actor, input: z.infer<typeof createInput>, requestHash: string,
  source: ResolvedSource, target: ResolvedTarget, frozen: FrozenBrief,
  previous: WorkRequest | null, intent?: WorkDispatchIntentOptions,
) {
  if (previous) {
    if (previous.sourceKind !== source.kind || previous.sourceTaskId !== source.sourceTaskId
        || previous.sourceConversationId !== source.sourceConversationId || previous.sourceMessageId !== source.sourceMessageId) {
      throw new DomainError('WORK_SOURCE_MISMATCH', '前序请求与本次交代的来源不一致', 409);
    }
    if (previous.tracking === 'activity') {
      throw new DomainError('ACTIVITY_ATTEMPT_REQUIRES_DISPATCH', '活动的返工需要通过执行入口创建', 409);
    }
  }
  if (workDispatchText(frozen).length > HARNESS_TEXT_LIMIT) {
    throw new DomainError('BRIEF_TOO_LONG', '交代超过 Harness 单次发送上限，请拆分后再派发', 409);
  }
  const row = await tx.workRequest.create({
    data: {
      ownerId: actor.id, requestId: input.requestId, requestHash,
      sourceKind: source.kind, sourceTaskId: source.sourceTaskId, sourceConversationId: source.sourceConversationId,
      sourceMessageId: source.sourceMessageId, sourceRevision: source.revision,
      sourceSnapshotJson: JSON.stringify(source.snapshot), briefJson: JSON.stringify(frozen), briefHash: digest(frozen),
      targetNodeId: target.nodeId, targetLocationId: target.locationId, targetHarness: target.harness,
      targetJson: JSON.stringify(target.snapshot), tracking: input.tracking,
      groupId: previous?.groupId ?? randomUUID(), previousRequestId: previous?.id ?? null, createdAt: now(),
    },
  });
  let dispatch = null;
  if (intent) {
    const ids = dispatchCommandIds(row.id);
    const authorization = {
      ...intent.authorizationFacts,
      ownerId: actor.id, workspaceId: intent.workspaceId, nodeId: target.nodeId,
      locationId: target.locationId,
      path: typeof target.snapshot.path === 'string' ? target.snapshot.path : null,
      projectId: typeof target.snapshot.projectId === 'string' ? target.snapshot.projectId : null,
      pairingRevision: typeof target.snapshot.pairingRevision === 'number' ? target.snapshot.pairingRevision : null,
      harness: target.harness,
    };
    const inputJson = {
      operationId: intent.operationId, requestId: input.requestId,
      source: input.source, brief: input.brief, target: input.target,
      sessionId: intent.sessionId ?? null, pinnedSession: Boolean(intent.pinnedSession),
      tracking: input.tracking,
    };
    dispatch = await tx.harnessDispatch.create({ data: {
      workRequestId: row.id, ownerId: actor.id, operationId: intent.operationId,
      conversationId: input.source.kind === 'conversation' ? input.source.conversationId : '',
      sourceMessageId: input.source.kind === 'conversation' ? input.source.messageId : '',
      targetJson: JSON.stringify(target.snapshot), inputJson: JSON.stringify(inputJson),
      authorizationJson: JSON.stringify(authorization), requestHash, briefHash: digest(frozen),
      workspaceId: intent.workspaceId, sessionId: intent.sessionId ?? null,
      pinnedSession: Boolean(intent.pinnedSession), authorizedAt: intent.authorizedAt ?? null,
      authorizationId: intent.authorizationId ?? null, authorizationHash: intent.authorizationHash ?? '',
      startCommandId: ids.startCommandId,
      sendCommandId: ids.sendCommandId, state: 'pending_session', createdAt: now(), updatedAt: now(),
    } });
  }
  return { id: row.id, replayed: false, dispatch, orphan: false };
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
  const dispatch = attemptRows.length ? null : await prisma.harnessDispatch.findUnique({
    where: { workRequestId: row.id }, select: { state: true, lastError: true, updatedAt: true },
  });
  const receipt = attemptRows.length
    ? attemptRows.at(-1)!.receipt as WorkReceipt
    : dispatch?.state === 'failed'
      ? { status: 'failed' as const, label: receiptLabels.failed, detail: dispatch.lastError ?? '派发在发送前停止', source: 'request' as const, updatedAt: dispatch.updatedAt }
      : requestLevelReceipt(row);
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
    const command = input.commandId
      ? await tx.harnessCommand.findUnique({ where: { sessionId_commandId: { sessionId: session.id, commandId: input.commandId } } })
      : null;
    if (input.commandId && !command) throw new DomainError('HARNESS_COMMAND_NOT_FOUND', '未找到这次 Harness 命令', 404);
    const existing = await tx.workAttempt.findFirst({
      where: { requestId: request.id, sessionId: session.id, commandId: input.commandId ?? null },
    });
    if (existing) {
      const native = input.commandId ? harnessCommandTurn(session.id, input.commandId, session.epoch) : null;
      return {
        id: existing.id, replayed: true, sessionId: session.id, epoch: session.epoch,
        evidence: native && input.commandId && native.turnStatus ? {
          commandId: input.commandId, nativeThreadId: native.threadId, nativeTurnId: native.turnId, turnStatus: native.turnStatus,
        } : null,
        seq: native?.seq ?? null,
      };
    }
    if (request.tracking === 'activity') {
      throw new DomainError('ACTIVITY_ATTEMPT_REQUIRES_DISPATCH', '活动的新尝试需要通过执行入口创建', 409);
    }
    if (input.commandId) {
      const other = await tx.workAttempt.findFirst({ where: { sessionId: session.id, commandId: input.commandId } });
      if (other) throw new DomainError('ATTEMPT_CONFLICT', '这个 Harness 命令已关联到另一次工作请求', 409);
    }
    await assertTargetBinding(tx, actor, request, session, command);
    // The native turn comes only from a user message carrying this exact command id.
    const native = input.commandId ? harnessCommandTurn(session.id, input.commandId, session.epoch) : null;
    const max = await tx.workAttempt.aggregate({ where: { requestId: request.id }, _max: { sequence: true } });
    const attempt = await tx.workAttempt.create({ data: {
      requestId: request.id, sequence: (max._max.sequence ?? 0) + 1, sessionId: session.id,
      commandId: input.commandId ?? null, nativeThreadId: native?.threadId ?? session.threadId,
      nativeTurnId: native?.turnId ?? null, createdAt: now(),
    } });
    return {
      id: attempt.id, replayed: false, sessionId: session.id, epoch: session.epoch,
      evidence: native && input.commandId && native.turnStatus ? {
        commandId: input.commandId, nativeThreadId: native.threadId, nativeTurnId: native.turnId, turnStatus: native.turnStatus,
      } : null,
      seq: native?.seq ?? null,
    };
  });
  if (result.evidence) {
    await recordWorkAttemptEvidence(result.sessionId, result.epoch, (result as { seq?: number | null }).seq ?? null, 'snapshot', [result.evidence]);
  }
  await recordCachedFinalResults(result.sessionId);
  return { ...(await readWorkRequest(actor, requestId)), attemptReplayed: result.replayed };
}

/**
 * Reserve the WorkAttempt before the send command is queued. The attempt owns the stable
 * command id without requiring the HarnessCommand row to exist yet, so a crash or a later
 * visibility/promote change cannot leave a sent command without its original attempt.
 */
export async function reserveWorkAttempt(actor: Actor, requestId: string, raw: unknown) {
  assertOwner(actor);
  const input = attemptInput.parse(raw);
  if (!input.commandId) throw new DomainError('HARNESS_COMMAND_NOT_FOUND', '派发必须先确定稳定命令 ID', 400);
  const commandId = input.commandId;
  const result = await runSerializedCommand(async (tx) => {
    const request = await ownedRequest(tx, actor, requestId);
    const session = await tx.harnessSession.findUnique({ where: { id: input.sessionId } });
    if (!session) throw new DomainError('HARNESS_NOT_FOUND', 'Harness 会话不存在', 404);
    const existing = await tx.workAttempt.findFirst({ where: { requestId: request.id, sessionId: session.id, commandId } });
    if (existing) {
      const other = await tx.workAttempt.findFirst({ where: { sessionId: session.id, commandId, NOT: { id: existing.id } } });
      if (other) throw new DomainError('ATTEMPT_CONFLICT', '这个 Harness 命令已关联到另一次工作请求', 409);
      return { id: existing.id, replayed: true, sessionId: session.id, epoch: session.epoch, seq: null, evidence: null };
    }
    const other = await tx.workAttempt.findFirst({ where: { sessionId: session.id, commandId } });
    if (other) throw new DomainError('ATTEMPT_CONFLICT', '这个 Harness 命令已关联到另一次工作请求', 409);
    await assertTargetBinding(tx, actor, request, session, null);
    const native = harnessCommandTurn(session.id, commandId, session.epoch);
    const max = await tx.workAttempt.aggregate({ where: { requestId: request.id }, _max: { sequence: true } });
    const attempt = await tx.workAttempt.create({ data: {
      requestId: request.id, sequence: (max._max.sequence ?? 0) + 1, sessionId: session.id,
      commandId, nativeThreadId: native?.threadId ?? session.threadId,
      nativeTurnId: native?.turnId ?? null, createdAt: now(),
    } });
    return { id: attempt.id, replayed: false, evidence: native && native.turnStatus ? {
      commandId, nativeThreadId: native.threadId, nativeTurnId: native.turnId, turnStatus: native.turnStatus,
    } : null, sessionId: session.id, epoch: session.epoch, seq: native?.seq ?? null };
  });
  if ('evidence' in result && result.evidence) {
    await recordWorkAttemptEvidence(result.sessionId, result.epoch, result.seq ?? null, 'snapshot', [result.evidence]);
  }
  return { id: result.id, replayed: result.replayed };
}

/**
 * Last executable boundary before the dispatch outbox queues a send. It re-runs the same
 * owner, pairing, path, attachment and brief checks used by attach; a changed target stops the
 * send instead of trusting the frozen ids alone.
 */
export async function assertWorkDispatchBoundary(actor: Actor, requestId: string, sessionId: string) {
  assertOwner(actor);
  return runSerializedCommand(async (tx) => {
    const request = await ownedRequest(tx, actor, requestId);
    const session = await tx.harnessSession.findUnique({ where: { id: sessionId } });
    if (!session) throw new DomainError('HARNESS_NOT_FOUND', 'Harness 会话不存在', 404);
    const binding = await assertTargetBinding(tx, actor, request, session, null);
    return {
      requestId: request.id, text: binding.text, epoch: session.epoch,
      nodeId: session.nodeId, locationId: session.locationId, harness: session.harness,
    };
  });
}
