// Start the actual bundled Node service behind a loopback-only proxy boundary.
// Use a disposable state directory and signal only our own child processes.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { WebSocket } from 'ws';

const host = '127.0.0.1';
const headers = { Host: 'phone.invalid', 'X-Forwarded-Proto': 'https' };
const event = (target, name) => once(target, name, { signal: AbortSignal.timeout(5000) });

async function listenPort() {
  const listener = createServer().listen(0, host);
  await event(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  assert.notEqual(port, 47317);
  return port;
}

test('bundled relay applies its configured guard, reports aggregate state and keeps the phone site online',
  { timeout: 75_000, skip: process.platform === 'win32' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'dovun-phone-budget-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const output = join(dir, 'service');
    const env = { HOME: dir, TMPDIR: dir, PATH: process.env.PATH };
    execFileSync(process.execPath, [join(import.meta.dirname, 'build-service.mjs'), output],
      { env, timeout: 45_000, stdio: 'pipe' });
    const unit = await readFile(join(import.meta.dirname, 'deploy/dovun-phone.service'), 'utf8');
    const dailyBytes = 100 * 1024 ** 2;
    assert.ok(unit.includes('Environment=PHONE_RELAY_GUARD=1\n'));
    const secret = randomBytes(32).toString('hex');
    await writeFile(join(dir, 'registration'), secret, { mode: 0o600 });
    const quota = join(dir, 'usage.json');
    const executable = join(output, 'scripts/mobile-access/phone-service.mjs');
    async function run(percent, verify) {
      const missing = percent === null;
      const day = missing ? null : new Date().toISOString().slice(0, 10);
      const bytes = missing ? null : dailyBytes / 100 * percent;
      const ledger = JSON.stringify({ day, bytes });
      if (missing) await unlink(quota);
      else await writeFile(quota, ledger, { mode: 0o600 });
      const port = await listenPort();
      const child = spawn(process.execPath, ['--max-old-space-size=64', executable], {
        cwd: output, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
        env: { ...env, CREDENTIALS_DIRECTORY: dir, STATE_DIRECTORY: dir, PHONE_ORIGIN: 'https://phone.invalid',
          PHONE_PORT: String(port), PHONE_DAILY_BYTES: String(dailyBytes), PHONE_RELAY_GUARD: '1' },
      });
      const exited = once(child, 'close');
      const reports = [];
      const log = createInterface({ input: child.stderr });
      log.on('line', line => reports.push(line));
      const sockets = new Set();
      async function open(path) {
        const ws = new WebSocket('ws://' + host + ':' + port + '/phone/' + path, {
          origin: 'https://phone.invalid', headers, handshakeTimeout: 2000,
        });
        sockets.add(ws);
        ws.on('error', () => {});
        await event(ws, 'open');
        return ws;
      }
      try {
        const [ready] = await event(child.stdout, 'data');
        assert.ok(ready.toString().trim() === 'Dovun phone ready. Accepting new relays: ' + (!missing && percent < 90));
        const signal = await open('signal');
        const levels = await verify(child, log, open);
        await assert.rejects(open('pipe'));
        signal.ping();
        await event(signal, 'pong');
        const request = get({ host, port, headers, path: '/phone/mobile.html', agent: false });
        const [response] = await event(request, 'response');
        response.resume();
        assert.equal(response.statusCode, 200);
        await event(response, 'end');
        if (missing) await assert.rejects(readFile(quota), { code: 'ENOENT' });
        else assert.ok(await readFile(quota, 'utf8') === ledger);
        assert.equal(reports.length, levels.length);
        // Compare the whole line without ever displaying unexpected log content.
        for (const [index, [level, accepting]] of levels.entries()) {
          assert.ok(reports[index] === JSON.stringify({ event: 'phone-relay-budget',
            level, day, bytes, reservedBytes: bytes, dailyBytes, accepting }));
        }
      } finally {
        for (const ws of sockets) ws.terminate();
        child.kill('SIGTERM');
        const [code] = await exited;
        assert.equal(code, 0);
      }
    }

    await run(0, async (child, log, open) => {
      const closed = event(await open('pipe'), 'close');
      child.kill('SIGUSR2');
      await closed;
      return [];
    });
    await run(70, async (child, log, open) => {
      const stalled = await open('pipe');
      const closed = event(stalled, 'close');
      const notice = event(log, 'line');
      child.kill('SIGHUP');
      await notice;
      await closed;
      return [['warn', true], ['manual-pause', false]];
    });
    await run(90, () => [['pause-growth', false]]);
    await run(100, () => [['exhausted', false]]);
    await run(null, () => [['meter-lost', false]]);
  });
