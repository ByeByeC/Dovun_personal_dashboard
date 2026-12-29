// Bounded loopback rehearsal. No input URLs, customer frames, workspace, or
// existing credentials. The child runs the actual HTTPS, signal and WSS service.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { blockSize } from './phone-budget.mjs';

const dailyBytes = 16 * 1024 ** 2;
const rounds = 32, interval = 125, frameBytes = 12 * 1024;
const take = (emitter, event, ms = 4000) => once(emitter, event, { signal: AbortSignal.timeout(ms) });
const hex = () => randomBytes(32).toString('hex');

async function serve() {
  const { startPilotServer } = await import('./pilot-server.mjs');
  const reports = [];
  const service = await startPilotServer({
    origin: 'https://127.0.0.1:0', staticDir: '../static', desktopTokenFile: '../desktop',
    tls: { certFile: '../cert.pem', keyFile: '../key.pem' },
    pipe: {
      quotaFile: join(process.cwd(), 'quota'), dailyBytes, pauseAt90: true,
      onBudget: ({ level, bytes, reservedBytes }) => reports.push({ level, bytes, reservedBytes }),
    },
  });
  process.once('disconnect', () => void service.close());
  let baseline;
  process.on('message', command => {
    if (command === 'start') baseline = process.cpuUsage();
    const usage = service.usage();
    process.send({ pairs: usage.pairs, pending: usage.pending, enabled: usage.enabled,
      bytes: usage.bytes, reservedBytes: usage.reservedBytes, reports,
      cpu: process.cpuUsage(baseline), maxRssKiB: process.resourceUsage().maxRSS });
  });
  process.send({ port: service.port });
}

async function receive(ws, expected) {
  const [frame, binary] = await take(ws, 'message');
  assert.ok(!binary && frame.toString() === expected);
}

async function run(directory, ca, token, size) {
  const child = fork(new URL(import.meta.url), [], { cwd: directory, execArgv: ['--import', import.meta.resolve('tsx')],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(child, 'exit');
  const clients = new Set();
  try {
    const [{ port }] = await take(child, 'message', 10000);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const host = '127.0.0.1:' + port;
    async function measure(command) {
      const sample = take(child, 'message');
      child.send(command);
      return (await sample)[0];
    }
    async function open(path, desktop = false) {
      const headers = desktop ? { Authorization: 'Bearer ' + token } : {};
      const socket = new WebSocket('wss://' + host + path,
        { headers, ca, origin: 'https://' + host, perMessageDeflate: false, handshakeTimeout: 3000 });
      clients.add(socket);
      socket.on('error', () => {});
      await take(socket, 'open');
      return socket;
    }

    const rooms = Array.from({ length: size === 3 ? 1 : size }, hex);
    const signal = await open('/phone/signal', true);
    signal.send(JSON.stringify({ type: 'listen', rooms }));
    signal.ping();
    await take(signal, 'pong');
    const pairs = [];
    let expected = 0;
    for (let i = 0; i < size; i++) {
      const room = rooms[i % rooms.length];
      const browser = await open('/phone/pipe');
      const call = take(signal, 'message');
      browser.send(JSON.stringify({ dial: room }));
      const offer = JSON.parse((await call)[0].toString());
      assert.ok(offer.type === 'pipe' && offer.room === room);
      const desktop = await open('/phone/pipe', true);
      const ready = Promise.all([receive(browser, 'ready'), receive(desktop, 'ready')]);
      desktop.send(JSON.stringify({ join: offer.id }));
      await ready;
      for (const [from, to, role] of [[desktop, browser, 'desktop'], [browser, desktop, 'browser']]) {
        const greeting = 'r1h.' + role + '.04' + hex() + hex();
        expected += greeting.length;
        const sent = receive(to, greeting);
        from.send(greeting);
        await sent;
      }
      pairs.push([desktop, browser]);
    }
    if (size === 3 || size === 20) {
      const extra = await open('/phone/pipe');
      const closed = take(extra, 'close');
      extra.send(JSON.stringify({ dial: rooms[0] }));
      assert.equal((await closed)[0], 1008);
    }
    const first = await measure('start');
    assert.ok(first.enabled && first.pairs === size && !first.pending && first.bytes === expected);
    const samples = [];
    const start = performance.now();
    for (let i = 1; i <= rounds; i++) {
      const due = start + i * interval;
      await wait(Math.max(0, due - performance.now()));
      await Promise.all(pairs.map(async ([desktop, browser], index) => {
        // Opaque, unique synthetic text of the correct wire length. Check both
        // directions on every connection, including ordering and cross-talk.
        const header = 'r1d.' + i.toString(16).padStart(8, '0') + '.' + index;
        const up = header.padEnd(frameBytes, 'u'), down = header.padEnd(frameBytes, 'd');
        const delivered = Promise.all([receive(desktop, up), receive(browser, down)]);
        const sent = performance.now();
        browser.send(up);
        desktop.send(down);
        await delivered;
        samples.push(performance.now() - sent);
      }));
    }
    const elapsed = performance.now() - start;
    const last = await measure('end');
    const bytes = 2 * frameBytes * size * rounds;
    expected += bytes;
    assert.equal(last.bytes, expected);
    assert.equal(last.reservedBytes, Math.ceil(expected / blockSize) * blockSize);
    assert.ok(last.pairs === size && !last.pending && last.enabled === (size < 20));
    assert.deepEqual(last.reports.map(r => r.level), size === 20 ? ['warn', 'pause-growth'] : []);
    if (!last.enabled) await assert.rejects(open('/phone/pipe'));
    samples.sort((a, b) => a - b);
    return { pairs: size, rooms: rooms.length, rejectedExtraPair: size === 1 ? null : true,
      frames: samples.length * 2, payloadBytes: bytes, chargedBytes: last.bytes,
      elapsedMs: Math.round(elapsed), Mbps: +(bytes * 8 / elapsed / 1000).toFixed(2),
      p95Ms: +samples[Math.ceil(samples.length * .95) - 1].toFixed(2),
      serverCpuMs: Math.round((last.cpu.user + last.cpu.system) / 1000), maxRssKiB: last.maxRssKiB,
      reports: last.reports };
  } finally {
    for (const ws of clients) ws.terminate();
    if (child.connected) child.disconnect();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
}

async function main() {
  const { buildMobileWeb } = await import('../build-mobile-web.mjs');
  const root = await mkdtemp(join(tmpdir(), 'dovun-loopback-capacity-'));
  try {
    const token = hex();
    await writeFile(join(root, 'desktop'), token, { mode: 0o600 });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-days', '1', '-nodes',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'key.pem',
      '-out', 'cert.pem'], { cwd: root, stdio: 'ignore', timeout: 15000 });
    await chmod(join(root, 'key.pem'), 0o600);
    const ca = await readFile(join(root, 'cert.pem'));
    await buildMobileWeb(join(root, 'static'));
    const results = [];
    for (const size of [1, 3, 20]) {
      const directory = await mkdtemp(join(root, 'server-'));
      results.push(await run(directory, ca, token, size));
    }
    console.log(JSON.stringify({ loopback: true, dailyBytes, frameBytes, interval, rounds, results }));
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (process.argv.length !== 2 || process.env.DOVUN_CHECK_PHONE_TOKEN_FILE) {
  throw Error('This rehearsal accepts no arguments or live registration');
}
if (process.send) await serve();
else await main();
