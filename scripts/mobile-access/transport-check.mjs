// node --import tsx scripts/mobile-access/transport-check.mjs [--turn] [--windows-stage | --windows-bundle release unpacked]
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { MAX_MOBILE_FRAME_BYTES } from '../../server/src/mobile-access/protocol.ts';
import { SIGNAL_LIMIT, binding, loopbackSdp, signalUrl, wrapDataChannel } from '../../server/src/mobile-access/signaling.ts';
import { attachSignalService } from './signal-service.mjs';
import { checkWindowsBundle, checkWindowsStage } from './windows-bundle.mjs';

const args = process.argv.slice(2);
const relayTest = args[0] === '--turn';
if (relayTest) args.shift();
const staged = args.length === 1 && args[0] === '--windows-stage';
assert.ok(args.length === 0 || staged || (args.length === 3 && args[0] === '--windows-bundle'),
  '用法 transport-check.mjs [--turn] [--windows-stage | --windows-bundle <release 目录> <安装包独立解压目录>]');
// A missing worker dependency would otherwise surface as SIGNAL_REJECTED.
if (relayTest) {
  try { import.meta.resolve('node-turn'); }
  catch (cause) { throw new Error('请按 scripts/mobile-access/README.md 准备回环测试依赖 node-turn@0.0.6', { cause }); }
}
// Only use a trusted local build. Compare the entire payload before loading
// its JS with the host Node. No Windows executables or native addons run.
const stage = staged ? checkWindowsStage() : undefined;
const bundle = args.length && !staged ? checkWindowsBundle(args[1], args[2]) : undefined;
const runtime = stage ? resolve(import.meta.dirname, '../../desktop/resources') : args[2];
const { listenMobile } = runtime
  ? await import(pathToFileURL(resolve(runtime, 'server/dist/mobile-access/desktop-transport.js')).href)
  : await import('../../server/src/mobile-access/desktop-transport.ts');

const script = buildSync({
  entryPoints: [resolve(import.meta.dirname, '../../client/src/mobile/transport.ts')],
  bundle: true, platform: 'browser', format: 'iife', globalName: 'mobile', write: false,
}).outputFiles[0].contents;
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'");
  if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' })
    .end('<!doctype html><script src="/transport.js"></script>');
  if (req.url === '/transport.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
  res.writeHead(404).end();
});

function validateBoundaries() {
  assert.throws(() => signalUrl('http://example.invalid'));
  assert.throws(() => signalUrl('http://localhost:9000'));
  const fingerprint = 'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':') + '\r\n';
  assert.throws(() => binding({ sdp: fingerprint }, null));
  assert.throws(() => binding({ sdp: fingerprint + fingerprint }, { sdp: fingerprint }));
  assert.throws(() => loopbackSdp(fingerprint + 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' +
    'a=candidate:1 1 udp 12345 192.0.2.1 9999 typ host\r\n'));
  for (const invalid of [Buffer.alloc(1), '中'.repeat(Math.ceil(MAX_MOBILE_FRAME_BYTES / 3))]) {
    let closed = 0;
    const { channel, deliver } = wrapDataChannel({}, 'synthetic', () => { closed++; });
    channel.onMessage(() => assert.fail('Unexpected delivery of invalid inbound frame'));
    deliver(invalid);
    channel.close();
    assert.equal(closed, 1);
  }
}

async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await sleep(50);
  }
  throw Error('EXPECTED_STATE_TIMEOUT');
}

async function rejected(url, origin, frame) {
  const ws = new WebSocket(url, { origin, handshakeTimeout: 2000 });
  const result = new Promise(resolve => {
    ws.on('error', () => resolve('refused'));
    ws.on('open', () => {
      if (!frame) resolve('unexpected');
      else ws.send(frame);
    });
    ws.on('close', code => resolve(code));
  });
  try { assert.equal(await result, frame ? 1008 : 'refused'); }
  finally { ws.terminate(); }
}

async function open(page, room) {
  await page.evaluate(async room => {
    window.control = new AbortController();
    window.channel = await mobile.connectMobile(room, control.signal);
    window.closedByPeer = false;
    window.messages = [];
    channel.onClose(() => { window.closedByPeer = true; });
    channel.onMessage(text => messages.push(text));
  }, room);
  await page.waitForFunction(() => messages.includes('ready'), null, { timeout: 5000 });
  const desktopChannel = active.get(room);
  assert.ok(desktopChannel);
  assert.ok(await page.evaluate(expected => channel.binding === expected && /^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(expected),
    desktopChannel.binding), 'Channel binding differs');
  return desktopChannel;
}

async function echo(page, value) {
  await page.evaluate(value => channel.send(value), value);
  await page.waitForFunction(value => messages.includes(value), value, { timeout: 5000 });
}

validateBoundaries();
const active = new Map();
const root = mkdtempSync(join(tmpdir(), 'dovun-transport-'));
const rooms = Array.from({ length: 2 }, () => randomBytes(32).toString('hex'));
const timeout = setTimeout(() => { throw Error('TRANSPORT_CHECK_TIMEOUT'); }, 60_000);
let signal, desktop, browser, relay, upgrades = 0;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = signalUrl(origin);
  const watch = () => { upgrades++; };
  server.on('upgrade', watch);
  signal = attachSignalService(server);
  await rejected(url, 'http://127.0.0.1:1');
  await rejected(origin.replace('http:', 'ws:') + '/signal?invalid', origin);
  await rejected(url, origin, JSON.stringify({ type: 'listen', rooms: ['invalid'] }));
  await rejected(url, origin, JSON.stringify({ type: 'dial', room: rooms[0], extra: true }));
  await rejected(url, origin, Buffer.alloc(8));
  const tooLarge = new WebSocket(url, { origin });
  await once(tooLarge, 'open');
  tooLarge.send('x'.repeat(SIGNAL_LIMIT + 1));
  assert.equal((await once(tooLarge, 'close'))[0], 1009);

  browser = await chromium.launch({
    env: { HOME: root, PATH: process.env.PATH, TMPDIR: root, SystemRoot: process.env.SystemRoot },
    args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const pages = await Promise.all(rooms.map(async () => {
    const page = await browser.newPage({ serviceWorkers: 'block', isMobile: true, hasTouch: true });
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
    return page;
  }));
  const [first, second] = pages;
  const before = upgrades;
  desktop = listenMobile(origin + '/mobile/', (room, channel) => {
    active.set(room, channel);
    channel.onClose(() => { if (active.get(room) === channel) active.delete(room); });
    channel.onMessage(text => channel.send(text));
    channel.send('ready');
  });
  desktop.update([]);
  await sleep(100);
  assert.ok(await first.evaluate(async room => {
    const abort = new AbortController();
    abort.abort();
    try { await mobile.connectMobile(room, abort.signal); return false; }
    catch (error) { return error.message === 'ABORTED'; }
  }, rooms[0]));
  assert.equal(upgrades, before);
  assert.ok(await first.evaluate(async room => {
    try { await mobile.connectMobile(room, new AbortController().signal); return false; }
    catch (error) { return error.message === 'ROOM_NOT_FOUND'; }
  }, rooms[0]));
  assert.equal(upgrades - before, 3);
  desktop.update(rooms);
  const [initial, other] = await Promise.all(pages.map((page, index) => open(page, rooms[index])));
  await rejected(url, origin, JSON.stringify({ type: 'listen', rooms: [rooms[0]] }));
  assert.ok(initial.binding !== other.binding);
  await Promise.all([echo(first, 'one'), echo(second, 'two')]);
  assert.throws(() => initial.send('x'.repeat(MAX_MOBILE_FRAME_BYTES + 1)), /FRAME_TOO_LARGE/);
  assert.ok(await first.evaluate(max => {
    try { channel.send('中'.repeat(Math.ceil(max / 3))); return false; }
    catch (error) { return error.message === 'FRAME_TOO_LARGE'; }
  }, MAX_MOBILE_FRAME_BYTES));
  await echo(first, 'x'.repeat(MAX_MOBILE_FRAME_BYTES));

  await first.evaluate(() => control.abort());
  await eventually(() => !active.has(rooms[0]));
  const reconnected = await open(first, rooms[0]);
  assert.ok(initial.binding !== reconnected.binding);
  desktop.update([]);
  await echo(first, 'claimed');
  await echo(second, 'connected');
  desktop.update(rooms);
  await sleep(100);
  signal.close();
  signal = undefined;
  server.off('upgrade', watch);
  await echo(first, 'independent');
  await echo(second, 'offline');
  let retries = 0;
  const countRetries = () => { retries++; };
  first.on('websocket', countRetries);
  const since = performance.now();
  assert.ok(await first.evaluate(async room => {
    try { await mobile.connectMobile(room, new AbortController().signal); return false; }
    catch (error) { return error.message === 'SIGNAL_UNAVAILABLE'; }
  }, rooms[0]));
  first.off('websocket', countRetries);
  assert.equal(retries, 3);
  assert.ok(performance.now() - since >= 550);
  await echo(first, 'still-open');

  signal = attachSignalService(server, !relayTest ? {} : {
    async issueLoopbackRelay(ports) {
      relay = new Worker(new URL('./loopback-turn.mjs', import.meta.url), {
        workerData: { ports }, env: {}, execArgv: [],
      });
      return (await once(relay, 'message'))[0];
    },
  });
  await first.evaluate(() => control.abort());
  await eventually(() => !active.has(rooms[0]));
  await sleep(1100);
  await open(first, rooms[0]);
  await echo(first, 'recovered');
  if (relayTest) {
    relay.postMessage('metrics');
    const [usage] = await once(relay, 'message');
    assert.ok(usage.clientIngress > 0 && usage.peerIngress > 0);
  }
  desktop.close();
  await Promise.all(pages.map(page => page.waitForFunction(() => closedByPeer, null, { timeout: 5000 })));
  assert.equal(active.size, 0);
  console.log(JSON.stringify({
    ...(stage && { stage, host: process.platform + '-' + process.arch }),
    ...(bundle && { bundle, host: process.platform + '-' + process.arch }),
    chromium: browser.version(), loopback: true, parallel: 2, matchingBindings: true, newBindingOnRedial: true,
    maxBytes: MAX_MOBILE_FRAME_BYTES, rejectedFrames: true, roomNotFound: true, independent: true, attempts: retries,
    restored: true, forcedLoopbackRelay: relayTest, closed: true,
  }));
} finally {
  desktop?.close();
  signal?.close();
  server.close();
  server.closeAllConnections();
  await Promise.allSettled([browser?.close(), relay?.terminate()]);
  rmSync(root, { recursive: true, force: true });
  clearTimeout(timeout);
}
