import { Prisma, type WorkAttempt, type WorkRequest } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { runSerializedCommand } from './commands.js';
import { assertOwner, assertTopicAccess, type Actor } from './security.js';
import { aiHistory } from './orchestration/history.js';
import { isOnline } from './orchestration/nodes.js';
import { finalResultMatches, readStoredFinalResult } from './work-activity-final-result.js';
import { frozenWorkRequestDto, persistWorkRequest } from './work-requests.js';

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
      // evidence that this attempt completed.
      attempts: await Promise.all(row.attempts.map(async (attempt) => ({
        id: attempt.id, sequence: attempt.sequence, sessionId: attempt.sessionId, commandId: attempt.commandId,
        createdAt: attempt.createdAt, finalResult: await attemptFinalResult(db, attempt),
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
