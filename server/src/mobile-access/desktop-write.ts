import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { commandDigest, executeInTransaction, runSerializedCommand, type Command } from '../application/commands.js';
import type { Actor } from '../application/security.js';
import { currentSyncSeq } from '../application/sync-log.js';
import { verifyWorkWorkspace } from '../application/work-record-authority.js';
import { publishWorkspaceChange } from '../application/workspace-events.js';
import type { Db } from '../application/workspace-store.js';
import { decodeMobileRequest, mobileError, mobileResponseSchema, type MobileRequest, type MobileResponse } from './protocol.js';
import type { Device } from './trust-store.js';

type Grant = Readonly<Device> & { writeLists?: string[] };
type Submit = Extract<MobileRequest, { op: 'task.submit' }>;
const receipt = z.object({
  internalScope: z.literal('mobile-task-v1'),
  scopeRevision: z.number().int().positive(),
  browser: z.string(),
  listId: z.string(),
  taskId: z.string(),
  revision: z.number().int().positive(),
}).strict();

const mutation = z.object({
  id: z.string(), revision: z.number().int().positive(), topicId: z.string().nullable(),
  meta: z.object({ changeId: z.string(), affectedTaskIds: z.array(z.string()).length(1) }),
});

class Refused extends Error {
  constructor(readonly code: 'NOT_ALLOWED' | 'REVISION_CONFLICT' | 'REQUEST_ID_CONFLICT' | 'NOT_FOUND' = 'NOT_ALLOWED') {
    super(code);
  }
}

// A foreign or deleted task must look like an unknown task. Never resolve
// "inbox" as a real topic, including when a database has a topic with that ID.
async function visible(tx: Db, taskId: string, allowed: string[]) {
  const row = await tx.task.findFirst({
    where: { id: taskId, deletedAt: null, OR: [
      { topicId: { in: allowed.filter(id => id !== 'inbox') }, topic: { archivedAt: null } },
      ...(allowed.includes('inbox') ? [{ topicId: null }] : []),
    ] },
    select: { topicId: true, revision: true, status: true, parentId: true, recurrenceRule: true },
  });
  if (!row) throw new Refused();
  return { ...row, listId: row.topicId ?? 'inbox' };
}

async function plan(tx: Db, input: Submit['command'], allowed: string[]): Promise<{ command: Command; listId: string; taskId: string }> {
  if (input.action === 'create') {
    const { listId, title } = input;
    const topicId = listId === 'inbox' ? null : listId;
    if (!allowed.includes(listId) || (topicId && !await tx.topic.findFirst({
      where: { id: topicId, archivedAt: null }, select: { id: true },
    }))) throw new Refused();
    const taskId = randomUUID();
    return { taskId, listId, command: { kind: 'task.create', entityId: taskId, input: { topicId, title } } };
  }
  const { taskId, expectedRevision } = input;
  const row = await visible(tx, taskId, allowed);
  if (row.revision !== expectedRevision || row.status === 'done') throw new Refused('REVISION_CONFLICT');
  // Completing a subtask touches its parent. Recurrence creates a successor.
  // Neither effect is authorized by this single-task operation.
  if (row.parentId || row.recurrenceRule || await tx.task.findFirst({
    where: { parentId: taskId, deletedAt: null, status: { not: 'done' } }, select: { id: true },
  })) throw new Refused();
  return { taskId, listId: row.listId, command: { kind: 'task.update', targetId: taskId, expectedRevision, input: { status: 'done' } } };
}

/** Only an authenticated local channel supplies the grant and live authorization
 * check. No wire field can select an actor, a command kind or another workspace. */
export async function writeMobileFrame(
  frame: string, device: Grant, valid: () => boolean, workspaceId: string,
): Promise<MobileResponse> {
  const request = decodeMobileRequest(frame);
  if (request.op === 'error') return request;
  const { requestId, v } = request;
  const denied = mobileError('NOT_ALLOWED', requestId);
  if (request.op !== 'task.submit' && request.op !== 'receipt.read') return denied;
  const allowed = device.lists.filter(id => device.writeLists?.includes(id));
  if (!allowed.length) return denied;
  const { id, revision, browser } = device;
  const guard = (listId?: string) => {
    if (valid() !== true || device.id !== id || device.revision !== revision || device.browser !== browser ||
      (listId && (!device.lists.includes(listId) || !device.writeLists?.includes(listId)))) throw new Refused();
  };
  const submissionId = request.op === 'task.submit' ? requestId : request.submissionId;
  // Keep the namespace stable across grant changes: a regrant must never
  // transform a stale retry into a fresh write.
  const actorId = 'mobile:' + commandDigest([workspaceId, id]);
  const key = { actorId, requestId: submissionId };
  const result = (taskId: string, revision: number) =>
    mobileResponseSchema.parse({ v, op: 'receipt.result', requestId, submissionId, taskId, revision });
  try {
    guard();
    const outcome = await runSerializedCommand(async tx => {
      guard();
      await verifyWorkWorkspace(workspaceId, tx);
      if (await tx.syncState.findUnique({ where: { id: 'local' }, select: { id: true } })) throw new Refused();
      const found = await tx.requestReceipt.findUnique({ where: { actorId_requestId: key } });
      if (found) {
        const saved = receipt.parse(JSON.parse(found.response));
        if (saved.scopeRevision !== revision || saved.browser !== commandDigest(browser) || !allowed.includes(saved.listId)) throw new Refused();
        const live = await visible(tx, saved.taskId, [saved.listId]);
        if (live.revision < saved.revision) throw new Refused();
        guard(saved.listId);
        if (request.op === 'task.submit' && found.requestHash !== commandDigest(request.command)) throw new Refused('REQUEST_ID_CONFLICT');
        return { response: result(saved.taskId, saved.revision), listId: saved.listId };
      }
      if (request.op === 'receipt.read') throw new Refused('NOT_FOUND');
      const { command, taskId, listId } = await plan(tx, request.command, allowed);
      const actor: Actor = {
        kind: 'internal', id: actorId, revision, autoActions: [],
        includeInbox: listId === 'inbox', topicIds: listId === 'inbox' ? [] : [listId],
      };
      guard(listId);
      const applied = mutation.parse(await executeInTransaction(tx, actor, command, { source: 'user', requestId }));
      if (applied.id !== taskId || applied.meta.affectedTaskIds[0] !== taskId || (applied.topicId ?? 'inbox') !== listId) throw new Refused();
      const response = result(taskId, applied.revision);
      const saved = receipt.parse({
        internalScope: 'mobile-task-v1', scopeRevision: revision, browser: commandDigest(browser),
        listId, taskId, revision: applied.revision,
      });
      await tx.requestReceipt.create({ data: {
        ...key, requestHash: commandDigest(request.command), response: JSON.stringify(saved), createdAt: new Date().toISOString(),
      } });
      // Throw inside the transaction to roll back the task, audit, sync log
      // and receipt together if the channel lost its grant while writing.
      guard(listId);
      return { response, listId, meta: applied.meta };
    });
    if (outcome.meta) {
      publishWorkspaceChange({ kind: 'applied', ...outcome.meta, syncSeq: await currentSyncSeq() });
    }
    guard(outcome.listId);
    return outcome.response;
  } catch (error) {
    // No raw exception, preview, actor, task text or receipt body crosses the wire.
    if (error instanceof Refused) {
      try { guard(); } catch { return denied; }
      return mobileError(error.code, requestId);
    }
    return denied;
  }
}
