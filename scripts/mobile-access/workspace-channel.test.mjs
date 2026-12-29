// node --import tsx --test scripts/mobile-access/workspace-channel.test.mjs
// Synthetic API handlers, in-memory channels and a loopback-only relay.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { workspaceChannel } from '../../client/src/mobile/workspace-channel.ts';
import { serveWorkspace } from '../../server/src/mobile-access/workspace-channel.ts';
import { pipeEndpoint } from '../../server/src/mobile-access/phone-pipe.ts';
import { startRelayChannel } from '../../server/src/mobile-access/relay-channel.ts';
import { MAX_MOBILE_FRAME_BYTES } from '../../server/src/mobile-access/protocol.ts';
import { attachPipeService } from './pipe-service.mjs';

globalThis.location = new URL('https://web.invalid/');
const request = (path = '/api/tasks', init) => new Request(new URL(path, location.origin), init);
const until = async check => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await wait(5);
  }
  throw Error('Expected channel event did not arrive');
};

function fixture(t, handler, deliver = (_from, _text, send) => queueMicrotask(send)) {
  const pending = [], sent = [[], []], controller = new AbortController();
  let active = true, closed = false, cleanup;
  const channels = [0, 1].map(side => ({
    binding: 'fixture',
    onMessage(fn) { pending[side] = fn; },
    onClose() { throw Error('The caller owns onClose'); },
    close() {
      if (closed) return;
      closed = true;
      controller.abort();
      cleanup?.();
    },
    send(text) {
      if (closed) throw Error('closed');
      sent[side].push(text);
      deliver(side, text, () => pending[1 - side](text));
    },
  }));
  cleanup = serveWorkspace(channels[1], () => active, handler);
  const fetch = workspaceChannel(channels[0], controller.signal);
  t.after(cleanup);
  return {
    fetch, sent, pending, controller,
    revoke() { active = false; }, get closed() { return closed; },
  };
}

test('uses only scoped methods, same-origin API paths and business headers in both directions', async t => {
  let calls = 0;
  const f = fixture(t, async req => {
    calls++;
    assert.equal(req.url, 'https://workspace.invalid/api/tasks?list=a%2Fb');
    assert.equal(req.method, 'PATCH');
    assert.equal(req.credentials, 'omit');
    assert.equal(req.redirect, 'error');
    assert.deepEqual(Object.fromEntries(req.headers), {
      'content-type': 'application/json', 'x-request-id': 'id', 'x-dovun-language': 'zh-CN', 'if-match': '42',
    });
    assert.deepEqual(await req.json(), { title: '🌱 new task' });
    return Response.json({ error: 'VERSION_CONFLICT' }, { status: 409, headers: {
      'set-cookie': 'private-session', location: 'https://elsewhere.invalid/', 'x-dovun-mime-type': 'image/png', etag: '"v2"',
    } });
  });
  for (const url of ['https://other.invalid/api/tasks', '/login', '/api/tasks#other', '/api/%2fother',
    '/api/%252fother', '/api/%5Cother', '/api//other', '/api/tasks?token=hidden']) {
    await assert.rejects(f.fetch(request(url)));
  }
  await assert.rejects(f.fetch(request('/api/tasks', { method: 'REPORT' })));
  assert.equal(f.sent[0].length, 0);
  const result = await f.fetch(request('/api/tasks?list=a%2Fb', {
    method: 'PATCH', body: JSON.stringify({ title: '🌱 new task' }),
    headers: {
      'content-type': 'application/json', authorization: 'private-hub', cookie: 'private-cookie',
      'x-request-id': 'id', 'x-dovun-language': 'zh-CN', 'if-match': '42', 'x-csrf-token': 'private-csrf',
      'x-forwarded-for': 'private-address', 'x-dovun-loopback': 'private-desktop',
    },
  }));
  assert.equal(calls, 1);
  assert.equal(result.status, 409);
  assert.deepEqual(await result.json(), { error: 'VERSION_CONFLICT' });
  assert.equal(result.headers.get('set-cookie'), null);
  assert.equal(result.headers.get('location'), null);
  assert.equal(result.headers.get('x-dovun-mime-type'), 'image/png');
  assert.equal(result.headers.get('etag'), '"v2"');
  assert.doesNotMatch(f.sent.flat().join(''), /private-|elsewhere/);
});

test('concurrent requests can finish out of order, abort before dispatch, and fail independently', async t => {
  const order = [];
  let resume;
  const f = fixture(t, async req => {
    const name = new URL(req.url).pathname.slice(5);
    order.push(name);
    if (name === 'delayed') await new Promise(resolve => { resume = resolve; });
    if (name === 'failed') throw Error('server-only-exception');
    if (name === 'empty') return new Response(null, { status: 204 });
    return new Response(name);
  });
  const slow = f.fetch(request('/api/delayed'));
  const abort = new AbortController();
  const cancelled = f.fetch(request('/api/cancelled', { method: 'POST', signal: abort.signal }));
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) =>
    f.fetch(request('/api/' + i)).then(r => r.text())));
  assert.deepEqual(results, Array.from({ length: 50 }, (_, i) => String(i)));
  assert.equal(order.includes('cancelled'), false);
  assert.equal((await f.fetch(request('/api/empty'))).body, null);
  await assert.rejects(f.fetch(request('/api/failed')), /WORKSPACE_REQUEST_FAILED/);
  assert.doesNotMatch(f.sent.flat().join(''), /server-only-exception/);
  resume();
  assert.equal(await (await slow).text(), 'delayed');
});

test('SSE is delivered before completion, slow readers cannot block tasks, cancelling releases the server stream', async t => {
  let cursor, pulls = 0, cancelled = 0, aborted = 0;
  const f = fixture(t, async req => {
    if (req.url.endsWith('/api/tasks')) return Response.json({ updated: true });
    req.signal.addEventListener('abort', () => aborted++);
    return new Response(new ReadableStream({
      start(c) { cursor = c; },
      pull(c) {
        pulls++;
        if (req.url.endsWith('/api/unread')) c.enqueue(new Uint8Array(7168));
      },
      cancel() { cancelled++; },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const unread = await f.fetch(request('/api/unread'));
  const sse = await f.fetch(request('/api/v1/events'));
  assert.equal(sse.headers.get('content-type'), 'text/event-stream');
  const reader = sse.body.getReader();
  const first = reader.read();
  cursor.enqueue(new TextEncoder().encode('data: event\n\n'));
  assert.equal(new TextDecoder().decode((await first).value), 'data: event\n\n');
  await wait(10);
  assert.ok(pulls < 15);
  assert.deepEqual(await (await f.fetch(request())).json(), { updated: true });
  await reader.cancel();
  await unread.body.cancel();
  await until(() => cancelled === 2 && aborted === 2);
  assert.equal(f.closed, false);
});

test('bounded packet window waits for cumulative ACK and resumes a split 12 MiB JSON response', async t => {
  const data = JSON.stringify({ text: '🚀'.repeat((12 * 1024 * 1024 - 12) / 4) });
  let waiting = true;
  const delayed = [];
  const f = fixture(t, async req => {
    assert.equal(await req.text(), data);
    return new Response(data);
  }, (side, text, send) => {
    assert.ok(Buffer.byteLength(text) <= MAX_MOBILE_FRAME_BYTES);
    if (waiting && side) delayed.push(send);
    else queueMicrotask(send);
  });
  const res = f.fetch(request('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: data }));
  await wait(10);
  assert.equal(f.sent[0].length, 3);
  assert.ok(delayed.length);
  waiting = false;
  delayed.forEach(send => send());
  assert.equal(await (await res).text(), data);
});

test('crossed in-flight abort and revocation stop responses and never resend a mutation', async t => {
  let writes = 0, done = 0;
  const f = fixture(t, async req => {
    writes++;
    await new Promise(resolve => req.signal.addEventListener('abort', () => { done++; resolve(); }));
    return new Response('late');
  });
  const op = new AbortController();
  const result = f.fetch(request('/api/tasks', { method: 'POST', signal: op.signal }));
  await until(() => writes === 1);
  // With node --expose-gc, collect between dispatch and cancellation. A
  // listener on an otherwise unreachable follower signal can disappear.
  globalThis.gc?.();
  op.abort();
  await assert.rejects(result, { name: 'AbortError' });
  await until(() => done === 1);
  const pending = f.fetch(request('/api/tasks', { method: 'POST' }));
  await until(() => writes === 2);
  globalThis.gc?.();
  f.revoke();
  const afterRevocation = f.fetch(request());
  await Promise.all([assert.rejects(pending, /DISCONNECTED/), assert.rejects(afterRevocation, /DISCONNECTED/)]);
  assert.equal(done, 2);
  assert.equal(writes, 2);
  await assert.rejects(f.fetch(request()), /DISCONNECTED/);
});

test('compresses only negotiated full GET JSON responses, preserving bytes and metadata', async t => {
  const json = JSON.stringify({ title: '🌅 任务'.repeat(50_000) });
  const size = Buffer.byteLength(json);
  const handler = async req => new Response(json, { headers: {
    'content-type': 'application/json; charset=utf-8', 'content-length': String(size),
    ...(req.url.endsWith('partial') && { 'content-range': 'bytes 0-99/500' }),
  } });
  const compressed = fixture(t, handler);
  const result = await compressed.fetch(request());
  assert.equal(result.headers.get('content-length'), String(size));
  assert.equal(result.headers.get('content-encoding'), null);
  assert.equal(await result.text(), json);
  assert.ok(compressed.sent[1].join('').length < size / 5);
  for (const [req, supported] of [
    [request('/api/tasks', { method: 'POST' }), true], [request('/api/tasks', { headers: { range: 'bytes=0-99' } }), true],
    [request('/api/partial'), true], [request(), false],
  ]) {
    const plain = fixture(t, handler);
    const native = globalThis.DecompressionStream;
    try {
      if (!supported) globalThis.DecompressionStream = undefined;
      assert.equal(await (await plain.fetch(req)).text(), json);
      assert.doesNotMatch(plain.sent[1].join(''), /"gzip"/);
    } finally { globalThis.DecompressionStream = native; }
  }
});

test('enforces the declared decompressed length and isolates a broken compressed stream', async t => {
  for (const size of [32_768, 40_000]) {
    const f = fixture(t, async req => req.url.endsWith('bad')
      ? new Response('x'.repeat(35_000), { headers: { 'content-type': 'application/json', 'content-length': String(size) } })
      : Response.json({ ok: true }));
    const result = await f.fetch(request('/api/bad'));
    await assert.rejects(result.text(), /WORKSPACE_INVALID_LENGTH/);
    assert.deepEqual(await (await f.fetch(request())).json(), { ok: true });
  }
});

test('a missing acknowledgement shuts down this link without polling or replaying requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, async () => new Response(), () => {});
  const pending = f.fetch(request());
  await Promise.resolve();
  assert.equal(f.sent[0].length, 1);
  t.mock.timers.tick(30_000);
  await assert.rejects(pending, /DISCONNECTED/);
  assert.equal(f.sent[0].length, 1);
});

test('an abandoned response releases only that producer after its window fills', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  const f = fixture(t, async req => req.url.endsWith('unread') ? new Response(new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(7168)); },
    cancel() { cancelled = true; },
  })) : Response.json({ remains: true }));
  const unread = await f.fetch(request('/api/unread'));
  await wait(5);
  t.mock.timers.tick(30_000);
  await until(() => cancelled);
  await assert.rejects(unread.text(), /WORKSPACE_REQUEST_FAILED/);
  assert.deepEqual(await (await f.fetch(request())).json(), { remains: true });
});

test('reject malformed, repeated, over-budget or credential-bearing wire messages before routing', t => {
  const valid = { op: 'request', id: 1, method: 'GET', path: '/api/tasks', body: false, headers: [] };
  let calls = 0;
  for (const frames of [
    [{ ...valid, path: 'https://elsewhere.invalid/api/tasks' }],
    [{ ...valid, path: '/api/tasks/../auth' }],
    [{ ...valid, headers: [['cookie', 'private']] }],
    [{ ...valid, path: '/api/tasks?query=' + 'a'.repeat(16_384) }],
    [{ ...valid, method: 'CONNECT' }], [], [{ op: 'data', id: 1, bytes: 'AQ==' }],
  ]) {
    const f = fixture(t, async () => { calls++; return new Response(); });
    f.pending[1](JSON.stringify({ op: 'workspace.v1', ack: 0, frames }));
    assert.equal(f.closed, true);
  }
  assert.equal(calls, 0);
  const f = fixture(t, async () => { calls++; return new Response(); });
  f.pending[1](JSON.stringify({ op: 'workspace.v1', ack: 0, frames: [valid, valid] }));
  assert.equal(calls, 1);
  assert.equal(f.closed, true);
});

test('real encrypted relay carries concurrent binary uploads and responses within its shared queue', async t => {
  const channels = {}, peers = {}, room = randomBytes(32).toString('hex');
  let bytes = 0, peak = 0;
  for (const side of ['desktop', 'browser']) {
    peers[side] = startRelayChannel(side, room, {
      send(text) {
        const other = side === 'desktop' ? 'browser' : 'desktop';
        bytes += text.length;
        peak = Math.max(bytes, peak);
        setTimeout(() => {
          bytes -= text.length;
          peers[other].receive(text);
        }, 2);
      },
      close() { peers[side].close(); },
    }, channel => { channels[side] = channel; });
  }
  await until(() => channels.browser && channels.desktop);
  const signal = new AbortController();
  const cleanup = serveWorkspace(channels.desktop, () => true, async req => {
    const body = await req.arrayBuffer();
    return new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
  });
  t.after(() => { signal.abort(); cleanup(); });
  const fetch = workspaceChannel(channels.browser, signal.signal);
  const uploads = [randomBytes(65537), randomBytes(75000), randomBytes(256 * 1024)];
  await Promise.all(uploads.map(async (body, index) => {
    const res = await fetch(request('/api/v1/library/uploads/' + index + '/content', {
      method: 'PUT', body, headers: { 'content-type': 'application/octet-stream' },
    }));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), body);
  }));
  assert.ok(peak < 4 * 23 * 1024);
});

test('default relay budget paces an initial workspace burst, SSE and a binary upload without disconnecting', { timeout: 15_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dovun-workspace-relay-'));
  const room = randomBytes(32).toString('hex');
  const channels = {}, sockets = [];
  const injection = new AbortController();
  const server = createServer();
  let invitation;
  const relay = attachPipeService(server, {
    authorize: req => req.headers['x-role'],
    request: (_name, id) => { invitation = id; return true; },
    quotaFile: join(dir, 'quota'), dailyBytes: 4 * 1024 * 1024,
  });
  t.after(async () => {
    injection.abort();
    for (const ws of sockets) ws.terminate();
    relay.close();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  for (const side of ['browser', 'desktop']) {
    const ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/pipe', {
      headers: { 'x-role': side === 'browser' ? 'dial' : 'listen' }, perMessageDeflate: false,
    });
    sockets.push(ws);
    const endpoint = pipeEndpoint(side, room, text => ws.send(text), () => ws.close(), channel => { channels[side] = channel; });
    ws.on('message', raw => endpoint.receive(raw.toString('utf8')));
    ws.on('close', endpoint.close);
    ws.on('error', endpoint.close);
    await once(ws, 'open');
    if (side === 'browser') {
      ws.send(JSON.stringify({ dial: room }));
      await until(() => invitation);
    } else ws.send(JSON.stringify({ join: invitation }));
  }
  await until(() => channels.desktop && channels.browser);
  const binary = randomBytes(153600);
  const text = 'data: task updated 🌱\n\n';
  let events;
  const stop = serveWorkspace(channels.desktop, () => true, async req => {
    if (req.url.endsWith('/api/v1/events')) return new Response(new ReadableStream({
      start(stream) { events = stream; },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (req.method === 'PUT') {
      const read = Buffer.from(await req.arrayBuffer());
      assert.deepEqual(read, binary);
      return new Response(read);
    }
    await wait(2);
    return Response.json({ ok: true, data: 'b'.repeat(1024) });
  });
  t.after(stop);
  channels.desktop.onClose(stop);
  channels.browser.onClose(() => injection.abort());
  const fetch = workspaceChannel(channels.browser, injection.signal);
  const stream = await fetch(request('/api/v1/events'));
  const checks = Array.from({ length: 32 }, async () => {
    const result = await fetch(request());
    assert.equal((await result.json()).ok, true);
  });
  const response = fetch(request('/api/v1/library/uploads/fixture/content', {
    method: 'PUT', body: binary, headers: { 'content-type': 'application/octet-stream' },
  }));
  for (let i = 0; i < 64; i++) events.enqueue(new TextEncoder().encode(text));
  events.close();
  await Promise.all([
    ...checks,
    stream.text().then(value => assert.equal(value, text.repeat(64))),
    response.then(r => r.arrayBuffer()).then(result => assert.deepEqual(Buffer.from(result), binary)),
  ]);
  assert.equal(relay.usage().pairs, 1);
  assert.ok(relay.usage().bytes > 2 * 256 * 1024);
  assert.ok(!injection.signal.aborted);
});
