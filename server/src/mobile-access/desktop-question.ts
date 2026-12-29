import { existsSync } from 'node:fs';
import { commandDigest, runSerializedCommand } from '../application/commands.js';
import { isDesktopPackage, isServerMode } from '../application/desktop-paths.js';
import { answerResultSchema } from '../application/library/schema.js';
import { syncBindingPath } from '../application/sync-replica.js';
import { verifyWorkWorkspace } from '../application/work-record-authority.js';
import type { Db } from '../application/workspace-store.js';
import { mobileQuestionActor, mobileQuestionPrefix, prepareMobileQuestion, taskAnswerFields } from '../routes/task-question.js';
import { runtimeEnv } from '../shared/runtime-env.js';
import { decodeMobileRequest, MAX_MOBILE_FRAME_BYTES, mobileError, mobileResponseSchema, type MobileResponse } from './protocol.js';
import type { Device } from './trust-store.js';

type Grant = Readonly<Device> & { questionLists?: string[] };
type Failure = 'NOT_ALLOWED' | 'REVISION_CONFLICT' | 'MODEL_UNAVAILABLE' | 'QUESTION_FAILED';
class Refused extends Error {
  constructor(readonly code: Failure = 'NOT_ALLOWED') { super(code); }
}

export async function questionMobileFrame(
  frame: string, device: Grant, valid: () => boolean, workspaceId: string,
): Promise<MobileResponse> {
  const request = decodeMobileRequest(frame);
  if (request.op === 'error') return request;
  const { v, requestId } = request;
  const denied = mobileError('NOT_ALLOWED', requestId);
  if (request.op !== 'question.ask') return denied;
  const { taskId, expectedRevision, question, includeNotes } = request;
  const { id, revision, browser } = device;
  const lists = device.lists.filter(list => device.questionLists?.includes(list));
  if (!lists.length) return denied;

  function live(listId?: string) {
    try {
      return valid() === true && device.id === id && device.revision === revision && device.browser === browser &&
        (!listId || device.lists.includes(listId) && device.questionLists?.includes(listId)) &&
        isDesktopPackage() && !isServerMode() && !runtimeEnv('SYNC_URL') && !runtimeEnv('SYNC_TOKEN') &&
        !existsSync(syncBindingPath());
    } catch { return false; }
  }

  async function selected(tx: Db) {
    if (!live()) throw new Refused();
    await verifyWorkWorkspace(workspaceId, tx);
    if (await tx.syncState.findUnique({ where: { id: 'local' }, select: { id: true } })) throw new Refused();
    const row = await tx.task.findFirst({
      where: { id: taskId, deletedAt: null, OR: [
        { topicId: { in: lists.filter(list => list !== 'inbox') }, topic: { archivedAt: null } },
        ...(lists.includes('inbox') ? [{ topicId: null }] : []),
      ] },
      select: { topicId: true, revision: true, title: true, description: includeNotes === true },
    });
    if (!row || !live(row.topicId ?? 'inbox')) throw new Refused();
    if (row.revision !== expectedRevision) throw new Refused('REVISION_CONFLICT');
    const notes = includeNotes ? row.description : undefined;
    if (row.title.length > 2000 || (notes && notes.length > 24_000)) throw new Refused('QUESTION_FAILED');
    return { title: row.title, notes, listId: row.topicId ?? 'inbox' };
  }

  function response(answer: string) {
    const value = mobileResponseSchema.parse({ v, op: 'question.result', requestId, taskId, answer });
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_MOBILE_FRAME_BYTES) throw new Refused('QUESTION_FAILED');
    return value;
  }

  const receipt = { actorId: mobileQuestionPrefix + commandDigest([workspaceId, id]), requestId };
  const answerId = mobileQuestionPrefix + commandDigest(receipt);
  const actorId = mobileQuestionActor(workspaceId);
  try {
    // Reserve once, before spending a model call. A duplicate after failure, crash
    // or disconnect cannot send again. An explicit new turn needs a fresh requestId.
    const turn = await runSerializedCommand(async tx => {
      const task = await selected(tx);
      const requestHash = commandDigest([request, revision, browser, task]);
      const found = await tx.requestReceipt.findUnique({ where: { actorId_requestId: receipt } });
      if (found) {
        if (found.requestHash !== requestHash) throw new Refused();
        const prior = await tx.libraryAnswer.findFirst({
          where: { id: answerId, actorId, requestKey: answerId, status: 'answered' },
          select: { resultJson: true },
        });
        if (!prior) throw new Refused('QUESTION_FAILED');
        const answer = answerResultSchema.parse(JSON.parse(prior.resultJson)).paragraphs.map(p => p.text).join('\n\n');
        return { ...task, cached: response(answer) };
      }
      await tx.requestReceipt.create({ data: {
        ...receipt, requestHash, response: JSON.stringify({ internalScope: 'mobile-question-v1', answerId }),
        createdAt: new Date().toISOString(),
      } });
      if (!live(task.listId)) throw new Refused();
      return { ...task, cached: null };
    });
    if (!live(turn.listId)) return denied;
    if (turn.cached) return turn.cached;
    const model = await prepareMobileQuestion().catch(() => null);
    if (!model) throw new Refused('MODEL_UNAVAILABLE');
    const recheck = async (tx: Db) => {
      const now = await selected(tx);
      if (now.listId !== turn.listId || now.title !== turn.title || now.notes !== turn.notes) throw new Refused('REVISION_CONFLICT');
    };
    // No database transaction is held open during model I/O.
    await runSerializedCommand(async tx => {
      await recheck(tx);
      const stored = await tx.appSetting.findUnique({ where: { id: 'default' }, select: { updatedAt: true } });
      if (stored?.updatedAt !== model.version) throw new Refused('MODEL_UNAVAILABLE');
    });
    if (!live(turn.listId)) return denied;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    const watcher = setInterval(() => { if (!live(turn.listId)) controller.abort(); }, 250).unref();
    let answer: string;
    try {
      answer = await model.send(turn.title, turn.notes, question, signal);
      signal.throwIfAborted();
    } catch { throw new Refused(live(turn.listId) ? 'QUESTION_FAILED' : 'NOT_ALLOWED'); }
    finally { clearInterval(watcher); }
    const result = response(answer);
    await runSerializedCommand(async tx => {
      await recheck(tx);
      await tx.libraryAnswer.create({ data: {
        id: answerId, actorId, requestKey: answerId, ...taskAnswerFields(taskId, question, answer),
      } });
      if (!live(turn.listId)) throw new Refused();
    });
    return live(turn.listId) ? result : denied;
  } catch (error) {
    if (error instanceof Refused && live()) return mobileError(error.code, requestId);
    return denied;
  }
}
