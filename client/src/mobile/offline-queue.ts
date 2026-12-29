import {
  MOBILE_PROTOCOL_VERSION as v, mobileRequestSchema, mobileTaskSchema,
  type MobileRequest, type MobileResponse, type MobileTask,
} from '../../../server/src/mobile-access/protocol.js';
import type { Access, Problem, Queued, Replica, SavedList, SavedQuestion } from './offline-storage.js';

export const MOBILE_OFFLINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
type Delivery = 'local' | 'sending' | 'confirmed' | 'attention';
type Projected = MobileTask & { state: Delivery; problem?: Problem };
type Change = Queued & { state: Exclude<Delivery, 'confirmed'> };
export type MobileSnapshot = {
  scopeId: string;
  questions: SavedQuestion[];
  status: 'ready' | 'expired' | 'empty';
  updatedAt: number | null;
  grant: Access;
  lists: Array<Omit<SavedList, 'tasks'> & { tasks: Projected[] }>;
  pending: number;
  changes: Change[];
  error: string | null;
};

function fresh(list: SavedList, now: number) {
  return now >= list.updatedAt && now - list.updatedAt < MOBILE_OFFLINE_TTL_MS;
}

export function project(data: Replica, sending: string | undefined, error: string | null): MobileSnapshot {
  const now = Date.now();
  const lists: MobileSnapshot['lists'] = data.lists.filter(list => fresh(list, now)).map(list => ({
    ...list, tasks: list.tasks.map(task => ({ ...task, state: 'confirmed' })),
  }));
  const changes: Change[] = [];
  for (const item of data.queue) {
    const list = lists.find(list => list.id === item.listId);
    if (!list) continue;
    const state = item.problem ? 'attention' : sending === item.requestId ? 'sending' : 'local';
    changes.push({ ...item, state });
    if (item.action === 'create') {
      list.tasks.push({
        id: item.taskId, listId: list.id, title: item.title, revision: 1, completed: false, state, problem: item.problem,
      });
    } else {
      const task = list.tasks.find(task => task.id === item.taskId);
      if (!task) continue;
      if (!item.problem) task.completed = true;
      if (task.state !== 'sending' && task.state !== 'attention') {
        task.state = state;
        task.problem = item.problem;
      }
    }
  }
  return {
    scopeId: data.generation,
    questions: (data.questions ?? []).filter(input => data.grant.questionLists.includes(input.listId) &&
      lists.some(list => list.id === input.listId && list.tasks.some(row => row.id === input.taskId))),
    status: lists.length ? 'ready' : data.lists.length ? 'expired' : 'empty',
    updatedAt: data.lists.length ? Math.max(...data.lists.map(list => list.updatedAt)) : null,
    grant: data.grant, lists, changes, pending: data.queue.length,
    error: error ?? changes.find(item => item.problem)?.problem ?? null,
  };
}

function writable(data: Replica, listId: string) {
  if (!data.grant.writeLists.includes(listId)) throw Error('READ_ONLY');
  const list = data.lists.find(list => list.id === listId);
  if (!list) throw Error('NOT_READY');
  if (!fresh(list, Date.now())) throw Error('EXPIRED');
  return list;
}

export function replace(data: Replica, id: string, name: string, tasks: MobileTask[]) {
  if (!data.grant.lists.includes(id)) throw Error('ACCESS_CHANGED');
  const checked = mobileTaskSchema.array().safeParse(tasks);
  if (typeof name !== 'string' || name.length > 256 || !checked.success ||
      checked.data.some(task => task.listId !== id)) throw Error('INVALID_RESPONSE');
  const ids = new Set(checked.data.map(task => task.id));
  if (ids.size !== tasks.length) throw Error('INVALID_RESPONSE');
  const list = { id, name, tasks: checked.data, updatedAt: Date.now() };
  // One task belongs to one list. Never move a pending completion to the new list.
  data.lists = data.lists.filter(item => item.id !== id);
  for (const other of data.lists) other.tasks = other.tasks.filter(task => !ids.has(task.id));
  data.lists.push(list);
  if (data.questions) data.questions = data.questions.filter(input =>
    input.listId === id ? ids.has(input.taskId) : !ids.has(input.taskId));
  data.lists.sort((a, b) => data.grant.lists.indexOf(a.id) - data.grant.lists.indexOf(b.id));
  for (const item of data.queue) {
    // A sent completion may be the reason the revision changed. Check its receipt first.
    if (item.action !== 'complete' || item.expectedRevision === null || item.problem || item.sent) continue;
    if (item.listId !== id && ids.has(item.taskId)) item.problem = 'NOT_ALLOWED';
    else if (item.listId === id) item.problem = staleCompletion(data, item);
  }
  data.receipts = data.receipts.filter(item => list.updatedAt - item.at < MOBILE_OFFLINE_TTL_MS);
}

export type ConfirmedTask = Pick<MobileTask, 'id' | 'revision'> & { task?: MobileTask };

/** One confirmed Web write is not a full read. Keep the original expiry,
 * never create a partial list, and leave unacknowledged changes in the queue. */
export function mergeConfirmed(data: Replica, change: ConfirmedTask) {
  const { id, revision } = change;
  const task = change.task && mobileTaskSchema.parse(change.task);
  if (task && (task.id !== id || task.revision !== revision)) throw Error('INVALID_RESPONSE');
  const source = data.lists.find(list => list.tasks.some(item => item.id === id));
  const previous = source?.tasks.find(item => item.id === id);
  if (previous && previous.revision >= revision) return;
  const target = task && data.grant.lists.includes(task.listId)
    ? data.lists.find(list => list.id === task.listId && fresh(list, Date.now())) : undefined;
  if (source && previous) {
    if (source === target && task) source.tasks[source.tasks.indexOf(previous)] = task;
    else source.tasks = source.tasks.filter(item => item.id !== id);
  }
  if (target && task && target !== source) target.tasks.push(task);
  if (data.questions) data.questions = data.questions.filter(item => item.taskId !== id || item.listId === target?.id);
  for (const item of data.queue) {
    if (item.taskId !== id || item.action !== 'complete' || item.expectedRevision === null || item.problem || item.sent) continue;
    item.problem = task && task.listId !== item.listId ? 'NOT_ALLOWED' : staleCompletion(data, item);
  }
}

export function create(data: Replica, listId: string, title: string) {
  writable(data, listId);
  const requestId = crypto.randomUUID();
  const parsed = mobileRequestSchema.safeParse({ v, op: 'task.submit', requestId, command: { action: 'create', title, listId } });
  if (!parsed.success) throw Error('INVALID_INPUT');
  // A colon is outside the protocol's server id alphabet.
  const taskId = 'local:' + requestId;
  data.queue.push({ requestId, listId, taskId, action: 'create', title, sent: false });
  return taskId;
}

export function complete(data: Replica, id: string) {
  const receipt = data.receipts.find(row => 'local:' + row.submissionId === id);
  const taskId = receipt?.taskId ?? id;
  const draft = data.queue.find(item => item.action === 'create' && item.taskId === taskId);
  const listId = draft?.listId ?? data.lists.find(list => list.tasks.some(task => task.id === taskId))?.id;
  if (!listId) throw Error('NOT_READY');
  const task = writable(data, listId).tasks.find(row => row.id === taskId);
  if (draft?.problem) throw Error('DEPENDENCY_FAILED');
  if (task?.completed || data.queue.some(item => item.action === 'complete' && item.taskId === taskId)) return;
  data.queue.push({
    requestId: crypto.randomUUID(), action: 'complete', listId, taskId, sent: false,
    expectedRevision: receipt?.revision ?? task?.revision ?? null,
  });
}

export function discard(data: Replica, requestId: string) {
  const item = data.queue.find(row => row.requestId === requestId);
  if (!item) return;
  data.queue = data.queue.filter(row => row !== item && !(item.action === 'create' && row.taskId === item.taskId));
}

function staleCompletion(data: Replica, item: Extract<Queued, { action: 'complete' }>): Problem | undefined {
  const task = data.lists.find(list => list.id === item.listId)?.tasks.find(task => task.id === item.taskId);
  if (!task) return 'NOT_FOUND';
  if (task.revision !== item.expectedRevision || task.completed) return 'REVISION_CONFLICT';
}

export function refuse(data: Replica, item: Queued, problem: Problem) {
  item.problem = problem;
  if (item.action === 'create') {
    for (const other of data.queue) {
      if (other.action === 'complete' && other.taskId === item.taskId) other.problem = 'DEPENDENCY_FAILED';
    }
  } else if (problem === 'NOT_ALLOWED' || problem === 'NOT_FOUND') {
    const list = data.lists.find(row => row.id === item.listId);
    if (list) list.tasks = list.tasks.filter(task => task.id !== item.taskId);
  }
}

export function prepare(data: Replica, requestId: string, missing: boolean): MobileRequest | undefined {
  const item = data.queue.find(row => row.requestId === requestId);
  if (!item || item.problem) return;
  if (!data.grant.writeLists.includes(item.listId)) throw Error('ACCESS_CHANGED');
  if (item.sent && !missing) return { v, op: 'receipt.read', requestId: crypto.randomUUID(), submissionId: requestId };
  if (item.action === 'complete') {
    if (item.expectedRevision === null) return;
    const problem = staleCompletion(data, item);
    if (problem) { refuse(data, item, problem); return; }
  }
  const command = item.action === 'create'
    ? { action: 'create', listId: item.listId, title: item.title }
    : { action: 'complete', taskId: item.taskId, expectedRevision: item.expectedRevision };
  const frame = mobileRequestSchema.safeParse({ v, requestId, op: 'task.submit', command });
  if (!frame.success) throw Error('INVALID_INPUT');
  item.sent = true;
  return frame.data;
}

export function accept(data: Replica, item: Queued, receipt: Extract<MobileResponse, { op: 'receipt.result' }>) {
  const { taskId, revision, submissionId } = receipt;
  if (submissionId !== item.requestId ||
      (item.action === 'complete' && (taskId !== item.taskId ||
        item.expectedRevision === null || revision <= item.expectedRevision)) ||
      data.lists.some(list => list.id !== item.listId && list.tasks.some(task => task.id === taskId))) {
    return refuse(data, item, 'INVALID_RESPONSE');
  }
  const list = data.lists.find(row => row.id === item.listId);
  const task = list?.tasks.find(task => task.id === taskId);
  if (item.action === 'create') {
    if (!task) list?.tasks.push({ id: taskId, listId: item.listId, title: item.title, completed: false, revision });
    for (const next of data.queue) {
      if (next.action !== 'complete' || next.taskId !== item.taskId) continue;
      next.taskId = taskId;
      next.expectedRevision = revision;
    }
  } else if (task && task.revision <= revision) {
    task.completed = true;
    task.revision = revision;
  }
  data.receipts.push({ submissionId, taskId, revision, at: Date.now() });
  data.queue = data.queue.filter(row => row !== item);
}
