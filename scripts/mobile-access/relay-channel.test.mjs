// node --import tsx --test scripts/mobile-access/relay-channel.test.mjs
// In-memory wire only. No WebSocket, STUN/TURN or external endpoints.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { IDBFactory } from 'fake-indexeddb';
import { authenticateMobile, browserIdentity, conversation } from '../../client/src/mobile/identity.ts';
import { MobileAuthority } from '../../server/src/mobile-access/authority.ts';
import { digest, exportPublic, resumeRoom } from '../../server/src/mobile-access/handshake.ts';
import { MAX_MOBILE_FRAME_BYTES } from '../../server/src/mobile-access/protocol.ts';
import { startRelayChannel } from '../../server/src/mobile-access/relay-channel.ts';
import { TrustStore } from '../../server/src/mobile-access/trust-store.ts';

const fresh = () => randomBytes(32).toString('hex');
const hello = /^r1h\.(desktop|browser)\.04[0-9a-f]{128}$/;
const data = /^r1d\.[0-9a-f]{8}\.[A-Za-z0-9_-]{22,21867}$/;
async function until(check) {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > end) throw Error('channel test timed out');
    await delay(2);
  }
}

// Keep hello delivery synchronous. Either endpoint can receive the peer's
// hello before finishing its own key generation.
async function pair(t, {
  room = fresh(), otherRoom = room, forward = true, mobile = startRelayChannel,
  onOpen, failWrites = false,
} = {}) {
  const packets = { desktop: [], browser: [] };
  const endpoints = {}, channels = {}, closes = { desktop: 0, browser: 0 };
  for (const side of ['desktop', 'browser']) {
    const peer = side === 'desktop' ? 'browser' : 'desktop';
    const start = side === 'desktop' ? startRelayChannel : mobile;
    endpoints[side] = start(side, side === 'desktop' ? room : otherRoom, {
      send(value) {
        if (failWrites && packets[side].length) throw Error('test wire failure');
        packets[side].push(value);
        if (forward || hello.test(value)) endpoints[peer].receive(value);
      },
      close() { closes[side]++; endpoints[peer]?.close(); },
    }, channel => { channels[side] = channel; onOpen?.(side, channel); });
  }
  t.after(() => { endpoints.desktop.close(); endpoints.browser.close(); });
  await until(() => channels.desktop && channels.browser);
  return { ...channels, packets, endpoints, closes };
}

test('browser bundle and Node exchange ordered Unicode messages up to the original UTF-8 limit', async t => {
  const bundle = buildSync({
    entryPoints: [join(import.meta.dirname, '../../server/src/mobile-access/relay-channel.ts')],
    bundle: true, platform: 'browser', format: 'iife', globalName: 'mobile', write: false,
  });
  const mobile = runInNewContext(bundle.outputFiles[0].text + '\nmobile.startRelayChannel',
    { crypto, TextEncoder, TextDecoder, atob, btoa });
  const { desktop, browser, packets } = await pair(t, { mobile, onOpen(side, channel) {
    if (side === 'desktop') channel.send('early message');
  } });
  assert.equal(browser.binding === desktop.binding, true);
  assert.match(browser.binding, /^[0-9a-f]{64}\.[0-9a-f]{64}$/);
  const toBrowser = [], toDesktop = [];
  desktop.onMessage(text => toDesktop.push(text));
  const full = '任务'.repeat(2730) + 'done';
  assert.equal(Buffer.byteLength(full), MAX_MOBILE_FRAME_BYTES);
  const messages = ['private test content', '明天 🌐', '\ufeffpreserve BOM', '', full];
  for (const value of messages) browser.send(value);
  await until(() => toDesktop.length === messages.length);
  browser.onMessage(text => toBrowser.push(text));
  for (const value of messages) desktop.send(value);
  await until(() => toBrowser.length === messages.length + 1);
  assert.deepEqual(toDesktop, messages);
  assert.deepEqual(toBrowser, ['early message', ...messages]);
  for (const side of ['desktop', 'browser']) {
    assert.equal(hello.test(packets[side][0]), true);
    assert.equal(packets[side][0].split('.')[1], side);
    for (const [counter, frame] of packets[side].slice(1).entries()) {
      assert.equal(data.test(frame), true);
      assert.equal(frame.split('.')[1], counter.toString(16).padStart(8, '0'));
      assert(frame.length <= 23 * 1024);
      assert.equal(frame.includes('private test content'), false);
    }
  }
});

test('existing approval, stored identity reconnection and signed revocation use fresh relay bindings', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dovun-relay-'));
  const original = globalThis.indexedDB;
  globalThis.indexedDB = new IDBFactory();
  let authority, accept;
  t.after(async () => {
    authority?.close();
    if (original === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = original;
    await rm(home, { recursive: true, force: true });
  });
  const store = await TrustStore.load(home, fresh());
  const fallback = await resumeRoom(store.desktop);
  let reads = 0;
  authority = new MobileAuthority(store, 'https://mobile.invalid/mobile.html', (_, open) => {
    accept = open;
    return { update() {}, close() {} };
  }, async () => true, async () => { reads++; return { result: 'isolated read' }; }, Date.now, fallback);
  await authority.act({ op: 'enable' });
  const invitation = (await authority.act({ op: 'invite' })).invite;
  const secret = new URL(invitation.url).hash.slice('#invite='.length);
  const room = await digest(secret);

  async function connect(room) {
    const { desktop, browser, packets } = await pair(t, { room });
    accept(room, desktop);
    const link = conversation(browser, new AbortController().signal, () => {});
    return { link, packets };
  }
  const first = await connect(room);
  let code;
  const outcome = authenticateMobile(first.link, secret, undefined, value => { code = value; });
  outcome.catch(() => {});
  await until(() => code);
  const claim = authority.status().invite;
  assert.equal(claim.code === code, true);
  assert.equal(reads, 0);
  assert.equal((await browserIdentity()) === undefined, true);
  await authority.act({ op: 'approve', claimId: claim.claimId, lists: ['inbox'] });
  const grant = await outcome;
  const saved = await browserIdentity();
  assert.equal(grant.device === saved.device, true);
  assert.equal(saved.keys.privateKey.extractable, false);
  assert.deepEqual(grant.lists, ['inbox']);
  first.link.end();

  const resumed = await connect(saved.device);
  assert.equal(resumed.link.binding === first.link.binding, false);
  const restored = await authenticateMobile(resumed.link, undefined, saved, () => assert.fail('unexpected approval'));
  assert.equal(restored.device === saved.device, true);
  const response = await resumed.link.request(JSON.stringify({
    v: 1, op: 'task.read', requestId: randomUUID(), taskId: 'fixture',
  }));
  assert.equal(response.result, 'isolated read');
  assert.equal(reads, 1);
  await authority.act({ op: 'revoke', id: saved.device });
  assert.equal(resumed.link.closed, true);
  const revoked = await connect(fallback);
  await assert.rejects(authenticateMobile(revoked.link, undefined, saved, () => assert.fail(), true), /REVOKED/);
  for (const { packets } of [first, resumed, revoked]) {
    for (const privateValue of [secret, room, saved.device, store.desktop, 'isolated read', 'hello.v1', 'inbox']) {
      assert.equal(JSON.stringify(packets).includes(privateValue), false);
    }
  }
});

test('wrong room and a previous connection cannot deliver application text', async t => {
  const room = fresh();
  const first = await pair(t, { room, forward: false });
  first.desktop.send('one');
  await until(() => first.packets.desktop.length === 2);
  for (const otherRoom of [room, fresh()]) {
    const next = await pair(t, { room, otherRoom, forward: false });
    assert.equal(next.desktop.binding === first.desktop.binding, false);
    const seen = [];
    next.browser.onMessage(value => seen.push(value));
    if (otherRoom !== room) {
      assert.equal(next.browser.binding === next.desktop.binding, false);
      next.desktop.send('wrong room');
      await until(() => next.packets.desktop.length === 2);
    }
    next.endpoints.browser.receive((otherRoom !== room ? next : first).packets.desktop[1]);
    await until(() => next.closes.browser);
    assert.deepEqual(seen, []);
  }
});

test('same plaintext in both directions uses distinct records, and closed receivers discard in-flight decryptions', async t => {
  const { desktop, browser, packets, endpoints, closes } = await pair(t, { forward: false });
  const delivered = [];
  browser.onMessage(value => delivered.push(value));
  desktop.send('same');
  browser.send('same');
  await until(() => packets.desktop.length === 2 && packets.browser.length === 2);
  assert.equal(packets.desktop[1] === packets.browser[1], false);
  endpoints.browser.receive(packets.desktop[1]);
  browser.close();
  endpoints.browser.receive(packets.desktop[1]);
  await delay(20);
  assert.deepEqual(delivered, []);
  assert.deepEqual(closes, { desktop: 1, browser: 1 });
});

test('a reflected hello and wire failures during setup never open an application channel', async () => {
  for (const reflect of [true, false]) {
    let opened = 0, closes = 0;
    const endpoint = startRelayChannel('desktop', fresh(), {
      send(frame) {
        if (!reflect) throw Error('wire unavailable');
        endpoint.receive(frame.replace('r1h.desktop.', 'r1h.browser.'));
      },
      close() { closes++; throw Error('already closed'); },
    }, () => opened++);
    await until(() => closes > 0);
    assert.equal(opened, 0);
    assert.equal(closes, 1);
  }
});

for (const problem of ['replay', 'out-of-order', 'tampered', 'reflected', 'duplicate hello']) {
  test(problem + ' closes the transport and delivers nothing further', async t => {
    const { desktop, browser, packets, endpoints, closes } = await pair(t, { forward: false });
    const seen = [];
    desktop.onMessage(value => seen.push(value));
    browser.onMessage(value => seen.push(value));
    desktop.send('first');
    desktop.send('second');
    await until(() => packets.desktop.length === 3);
    const [greeting, first, second] = packets.desktop;
    if (problem === 'replay') {
      endpoints.browser.receive(first);
      await until(() => seen.length === 1);
      endpoints.browser.receive(first);
    } else if (problem === 'out-of-order') endpoints.browser.receive(second);
    else if (problem === 'tampered') {
      const [op, seq, body] = first.split('.');
      endpoints.browser.receive([op, seq, (body[0] === 'A' ? 'B' : 'A') + body.slice(1)].join('.'));
    } else if (problem === 'reflected') endpoints.desktop.receive(first);
    else endpoints.browser.receive(greeting);
    await until(() => closes.browser);
    endpoints.browser.receive(second);
    assert.deepEqual(seen, problem === 'replay' ? ['first'] : []);
    assert.deepEqual(closes, { desktop: 1, browser: 1 });
  });
}

test('wrong sides, malformed first packets, invalid rooms, non-ASCII wire input and oversize frames fail closed', async t => {
  for (const frame of [null, {}, '', 'ä', 'r1d.00000000.' + 'A'.repeat(22), 'x'.repeat(23 * 1024 + 1),
    'r1h.desktop.04' + 'a'.repeat(128), 'r1h.browser.04' + '0'.repeat(128)]) {
    let opened = 0, closed = 0;
    const endpoint = startRelayChannel('desktop', fresh(), { send() {}, close() { closed++; } }, () => opened++);
    endpoint.receive(frame);
    await until(() => closed);
    assert.equal(opened, 0);
    assert.equal(closed, 1);
  }
  for (const room of ['', 'not-a-room', 'A'.repeat(64)]) {
    let closed = 0;
    startRelayChannel('browser', room, { send() {}, close() { closed++; } }, () => assert.fail());
    assert.equal(closed, 1);
  }
  for (const frame of ['r1d.00000000.非法', 'r1d.00000000.' + 'a'.repeat(23 * 1024), 'r1d.00000000.abc=']) {
    const { endpoints, closes } = await pair(t);
    endpoints.browser.receive(frame);
    assert.equal(closes.browser, 1);
  }
});

test('oversize UTF-8, malformed Unicode, blocked wire and queue limits never release partial text', async t => {
  for (const payload of ['x'.repeat(MAX_MOBILE_FRAME_BYTES + 1), '你'.repeat(5462), '\ud800']) {
    const { desktop, packets, closes } = await pair(t);
    assert.throws(() => desktop.send(payload), /FRAME_TOO_LARGE|INVALID_FRAME/);
    assert.equal(packets.desktop.length, 1);
    assert.equal(closes.desktop, 1);
  }
  const failed = await pair(t, { failWrites: true });
  failed.desktop.send('send failure');
  await until(() => failed.closes.desktop);
  const full = await pair(t);
  for (let i = 0; i < 8; i++) full.desktop.send('queued');
  assert.throws(() => full.desktop.send('overflow'), /CHANNEL_BUSY/);
  assert.equal(full.closes.desktop, 1);
  const noReceiver = await pair(t);
  for (let i = 0; i < 5; i++) noReceiver.desktop.send('no receiver');
  await until(() => noReceiver.closes.browser);
  const remote = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const point = await exportPublic(remote.publicKey);
  let closed = 0;
  const pending = startRelayChannel('browser', fresh(), { send() {}, close() { closed++; } }, () => assert.fail());
  pending.receive('r1h.desktop.' + point);
  for (let i = 0; i < 9; i++) pending.receive('r1d.00000000.' + 'A'.repeat(22));
  assert.equal(closed, 1);
});

test('close is idempotent during setup and during encryption, without late callbacks or frames', async t => {
  let opened = 0, writes = 0, closes = 0;
  const pending = startRelayChannel('browser', fresh(), { send() { writes++; }, close() { closes++; } }, () => opened++);
  pending.close();
  pending.close();
  const live = await pair(t);
  let notified = 0;
  live.desktop.onClose(() => { throw Error('ignored listener'); });
  live.desktop.onClose(() => notified++);
  live.desktop.send('pending encryption');
  live.desktop.close();
  live.desktop.close();
  live.desktop.onClose(() => notified++);
  await delay(15);
  assert.equal(opened, 0);
  assert.equal(writes, 0);
  assert.equal(closes, 1);
  assert.equal(notified, 2);
  assert.equal(live.packets.desktop.length, 1);
  assert.deepEqual(live.closes, { desktop: 1, browser: 1 });
  assert.throws(() => live.desktop.send('already closed'), /CHANNEL_CLOSED/);
});
