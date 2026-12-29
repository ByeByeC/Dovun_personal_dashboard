import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, beforeEach, afterEach } from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import {
  MOBILE_OFFLINE_TTL_MS, restoreMobileAccess, sealMobileAccess, verifyMobileAccess,
} from '../../client/src/mobile/offline.ts';
import { mobileRequestSchema } from '../../server/src/mobile-access/protocol.ts';
import { workspaceSnapshot } from '../../client/src/mobile/workspace-snapshot.ts';

const identity = { desktop: '04' + 'a'.repeat(128), workspace: 'b'.repeat(64), device: 'c'.repeat(64) };
const access = {
  v: 1, op: 'granted', device: identity.device, revision: 1, lists: ['inbox', 'project'], writeLists: ['inbox'],
};
const task = {
  id: 'existing', listId: 'inbox', title: 'private-work-item', completed: false, revision: 4,
  dueDate: '2027-02-03', scheduledStart: '2027-02-03T23:00:00Z', scheduledEnd: '2027-02-04T01:00:00Z',
};
const failure = (req, code) => ({ v: 1, op: 'error', requestId: req.requestId, code });
const receipt = (req, revision = 1, taskId = 'real-id') => ({
  v: 1, op: 'receipt.result', requestId: req.requestId,
  submissionId: req.submissionId ?? req.requestId, taskId, revision,
});
const verify = () => verifyMobileAccess(identity, access);
const restore = () => restoreMobileAccess(identity);
async function ready(tasks = []) {
  const store = await verify();
  await store.replaceList('inbox', 'Inbox', tasks);
  return store;
}

// Inspect the disposable test database only. Sealed entries are never available
// through a live store, including after a later grant to the same device.
async function sealedEntries() {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('dovun-mobile-tasks');
    req.onsuccess = () => resolve(req.result);
    req.onerror = reject;
  });
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction('sealed').objectStore('sealed').getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = reject;
    });
  } finally { db.close(); }
}

const original = globalThis.indexedDB;
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); });
afterEach(() => { globalThis.indexedDB = original; });

const webTask = {
  id: task.id, topicId: null, deletedAt: null, title: task.title, revision: task.revision, status: 'todo',
  dueDate: task.dueDate, scheduledStart: task.scheduledStart, scheduledEnd: task.scheduledEnd,
  description: 'not for this cache', tags: [{ name: 'private' }], children: [{ id: 'unrelated' }],
};
const taskPath = '/api/tasks/' + task.id;
const observer = (store, signal = new AbortController().signal) =>
  workspaceSnapshot(store, access.lists, () => assert.fail('unexpected download'), signal).observe;

test('confirmed Web writes cache only authorized task fields, without creating partial lists or renewing expiry', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = await ready();
  const save = observer(store);
  const first = now;
  now += 60_000;
  await save('POST', '/api/tasks', webTask);
  await save('POST', '/api/tasks', { ...webTask, id: 'other', topicId: 'project' });
  await save('POST', '/api/tasks', { ...webTask, id: 'outside', topicId: 'hidden' });
  await save('POST', '/api/v1/commands/preview', { ...webTask, id: 'preview' });
  await save('PATCH', taskPath, { ...webTask, id: 'different' });
  await save('PATCH', taskPath, { ...webTask, revision: 99, title: '' });
  await save('PATCH', taskPath, { ...webTask, revision: 5, title: 'renamed', status: 'done' });
  await save('PATCH', taskPath, webTask);
  const copy = await (await restore()).snapshot();
  assert.equal(copy.lists.length, 1);
  assert.equal(copy.updatedAt, first);
  assert.deepEqual(copy.lists[0].tasks, [{ ...task, revision: 5, title: 'renamed', completed: true, state: 'confirmed' }]);
  now = first + MOBILE_OFFLINE_TTL_MS;
  await save('PATCH', taskPath, { ...webTask, revision: 6 });
  assert.equal((await store.snapshot()).status, 'expired');
});

test('a move, deletion or late reply cannot bring back the old row or redirect a queued completion', async () => {
  const store = await ready([task]);
  await store.replaceList('project', 'Project', []);
  await store.complete(task.id);
  const save = observer(store);
  const moved = { ...webTask, revision: 5, topicId: 'project' };
  await save('PATCH', taskPath, moved);
  const copy = await store.snapshot();
  assert.deepEqual(copy.lists.map(list => list.tasks.map(task => task.id)), [[], [task.id]]);
  assert.equal(copy.changes[0].listId, 'inbox');
  assert.equal(copy.changes[0].problem, 'NOT_ALLOWED');
  await save('DELETE', taskPath, { ...moved, revision: 6, deletedAt: '2026-11-10T00:00:00Z' });
  await save('PATCH', taskPath, moved);
  assert.deepEqual((await store.snapshot()).lists.flatMap(list => list.tasks), []);
  await save('POST', '/api/trash/tasks/' + task.id + '/restore', { ...webTask, revision: 7 });
  assert.equal((await store.snapshot()).lists[0].tasks[0].revision, 7);
  await save('PATCH', taskPath, { ...webTask, revision: 8, topicId: 'outside', title: 'not shared' });
  assert.deepEqual((await store.snapshot()).lists.flatMap(list => list.tasks), []);
  await store.flush(() => assert.fail('conflicting completion was retried'));
  assert.equal((await store.snapshot()).pending, 1);
});

test('aborted, superseded and offline handles cannot copy a Web write into another connection', async () => {
  const store = await ready([task]);
  const controller = new AbortController();
  const closed = observer(store, controller.signal);
  controller.abort();
  await closed('PATCH', taskPath, { ...webTask, revision: 5 });
  await assert.rejects(observer(await restore())('PATCH', taskPath, { ...webTask, revision: 6 }), /ACCESS_CHANGED/);
  const next = await verify();
  await assert.rejects(observer(store)('PATCH', taskPath, { ...webTask, revision: 7 }), /ACCESS_CHANGED/);
  await observer(next)('PATCH', taskPath, { ...webTask, revision: 3 });
  assert.deepEqual((await next.snapshot()).lists[0].tasks, [{ ...task, state: 'confirmed' }]);
});

test('an older page arriving after Mac confirmation cannot undo edits, adds, or deletions during the first read', async t => {
  const { location, document } = globalThis;
  t.after(() => Object.assign(globalThis, { location, document }));
  globalThis.location = new URL('https://offline.invalid/');
  globalThis.document = { hidden: false };
  const store = await verify();
  let pages = 0;
  const cache = workspaceSnapshot(store, ['inbox'], async request => {
    const { requestId, listId, afterId } = await request.json();
    pages++;
    const page = { v: 1, op: 'tasks.page', listId, requestId, name: 'Inbox' };
    if (!afterId) return Response.json({ ...page, tasks: [task], next: task.id });
    await cache.observe('POST', '/api/tasks', { ...webTask, id: 'added' });
    await cache.observe('PATCH', taskPath, { ...webTask, title: 'newer', revision: 5 });
    await cache.observe('DELETE', '/api/tasks/gone', { ...webTask, id: 'gone', deletedAt: 'deleted', revision: 5 });
    assert.equal((await store.snapshot()).status, 'empty');
    return Response.json({ ...page, tasks: [{ ...task, id: 'gone' }], next: null });
  }, new AbortController().signal);
  await cache.refresh();
  assert.equal(pages, 2);
  const rows = (await store.snapshot()).lists[0].tasks;
  assert.deepEqual(rows.map(row => [row.id, row.title]).sort(), [['added', task.title], [task.id, 'newer']]);
});

test('an authenticated full list is required; projection cannot smuggle fields, lists or writes', async () => {
  assert.equal(await restore(), null);
  const store = await verify();
  assert.equal((await store.snapshot()).status, 'empty');
  await assert.rejects(store.create('inbox', 'first'), /NOT_READY/);
  await assert.rejects(store.create('project', 'first'), /READ_ONLY/);
  await assert.rejects(store.replaceList('private', '', []), /ACCESS_CHANGED/);
  await assert.rejects(store.replaceList('inbox', '', [{ ...task, listId: 'project' }]), /INVALID_RESPONSE/);
  await assert.rejects(store.replaceList('inbox', '', [{ ...task, note: 'hidden' }]), /INVALID_RESPONSE/);
  await assert.rejects(store.replaceList('inbox', '', [task, task]), /INVALID_RESPONSE/);
  await store.replaceList('inbox', 'Inbox', [task]);
  await store.replaceList('project', 'Project', [{ ...task, id: 'other', listId: 'project' }]);
  await assert.rejects(store.complete('other'), /READ_ONLY/);
  await assert.rejects(store.create('inbox', '  '), /INVALID_INPUT/);
  await assert.rejects(store.create('inbox', 'x'.repeat(501)), /INVALID_INPUT/);
  const restored = await restore();
  assert.deepEqual((await restored.snapshot()).lists[0].tasks, [{ ...task, state: 'confirmed' }]);
  await assert.rejects(restored.replaceList('inbox', 'x', []), /ACCESS_CHANGED/);
  assert.deepEqual((await indexedDB.databases()).map(row => row.name), ['dovun-mobile-tasks']);
});

test('new then complete offline, reload, verify and replay using the acknowledged server id and revision', async () => {
  await ready();
  const offline = await restore();
  const localId = await offline.create('inbox', 'my draft');
  await Promise.all([offline.complete(localId), offline.complete(localId)]);
  const before = await (await restore()).snapshot();
  assert.equal(before.pending, 2);
  assert.equal(before.lists[0].tasks[0].completed, true);
  assert.equal(before.lists[0].tasks[0].state, 'local');
  await assert.rejects(offline.flush(async () => assert.fail()), /ACCESS_CHANGED/);
  const live = await verify();
  const frames = [];
  const flush = live.flush(async req => {
    frames.push(mobileRequestSchema.parse(req));
    assert.ok((await live.snapshot()).changes.some(item => item.state === 'sending'));
    return receipt(req, frames.length + 6);
  });
  await Promise.all([flush, live.flush(async () => assert.fail())]);
  assert.deepEqual(frames.map(frame => frame.requestId), before.changes.map(row => row.requestId));
  assert.deepEqual(frames.map(row => row.command), [
    { action: 'create', title: 'my draft', listId: 'inbox' },
    { action: 'complete', expectedRevision: 7, taskId: 'real-id' },
  ]);
  const after = await (await restore()).snapshot();
  assert.equal(after.pending, 0);
  assert.deepEqual(after.lists[0].tasks, [{
    id: 'real-id', listId: 'inbox', title: 'my draft', completed: true, revision: 8, state: 'confirmed',
  }]);
});

test('lost create receipt is recovered before its dependent operation without duplicating a refreshed task', async () => {
  const store = await ready();
  const id = await store.create('inbox', 'keep this');
  await store.complete(id);
  let sent;
  await assert.rejects(store.flush(async req => { sent = req; throw Error('network details'); }), /DISCONNECTED/);
  assert.equal((await store.snapshot()).error, 'DISCONNECTED');
  await assert.rejects(store.flush(async () => assert.fail('new connection must authenticate')), /ACCESS_CHANGED/);
  const live = await verify();
  await live.replaceList('inbox', 'Inbox', [{ ...task, id: 'real-id', title: 'keep this', revision: 1 }]);
  const frames = [];
  await live.flush(async req => { frames.push(req); return receipt(req, frames.length); });
  assert.equal(frames[0].op, 'receipt.read');
  assert.equal(frames[0].submissionId, sent.requestId);
  assert.notEqual(frames[0].requestId, sent.requestId);
  assert.deepEqual(frames[1].command, { action: 'complete', taskId: 'real-id', expectedRevision: 1 });
  assert.equal(frames.length, 2);
  const view = await live.snapshot();
  assert.equal(view.pending, 0);
  assert.equal(view.lists[0].tasks.length, 1);
  assert.equal(view.lists[0].tasks[0].completed, true);
});

test('a definitely missing receipt retransmits the exact same command and requestId', async () => {
  const store = await ready();
  await store.create('inbox', 'offline');
  const frames = [];
  await assert.rejects(store.flush(async req => { frames.push(req); throw Error(); }), /DISCONNECTED/);
  const live = await verify();
  await live.flush(async req => {
    frames.push(req);
    return req.op === 'receipt.read' ? failure(req, 'NOT_FOUND') : receipt(req);
  });
  assert.equal(frames[1].op, 'receipt.read');
  assert.deepEqual(frames[0], frames[2]);
  assert.equal((await live.snapshot()).pending, 0);
});

for (const problem of ['REVISION_CONFLICT', 'NOT_ALLOWED', 'NOT_FOUND']) {
  test('completion blocked by ' + problem + ' cannot silently change a new revision or resurrect a task', async () => {
    const live = await ready([task]);
    await live.complete(task.id);
    await live.flush(async req => failure(req, problem));
    const view = await (await restore()).snapshot();
    assert.equal(view.changes[0].state, 'attention');
    assert.equal(view.changes[0].expectedRevision, task.revision);
    assert.equal(view.error, problem);
    if (problem === 'REVISION_CONFLICT') {
      await live.replaceList('inbox', 'Inbox', [{ ...task, title: 'new title', revision: 5 }]);
      const latest = (await live.snapshot()).lists[0].tasks[0];
      assert.equal(latest.title, 'new title');
      assert.equal(latest.completed, false);
      assert.equal(latest.state, 'attention');
    } else assert.equal(JSON.stringify(view).includes(task.title), false);
    await live.flush(async () => assert.fail('must not retry a conflict'));
    await live.discard(view.changes[0].requestId);
    assert.equal((await live.snapshot()).pending, 0);
  });
}

test('a locally observed move or server revision change blocks completion before submission', async () => {
  const store = await ready([task, { ...task, id: 'moved' }]);
  await store.complete(task.id);
  await store.complete('moved');
  await store.replaceList('project', 'Project', [{ ...task, listId: 'project', id: 'moved' }]);
  await store.replaceList('inbox', 'Inbox', [{ ...task, revision: 5 }]);
  await store.flush(async () => assert.fail());
  assert.deepEqual((await store.snapshot()).changes.map(item => item.problem), ['REVISION_CONFLICT', 'NOT_ALLOWED']);
});

for (const problem of ['REQUEST_ID_CONFLICT', 'NOT_ALLOWED', 'INVALID_RESPONSE']) {
  test('creation requiring attention retains user input and blocks dependent completion for ' + problem, async () => {
    const store = await ready();
    await store.complete(await store.create('inbox', 'keep verbatim'));
    const attempts = [];
    await store.flush(async req => {
      attempts.push(req.op);
      return problem === 'INVALID_RESPONSE' ? { ...receipt(req), submissionId: randomUUID() } : failure(req, problem);
    });
    const view = await (await restore()).snapshot();
    assert.deepEqual(attempts, ['task.submit']);
    assert.equal(view.changes[0].title, 'keep verbatim');
    assert.deepEqual(view.changes.map(item => item.problem), [problem, 'DEPENDENCY_FAILED']);
    await store.discard(view.changes[0].requestId);
    assert.equal((await store.snapshot()).lists[0].tasks.length, 0);
  });
}

test('each list expires independently; drafts stay locked until a fresh matching copy arrives', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const live = await ready([task]);
  await live.create('inbox', 'reopen later');
  now += MOBILE_OFFLINE_TTL_MS;
  const old = await (await restore()).snapshot();
  assert.equal(old.status, 'expired');
  assert.equal(old.pending, 1);
  assert.deepEqual(old.lists, []);
  assert.deepEqual(old.changes, []);
  await assert.rejects(live.create('inbox', 'blocked'), /EXPIRED/);
  await live.replaceList('project', 'Project', []);
  assert.deepEqual((await live.snapshot()).lists.map(list => list.id), ['project']);
  const current = await verify();
  await current.replaceList('inbox', 'Inbox', [task]);
  assert.equal((await current.snapshot()).changes[0].title, 'reopen later');
});

for (const [field, replacement] of [
  ['workspace', 'd'.repeat(64)], ['desktop', '04' + 'd'.repeat(128)], ['device', 'd'.repeat(64)],
]) {
  test('a different ' + field + ' never sees cached tasks, counts or drafts', async () => {
    const old = await ready([task]);
    await old.create('inbox', 'sealed draft');
    const second = { ...identity, [field]: replacement };
    assert.equal(await restoreMobileAccess(second), null);
    const fresh = await verifyMobileAccess(second, { ...access, device: second.device });
    await assert.rejects(old.snapshot(), /ACCESS_CHANGED/);
    await assert.rejects(old.flush(async () => assert.fail()), /ACCESS_CHANGED/);
    assert.equal(await restore(), null);
    await sealMobileAccess(identity);
    assert.equal((await fresh.snapshot()).pending, 0);
    assert.deepEqual((await fresh.snapshot()).lists, []);
    const [archive] = await sealedEntries();
    assert.equal(archive.reason, 'replaced');
    assert.equal(archive.queue[0].title, 'sealed draft');
    assert.equal(JSON.stringify(archive).includes(task.title), false);
    assert.equal((await (await verify()).snapshot()).pending, 0);
  });
}

test('new lists preserve the same phone queue, archived lists seal only their own pending changes', async () => {
  const old = await ready([task]);
  const pending = await old.create('inbox', 'keep');
  const lists = [...access.lists, 'new'];
  const updated = await verifyMobileAccess(identity, { ...access, lists, writeLists: lists, questionLists: lists });
  await updated.replaceList('new', 'new', []);
  const archived = await updated.create('new', 'removed');
  const next = await verifyMobileAccess(identity, { ...access, writeLists: access.lists, questionLists: access.lists });
  assert.equal((await next.snapshot()).pending, 1);
  const [sealed] = await sealedEntries();
  assert.deepEqual(sealed.queue.map(row => 'local:' + row.requestId), [archived]);
  const sent = [];
  await next.flush(async request => {
    sent.push(request.requestId);
    return receipt(request);
  });
  assert.deepEqual(sent.map(id => 'local:' + id), [pending]);
  assert.equal((await next.snapshot()).pending, 0);
});

test('narrowing and changing grant version isolate changes without migrating requests', async () => {
  const old = await ready([task]);
  await old.create('inbox', 'keep');
  const next = await verifyMobileAccess(identity, { ...access, revision: 2 });
  await assert.rejects(old.snapshot(), /ACCESS_CHANGED/);
  await assert.rejects(verify(), /ACCESS_CHANGED/);
  await next.replaceList('inbox', 'Inbox', [task]);
  await next.create('inbox', 'another');
  const restricted = await verifyMobileAccess(identity, { ...access, revision: 3, writeLists: [] });
  assert.equal((await restricted.snapshot()).status, 'empty');
  await restricted.flush(async () => assert.fail());
  await assert.rejects(restricted.create('inbox', 'no'), /READ_ONLY/);
  assert.deepEqual((await sealedEntries()).map(row => row.reason), ['grant-changed', 'grant-narrowed']);
});

test('revocation during submission invalidates stale handles and late results', async () => {
  const old = await ready([task]);
  await old.create('inbox', 'local only');
  const stale = await restore();
  await assert.rejects(old.flush(async req => {
    await sealMobileAccess(identity);
    return receipt(req);
  }), /ACCESS_CHANGED/);
  await assert.rejects(stale.snapshot(), /ACCESS_CHANGED/);
  assert.equal(await restore(), null);
  const [row] = await sealedEntries();
  assert.equal(row.reason, 'revoked');
  assert.equal(row.queue[0].sent, true);
  assert.equal(JSON.stringify(row).includes(task.title), false);
});

test('independent tabs cannot lose drafts or keep sending after another connection authenticates', async () => {
  const first = await ready();
  const second = await restore();
  assert.equal(await first.superseded(), false);
  assert.equal(await second.superseded(), false);
  await Promise.all([first.create('inbox', 'one'), second.create('inbox', 'two')]);
  const active = await verifyMobileAccess(identity, { ...access, lists: [...access.lists].reverse() });
  assert.equal(await first.superseded(), true);
  assert.equal(await second.superseded(), true);
  assert.equal(await active.superseded(), false);
  await assert.rejects(first.flush(async () => assert.fail()), /ACCESS_CHANGED/);
  assert.deepEqual((await active.snapshot()).changes.map(row => row.title).sort(), ['one', 'two']);
  const narrowed = await verifyMobileAccess(identity, { ...access, lists: ['inbox'] });
  assert.equal((await narrowed.snapshot()).pending, 0);
  await assert.rejects(second.snapshot(), /ACCESS_CHANGED/);
  assert.equal((await sealedEntries())[0].reason, 'grant-narrowed');
});

test('aborting a request cannot acknowledge its late result or start the next request', async () => {
  const store = await ready();
  const signal = new AbortController();
  await store.create('inbox', 'first');
  await store.create('inbox', 'second');
  await assert.rejects(store.flush(async request => {
    signal.abort();
    return receipt(request);
  }, { signal: signal.signal }), /DISCONNECTED/);
  assert.deepEqual((await store.snapshot()).changes.map(change => change.sent), [true, false]);
  await assert.rejects(store.flush(async () => assert.fail()), /ACCESS_CHANGED/);
});

test('a stale completion receipt does not mark a task complete or send other changes', async () => {
  const store = await ready([task]);
  await store.complete(task.id);
  await store.create('inbox', 'next');
  await store.flush(async request => receipt(request, task.revision, task.id));
  const view = await store.snapshot();
  assert.equal(view.changes[0].problem, 'INVALID_RESPONSE');
  assert.equal(view.lists[0].tasks[0].completed, false);
  assert.equal(view.changes[1].sent, false);
});

test('quota failure during revocation locks the projection and preserves the detached input', async t => {
  const old = await ready([task]);
  await old.create('inbox', 'keep input');
  const full = t.mock.method(IDBObjectStore.prototype, 'add', () => { throw new DOMException('full', 'QuotaExceededError'); });
  await assert.rejects(sealMobileAccess(identity), /STORAGE_UNAVAILABLE/);
  await assert.rejects(old.snapshot(), /ACCESS_CHANGED/);
  assert.equal(await restore(), null);
  full.mock.restore();
  const fresh = await verify();
  assert.equal((await fresh.snapshot()).pending, 0);
  assert.deepEqual((await fresh.snapshot()).lists, []);
  const [sealed] = await sealedEntries();
  assert.equal(sealed.reason, 'revoked');
  assert.equal(sealed.queue[0].title, 'keep input');
  assert.equal(JSON.stringify(sealed).includes(task.title), false);
});

test('failed IndexedDB commits never report success; failed receipt writes are recoverable', async t => {
  const store = await ready();
  const fail = () => { throw new DOMException('full', 'QuotaExceededError'); };
  const full = t.mock.method(IDBObjectStore.prototype, 'put', fail);
  await assert.rejects(store.create('inbox', 'unsaved'), /STORAGE_UNAVAILABLE/);
  assert.equal((await store.snapshot()).error, 'STORAGE_UNAVAILABLE');
  assert.equal((await store.snapshot()).pending, 0);
  full.mock.restore();
  await store.create('inbox', 'kept');
  let failedCommit;
  await assert.rejects(store.flush(async req => {
    failedCommit = t.mock.method(IDBObjectStore.prototype, 'put', fail);
    return receipt(req);
  }), /STORAGE_UNAVAILABLE/);
  failedCommit.mock.restore();
  assert.equal((await store.snapshot()).changes[0].sent, true);
  const again = await verify();
  await again.flush(async req => { assert.equal(req.op, 'receipt.read'); return receipt(req); });
  assert.equal((await again.snapshot()).pending, 0);
  globalThis.indexedDB = { open: fail };
  await assert.rejects(restore(), /STORAGE_UNAVAILABLE/);
});
