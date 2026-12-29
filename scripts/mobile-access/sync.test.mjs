import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { verifyMobileAccess } from '../../client/src/mobile/offline.ts';
import { syncTasks } from '../../client/src/mobile/sync.ts';

// Simulate delayed list invalidation from the desktop. The real store,
// receipt handling, pagination, subscription checks and scheduling are used.
async function fixture(t) {
  const { indexedDB, document } = globalThis;
  globalThis.indexedDB = new IDBFactory();
  globalThis.document = { hidden: false };
  t.after(() => Object.assign(globalThis, { indexedDB, document }));
  const identity = { desktop: '04' + 'a'.repeat(128), workspace: 'b'.repeat(64), device: 'c'.repeat(64) };
  const store = await verifyMobileAccess(identity, {
    v: 1, op: 'granted', device: identity.device, revision: 1, lists: ['inbox', 'other'], writeLists: ['inbox'],
  });
  const frames = [];
  const task = { id: 'a', listId: 'inbox', title: 'first', completed: false, revision: 1 };
  const state = { task, frames, store, deny: false, progress: [] };
  let watch, subscribed, readsLeft = 1, next = Promise.withResolvers();
  const link = {
    watch(fn) { watch = fn; },
    async request(text) {
      const { op, requestId, listId, afterId } = JSON.parse(text);
      frames.push([op, listId, afterId]);
      const base = { v: 1, requestId };
      if (op === 'tasks.subscribe') {
        if (state.deny) return { ...base, op: 'error', code: 'NOT_ALLOWED' };
        if (listId === 'inbox') {
          subscribed = task.revision;
          state.onSubscribe?.(watch);
        }
        return { ...base, op: 'tasks.subscribed', listId };
      }
      if (op === 'task.submit') {
        task.completed = true;
        task.revision++;
        return { ...base, op: 'receipt.result', submissionId: requestId, taskId: 'a', revision: task.revision };
      }
      assert.equal(op, 'tasks.list');
      const page = { ...base, op: 'tasks.page', listId, name: listId, tasks: [], next: null };
      if (listId === 'inbox') {
        page.tasks.push(afterId ? { ...task, id: 'b' } : { ...task });
        if (!afterId) page.next = 'a';
        if (subscribed !== task.revision) {
          subscribed = task.revision;
          watch('inbox');
        }
        if (afterId) state.onSecondPage?.(id => {
          if (id === 'inbox') subscribed = task.revision;
          watch(id);
        });
      }
      return page;
    },
  };
  const sync = syncTasks(store, link, event => {
    if (event !== 'queue') state.progress.push([event, frames.at(-1)[1], frames.at(-1)[2]]);
    if (event === 'read' && --readsLeft === 0) next.resolve();
  }, err => next.reject(err));
  t.after(() => sync.stop());
  await next.promise;
  frames.length = 0;
  await store.complete('a');
  state.submit = async (passes = 1) => {
    next = Promise.withResolvers();
    readsLeft = passes;
    sync.refresh();
    const timeout = setTimeout(() => next.reject(Error('Missing full read after notification')), 1500);
    try { await next.promise; } finally { clearTimeout(timeout); }
    // Wait behind an already scheduled pass in the same IndexedDB queue.
    await store.snapshot();
  };
  return state;
}

test('publish the complete inbox early without reporting a finished refresh before the other list', async t => {
  const flow = await fixture(t);
  assert.deepEqual(flow.progress, [['partial', 'inbox', 'a'], ['read', 'other', undefined]]);
});

test('one write refreshes the subscription once, without fetching the same pages twice', async t => {
  const flow = await fixture(t);
  flow.onSubscribe = notify => notify('inbox');
  await flow.submit();
  assert.deepEqual(flow.frames.map(([op, list]) => [op, list]), [
    ['task.submit', undefined], ['tasks.subscribe', 'inbox'],
    ['tasks.list', 'inbox'], ['tasks.list', 'inbox'], ['tasks.list', 'other'],
  ]);
  const snapshot = await flow.store.snapshot();
  assert.equal(snapshot.pending, 0);
  assert.ok(snapshot.lists[0].tasks[0].completed);
});

test('a notification before page one is covered, a concurrent edit during paging must trigger another full read', async t => {
  const flow = await fixture(t);
  flow.onSubscribe = notify => notify('inbox');
  flow.onSecondPage = notify => {
    flow.onSecondPage = undefined;
    flow.task.title = 'changed on desktop';
    flow.task.revision++;
    notify('inbox');
    notify('unshared');
  };
  await flow.submit(2);
  const snapshot = await flow.store.snapshot();
  assert.equal(snapshot.lists[0].tasks[0].title, 'changed on desktop');
  assert.equal(flow.frames.filter(([op, id]) => op === 'tasks.list' && id === 'inbox').length, 4);
  assert.equal(flow.frames.filter(([op]) => op === 'task.submit').length, 1);
  assert.ok(!flow.frames.some(([, id]) => id === 'unshared'));
});

test('loss of authorization on a renewed subscription stops the read without resending the write', async t => {
  const flow = await fixture(t);
  flow.deny = true;
  await assert.rejects(flow.submit(), /LIST_DENIED/);
  assert.deepEqual(flow.frames.map(([op]) => op), ['task.submit', 'tasks.subscribe']);
});
