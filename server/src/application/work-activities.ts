import { deliveryQuestion } from './delivery-question.js';
import { randomUUID } from 'node:crypto';
import { Prisma, type HarnessDispatchPlan, type WorkAttempt, type WorkRequest } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { isServerMode } from './desktop-paths.js';
import { assertOwner, assertTopicAccess, type Actor } from './security.js';
import { aiHistory } from './orchestration/history.js';
import { isOnline } from './orchestration/nodes.js';
import { finalResultMatches, readStoredFinalResult } from './work-activity-final-result.js';
import { dispatchCommandIds } from './work-dispatch-ids.js';
import { attachWorkAttempt, frozenWorkRequestDto, persistWorkRequest, readWorkReceipt, readWorkRequest } from './work-requests.js';
import { processWorkDispatch } from './work-dispatch.js';

const id = z.string().trim().min(1).max(200);
const listInput = z.object({
  sourceTaskId: id.optional(),
  sourceConversationId: id.optional(),
  sourceMessageId: id.optional(),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict().refine(
  ({ sourceTaskId, sourceConversationId, sourceMessageId }) =>
    !(sourceTaskId && sourceConversationId) && (!sourceMessageId || !!sourceConversationId),
  '请选择任务来源或聊天来源；消息筛选需要会话 ID',
);

const cursorInput = z.object({
  id,
  createdAt: z.string().datetime({ offset: true }),
  scope: z.string(),
}).strict();

type Db = Prisma.TransactionClient;
type ActivitySource = Pick<WorkRequest, 'sourceKind' | 'sourceTaskId' | 'sourceConversationId' | 'sourceMessageId'>;
type ActivityHead = ActivitySource & Pick<WorkRequest, 'id' | 'groupId' | 'createdAt'>;

export function workActivityGroupWhere(ownerId: string, request: ActivityHead) {
  return {
    ownerId,
    groupId: request.groupId,
    sourceKind: request.sourceKind,
    sourceTaskId: request.sourceTaskId,
    sourceConversationId: request.sourceConversationId,
    sourceMessageId: request.sourceMessageId,
  };
}

const notFound = () => new DomainError('WORK_ACTIVITY_NOT_FOUND', '工作活动不存在', 404);

// Live source availability is separate from the frozen brief, which remains readable to
// the workspace owner after deletion. Read only IDs so current source content cannot leak
// into the historical view.
async function withSourceAvailability<T extends ActivitySource>(db: Db, items: T[]) {
  const taskIds = [...new Set(items.flatMap((item) => item.sourceTaskId ? [item.sourceTaskId] : []))];
  const messageIds = [...new Set(items.flatMap((item) => item.sourceMessageId ? [item.sourceMessageId] : []))];
  const [tasks, messages] = await Promise.all([
    taskIds.length ? db.task.findMany({
      where: { id: { in: taskIds }, deletedAt: null, OR: [{ topicId: null }, { topic: { archivedAt: null } }] },
      select: { id: true },
    }) : [],
    messageIds.length ? db.message.findMany({
      where: { id: { in: messageIds }, role: 'user' },
      select: { id: true, conversationId: true },
    }) : [],
  ]);
  const availableTasks = new Set(tasks.map((task) => task.id));
  const messageConversations = new Map(messages.map((message) => [message.id, message.conversationId]));
  return items.map((item) => ({
    ...item,
    sourceAvailable: item.sourceKind === 'task'
      ? item.sourceTaskId !== null && availableTasks.has(item.sourceTaskId)
      : item.sourceMessageId !== null && messageConversations.get(item.sourceMessageId) === item.sourceConversationId,
  }));
}

export async function listWorkActivities(actor: Actor, raw: unknown = {}) {
  assertOwner(actor);
  const { sourceTaskId, sourceConversationId, sourceMessageId, cursor, limit } = listInput.parse(raw);
  const scope = JSON.stringify([actor.id, sourceTaskId, sourceConversationId, sourceMessageId]);
  let after: { id: string; createdAt: string } | undefined;
  if (cursor) {
    try {
      const parsed = cursorInput.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
      if (parsed.scope !== scope) throw new Error('cursor scope mismatch');
      after = parsed;
    } catch {
      throw new DomainError('INVALID_CURSOR', '活动分页位置无效，请从第一页重新查询', 400);
    }
  }
  return prisma.$transaction(async (db) => {
    // Group before paging. The earliest frozen request is the activity's stable address.
    // Legacy requests can share a group ID across sources, so every source ID is part of
    // the partition. New attempts and execution progress cannot reorder the list.
    const rows = await db.$queryRaw<Array<ActivityHead & { instructionPreview: string }>>`
      WITH activity_groups AS (
        SELECT id, group_id AS groupId, source_kind AS sourceKind, source_task_id AS sourceTaskId,
          source_conversation_id AS sourceConversationId, source_message_id AS sourceMessageId,
          created_at AS createdAt, brief_json,
          ROW_NUMBER() OVER (
            PARTITION BY group_id, source_kind, source_task_id, source_conversation_id, source_message_id
            ORDER BY created_at, id
          ) AS position
        FROM work_requests
        WHERE owner_id = ${actor.id} AND tracking = 'activity'
          ${sourceTaskId ? Prisma.sql`AND source_kind = 'task' AND source_task_id = ${sourceTaskId}` : Prisma.empty}
          ${sourceConversationId ? Prisma.sql`AND source_kind = 'conversation' AND source_conversation_id = ${sourceConversationId}` : Prisma.empty}
          ${sourceMessageId ? Prisma.sql`AND source_message_id = ${sourceMessageId}` : Prisma.empty}
      )
      SELECT id, groupId, sourceKind, sourceTaskId, sourceConversationId, sourceMessageId, createdAt,
        CASE WHEN json_valid(brief_json)
          THEN COALESCE(substr(json_extract(brief_json, '$.instruction'), 1, 160), '')
          ELSE '' END AS instructionPreview
      FROM activity_groups
      WHERE position = 1
        ${after ? Prisma.sql`AND (createdAt, id) < (${after.createdAt}, ${after.id})` : Prisma.empty}
      ORDER BY createdAt DESC, id DESC
      LIMIT ${limit + 1}
    `;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: await withSourceAvailability(db, page),
      nextCursor: last && rows.length > limit
        ? Buffer.from(JSON.stringify({ id: last.id, createdAt: last.createdAt, scope })).toString('base64url')
        : null,
    };
  });
}

async function attemptFinalResult(db: Db, attempt: WorkAttempt) {
  const { id: attemptId, sessionId, commandId, nativeThreadId, nativeTurnId } = attempt;
  if (!sessionId || !commandId || !nativeThreadId || !nativeTurnId) return null;
  const stored = await readStoredFinalResult(db, attemptId);
  if (!stored || !finalResultMatches(stored, { attemptId, sessionId, commandId, nativeThreadId, nativeTurnId })) return null;
  const session = await db.harnessSession.findUnique({
    where: { id: sessionId }, select: { status: true, epoch: true, harness: true, nodeId: true },
  });
  if (!session) return null;
  const node = await db.agentNode.findUnique({ where: { id: session.nodeId }, select: { status: true, deletedAt: true, lastSeenAt: true } });
  return {
    resultId: stored.resultId, commandId: stored.commandId, sessionId: stored.sessionId, epoch: stored.epoch,
    nativeThreadId: stored.nativeThreadId, nativeTurnId: stored.nativeTurnId, nativeMessageId: stored.nativeMessageId,
    phase: stored.phase, turnStatus: stored.turnStatus, text: stored.text, contentHash: stored.contentHash,
    source: stored.source, observedAt: stored.observedAt,
    refs: [{ kind: 'native_message', id: stored.nativeMessageId, contentHash: stored.contentHash }],
    availability: {
      stored: true, ownerOnly: true, nodeOnline: Boolean(node && !node.deletedAt && isOnline(node)),
      sessionStatus: session.status, sessionEpoch: session.epoch, harness: session.harness,
    },
  };
}

async function readActivity(db: Db, actor: Actor, requestId: string) {
  const request = await db.workRequest.findFirst({ where: { id: requestId, ownerId: actor.id, tracking: 'activity' } });
  if (!request) throw notFound();
  const rows = await db.workRequest.findMany({
    where: { ...workActivityGroupWhere(actor.id, request), tracking: 'activity' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { attempts: { orderBy: { sequence: 'asc' } } },
  });
  const head = rows[0];
  if (!head) throw notFound();
  const [source] = await withSourceAvailability(db, [head]);
  const requestIds = new Set(rows.map((row) => row.id));
  const attemptIds = rows.flatMap((row) => row.attempts.map((attempt) => attempt.id));
  // Opinions stay append-only evidence. A newer review does not rewrite an older one, and a
  // stored review is never treated as acceptance of a later attempt.
  const reviews = attemptIds.length ? await db.workActivityReview.findMany({
    where: { attemptId: { in: attemptIds }, workspaceId: { not: null } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { attemptId: true, decision: true, comment: true, operationId: true, resultId: true, createdAt: true },
  }) : [];
  const reviewByAttempt = new Map<string, typeof reviews>();
  for (const review of reviews) {
    reviewByAttempt.set(review.attemptId, [...(reviewByAttempt.get(review.attemptId) ?? []), review]);
  }
  return {
    id: head.id,
    groupId: head.groupId,
    createdAt: head.createdAt,
    sourceKind: head.sourceKind,
    sourceTaskId: head.sourceTaskId,
    sourceConversationId: head.sourceConversationId,
    sourceMessageId: head.sourceMessageId,
    sourceAvailable: source.sourceAvailable,
    requests: await Promise.all(rows.map(async (row) => ({
      ...frozenWorkRequestDto(row),
      previousRequestId: row.previousRequestId && requestIds.has(row.previousRequestId) ? row.previousRequestId : null,
      // These are stored links only. A native turn or current session status is not
      // evidence that this attempt completed. A frozen final result is displayed next to
      // the attempt, but it still is not human acceptance.
      attempts: await Promise.all(row.attempts.map(async (attempt) => ({
        id: attempt.id, sequence: attempt.sequence, sessionId: attempt.sessionId, commandId: attempt.commandId,
        createdAt: attempt.createdAt, finalResult: await attemptFinalResult(db, attempt),
        reviews: reviewByAttempt.get(attempt.id) ?? [],
      }))),
    }))),
  };
}

export function readWorkActivity(actor: Actor, requestId: string) {
  assertOwner(actor);
  return prisma.$transaction((db) => readActivity(db, actor, requestId));
}

export function readWorkActivityLegacyHistory(actor: Actor, activityId: string) {
  assertOwner(actor);
  return prisma.$transaction(async (db) => {
    const source = await db.workRequest.findFirst({
      where: { id: activityId, ownerId: actor.id, tracking: 'activity' },
      select: { sourceKind: true, sourceTaskId: true },
    });
    if (!source) throw notFound();
    const task = source.sourceKind === 'task' && source.sourceTaskId
      ? await db.task.findUnique({
        where: { id: source.sourceTaskId },
        select: { id: true, deletedAt: true, topicId: true, topic: { select: { archivedAt: true } } },
      })
      : null;
    if (!task || task.deletedAt || task.topic?.archivedAt) {
      throw new DomainError('WORK_ACTIVITY_SOURCE_UNAVAILABLE', '活动来源任务已不可用', 409);
    }
    assertTopicAccess(actor, task.topicId);
    // Read the same stored projection as the task's AI History. RunService.get is
    // deliberately absent: an active local run can reconcile during that GET.
    return aiHistory(task.id, db);
  });
}

export async function createWorkActivity(actor: Actor, raw: unknown) {
  const { id: requestId, replayed } = await persistWorkRequest(actor, raw, 'activity');
  return { ...await readWorkActivity(actor, requestId), replayed };
}

export function promoteWorkActivity(actor: Actor, requestId: string) {
  assertOwner(actor);
  return runSerializedCommand(async (db) => {
    const request = await db.workRequest.findFirst({
      where: { id: requestId, ownerId: actor.id, tracking: { in: ['direct', 'activity'] } },
    });
    if (!request) throw notFound();
    if (request.sourceKind === 'personal') throw notFound();
    const { source } = frozenWorkRequestDto(request);
    if (source.kind === 'conversation' && source.role !== 'user') throw notFound();
    // The original request hash includes the requested tracking mode. Keep it intact
    // when changing visibility so replaying the original POST still finds its receipt.
    const promoted = await db.workRequest.updateMany({
      where: { ...workActivityGroupWhere(actor.id, request), tracking: 'direct' },
      data: { tracking: 'activity' },
    });
    return { ...await readActivity(db, actor, requestId), replayed: promoted.count === 0 };
  });
}

/**
 * Server contract for an existing tracked activity. A plan freezes the activity's original
 * brief/target and the action (first send, continuation of the authorized session, or a rework
 * child in the same group). Authorization creates the one outbox row for that action; viewing,
 * promotion or review never sends.
 */

export const activityAction = z.enum(['first_send', 'continue', 'rework']);
export type ActivityAction = z.infer<typeof activityAction>;
const planInput = z.object({ action: activityAction }).strict();
const confirmInput = z.object({ planHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

type ActivityProof = {
  version: 1;
  kind: 'activity';
  requestId: string;
  action: ActivityAction;
  operationId: string;
  workspaceId: string;
  targetJson: string;
  briefJson: string;
  briefHash: string;
  requestHash: string;
  sessionId: string | null;
  pinnedSession: boolean;
  attemptSequence: number;
  previousRequestId: string | null;
  groupId: string;
};
type PlanDb = Prisma.TransactionClient;
const now = () => new Date().toISOString();

async function assertActivityOwner(actor: Actor) {
  assertOwner(actor);
  if (isServerMode() || (await import('./sync-replica.js')).activeSyncBinding()) {
    throw new DomainError('WORKSPACE_BOUND', '绑定工作区暂不支持活动发送', 409);
  }
}

function proofOf(plan: HarnessDispatchPlan): ActivityProof {
  let value: unknown;
  try { value = JSON.parse(plan.inputJson); } catch { value = null; }
  const parsed = value as Partial<ActivityProof> | null;
  if (!parsed || parsed.version !== 1 || parsed.kind !== 'activity' || typeof parsed.requestId !== 'string'
      || !activityAction.safeParse(parsed.action).success || typeof parsed.operationId !== 'string'
      || commandDigest(value) !== plan.planHash) {
    throw new DomainError('ACTIVITY_PLAN_INVALID', '活动发送方案无法核对，请重新生成', 409);
  }
  return parsed as ActivityProof;
}

function viewOf(plan: HarnessDispatchPlan, proof: ActivityProof) {
  let target: Record<string, unknown> = {};
  try { target = JSON.parse(plan.targetJson) as Record<string, unknown>; } catch { /* invalid preview is rejected below */ }
  const brief = (() => { try { return JSON.parse(proof.briefJson) as { instruction?: string } } catch { return null; } })();
  return {
    planId: plan.id, activityRequestId: proof.requestId, action: proof.action, operationId: proof.operationId,
    status: plan.usedAt ? 'used' : plan.expiresAt <= now() ? 'expired' : 'pending',
    planHash: plan.planHash, expiresAt: plan.expiresAt,
    target: { ...target, label: `${String(target.nodeName ?? '')} · ${String(target.projectName ?? '')}`.trim() },
    instruction: typeof brief?.instruction === 'string' ? brief.instruction.slice(0, 500) : '',
    sessionId: proof.sessionId, previousRequestId: proof.previousRequestId,
    attemptSequence: proof.attemptSequence,
  };
}

async function outboxForPlan(tx: PlanDb, plan: HarnessDispatchPlan) {
  return tx.harnessDispatch.findFirst({
    where: { ownerId: plan.ownerId, authorizationId: plan.id, authorizedAt: { not: null } },
    orderBy: { createdAt: 'desc' }, select: { id: true, workRequestId: true },
  });
}

async function planForAction(actor: Actor, request: WorkRequest, action: ActivityAction) {
  if (request.ownerId !== actor.id) throw new DomainError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
  if (request.tracking !== 'activity') throw new DomainError('ACTIVITY_REQUIRED', '这个工作请求不是可跟踪活动', 409);
  const attempts = await prisma.workAttempt.findMany({ where: { requestId: request.id }, orderBy: [{ sequence: 'desc' }, { id: 'desc' }], take: 1 });
  const latest = await prisma.harnessDispatch.findFirst({ where: { workRequestId: request.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const nextSequence = (attempts[0]?.sequence ?? 0) + 1;
  if (action === 'first_send') {
    if (attempts.length || latest) {
      const existing = await prisma.harnessDispatchPlan.findFirst({
        where: { ownerId: actor.id, operationId: `activity:${request.id}:first` }, orderBy: { createdAt: 'asc' },
      });
      if (existing) return existing;
      throw new DomainError('ACTIVITY_ALREADY_STARTED', '这个活动已经发过执行，请使用续跑或返工', 409);
    }
  }
  if ((action === 'continue' || action === 'rework') && !attempts.length) {
    throw new DomainError('ACTIVITY_NOT_STARTED', '这个活动还没有可续跑的执行', 409);
  }
  if (action === 'continue' && !latest?.sessionId) {
    throw new DomainError('ACTIVITY_NOT_STARTED', '这个活动还没有可续跑的原会话', 409);
  }
  const operationId = action === 'first_send' ? `activity:${request.id}:first`
    : action === 'continue' ? `activity:${request.id}:continue:${nextSequence}`
      : `activity:${request.id}:rework:${randomUUID()}`;
  const existing = await prisma.harnessDispatchPlan.findFirst({ where: { ownerId: actor.id, operationId }, orderBy: { createdAt: 'asc' } });
  if (existing) return existing;
  const workspace = await prisma.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' }, select: { workspaceId: true } });
  const proof: ActivityProof = {
    version: 1, kind: 'activity', requestId: request.id, action, operationId, workspaceId: workspace.workspaceId,
    targetJson: request.targetJson, briefJson: request.briefJson, briefHash: request.briefHash, requestHash: request.requestHash,
    sessionId: action === 'continue' ? latest!.sessionId! : null,
    pinnedSession: action === 'continue',
    attemptSequence: action === 'first_send' ? 1 : action === 'continue' ? nextSequence : 1,
    previousRequestId: action === 'rework' ? request.id : null, groupId: request.groupId,
  };
  const planHash = commandDigest(proof);
  const plan = await prisma.harnessDispatchPlan.create({ data: {
    ownerId: actor.id, operationId, conversationId: request.sourceConversationId ?? '',
    sourceMessageId: request.sourceMessageId ?? request.id, workspaceId: proof.workspaceId,
    inputJson: JSON.stringify(proof), targetJson: request.targetJson, planHash,
    createdAt: now(), expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  } });
  return plan;
}

export async function createWorkActivityPlan(actor: Actor, requestId: string, raw: unknown) {
  await assertActivityOwner(actor);
  const input = planInput.parse(raw);
  await (await import('./sync-log.js')).syncWorkspaceIdentity();
  const request = await prisma.workRequest.findFirst({ where: { id: requestId, ownerId: actor.id } });
  if (!request) throw new DomainError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
  const plan = await planForAction(actor, request, input.action);
  return viewOf(plan, proofOf(plan));
}

export async function readWorkActivityPlan(actor: Actor, planId: string) {
  await assertActivityOwner(actor);
  const plan = await prisma.harnessDispatchPlan.findFirst({ where: { id: planId, ownerId: actor.id } });
  if (!plan) throw new DomainError('ACTIVITY_PLAN_NOT_FOUND', '活动发送方案不存在', 404);
  const proof = proofOf(plan);
  const outbox = await outboxForPlan(prisma, plan);
  return { ...viewOf(plan, proof), workRequestId: outbox?.workRequestId ?? null };
}

export async function authorizeWorkActivityPlan(actor: Actor, planId: string, raw: unknown) {
  await assertActivityOwner(actor);
  const confirmation = confirmInput.parse(raw);
  const result = await runSerializedCommand(async tx => {
    const plan = await tx.harnessDispatchPlan.findFirst({ where: { id: planId, ownerId: actor.id } });
    if (!plan) throw new DomainError('ACTIVITY_PLAN_NOT_FOUND', '活动发送方案不存在', 404);
    if (confirmation.planHash !== plan.planHash) throw new DomainError('ACTIVITY_PLAN_CHANGED', '当前确认与显示的方案不一致', 409);
    const used = await outboxForPlan(tx, plan);
    if (plan.usedAt) {
      if (used) return used;
      throw new DomainError('ACTIVITY_PLAN_UNVERIFIED', '历史确认与发送记录无法核对', 409);
    }
    if (plan.expiresAt <= now()) throw new DomainError('ACTIVITY_PLAN_EXPIRED', '这份活动发送方案已过期', 409);
    const proof = proofOf(plan);
    const original = await tx.workRequest.findFirst({ where: { id: proof.requestId, ownerId: actor.id } });
    if (!original) throw new DomainError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
    const current = await tx.workAttempt.findFirst({
      where: { requestId: original.id }, orderBy: { sequence: 'desc' }, include: { finalResult: true },
    });
    const lastDispatch = await tx.harnessDispatch.findFirst({
      where: { workRequestId: original.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    if ((proof.action === 'first_send' && (current || lastDispatch))
        || (proof.action === 'continue' && ((current?.sequence ?? 0) + 1 !== proof.attemptSequence || current?.sessionId !== proof.sessionId))
        || lastDispatch?.responseJson || current?.finalResult && deliveryQuestion(current.finalResult.text)
        || proof.action === 'continue' && lastDispatch && !['failed', 'sent'].includes(lastDispatch.state)) {
      throw new DomainError('DELIVERY_CHANGED', '交付或原会话已变化，请刷新核对', 409);
    }
    const authorizedAt = now();
    const claimed = await tx.harnessDispatchPlan.updateMany({
      where: { id: plan.id, usedAt: null, planHash: confirmation.planHash, expiresAt: { gt: authorizedAt } },
      data: { usedAt: authorizedAt },
    });
    if (!claimed.count) throw new DomainError('ACTIVITY_PLAN_EXPIRED', '这份活动发送方案已过期', 409);
    let request = original;
    if (proof.action === 'rework') {
      const requestId = `activity-rework-${commandDigest(proof.operationId).slice(0, 32)}`;
      request = await tx.workRequest.upsert({
        where: { ownerId_requestId: { ownerId: actor.id, requestId } },
        create: {
          ownerId: actor.id, requestId,
          requestHash: commandDigest({ requestId, sourceKind: original.sourceKind, sourceTaskId: original.sourceTaskId,
            sourceConversationId: original.sourceConversationId, sourceMessageId: original.sourceMessageId,
            brief: JSON.parse(original.briefJson), target: JSON.parse(original.targetJson), tracking: 'activity', previousRequestId: original.id }),
          sourceKind: original.sourceKind, sourceTaskId: original.sourceTaskId,
          sourceConversationId: original.sourceConversationId, sourceMessageId: original.sourceMessageId,
          sourceRevision: original.sourceRevision, sourceSnapshotJson: original.sourceSnapshotJson,
          briefJson: original.briefJson, briefHash: original.briefHash,
          targetNodeId: original.targetNodeId, targetLocationId: original.targetLocationId, targetHarness: original.targetHarness,
          targetJson: original.targetJson, tracking: 'activity', groupId: original.groupId,
          previousRequestId: original.id, createdAt: authorizedAt,
        },
        update: {},
      });
    }
    const ids = dispatchCommandIds(proof.operationId);
    const target = JSON.parse(request.targetJson) as Record<string, unknown>;
    const authorization = {
      ownerId: actor.id, workspaceId: proof.workspaceId, nodeId: target.nodeId, locationId: target.locationId,
      path: target.path ?? null, projectId: target.projectId ?? null,
      pairingRevision: target.pairingRevision ?? null, harness: target.harness ?? request.targetHarness,
    };
    const outbox = await tx.harnessDispatch.create({ data: {
      workRequestId: request.id, ownerId: actor.id, operationId: proof.operationId,
      conversationId: request.sourceConversationId ?? '', sourceMessageId: request.sourceMessageId ?? request.id,
      targetJson: request.targetJson, inputJson: JSON.stringify(proof), authorizationJson: JSON.stringify(authorization),
      requestHash: request.requestHash, briefHash: request.briefHash, workspaceId: proof.workspaceId,
      sessionId: proof.sessionId, pinnedSession: proof.pinnedSession, authorizedAt, authorizationId: plan.id,
      authorizationHash: plan.planHash, startCommandId: ids.startCommandId, sendCommandId: ids.sendCommandId,
      state: 'pending_session', createdAt: authorizedAt, updatedAt: authorizedAt,
    } });
    return { id: outbox.id, workRequestId: request.id };
  });
  await processWorkDispatch(result.id);
  const receipt = await readWorkReceipt(actor, result.workRequestId);
  return { planId, workRequestId: result.workRequestId, ...receipt };
}
