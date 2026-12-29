import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, cpSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { MobileAuthority, actionSchema } from '../../server/src/mobile-access/authority.ts';
import { receiveGrant } from '../../client/src/mobile/identity.ts';
import { TrustStore } from '../../server/src/mobile-access/trust-store.ts';
import { digest, generateIdentity, identify, confirmationCode } from '../../server/src/mobile-access/handshake.ts';

async function setup(t, workspaceAccess, webWorkspace) {
  const home = mkdtempSync(join(tmpdir(), 'dovun-pair-'));
  const workspace = await digest('test workspace');
  let authority, open, rooms = [], now = Date.now(), eligible = true, reads = 0;
  let registration;
  let respond = async () => ({ op: 'test' });
  t.after(() => { authority?.close(); rmSync(home, { recursive: true, force: true }); });
  const restart = async () => {
    authority?.close();
    const state = await TrustStore.load(home, workspace);
    authority = new MobileAuthority(state, 'https://mobile.invalid/mobile.html', (_, accept) => {
      open = accept;
      return {
        stage(next) { rooms = next; },
        update(next) { rooms = next; registration = undefined; },
        registration: () => registration,
        close() { rooms = []; },
      };
    }, async () => eligible, async (text, device) => { reads++; return respond(text, device); }, () => now,
    undefined, undefined, workspaceAccess, webWorkspace);
  };
  const act = value => authority.act(actionSchema.parse(value));
  await restart();
  assert.deepEqual(rooms, []);
  assert.equal(authority.status().enabled, false);
  await act({ op: 'enable' });
  const invite = async () => {
    const { invite } = await act({ op: 'invite' });
    const secret = new URL(invite.url).hash.slice('#invite='.length);
    const room = await digest(secret);
    assert.ok(rooms.includes(room));
    assert.equal(invite.expiresAt - now, 120_000);
    return { room, secret };
  };
  function link(address) {
    let receive, disconnect, closed = false;
    const queue = [];
    const binding = '1'.repeat(64) + '.' + 'a'.repeat(64);
    open(address.room, {
      binding,
      onClose(fn) { disconnect = fn; },
      onMessage(fn) { receive = fn; },
      send(text) { queue.push(JSON.parse(text)); },
      close() { closed = true; },
    });
    return {
      get closed() { return closed; }, get sent() { return queue.length; },
      close() { disconnect?.(); },
      send(value) { receive?.(typeof value === 'string' ? value : JSON.stringify(value)); },
      async next() {
        const end = Date.now() + 2000;
        while (!queue.length && !closed && Date.now() < end) await tick();
        await tick();
        if (!queue.length && !closed) throw Error('No peer response');
        return queue.shift();
      },
      async answer(keys, trusted) {
        this.send('hello.v1');
        const hello = await this.next();
        assert.equal(hello?.op, 'challenge');
        const ctx = { ...address, binding };
        return { hello, ctx, identity: await identify(ctx, hello, keys, trusted) };
      },
    };
  }
  async function claim(address = undefined, keys = undefined) {
    address ??= await invite();
    keys ??= await generateIdentity(false);
    const peer = link(address);
    const { hello, ctx, identity } = await peer.answer(keys);
    peer.send(identity);
    assert.equal((await peer.next()).op, 'confirm');
    const current = authority.status().invite;
    assert.ok(current.code === await confirmationCode(ctx, hello, identity.browser));
    assert.equal(current.url, '');
    return { peer, keys, hello, address, claimId: current.claimId };
  }
  async function pair(allowed = ['inbox']) {
    const pending = await claim();
    await act({ op: 'approve', claimId: pending.claimId, lists: allowed });
    const grant = await pending.peer.next();
    assert.equal(grant.op, 'granted');
    return { ...pending, room: grant.device };
  }
  return {
    home, workspace, invite, act, link, claim, pair, restart, rooms: () => rooms,
    status: () => authority.status(), reads: () => reads,
    interrupt() { registration = 'interrupted'; },
    advance(ms) { now += ms; }, bindHub() { eligible = false; },
    response(fn) { respond = fn; },
  };
}

function fullSession(n) {
  return { id: 's' + n, nodeId: 'node', locationId: 'place', threadId: 'thread' + n, binding: '1'.repeat(64),
    send: true, stop: true, approve: true };
}

test('the owner must grant workspace access and only a reauthenticated channel can upgrade', async t => {
  const all = async () => ({ lists: ['inbox'], sessions: [] });
  const callbacks = [];
  const a = await setup(t, all, {
    url: 'https://mobile.invalid/',
    serve(_channel, valid) { callbacks.push(valid); return () => {}; },
  });
  const { peer, claimId, keys, hello } = await a.claim();
  await a.act({ op: 'approveFull', claimId });
  const { device: id } = await peer.next();
  peer.send('workspace.open.v1');
  assert.equal((await peer.next()).op, 'workspace.upgrade');
  assert.equal(callbacks.length, 0);
  await a.act({ op: 'upgradeWorkspace', id });
  assert.ok(peer.closed);
  await assert.rejects(a.act({ op: 'upgradeWorkspace', id }));
  await a.restart();
  const resume = a.link({ room: id });
  resume.send((await resume.answer(keys, hello)).identity);
  assert.equal((await resume.next()).device, id);
  resume.send('workspace.open.v1');
  assert.equal((await resume.next()).op, 'workspace.ready');
  assert.ok(callbacks[0]());
  await a.act({ op: 'restrict', id, lists: ['inbox'] });
  assert.ok(!callbacks[0]() && resume.closed && !a.status().devices[0].workspaceAccess);
  const fresh = await a.claim();
  await a.act({ op: 'approveWorkspace', claimId: fresh.claimId });
  const next = await fresh.peer.next();
  fresh.peer.send('workspace.open.v1');
  assert.equal((await fresh.peer.next()).op, 'workspace.ready');
  assert.ok(callbacks[1]());
  await a.act({ op: 'pause' });
  assert.ok(!callbacks[1]() && fresh.peer.closed);
  await a.act({ op: 'revoke', id: next.device });
  assert.ok(!a.status().devices.some(item => item.id === next.device));
});

test('one owner confirmation includes all lists, questions and live sessions on every resume', async t => {
  const scope = { lists: ['inbox', 'second'], sessions: [fullSession(0)] };
  const a = await setup(t, async () => structuredClone(scope));
  const { claimId, peer, keys, hello } = await a.claim();
  assert.throws(() => a.act({ op: 'approveFull', claimId, lists: ['inbox'] }), /Unrecognized key/);
  assert.equal(a.status().devices.length, 0);
  const status = await a.act({ op: 'approveFull', claimId });
  assert.equal(status.devices[0].fullAccess, true);
  const original = await peer.next();
  assert.deepEqual(original.lists, scope.lists);
  assert.deepEqual(original.questionLists, scope.lists);
  assert.deepEqual(original.writeLists, scope.lists);
  assert.deepEqual(original.sessions, scope.sessions);
  await assert.rejects(a.act({ op: 'approveFull', claimId }));
  scope.lists = ['inbox', 'later'];
  scope.sessions = [fullSession(1), fullSession(2)];
  await a.restart();
  const resume = a.link({ room: original.device });
  resume.send((await resume.answer(keys, hello)).identity);
  const grant = await resume.next();
  assert.equal(grant.device, original.device);
  assert.deepEqual(grant.writeLists, scope.lists);
  assert.deepEqual(grant.questionLists, scope.lists);
  assert.deepEqual(grant.sessions, scope.sessions);
  await a.act({ op: 'restrict', id: grant.device, lists: ['inbox'] });
  assert.ok(resume.closed);
  await a.restart();
  assert.ok(!a.status().devices[0].fullAccess);
  assert.deepEqual(a.status().devices[0].lists, ['inbox']);
});

test('a large grant is complete, ordered, byte bounded and revocable mid-transfer', async t => {
  const lists = ['inbox', ...Array.from({ length: 91 }, (_, i) => 'topic' + i + 'x'.repeat(103))];
  const sessions = Array.from({ length: 18 }, (_, i) => ({ ...fullSession(i), threadId: '文'.repeat(195) + i }));
  const a = await setup(t, async () => ({ lists, sessions }));
  const { claimId, peer } = await a.claim();
  await a.act({ op: 'approveFull', claimId });
  const first = await peer.next();
  assert.equal(first.op, 'grant.page');
  const size = frame => Buffer.byteLength(JSON.stringify(frame));
  assert.ok(size(first) <= 16384);
  const grant = await receiveGrant(first, async request => {
    peer.send(request);
    const data = await peer.next();
    assert.ok(size(data) <= 16384);
    return data;
  });
  assert.deepEqual(grant.lists, lists);
  assert.deepEqual(grant.writeLists, lists);
  assert.deepEqual(grant.questionLists, lists);
  assert.deepEqual(grant.sessions, sessions);
  await assert.rejects(receiveGrant(first, async () => first), /INVALID_RESPONSE/);
  await assert.rejects(receiveGrant(first, async () => ({ ...first, page: 1, revision: 7 })), /INVALID_RESPONSE/);
  const second = await a.claim();
  await a.act({ op: 'approveFull', claimId: second.claimId });
  const part = await second.peer.next();
  await a.act({ op: 'revoke', id: part.device });
  second.peer.send('grant.next.1');
  assert.ok(second.peer.closed && !peer.closed);
  assert.equal(second.peer.sent, 0);
});

test('expensive discovery cannot approve a cancelled invitation or resurrect a revoked phone', async t => {
  const a = await setup(t, async () => {
    await tick();
    return { lists: ['inbox'] };
  });
  const { claimId } = await a.claim();
  const approval = a.act({ op: 'approveFull', claimId });
  await a.act({ op: 'cancel' });
  await assert.rejects(approval);
  assert.equal(a.status().devices.length, 0);
  const old = await a.pair();
  const upgrade = a.act({ op: 'upgrade', id: old.room });
  await a.act({ op: 'revoke', id: old.room });
  await assert.rejects(upgrade);
  assert.equal(a.status().devices.length, 0);
});

test('pairing requires both proofs, desktop consent, matching fingerprints and a fresh claim', async t => {
  const a = await setup(t), address = await a.invite();
  const keys = await generateIdentity(false);
  assert.equal(keys.privateKey.extractable, false);
  const peer = a.link(address);
  const { hello, ctx, identity } = await peer.answer(keys);
  await assert.rejects(identify({ ...ctx, binding: ctx.binding.replace('1', '2') }, hello, keys));
  await assert.rejects(identify({ ...ctx, secret: 'f'.repeat(64) }, hello, keys));
  peer.send({ op: 'task.read' });
  assert.equal(await peer.next(), undefined);
  assert.equal(a.reads(), 0);
  const second = a.link(address);
  await second.answer(keys);
  second.send(identity);
  assert.equal(await second.next(), undefined);
  const pending = await a.claim(address);
  assert.equal(a.reads(), 0);
  await assert.rejects(a.act({ op: 'approve', claimId: crypto.randomUUID(), lists: ['inbox'] }));
  await a.act({ op: 'reject', claimId: pending.claimId });
  assert.equal(pending.peer.closed, true);
  assert.equal(a.link(address).closed, true);
  assert.equal(a.status().devices.length, 0);
});

test('expiry and cancellation burn the invitation and never grant an open peer', async t => {
  const a = await setup(t);
  const old = await a.invite();
  await a.act({ op: 'cancel' });
  assert.equal(a.link(old).closed, true);
  const pending = await a.claim();
  a.advance(120_000);
  await assert.rejects(a.act({ op: 'approve', claimId: pending.claimId, lists: ['inbox'] }));
  assert.equal(pending.peer.closed, true);
  assert.equal(a.status().devices.length, 0);
  const next = await a.claim();
  next.peer.close();
  assert.equal(a.status().invite, undefined);
});

test('two scans race, only the winning browser can reconnect after restart', async t => {
  const a = await setup(t), address = await a.invite();
  const clients = await Promise.all([0, 1].map(async () => {
    const peer = a.link(address), keys = await generateIdentity(false);
    return { peer, keys, ...await peer.answer(keys) };
  }));
  for (const item of clients) item.peer.send(item.identity);
  const answers = await Promise.all(clients.map(item => item.peer.next()));
  assert.equal(answers.filter(answer => answer?.op === 'confirm').length, 1);
  const winner = clients.find(item => !item.peer.closed);
  const loser = clients.find(item => item.peer.closed);
  const { claimId } = a.status().invite;
  const approve = { op: 'approve', claimId, lists: ['inbox'] };
  await a.act(approve);
  await assert.rejects(a.act(approve));
  const { device: room } = await winner.peer.next();
  assert.equal(a.link(address).closed, true);
  const file = TrustStore.path(a.home);
  assert.equal(readFileSync(file, 'utf8').includes(address.secret), false);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  a.advance(86_400_000);
  await a.restart();
  const changed = a.link({ room });
  const value = await changed.answer(loser.keys, winner.hello);
  changed.send(value.identity);
  assert.equal(await changed.next(), undefined);
  const good = a.link({ room });
  good.send((await good.answer(winner.keys, winner.hello)).identity);
  assert.equal((await good.next()).op, 'granted');
  assert.equal(a.status().devices[0].online, true);
  assert.equal(a.reads(), 0);
});

test('narrowing, revoking during reads and pausing invalidate only the expected channels', async t => {
  const a = await setup(t);
  const first = await a.pair(['inbox', 'work']), second = await a.pair();
  await assert.rejects(a.act({ op: 'restrict', id: first.room, lists: ['other'] }));
  await a.act({ op: 'restrict', id: first.room, lists: ['work'] });
  assert.equal(first.peer.closed, true);
  assert.equal(second.peer.closed, false);
  const renewed = a.link({ room: first.room });
  renewed.send((await renewed.answer(first.keys, first.hello)).identity);
  const grant = await renewed.next();
  assert.deepEqual(grant.lists, ['work']);
  assert.equal(grant.revision, 2);
  const { promise, resolve } = Promise.withResolvers();
  a.response(async (_, device) => device.id === first.room ? promise : { op: 'ok' });
  renewed.send('read');
  await tick();
  assert.equal(a.reads(), 1);
  await a.act({ op: 'revoke', id: first.room });
  resolve({ op: 'stale' });
  await tick();
  assert.equal(renewed.closed, true);
  assert.equal(renewed.sent, 0);
  second.peer.send('read');
  assert.equal((await second.peer.next()).op, 'ok');
  await a.act({ op: 'pause' });
  assert.equal(second.peer.closed, true);
  await a.act({ op: 'enable' });
  assert.equal(a.link({ room: first.room }).closed, true);
  const reconnect = a.link({ room: second.room });
  reconnect.send((await reconnect.answer(second.keys, second.hello)).identity);
  assert.equal((await reconnect.next()).op, 'granted');
  a.bindHub();
  reconnect.send('read');
  assert.equal(await reconnect.next(), undefined);
  assert.equal(a.reads(), 2);
});

test('a lost phone can be revoked without re-enabling a paused workspace', async t => {
  const a = await setup(t);
  const first = await a.pair(), other = await a.pair(['inbox', 'work']);
  await a.act({ op: 'pause' });
  await a.act({ op: 'revoke', id: first.room });
  await a.act({ op: 'restrict', id: other.room, lists: ['work'] });
  assert.equal(a.status().enabled, false);
  assert.equal(a.status().devices.length, 1);
  await assert.rejects(a.act({ op: 'invite' }));
  await a.act({ op: 'enable' });
  assert.equal(a.link({ room: first.room }).closed, true);
});

test('a copied folder and a changed workspace cannot inherit device trust', async t => {
  const a = await setup(t);
  await a.pair();
  const other = mkdtempSync(join(tmpdir(), 'dovun-restored-'));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  cpSync(a.home, other, { recursive: true });
  await assert.rejects(TrustStore.load(other, a.workspace), /IDENTITY_CHANGED/);
  await assert.rejects(TrustStore.load(a.home, await digest('new workspace')), /IDENTITY_CHANGED/);
});

test('writing, questions and each native session action are independent and can only be narrowed', async t => {
  const a = await setup(t);
  const pending = await a.claim();
  const session = {
    id: 'session', nodeId: 'original', locationId: 'project', threadId: 'thread', binding: 'd'.repeat(64),
    send: true, stop: false, approve: false,
  };
  const approve = {
    op: 'approve', claimId: pending.claimId, lists: ['a', 'b'], writeLists: ['a'], questionLists: ['b'], sessions: [session],
  };
  await assert.rejects(a.act({ ...approve, questionLists: ['hidden'] }));
  await assert.rejects(a.act({ ...approve, writeLists: ['hidden'] }));
  await a.act(approve);
  const grant = await pending.peer.next();
  assert.deepEqual(grant.questionLists, ['b']);
  assert.deepEqual(grant.writeLists, ['a']);
  assert.deepEqual(grant.sessions, [session]);
  const reduce = { op: 'restrict', id: grant.device, lists: ['a', 'b'] };
  for (const patch of [{ approve: true }, { stop: true }, { threadId: 'other' }, { nodeId: 'other' }, { binding: 'b'.repeat(64) }]) {
    await assert.rejects(a.act({ ...reduce, sessions: [{ ...session, ...patch }] }));
  }
  await assert.rejects(a.act({ ...reduce, writeLists: ['b'] }));
  await assert.rejects(a.act({ ...reduce, questionLists: ['a'] }));
  await a.act({ ...reduce, sessions: [{ ...session, send: false }] });
  assert.equal(pending.peer.closed, true);
  await assert.rejects(a.act({ ...reduce, sessions: [session] }));
  await a.restart();
  assert.deepEqual(a.status().devices[0].questionLists, []);
  assert.deepEqual(a.status().devices[0].writeLists, []);
  assert.equal(a.status().devices[0].sessions[0].send, false);
});

test('only interrupted active access can be retried, without changing the invitation or grants', async t => {
  const a = await setup(t);
  const { peer } = await a.pair();
  const { secret } = await a.invite();
  const original = a.status();
  const file = TrustStore.path(a.home);
  const before = readFileSync(file);
  await assert.rejects(a.act({ op: 'reconnect' }));
  a.interrupt();
  assert.equal(a.status().registration, 'interrupted');
  assert.equal(actionSchema.safeParse({ op: 'reconnect', lists: ['inbox'] }).success, false);
  const result = await a.act({ op: 'reconnect' });
  assert.deepEqual(result, original);
  assert.ok(result.invite.url.endsWith(secret));
  assert.deepEqual(readFileSync(file), before);
  assert.equal(peer.closed, false);
  await assert.rejects(a.act({ op: 'reconnect' }));
  await a.act({ op: 'pause' });
  a.interrupt();
  await assert.rejects(a.act({ op: 'reconnect' }));
  assert.equal(a.status().enabled, false);
  assert.equal(a.status().registration, undefined);
  assert.equal(peer.closed, true);
});

test('expiring an invitation or revoking one phone cannot restart exhausted retries', async t => {
  const a = await setup(t);
  const kept = await a.pair();
  const removed = await a.pair();
  const expired = await a.invite();
  a.interrupt();
  a.advance(120_001);
  const state = a.status();
  assert.equal(state.invite, undefined);
  assert.equal(state.registration, 'interrupted');
  assert.equal((await a.act({ op: 'revoke', id: removed.room })).registration, 'interrupted');
  assert.equal(removed.peer.closed, true);
  assert.equal(kept.peer.closed, false);
  assert.deepEqual(a.rooms(), [kept.room]);
  const after = await a.act({ op: 'reconnect' });
  assert.equal(after.registration, undefined);
  assert.equal(after.invite, undefined);
  assert.deepEqual(after.devices.map(d => d.id), [kept.room]);
  assert.equal(a.link(expired).closed, true);
  assert.equal(a.link({ room: removed.room }).closed, true);
});

test('an interrupted connection never re-registers after the workspace changes', async t => {
  const a = await setup(t);
  const { peer } = await a.pair();
  a.interrupt();
  a.bindHub();
  await assert.rejects(a.act({ op: 'reconnect' }));
  assert.equal(a.status().enabled, false);
  assert.equal(peer.closed, true);
});
