import { mobileResponseSchema, type MobileTask } from '../../../server/src/mobile-access/protocol.js';
import { browserIdentity, type Conversation } from './identity.js';
import type { MobileStore } from './offline.js';

// One ordered WebRTC channel for subscriptions, receipts and task pages.
// Coalesce further changes while a request is in flight. No global change feed.
export type SyncUpdate = 'queue' | 'partial' | 'read';
export function syncTasks(store: MobileStore, link: Conversation, notify: (source: SyncUpdate) => void, fail: (error: unknown) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const subscribed = new Set<string>();
  const dirty = new Set<string>();
  let running = false, all = false, replay = false, recheck = false;
  function guard() {
    if (signal.aborted || link.closed) throw Error('DISCONNECTED');
  }
  async function subscribe(listId: string) {
    guard();
    const requestId = crypto.randomUUID();
    const reply = mobileResponseSchema.parse(await link.request(JSON.stringify({
      v: 1, requestId, op: 'tasks.subscribe', listId, after: 0,
    })));
    guard();
    if (reply.op !== 'tasks.subscribed' || reply.requestId !== requestId || reply.listId !== listId) {
      throw Error(reply.op === 'error' && reply.code === 'NOT_ALLOWED' ? 'LIST_DENIED' : 'READ_FAILED');
    }
    subscribed.add(listId);
  }
  async function read(listId: string, renew: boolean) {
    if (renew || !subscribed.has(listId)) await subscribe(listId);
    // The upcoming full read covers notifications received before page one.
    // Never clear an invalidation that arrives while the pages are in flight.
    dirty.delete(listId);
    await readTaskPages(store, listId, guard, request => link.request(JSON.stringify(request)));
  }
  async function run() {
    if (running || signal.aborted || document.hidden) return;
    running = true;
    try {
      while ((replay || dirty.size || all) && !document.hidden) {
        guard();
        const { grant, changes } = await store.snapshot();
        const renew = new Set<string>();
        if (recheck) {
          recheck = false;
          const current = await browserIdentity().catch(() => undefined);
          guard();
          if (current?.device !== grant.device) throw Error('DISCONNECTED');
          // The desktop checks the workspace, device and current grant revision
          // on every subscription. Keep a working data channel if signaling is down.
          await subscribe(grant.lists[0]);
          if (document.hidden || recheck) continue;
        }
        if (replay) {
          replay = false;
          await store.flush(request => {
            guard();
            if (document.hidden) throw Error('DISCONNECTED');
            // The desktop coalesces workspace events. Refresh its subscription
            // baseline after the write, before reading the list, so the later
            // notification for our own edit needn't trigger a second download.
            if (request.op === 'task.submit') {
              const change = changes.find(item => item.requestId === request.requestId);
              if (change) renew.add(change.listId);
            }
            return link.request(JSON.stringify(request));
          }, { signal, onChange: () => notify('queue') });
        }
        const ids = all ? grant.lists : grant.lists.filter(id => dirty.has(id));
        all = false;
        for (const [index, id] of ids.entries()) {
          await read(id, renew.has(id));
          // The inbox is useful immediately. Publish only complete lists and
          // batch the rest so a large workspace does not block first use.
          if (index + 1 < ids.length && index % 8 === 0) {
            guard();
            notify('partial');
          }
        }
        guard();
        notify('read');
      }
    } catch (error) { if (!signal.aborted && !link.closed) fail(error); }
    finally { running = false; }
  }
  function refresh() {
    replay = all = true;
    void run();
  }
  link.watch(id => { if (subscribed.has(id)) { dirty.add(id); void run(); } });
  refresh();
  return { refresh, resume() { recheck = true; refresh(); }, stop() { controller.abort(); link.watch(undefined); } };
}

export async function readTaskPages(store: Pick<MobileStore, 'replaceList'>, listId: string, guard: () => void,
  requestPage: (request: unknown) => Promise<unknown>) {
  const tasks: MobileTask[] = [];
  let afterId: string | undefined;
  while (true) {
    guard();
    const requestId = crypto.randomUUID();
    const reply = mobileResponseSchema.parse(await requestPage({
      v: 1, requestId, listId, op: 'tasks.list', afterId,
    }));
    guard();
    if (reply.requestId !== requestId || !('listId' in reply) || reply.listId !== listId) {
      throw Error(reply.op === 'error' && reply.code === 'NOT_ALLOWED' ? 'LIST_DENIED' : 'READ_FAILED');
    }
    if (reply.op !== 'tasks.page' || reply.tasks.some(task => task.listId !== listId)) throw Error('READ_FAILED');
    tasks.push(...reply.tasks);
    if (!reply.next) return store.replaceList(listId, reply.name, tasks);
    if (reply.next !== tasks[tasks.length - 1]?.id || (afterId && reply.next <= afterId)) throw Error('READ_FAILED');
    afterId = reply.next;
  }
}
