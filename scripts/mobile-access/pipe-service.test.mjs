// node --test scripts/mobile-access/pipe-service.test.mjs
// HTTP loopback only. The TLS terminator and its role check are test doubles.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { attachPipeService } from './pipe-service.mjs';

const room = () => randomBytes(32).toString('hex');
const hello = role => 'r1h.' + role + '.04' + 'a'.repeat(128);
const data = (n = 22, seq = 1) => 'r1d.' + seq.toString(16).padStart(8, '0') + '.' + '_-'.repeat(Math.ceil(n / 2)).slice(0, n);
const greetings = hello('desktop').length + hello('browser').length;
const take = (emitter, name) => once(emitter, name, { signal: AbortSignal.timeout(3000) });
async function receive(ws, text) {
  const [raw, binary] = await take(ws, 'message');
  assert.ok(!binary && raw.toString() === text);
}
async function closed(ws, expected = 1008) {
  const [code, reason] = await ws.closed;
  assert.equal(reason.length, 0);
  if (expected) assert.equal(code, expected);
}
async function relay(from, to, text) {
  const delivered = receive(to, text);
  from.send(text);
  await delivered;
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dovun-pipe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'quota.json');
}

async function fixture(t, config = {}) {
  const quotaFile = config.quotaFile ?? scratch(t);
  const route = config.path ?? '/pipe';
  const server = createServer(), events = new EventEmitter(), sockets = new Set();
  const other = new WebSocketServer({ noServer: true });
  let desktopSocket, admissions = 0, notifications = 0;
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== route) {
      other.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => {});
        ws.on('message', () => ws.send('signal'));
      });
    } else if (req.headers['x-role'] === 'listen') desktopSocket = socket;
  });
  const pipe = attachPipeService(server, {
    authorize(req) {
      admissions++;
      const role = req.headers['x-role'];
      if (role === 'fail') throw Error('Rejected by proxy');
      return role;
    },
    request(name, id) { notifications++; events.emit('dial', name, id); return true; },
    quotaFile, dailyBytes: 1024 * 1024, ...config,
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    pipe.close();
    for (const ws of sockets) ws.terminate();
    for (const ws of other.clients) ws.terminate();
    other.close();
    await new Promise(resolve => server.close(resolve));
  }
  t.after(close);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  assert.notEqual(port, 47317);

  async function open(role = 'dial', path = route, autoPong = true) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + path, {
      headers: { 'x-role': role }, handshakeTimeout: 2000, perMessageDeflate: false, autoPong,
    });
    sockets.add(ws);
    ws.on('error', () => {});
    ws.closed = new Promise(resolve => ws.once('close', (...args) => { sockets.delete(ws); resolve(args); }));
    await take(ws, 'open');
    return ws;
  }
  async function dial(name = room(), autoPong = true) {
    const browser = await open('dial', route, autoPong);
    const notified = take(events, 'dial');
    browser.send(JSON.stringify({ dial: name }));
    const [seen, id] = await notified;
    assert.ok(seen === name && /^[0-9a-f-]{36}$/.test(id));
    return { browser, id };
  }
  async function pair(name, greet = true, autoPong = true) {
    const { browser, id } = await dial(name, autoPong);
    const desktop = await open('listen');
    const ready = Promise.all([receive(browser, 'ready'), receive(desktop, 'ready')]);
    desktop.send(JSON.stringify({ join: id }));
    await ready;
    if (greet) {
      await relay(desktop, browser, hello('desktop'));
      await relay(browser, desktop, hello('browser'));
    }
    return { browser, desktop, id };
  }
  return {
    ...pipe, close, quotaFile, open, dial, pair, socket: () => desktopSocket,
    admissions: () => admissions, notifications: () => notifications,
  };
}

test('only handles /pipe and only accepts the exact authorized role and first frame', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  for (const path of ['/signal', '/pipe?extra=1', '/pipe/']) {
    const ws = await f.open('dial', path);
    await relay(ws, ws, 'signal');
  }
  assert.equal(f.admissions(), 0);
  for (const role of ['fail', 'other']) await assert.rejects(f.open(role));
  const hex = room();
  for (const [role, first] of [
    ['dial', JSON.stringify({ join: randomUUID() })], ['listen', JSON.stringify({ dial: hex })],
    ['dial', JSON.stringify({ dial: hex, extra: 1 })], ['dial', JSON.stringify({ dial: 'A'.repeat(64) })],
    ['dial', '{"dial":"' + hex + '","dial":"' + hex + '"}'], ['dial', JSON.stringify({ dial: 'f'.repeat(63) })],
    ['dial', Buffer.from(JSON.stringify({ dial: hex }))], ['listen', JSON.stringify({ join: randomUUID() })],
    ['listen', JSON.stringify({ join: hex })], ['dial', 'not json'], ['dial', 'null'], ['dial', hello('browser')],
  ]) {
    const ws = await f.open(role);
    ws.send(first);
    await closed(ws);
  }
  assert.equal(f.notifications(), 0);
  assert.equal(f.usage().bytes, 0);
});

test('refuses absent Mac with 4404, premature data and reused or expired joins', { timeout: 6000 }, async t => {
  const absent = await fixture(t, { request: () => false });
  const unavailable = await absent.open();
  unavailable.send(JSON.stringify({ dial: room() }));
  await closed(unavailable, 4404);
  assert.equal(absent.usage().pending, 0);
  const f = await fixture(t);
  const pending = await f.dial();
  pending.browser.send(hello('browser'));
  await closed(pending.browser);
  const pair = await f.pair();
  for (const id of [pending.id, pair.id]) {
    const ws = await f.open('listen');
    ws.send(JSON.stringify({ join: id }));
    await closed(ws);
  }
  await relay(pair.browser, pair.desktop, data(21867));
  await relay(pair.desktop, pair.browser, data());
  assert.equal(f.usage().bytes, greetings + data(21867).length + data().length);
  pair.desktop.close();
  await closed(pair.browser);
  assert.equal(f.usage().pairs, 0);
});

test('rejects wrong-side greetings, duplicate greetings, unframed, binary and oversized messages', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  for (const [greet, text] of [
    [false, hello('desktop')], [false, data()], [true, hello('browser')], [true, '{"op":"task.submit"}'],
    [true, data(21868)], [true, data(21)], [true, data() + '='], [true, data() + '\n'],
    [true, data() + '中'], [true, 'r1d.0000000A.' + 'a'.repeat(22)],
    [true, Buffer.from(data())], [true, 'x'.repeat(23 * 1024 + 1)],
  ]) {
    const { browser, desktop } = await f.pair(room(), greet);
    const before = f.usage().bytes;
    let forwarded = false;
    desktop.on('message', () => { forwarded = true; });
    browser.send(text);
    await Promise.all([closed(browser, 0), closed(desktop, 0)]);
    assert.equal(forwarded, false);
    assert.equal(f.usage().bytes, before);
  }
});

test('overlap permits replacement after authentication, never evicts an old pair just for knowing a room', { timeout: 6000 }, async t => {
  const f = await fixture(t, { roomDialsPerMinute: 4 });
  const key = room(), first = await f.pair(key), second = await f.pair(key), third = await f.dial(key);
  assert.equal(f.usage().pending, 1);
  async function denied() {
    const ws = await f.open();
    ws.send(JSON.stringify({ dial: key }));
    await closed(ws);
  }
  await denied();
  await relay(first.desktop, first.browser, data());
  await relay(second.browser, second.desktop, data());
  first.desktop.terminate();
  await closed(first.browser);
  const latest = await f.pair(key);
  third.browser.close();
  await closed(third.browser, 0);
  await denied(); // 4 attempts within a minute, while only two pairs remain.
  assert.equal(f.notifications(), 4);
  await relay(latest.desktop, latest.browser, data());
});

test('caps total concurrency and buffered output', { timeout: 8000 }, async t => {
  const capped = await fixture(t, { maxPairs: 1 });
  const pending = await capped.dial();
  const extra = await capped.open();
  extra.send(JSON.stringify({ dial: room() }));
  await closed(extra);
  assert.equal(capped.notifications(), 1);
  pending.browser.terminate();
  const f = await fixture(t, { queueBytes: 200 });
  const { browser, desktop } = await f.pair();
  const socket = f.socket();
  socket.cork();
  try {
    browser.send(data(140));
    browser.send(data(140));
    await closed(browser);
    assert.equal(f.usage().bytes, greetings + data(140).length);
  } finally { socket.uncork(); }
  await closed(desktop);
});

test('the default relay admits 20 pairs, rejects the next and reuses a released slot', { timeout: 8000 }, async t => {
  const f = await fixture(t, { path: '/phone/pipe', dailyBytes: 100 * 1024 ** 2 });
  const pairs = [];
  for (let i = 0; i < 20; i++) pairs.push(await f.pair());
  const extra = await f.open();
  extra.send(JSON.stringify({ dial: room() }));
  await closed(extra);
  assert.equal(f.notifications(), 20);
  assert.equal(f.usage().pairs, 20);
  await Promise.all(pairs.map(async ({ browser, desktop }, i) => {
    await relay(desktop, browser, data(21867, i + 1));
    await relay(browser, desktop, data(21867, i + 21));
  }));
  const sent = 20 * (greetings + 2 * data(21867).length);
  assert.equal(f.usage().bytes, sent);
  assert.equal(f.usage().reservedBytes, Math.ceil(sent / 65536) * 65536);
  pairs[0].browser.close();
  await closed(pairs[0].desktop);
  assert.equal(f.usage().pairs, 19);
  await f.pair();
  assert.equal(f.usage().pairs, 20);
  assert.equal(f.usage().bytes, sent + greetings);
});

test('paces a 32-list initial sync under the shared 64 frames/s limit without disconnecting', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const start = performance.now();
  const { browser, desktop } = await f.pair();
  let bytes = greetings;
  // Like syncTasks, wait for each reply before asking for the next. Each list
  // needs a subscription and a page request, represented by opaque test frames.
  for (let list = 0; list < 32; list++) {
    for (let op = 0; op < 2; op++) {
      const seq = list * 2 + op + 1;
      const request = data(180, seq), reply = data(op ? 512 : 180, seq);
      await relay(browser, desktop, request);
      await relay(desktop, browser, reply);
      bytes += request.length + reply.length;
    }
  }
  assert.ok(performance.now() - start >= 1950); // 130 frames including both greetings.
  assert.equal(f.usage().bytes, bytes);
  assert.equal(f.usage().pairs, 1);
});

test('paces full pages under the byte budget, preserving FIFO and counting only dispatched frames', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  const { browser, desktop } = await f.pair();
  const start = performance.now();
  const pages = Array.from({ length: 14 }, (_, index) => data(21867, index + 1));
  // Eleven fit in a sliding second. The last three must wait in the queue.
  for (const page of pages.slice(0, 11)) await relay(desktop, browser, page);
  const received = [];
  const delivered = new Promise(resolve => browser.on('message', raw => {
    received.push(raw.toString());
    if (received.length === 3) resolve();
  }));
  for (const page of pages.slice(11)) desktop.send(page);
  const pong = take(desktop, 'pong');
  desktop.ping();
  await pong;
  assert.equal(f.usage().bytes, greetings + 11 * pages[0].length);
  await delivered;
  assert.ok(performance.now() - start >= 950);
  assert.ok(pages.slice(11).every((page, index) => received[index] === page));
  assert.equal(f.usage().bytes, greetings + pages.length * pages[0].length);
});

test('closes on excessive pending frames, bytes or a frame larger than the entire rate budget', { timeout: 5000 }, async t => {
  for (const [options, count, size] of [
    [{ framesPerSecond: 2 }, 129, 22],
    [{ framesPerSecond: 2, queueBytes: 300 }, 2, 140],
    [{ bytesPerSecond: greetings }, 1, 512],
  ]) {
    const f = await fixture(t, options);
    const { browser, desktop } = await f.pair();
    let delivered = 0;
    desktop.on('message', () => delivered++);
    for (let i = 1; i <= count; i++) browser.send(data(size, i));
    await Promise.all([closed(browser), closed(desktop)]);
    assert.equal(delivered, 0);
    assert.equal(f.usage().bytes, greetings);
    assert.equal(f.usage().pairs, 0);
  }
});

test('expires a sustained backlog before the phone request times out', { timeout: 8000 }, async t => {
  const f = await fixture(t, { framesPerSecond: 2 });
  const { browser, desktop } = await f.pair();
  let delivered = 0;
  desktop.on('message', () => delivered++);
  for (let seq = 1; seq <= 12; seq++) browser.send(data(22, seq));
  await Promise.all([closed(browser), closed(desktop)]);
  assert.ok(delivered > 0 && delivered <= 8);
  assert.equal(f.usage().bytes, greetings + delivered * data().length);
  assert.equal(f.usage().pairs, 0);
});

test('cancels pending frames on either disconnect or stop', { timeout: 5000 }, async t => {
  const fixtures = [];
  for (const action of ['desktop', 'browser', 'stop']) {
    const f = await fixture(t, { framesPerSecond: 2 });
    const { browser, desktop } = await f.pair();
    let delivered = false;
    desktop.on('message', () => { delivered = true; });
    browser.send(data());
    const pong = take(browser, 'pong');
    browser.ping();
    await pong;
    assert.equal(f.usage().pairs, 1);
    assert.equal(f.usage().bytes, greetings);
    if (action === 'desktop') desktop.close();
    else if (action === 'browser') browser.close();
    else f.stopRelay();
    fixtures.push({ f, browser, desktop, forwarded: () => delivered });
  }
  await wait(1100);
  for (const { f, browser, desktop, forwarded } of fixtures) {
    await Promise.all([closed(browser, 0), closed(desktop, 0)]);
    assert.equal(f.usage().pairs, 0);
    assert.equal(f.usage().bytes, greetings);
    assert.equal(forwarded(), false);
  }
});

test('does not reserve queued data ahead of another pair or forward it after daily exhaustion', { timeout: 5000 }, async t => {
  const f = await fixture(t, { framesPerSecond: 2, dailyBytes: 2 * greetings });
  const { browser, desktop } = await f.pair();
  let delivered = false;
  desktop.on('message', () => { delivered = true; });
  browser.send(data());
  const pong = take(browser, 'pong');
  browser.ping();
  await pong;
  assert.equal(f.usage().bytes, greetings);
  await f.pair(); // The second pair consumes the remaining bytes during the hold.
  await Promise.all([closed(browser), closed(desktop)]);
  assert.equal(delivered, false);
  assert.equal(f.usage().bytes, 2 * greetings);
  assert.equal(f.usage().enabled, false);
});

test('expires missing first frames, abandoned or silent joins and lost heartbeat', { timeout: 6000 }, async t => {
  const f = await fixture(t, { handshakeMs: 150 });
  await closed(await f.open());
  await closed((await f.dial()).browser);
  const idle = await f.pair(room(), false);
  await relay(idle.browser, idle.desktop, hello('browser'));
  await closed(idle.desktop);
  await closed(idle.browser);
  assert.equal(f.usage().pending, 0);
  const g = await fixture(t, { heartbeatMs: 150 });
  const healthy = await g.pair();
  const lost = await g.pair(room(), true, false);
  await closed(lost.desktop, 0);
  await closed(lost.browser, 0);
  await relay(healthy.desktop, healthy.browser, data());
  assert.equal(g.usage().pairs, 1);
});

test('mounts only the chosen pilot route and can stop relay without affecting signaling', { timeout: 5000 }, async t => {
  const f = await fixture(t, { path: '/phone/pipe' });
  const direct = await f.open('dial', '/phone/signal');
  const other = await f.open('dial', '/pipe');
  await relay(other, other, 'signal');
  assert.equal(f.admissions(), 0);
  const { browser, desktop } = await f.pair();
  const pending = await f.dial();
  const stalled = await f.open();
  const before = f.usage().bytes;
  f.stopRelay();
  f.stopRelay();
  assert.deepEqual(f.usage(), { ...f.usage(), pairs: 0, pending: 0, bytes: before, enabled: false });
  await Promise.all([browser, desktop, pending.browser, stalled].map(ws => closed(ws, 0)));
  await assert.rejects(f.open());
  await relay(direct, direct, 'signal');
});

test('reserves on disk before sending, counts both directions once and cannot reset the quota on restart', { timeout: 6000 }, async t => {
  let clock = Date.parse('2026-12-25T23:59:59Z');
  const quotaFile = scratch(t);
  const quota = { quotaFile, now: () => clock, dailyBytes: 512 + greetings + data().length, blockBytes: 512 };
  const sent = () => JSON.parse(readFileSync(quotaFile, 'utf8'));
  const f = await fixture(t, quota);
  const first = await f.pair();
  const written = statSync(quotaFile);
  assert.equal(written.mode & 0o077, 0);
  assert.deepEqual(sent(), { day: '2026-12-25', bytes: 512 });
  await relay(first.desktop, first.browser, data());
  await relay(first.browser, first.desktop, data());
  assert.equal(statSync(quotaFile).ino, written.ino);
  assert.equal(f.usage().bytes, greetings + 2 * data().length);
  assert.equal(f.usage().reservedBytes, 512);
  await f.close();
  const g = await fixture(t, quota);
  assert.equal(g.usage().bytes, 512);
  const second = await g.pair();
  await relay(second.browser, second.desktop, data());
  assert.equal(g.usage().bytes, quota.dailyBytes);
  assert.equal(g.usage().enabled, false);
  assert.deepEqual(sent(), { day: '2026-12-25', bytes: quota.dailyBytes });
  let extra = false;
  second.browser.on('message', () => { extra = true; });
  second.desktop.send(data());
  await Promise.all([closed(second.desktop), closed(second.browser)]);
  assert.equal(extra, false);
  await assert.rejects(g.open());
  await g.close();

  const h = await fixture(t, quota);
  await assert.rejects(h.open());
  clock += 1000;
  assert.deepEqual(h.usage(), {
    day: '2026-12-26', bytes: 0, reservedBytes: 0, dailyBytes: quota.dailyBytes, pairs: 0, pending: 0, enabled: true,
  });
  await h.pair();
  assert.deepEqual(sent(), { day: '2026-12-26', bytes: 512 });
  assert.deepEqual(readdirSync(join(quotaFile, '..')).sort(), ['quota.json', 'quota.json.initialized']);
  assert.equal(statSync(quotaFile + '.initialized').size, 0);
  assert.equal(statSync(quotaFile + '.initialized').mode & 0o077, 0);
  clock -= 1000;
  assert.equal(h.usage().enabled, false);
  assert.deepEqual(sent(), { day: '2026-12-26', bytes: 512 });
});

test('does not forward a partial frame or borrow bytes from tomorrow', { timeout: 5000 }, async t => {
  const dailyBytes = greetings + data().length - 1;
  const f = await fixture(t, { dailyBytes });
  const { desktop, browser } = await f.pair();
  let forwarded = false;
  browser.on('message', () => { forwarded = true; });
  desktop.send(data());
  await Promise.all([closed(desktop), closed(browser)]);
  assert.equal(forwarded, false);
  assert.equal(f.usage().bytes, greetings);
  assert.equal(f.usage().reservedBytes, dailyBytes);
});

test('rejects missing configuration, malformed, linked or lost quota records without exposing relay data', { timeout: 8000 }, async t => {
  const quotaFile = scratch(t);
  const config = { authorize: () => 'dial', request: () => true, quotaFile, dailyBytes: 10_000 };
  for (const bad of [
    { quotaFile: undefined }, { quotaFile: 'relative' }, { dailyBytes: 0 }, { dailyBytes: 1.2 },
    { dailyBytes: Infinity }, { path: '/signal' }, { maxPairs: 0 }, { blockBytes: -1 },
    { request: true }, { authorize: null }, { pauseAt90: 1 }, { onBudget: 'log' },
  ]) assert.throws(() => attachPipeService(createServer(), { ...config, ...bad }), /INVALID_PIPE_OPTIONS/);
  for (const content of [
    'not JSON', '{"day":"2026-01-01","bytes":-1}', '{"day":"2026-01-01","bytes":12,"other":1}',
    '{"day":"2026-01-01","bytes":4,"bytes":0}', '{"day":"2026-02-31","bytes":4}',
    '{"day":"2099-02-01","bytes":4}', '0'.repeat(300),
  ]) {
    writeFileSync(quotaFile, content);
    const f = await fixture(t, { quotaFile });
    assert.equal(f.usage().enabled, false);
    await assert.rejects(f.open());
    assert.equal(readFileSync(quotaFile, 'utf8'), content);
    await f.close();
  }
  const link = scratch(t);
  symlinkSync(quotaFile, link);
  const linked = await fixture(t, { quotaFile: link });
  await assert.rejects(linked.open());
  const missing = await fixture(t, { quotaFile: join(quotaFile, 'absent', 'invalid') });
  await assert.rejects(missing.open());

  const f = await fixture(t);
  const { browser, desktop } = await f.pair();
  const direct = await f.open('dial', '/signal');
  unlinkSync(f.quotaFile);
  desktop.send(data());
  await Promise.all([closed(browser, 0), closed(desktop, 0)]);
  assert.equal(f.usage().enabled, false);
  assert.equal(f.usage().bytes, greetings);
  await assert.rejects(f.open());
  await relay(direct, direct, 'signal');
});

test('warns on reservations, pauses only new pairs and keeps the actual byte ceiling', { timeout: 7000 }, async t => {
  let now = Date.parse('2026-12-28T23:59:59Z');
  const events = [];
  const f = await fixture(t, { dailyBytes: 10_000, blockBytes: 1000, pauseAt90: true,
    now: () => now, onBudget: event => events.push(event) });
  const direct = await f.open('dial', '/signal');
  const { desktop, browser } = await f.pair();
  const reach = async target => relay(browser, desktop, data(target - f.usage().bytes - data(0).length));
  await reach(6000);
  assert.equal(f.usage().reservedBytes, 6000);
  assert.equal(events.length, 0);
  await relay(desktop, browser, data());
  assert.deepEqual(events, [{
    level: 'warn', day: '2026-12-28', bytes: 6000 + data().length, reservedBytes: 7000, dailyBytes: 10000, accepting: true,
  }]);
  await reach(8000);
  const pending = await f.dial();
  const raw = await f.open('listen');
  await relay(desktop, browser, data());
  assert.equal(f.usage().enabled, false);
  assert.equal(f.usage().pairs, 1);
  assert.equal(f.usage().pending, 0);
  await Promise.all([closed(pending.browser), closed(raw)]);
  await assert.rejects(f.open());
  await assert.rejects(f.open('listen'));
  assert.equal(f.notifications(), 2);
  await reach(9999);
  assert.equal(f.usage().reservedBytes, 10000);
  assert.deepEqual(events.map(e => e.level), ['warn', 'pause-growth']);
  assert.equal(events[1].accepting, false);
  desktop.send(data());
  await Promise.all([closed(desktop), closed(browser)]);
  assert.equal(f.usage().bytes, 9999);
  await relay(direct, direct, 'signal');
  now += 1000;
  await f.pair();
  assert.equal(f.usage().enabled, true);
  assert.equal(f.usage().bytes, greetings);
  assert.deepEqual(events.map(e => e.level), ['warn', 'pause-growth', 'normal']);
  assert.equal(events[2].day, '2026-12-29');
});

test('manual pause persists across UTC rollover and a meter failure still cuts live pairs', { timeout: 6000 }, async t => {
  let now = Date.parse('2026-12-28T23:59:59Z');
  const events = [];
  const f = await fixture(t, { now: () => now, onBudget: event => events.push(event) });
  const direct = await f.open('dial', '/signal');
  const { desktop, browser } = await f.pair();
  f.pauseNew();
  f.pauseNew();
  now += 1000;
  await assert.rejects(f.open());
  await relay(desktop, browser, data());
  assert.equal(f.usage().bytes, data().length);
  assert.equal(f.usage().enabled, false);
  assert.deepEqual(events.map(e => e.level), ['manual-pause']);
  unlinkSync(f.quotaFile);
  browser.send(data());
  await Promise.all([closed(browser, 0), closed(desktop, 0)]);
  await assert.rejects(f.open());
  await relay(direct, direct, 'signal');
  assert.deepEqual(events.map(e => e.level), ['manual-pause', 'meter-lost']);
  assert.equal(events[1].accepting, false);
});

test('restores the reserved level on restart, supports monitor-only and refuses corrupted metering', async t => {
  const quotaFile = scratch(t);
  const events = [];
  const options = { quotaFile, dailyBytes: 10_000, blockBytes: 1000,
    now: () => Date.parse('2026-12-28T12:00:00Z'), onBudget: e => events.push(e) };
  writeFileSync(quotaFile, JSON.stringify({ day: '2026-12-28', bytes: 9000 }));
  const guard = await fixture(t, { ...options, pauseAt90: true });
  assert.equal(guard.usage().enabled, false);
  await assert.rejects(guard.open());
  await guard.close();
  const monitor = await fixture(t, options);
  const { desktop, browser } = await monitor.pair();
  await relay(desktop, browser, data(1000 - greetings - data(0).length));
  assert.equal(monitor.usage().bytes, 10000);
  assert.equal(monitor.usage().enabled, false);
  await monitor.close();
  writeFileSync(quotaFile, 'invalid');
  const lost = await fixture(t, options);
  assert.equal(lost.usage().enabled, false);
  assert.deepEqual(events.map(e => [e.level, e.accepting]), [
    ['pause-growth', false], ['pause-growth', true], ['exhausted', false], ['meter-lost', false],
  ]);
  assert.equal(readFileSync(quotaFile, 'utf8'), 'invalid');
});

test('a missing ledger after restart is not a fresh quota, and only verified restoration resumes forwarding', async t => {
  const quotaFile = scratch(t);
  const initial = await fixture(t, { quotaFile });
  await initial.pair();
  const valid = readFileSync(quotaFile);
  const reserved = initial.usage().reservedBytes;
  await initial.close();
  unlinkSync(quotaFile);
  const events = [];
  const missing = await fixture(t, { quotaFile, onBudget: event => events.push(event) });
  assert.equal(missing.usage().enabled, false);
  await assert.rejects(missing.open());
  assert.deepEqual(events.map(e => e.level), ['meter-lost']);
  const direct = await missing.open('dial', '/signal');
  await relay(direct, direct, 'signal');
  assert.throws(() => readFileSync(quotaFile), { code: 'ENOENT' });
  await missing.close();
  writeFileSync(quotaFile, valid, { mode: 0o600 });
  const restored = await fixture(t, { quotaFile });
  assert.equal(restored.usage().bytes, reserved);
  await restored.pair();
});

test('ignores reporter failures without admitting a new pair and rejects a damaged marker', async t => {
  const quotaFile = scratch(t);
  const f = await fixture(t, { quotaFile, dailyBytes: 70_000, pauseAt90: true, onBudget() { throw Error('output closed'); } });
  const { browser, desktop } = await f.pair();
  await assert.rejects(f.open());
  await relay(desktop, browser, data());
  assert.equal(f.usage().bytes, greetings + data().length);
  await f.close();
  const record = readFileSync(quotaFile, 'utf8');
  writeFileSync(quotaFile + '.initialized', 'invalid');
  const restarted = await fixture(t, { quotaFile });
  assert.equal(restarted.usage().enabled, false);
  await assert.rejects(restarted.open());
  assert.equal(readFileSync(quotaFile, 'utf8'), record);
});
