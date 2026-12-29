import { mobileTaskSchema, type MobileTask } from '../../../server/src/mobile-access/protocol.js';
import type { MobileStore } from './offline.js';
import type { ConfirmedTask } from './offline-queue.js';
import { readTaskPages } from './sync.js';

// Only Mac task receipts qualify. Never copy the task DTO, its description,
// attachments, nested topic, or an optimistic edit into the offline store.
function confirmedTask(method: string, path: string, data: unknown, lists: string[]): ConfirmedTask | undefined {
  if (!data || typeof data !== 'object') return;
  const row = data as Record<string, unknown>;
  const route = path.split('?')[0];
  if (typeof row.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.id)) return;
  const removed = method === 'DELETE' && route === '/api/tasks/' + row.id;
  if (!removed && !(method === 'POST' && route === '/api/tasks') &&
      !(method === 'PATCH' && route === '/api/tasks/' + row.id) &&
      !(method === 'POST' && route === '/api/trash/tasks/' + row.id + '/restore')) return;
  if (removed ? !row.deletedAt : row.deletedAt !== null) return;
  if (row.topicId !== null && typeof row.topicId !== 'string') return;
  if (!['todo', 'doing', 'blocked', 'done'].includes(String(row.status))) return;
  const parsed = mobileTaskSchema.safeParse({
    id: row.id, revision: row.revision, listId: row.topicId ?? 'inbox', title: row.title, completed: row.status === 'done',
    dueDate: row.dueDate, scheduledStart: row.scheduledStart, scheduledEnd: row.scheduledEnd,
  });
  if (!parsed.success) return;
  const { id, revision, listId } = parsed.data;
  return removed || !lists.includes(listId) ? { id, revision } : { id, revision, task: parsed.data };
}

// A write can finish while earlier pages of a list are already on the phone.
// Apply those receipts before the atomic replace, without another download.
function reconcile(id: string, tasks: MobileTask[], changes: Map<string, ConfirmedTask>) {
  if (!changes.size) return tasks;
  const result = tasks.filter(task => (changes.get(task.id)?.revision ?? 0) <= task.revision);
  const kept = new Set(result.map(task => task.id));
  for (const change of changes.values()) {
    if (change.task?.listId === id && !kept.has(change.id)) result.push(change.task);
  }
  return result;
}

export function workspaceSnapshot(store: MobileStore, lists: string[],
  send: (request: Request) => Promise<Response>, signal: AbortSignal) {
  const revisions = new Map<string, number>();
  let reading: Map<string, ConfirmedTask> | undefined;
  async function observe(method: string, path: string, data: unknown) {
    if (signal.aborted) return;
    const change = confirmedTask(method, path, data, lists);
    if (!change || (revisions.get(change.id) ?? 0) >= change.revision) return;
    // Remember only revision numbers after a move or deletion so that a late
    // earlier reply cannot bring the task back.
    revisions.set(change.id, change.revision);
    reading?.set(change.id, change);
    await store.mergeConfirmed(change);
  }
  async function refresh() {
    try {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const guard = () => { if (signal.aborted || document.hidden) throw Error('DISCONNECTED'); };
      const saved = new Map((await store.snapshot()).lists.map(item => [item.id, item.updatedAt]));
      for (const id of lists) {
        guard();
        // Don't replay a whole task archive for every foreground reconnect.
        const age = Date.now() - (saved.get(id) ?? 0);
        if (age >= 0 && age < 5 * 60_000) continue;
        const changes = reading = new Map<string, ConfirmedTask>();
        await readTaskPages({
          replaceList: (id, name, tasks) => store.replaceList(id, name, reconcile(id, tasks, changes)),
        }, id, guard, async request => {
          const response = await send(new Request(location.origin + '/api/v1/paired/offline', {
            signal, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
          }));
          if (!response.ok) throw Error('READ_FAILED');
          return response.json();
        });
        reading = undefined;
      }
    } catch { /* Retain the last complete lists, with their original expiry. */ }
    finally { reading = undefined; }
  }
  return { observe, refresh };
}
