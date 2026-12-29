// node --import tsx --test scripts/mobile-access/pilot-server.test.mjs
// Actual HTTPS and WSS on loopback. SDP and the issuer are isolated fixtures.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { WebSocket } from 'ws';
import { buildMobileWeb } from '../build-mobile-web.mjs';
import { DIRECT_UNAVAILABLE, ROOM_NOT_FOUND } from '../../server/src/mobile-access/signaling.ts';
import { startPilotServer } from './pilot-server.mjs';
import { withReadOnlyTrial } from './pilot-desktop.mjs';

test('read-only WSS trial rejects a live site, implicit opt-in or mixed entry before reading registration', async () => {
  for (const [webUrl, pipe] of [
    ['https://pilot.invalid/phone/mobile.html', undefined],
    ['https://pilot.invalid/mobile.html', true],
    ['https://pilot.invalid/phone/mobile.html?trial', true],
    ['https://pilot.invalid/phone/mobile.html#invite=example', true],
    ['http://pilot.invalid/phone/mobile.html', true],
    ['https://wwa.cby.red/phone/mobile.html', true],
    ['https://wwa.cby.red.:9443/phone/mobile.html', true],
  ]) {
    await assert.rejects(withReadOnlyTrial({ webUrl, pipe }), /^Error: INVALID_PILOT$/);
  }
});

const hex = () => randomBytes(32).toString('hex');
const desktopToken = hex();
const auth = { Authorization: 'Bearer ' + desktopToken };
const scratch = await mkdtemp(join(tmpdir(), 'dovun-pilot-'));
const staticDir = join(scratch, 'static');
const desktopTokenFile = join(scratch, 'desktop');
const keyFile = join(scratch, 'key.pem');
const certFile = join(scratch, 'cert.pem');
const config = { staticDir, desktopTokenFile, origin: 'https://127.0.0.1:0', tls: { keyFile, certFile } };
const proxy = { tls: undefined, proxy: true, origin: 'https://pilot.invalid' };
const forwarded = { Host: 'pilot.invalid', 'X-Forwarded-Proto': 'https' };
let ca;

before(async () => {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:other.invalid',
    '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  await chmod(keyFile, 0o600);
  ca = await readFile(certFile);
  await writeFile(desktopTokenFile, desktopToken + '\n', { mode: 0o600 });
  await buildMobileWeb(staticDir);
  await writeFile(join(staticDir, 'assets', 'unlisted.js'), 'not part of this build');
});
after(() => rm(scratch, { recursive: true, force: true }));

async function start(t, options = {}) {
  const server = await startPilotServer({ ...config, ...options });
  t.after(() => server.close());
  return server;
}

function request(server, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const send = server.origin === proxy.origin ? http : https;
    const req = send({ hostname: '127.0.0.1', port: server.port, method, path, headers, ca, agent: false }, res => {
      const body = [];
      res.on('data', chunk => body.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(body) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function socket(t, server, headers = {}, origin = server.origin, path = '/signal') {
  const scheme = server.origin === proxy.origin ? 'ws' : 'wss';
  const ws = new WebSocket(scheme + '://127.0.0.1:' + server.port + path,
    { ca, headers, origin, handshakeTimeout: 3000, perMessageDeflate: false });
  ws.on('error', () => {});
  t.after(() => ws.terminate());
  await once(ws, 'open');
  return ws;
}
function send(ws, data) { ws.send(JSON.stringify(data)); }
async function message(ws) {
  const [data] = await once(ws, 'message', { signal: AbortSignal.timeout(3000) });
  return JSON.parse(data.toString());
}
async function closed(ws, reason = 1008) {
  const [code, detail] = await once(ws, 'close', { signal: AbortSignal.timeout(3000) });
  assert.equal(code, reason);
  assert.equal(detail.length, 0);
}
async function listen(t, server, rooms) {
  const ws = await socket(t, server, auth);
  send(ws, { type: 'listen', rooms });
  ws.ping();
  await once(ws, 'pong', { signal: AbortSignal.timeout(3000) });
  return ws;
}

const sdp = 'v=0\r\na=fingerprint:sha-256 ' + Array(32).fill('01').join(':') +
  '\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\n' +
  'a=candidate:1 1 udp 100 192.0.2.1 49200 typ host\r\n';
const issue = () => ({ urls: 'turn:relay.invalid:3478?transport=udp', username: hex(), credential: hex(),
  expiresAt: Date.now() + 30_000 });

async function offer(t, server, desktop, room, relay, content = sdp) {
  const phone = await socket(t, server);
  const incoming = message(desktop);
  send(phone, { type: 'dial', room, ...(relay && { relay: true }) });
  const call = await incoming;
  assert.equal(call.type, 'call');
  assert.equal(call.room === room, true);
  assert.deepEqual(Object.keys(call).sort(), ['id', 'room', 'type']);
  send(desktop, { type: 'offer', id: call.id, sdp: content });
  return phone;
}
async function answer(phone, desktop, expectIce, beforeAnswer = () => {}) {
  const incoming = await message(phone);
  assert.equal(incoming.type, 'offer');
  assert.equal(!!incoming.ice, expectIce);
  if (expectIce) assert.deepEqual(Object.keys(incoming.ice).sort(), ['credential', 'urls', 'username']);
  assert.equal(JSON.stringify(incoming).includes(desktopToken), false);
  beforeAnswer();
  const forwarded = message(desktop);
  const done = closed(phone, 1000);
  send(phone, { type: 'answer', id: incoming.id, sdp: expectIce ? sdp.replace('typ host', 'typ relay') : sdp });
  const received = await forwarded;
  assert.equal(received.type, 'answer');
  assert.equal(received.id === incoming.id, true);
  assert.equal(received.ice, undefined);
  await done;
}

test('rejects insecure origins, listener overrides, incomplete TLS and non-private credential files', async () => {
  const loose = join(scratch, 'loose');
  const link = join(scratch, 'link');
  const malformed = join(scratch, 'malformed');
  await writeFile(loose, hex());
  await chmod(loose, 0o644);
  await symlink(desktopTokenFile, link);
  await writeFile(malformed, 'bad input', { mode: 0o600 });
  for (const options of [
    { origin: 'http://127.0.0.1:0' }, { origin: 'https://pilot.invalid/extra' },
    { origin: 'https://user@pilot.invalid' }, { origin: 'https://pilot.invalid:0' },
    { host: '0.0.0.0' }, { tls: undefined }, { proxy: true }, { forceRelay: true },
    { forceWss: true }, { forceWss: 'true' },
    { forceWss: true, pipe: {}, issueRelay: issue },
    { forceWss: true, pipe: {}, origin: 'https://wwa.cby.red' },
    { relay: { maxAgeMs: 120001 } }, { desktopTokenFile: undefined }, { desktopTokenFile: loose },
    { desktopTokenFile: link }, { desktopTokenFile: malformed }, { tls: { keyFile: loose, certFile } },
  ]) await assert.rejects(startPilotServer({ ...config, ...options }).then(server => server.close()),
    { message: 'INVALID_PILOT_CONFIG' });
});

test('HTTPS serves only the verified build in memory and never falls back to an owner page', async t => {
  const server = await start(t);
  assert.equal(server.origin, 'https://127.0.0.1:' + server.port);
  const script = await readFile(join(staticDir, 'mobile-shell.js'), 'utf8');
  const files = JSON.parse(script.match(/const MOBILE_FILES = (.+);/)[1]);
  const types = { '.css': 'text/css', '.html': 'text/html', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
  for (const [file] of [...files, ['mobile-shell.js']]) {
    const response = await request(server, '/' + file);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'].split(';')[0], types[extname(file)]);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.body.equals(await readFile(join(staticDir, file))), true);
    assert.equal(response.body.includes(desktopToken), false);
  }
  for (const path of ['/', '/index.html', '/signal', '/assets/unlisted.js', '/mobile.html?x',
    '/assets/../mobile.html', '/%6dobile.html', '/api/v1/tasks', '/desktop', '/key.pem']) {
    assert.equal((await request(server, path)).status, 404);
  }
  assert.equal((await request(server, '/mobile.html', { method: 'HEAD' })).body.length, 0);
  assert.equal((await request(server, '/mobile.html', { method: 'POST' })).status, 405);
  for (const headers of [auth, { Host: 'other.invalid' }, { Origin: 'https://other.invalid' }]) {
    assert.equal((await request(server, '/mobile.html', { headers })).status, 403);
  }
  await server.close();
  await server.close();
});

test('fails closed on missing files, mixed builds, replaced worker and symlinked assets', async () => {
  const copy = join(scratch, 'mixed');
  await cp(staticDir, copy, { recursive: true });
  for (const name of ['mobile.html', 'mobile-shell.js']) {
    const path = join(copy, name);
    await rm(path);
    await assert.rejects(startPilotServer({ ...config, staticDir: copy }), /INVALID_PILOT_CONFIG/);
    await symlink(join(staticDir, name), path);
    await assert.rejects(startPilotServer({ ...config, staticDir: copy }), /INVALID_PILOT_CONFIG/);
    await rm(path);
    await writeFile(path, 'corrupt');
    await assert.rejects(startPilotServer({ ...config, staticDir: copy }), /INVALID_PILOT_CONFIG/);
    await writeFile(path, await readFile(join(staticDir, name)));
  }
});

test('loopback proxy requires the configured origin and HTTPS indication for HTTP and upgrade', async t => {
  const server = await start(t, proxy);
  assert.equal((await request(server, '/mobile.html', { headers: forwarded })).status, 200);
  assert.equal((await request(server, '/mobile.html', { headers: { Host: 'pilot.invalid' } })).status, 403);
  await assert.rejects(socket(t, server, { Host: 'pilot.invalid' }));
  await assert.rejects(socket(t, server, forwarded, 'https://other.invalid'));
  const phone = await socket(t, server, forwarded);
  send(phone, { type: 'dial', room: hex() });
  await closed(phone, ROOM_NOT_FOUND);
});

test('only a bearer-authenticated desktop can register; mobile upgrades are dial-only', async t => {
  const server = await start(t);
  await assert.rejects(socket(t, server, {}, 'https://other.invalid'));
  await assert.rejects(socket(t, server, { Host: 'other.invalid' }));
  await assert.rejects(socket(t, server, {}, server.origin, '/signal?token=unused'));
  await assert.rejects(socket(t, server, { Authorization: 'Bearer ' + hex() }));
  const room = hex();
  const anonymous = await socket(t, server);
  send(anonymous, { type: 'listen', rooms: [room] });
  await closed(anonymous);
  const wrongRole = await socket(t, server, auth);
  send(wrongRole, { type: 'dial', room });
  await closed(wrongRole);
  const phone = await socket(t, server);
  send(phone, { type: 'dial', room });
  await closed(phone, ROOM_NOT_FOUND);
  const desktop = await listen(t, server, [room]);
  const disabled = await socket(t, server);
  send(disabled, { type: 'dial', room, relay: true });
  await closed(disabled);
  await answer(await offer(t, server, desktop, room, false), desktop, false);
});

test('direct first, opt-in relay after an authorized offer, per-room/global limits and independent shutoff', async t => {
  const issued = [];
  const server = await start(t, { relay: { perRoom: 1, global: 2 }, issueRelay: room => { issued.push(room); return issue(); } });
  const [a, b, c] = [hex(), hex(), hex()];
  const desktop = await listen(t, server, [a, b, c]);
  const bad = await offer(t, server, desktop, a, true, 'invalid');
  await Promise.all([closed(bad), message(desktop)]);
  await answer(await offer(t, server, desktop, a, false), desktop, false);
  assert.equal(issued.length, 0);
  await answer(await offer(t, server, desktop, a, true), desktop, true);
  const overRoom = await offer(t, server, desktop, a, true);
  await Promise.all([closed(overRoom), message(desktop)]);
  await answer(await offer(t, server, desktop, b, true), desktop, true);
  const overGlobal = await offer(t, server, desktop, c, true);
  await Promise.all([closed(overGlobal), message(desktop)]);
  assert.equal(issued.length, 2);
  assert.equal(issued[0] === a && issued[1] === b, true);
  assert.deepEqual(server.stopRelay(), { issuing: false, existingAllocations: 'not-revoked' });
  const disabled = await socket(t, server);
  send(disabled, { type: 'dial', room: a, relay: true });
  await closed(disabled);
  await answer(await offer(t, server, desktop, a, false), desktop, false);
});

test('force relay still requires a registered room and credentials with an enforced short lifetime', async t => {
  const responses = [
    () => ({ ...issue(), expiresAt: Date.now() - 1 }),
    () => ({ ...issue(), expiresAt: Date.now() + 180_000 }),
    () => ({ ...issue(), urls: 'turn:127.0.0.1:3478?transport=udp' }),
    () => { throw Error('issuer detail must remain local'); },
    issue,
  ];
  const server = await start(t, { forceRelay: true, relay: { perRoom: 5 }, issueRelay: () => responses.shift()() });
  const room = hex();
  const unknown = await socket(t, server);
  send(unknown, { type: 'dial', room });
  await closed(unknown, ROOM_NOT_FOUND);
  assert.equal(responses.length, 5);
  const desktop = await listen(t, server, [room]);
  for (let i = 0; i < 4; i++) {
    const phone = await offer(t, server, desktop, room, false);
    const [, cancel] = await Promise.all([closed(phone), message(desktop)]);
    assert.equal(cancel.type, 'cancel');
  }
  await answer(await offer(t, server, desktop, room, false), desktop, true);
  server.stopRelay();
  const disabled = await socket(t, server);
  send(disabled, { type: 'dial', room });
  await closed(disabled);
});

test('room removal while issuing prevents a late credential from reaching the phone', { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const server = await start(t, { issueRelay: async () => { started.resolve(); return pending.promise; } });
  const room = hex();
  const desktop = await listen(t, server, [room]);
  const phone = await offer(t, server, desktop, room, true);
  let delivered = 0;
  phone.on('message', () => delivered++);
  await started.promise;
  send(desktop, { type: 'listen', rooms: [hex()] });
  const [, cancel] = await Promise.all([closed(phone), message(desktop)]);
  assert.equal(cancel.type, 'cancel');
  pending.resolve(issue());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered, 0);
});

test('stopping issuance rejects a pending token but leaves already-issued negotiations alone', { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const a = hex(), b = hex();
  const server = await start(t, { issueRelay: async room => {
    if (room === a) return issue();
    started.resolve();
    return pending.promise;
  } });
  const desktop = await listen(t, server, [a, b]);
  const waiting = await offer(t, server, desktop, b, true);
  let delivered = 0;
  waiting.on('message', () => delivered++);
  await started.promise;
  // Let the other registered room receive its credential before shutting off
  // issuance. The pilot does not claim to revoke an existing TURN allocation.
  const issued = await offer(t, server, desktop, a, true);
  await answer(issued, desktop, true, () => {
    assert.deepEqual(server.stopRelay(), { issuing: false, existingAllocations: 'not-revoked' });
  });
  const cancelled = Promise.all([closed(waiting), message(desktop)]);
  pending.resolve(issue());
  const [, cancel] = await cancelled;
  assert.equal(cancel.type, 'cancel');
  assert.equal(delivered, 0);
  await answer(await offer(t, server, desktop, a, false), desktop, false);
});

test('TURN trial rejects a non-relay answer and forwards only sanitized SDP', async t => {
  const server = await start(t, { forceRelay: true, issueRelay: issue });
  const room = hex();
  const desktop = await listen(t, server, [room]);
  const unsafe = sdp.replace('typ host', 'typ host generation 0 network-cost 999');
  const phone = await offer(t, server, desktop, room, false, unsafe);
  const offerFrame = await message(phone);
  assert.equal(offerFrame.sdp, sdp);
  send(phone, { type: 'answer', sdp, id: offerFrame.id });
  const [, cancel] = await Promise.all([closed(phone), message(desktop)]);
  assert.equal(cancel.type, 'cancel');
});

test('forced WSS trial requires a registered room and does not spend quota on signaling', async t => {
  const server = await start(t, { forceWss: true, pipe: { quotaFile: join(scratch, 'trial-ledger'), dailyBytes: 1024 ** 2 } });
  const path = '/phone/signal';
  const desktop = await socket(t, server, auth, server.origin, path);
  const room = hex();
  let messages = 0;
  desktop.on('message', () => messages++);
  send(desktop, { type: 'listen', rooms: [room] });
  desktop.ping();
  await once(desktop, 'pong', { signal: AbortSignal.timeout(3000) });
  for (const [data, expected] of [
    [{ room: hex() }, ROOM_NOT_FOUND], [{ room, relay: true }, 1008], [{ room, forceWss: true }, 1008],
    [{ room }, DIRECT_UNAVAILABLE],
  ]) {
    const phone = await socket(t, server, {}, server.origin, path);
    send(phone, { type: 'dial', ...data });
    await closed(phone, expected);
  }
  assert.equal(messages, 0);
  assert.equal(server.usage().bytes, 0);
  assert.equal(server.usage().pairs, 0);
});

test('provisioned listener can report no ICE offer without treating a policy rejection as a relay request', async t => {
  const server = await start(t, { pipe: { quotaFile: join(scratch, 'fallback-ledger'), dailyBytes: 1024 ** 2 } });
  const path = '/phone/signal';
  const desktop = await socket(t, server, auth, server.origin, path);
  const room = hex();
  send(desktop, { type: 'listen', rooms: [room] });
  desktop.ping();
  await once(desktop, 'pong', { signal: AbortSignal.timeout(3000) });
  for (const noOffer of [true, undefined]) {
    const phone = await socket(t, server, {}, server.origin, path);
    send(phone, { type: 'dial', room });
    const call = await message(desktop);
    assert.equal(call.type, 'call');
    send(desktop, { type: 'cancel', id: call.id, noOffer });
    const [, cancel] = await Promise.all([closed(phone, noOffer ? 4410 : 1008), message(desktop)]);
    assert.equal(cancel.id, call.id);
  }
});

test('public routing is opt-in and never borrows the managed credential, room or relay budget', async t => {
  const { createHash } = await import('node:crypto');
  const route = key => createHash('sha256').update('dovun-route-v1:' + key).digest('hex');
  const pipe = { dailyBytes: 4_000_000, quotaFile: join(scratch, 'protected-usage') };
  const publicAccess = { dailyBytes: 70_000, quotaFile: join(scratch, 'auto-usage') };
  const keyA = hex(), keyB = hex(), room = hex();
  const desktop = key => ({ Authorization: 'Dovun ' + key });
  const ordinary = await start(t, { pipe });
  await assert.rejects(socket(t, ordinary, desktop(keyA), ordinary.origin, '/phone/signal'));
  for (const changes of [{ quotaFile: pipe.quotaFile }, { dailyBytes: 104857601 }, { dailyBytes: 0 }]) {
    await assert.rejects(startPilotServer({ ...config, pipe, publicAccess: { ...publicAccess, ...changes } }), /INVALID_PILOT/);
  }
  const server = await start(t, { pipe, publicAccess });
  const browser = async (key, path = 'signal') => {
    const ws = new WebSocket(server.origin.replace('https:', 'wss:') + '/phone/' + path, 'dovun.v1.' + route(key),
      { ca, origin: server.origin, handshakeTimeout: 3000 });
    ws.on('error', () => {});
    t.after(() => ws.terminate());
    await once(ws, 'open');
    return ws;
  };
  const open = (headers, path = 'signal') => socket(t, server, headers, server.origin, '/phone/' + path);
  const a = await open(desktop(keyA)), b = await open(desktop(keyB)), legacy = await open(auth);
  for (const ws of [a, b, legacy]) {
    send(ws, { type: 'listen', rooms: [room] });
    if (ws !== legacy) assert.deepEqual(await message(ws), { type: 'registered' });
    else { ws.ping(); await once(ws, 'pong'); }
  }
  const wrongRole = await browser(keyA);
  send(wrongRole, { type: 'listen', rooms: [room] });
  await closed(wrongRole);
  const unknown = await browser(route(keyA));
  send(unknown, { type: 'dial', room });
  await closed(unknown, ROOM_NOT_FOUND);
  for (const [source, dest] of [[await browser(keyA), a], [await browser(keyB), b], [await open({}), legacy]]) {
    const call = message(dest);
    send(source, { type: 'dial', room });
    const request = await call;
    assert.ok(request.type === 'call' && request.room === room);
    send(dest, { type: 'cancel', id: request.id });
    await closed(source);
  }
  const phone = await browser(keyA, 'pipe');
  const handshake = message(a);
  send(phone, { dial: room });
  const { id } = await handshake;
  const wrongJoin = await open(desktop(keyB), 'pipe');
  send(wrongJoin, { join: id });
  await closed(wrongJoin);
  const correct = await open(desktop(keyA), 'pipe');
  const ready = Promise.all([once(correct, 'message'), once(phone, 'message')]);
  send(correct, { join: id });
  for (const [text] of await ready) assert.equal(text.toString(), 'ready');
  const greeting = 'r1h.browser.04' + hex() + hex();
  const delivered = once(correct, 'message');
  phone.send(greeting);
  assert.ok((await delivered)[0].toString() === greeting);
  assert.equal(server.publicUsage().bytes, greeting.length);
  assert.equal(server.publicUsage().enabled, false);
  assert.equal(server.usage().bytes, 0);
  assert.equal(server.usage().enabled, true);
  await assert.rejects(browser(keyB, 'pipe'));
  const managed = await open({}, 'pipe');
  const pending = message(legacy);
  send(managed, { dial: room });
  assert.equal((await pending).type, 'pipe');
  for (const ws of [a, b, legacy, phone, correct, managed]) ws.terminate();
  await server.close();
  const restart = await start(t, { pipe, publicAccess });
  assert.equal(restart.publicUsage().enabled, false);
  assert.equal(restart.usage().enabled, true);
});
