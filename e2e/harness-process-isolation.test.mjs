import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openProcessBoundary } from './harness-process-boundary.mjs';
import { assertKernelDenied, installProcessTransport } from './harness-process-transport.mjs';

const entry = fileURLToPath(import.meta.url);
const boundaryHelper = fileURLToPath(new URL('./harness-process-boundary.mjs', import.meta.url));
const transportHelper = fileURLToPath(new URL('./harness-process-transport.mjs', import.meta.url));
const nc = '/usr/bin/nc';
const exec = promisify(execFile);

async function listen(server, address) {
  server.listen(...address);
  await once(server, 'listening');
  return server;
}

async function close(server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

async function scopedProbe(decoyPort, decoySocket, decoyConfig, udpPort) {
  const request = await installProcessTransport();
  assert.equal(await (await request(`${process.env.DOVUN_FIXTURE_ORIGIN}/probe`, { method: 'POST' })).text(), 'ok');
  for (const path of ['/redirect-local', '/redirect-decoy']) {
    assert.equal((await request(process.env.DOVUN_FIXTURE_ORIGIN + path, { method: 'POST', redirect: 'follow' })).status, 502);
  }
  for (const host of [`http://127.0.0.1:${decoyPort}`, 'http://192.0.2.1']) {
    await assert.rejects(request(host + '/probe', { method: 'POST' }), /outside its local business origin/);
  }
  assert.equal((await request(`${process.env.DOVUN_FIXTURE_ORIGIN}/write`, { method: 'POST' })).status, 403);
  assert.throws(() => readFileSync(decoyConfig), { code: 'EPERM' });
  assert.throws(() => writeFileSync(join(process.cwd(), '../seatbelt.sb'), 'changed'), { code: 'EPERM' });
  // Independent child with no preload and a native binary both inherit the kernel policy.
  const targets = [
    { host: '127.0.0.1', port: Number(decoyPort) },
    { host: '192.0.2.1', port: Number(decoyPort) },
    { path: decoySocket },
  ];
  await exec(process.execPath, [entry, '--raw', JSON.stringify(targets), udpPort], { timeout: 8_000 });
  await assert.rejects(exec(nc, ['-n', '-v', '-z', '-G', '1', '127.0.0.1', decoyPort], { timeout: 3_000 }),
    error => error.code === 1 && /not permitted|permission denied/i.test(error.stderr));
  console.log('Seatbelt denied unpatched Node TCP/UDP/Unix and native nc, out-of-run config, and profile writes');
}

async function kernelCase() {
  assert.equal(process.env.NODE_USE_ENV_PROXY, '1');
  const { provisionHarnessFixture } = await import('./run-harness-isolated.mjs');
  const { root } = provisionHarnessFixture('/private/tmp');
  const shadow = mkdtempSync('/private/tmp/dovun-process-decoy-');
  const decoySocket = join(shadow, 'decoy.sock');
  const decoyConfig = join(shadow, 'config.json');
  let reached = 0;
  let connections = 0;
  let writes = 0;
  let probes = 0;
  const decoy = createServer((_req, res) => { reached++; res.end(); });
  const unixDecoy = createServer();
  const udpDecoy = createSocket('udp4');
  decoy.on('connection', () => { connections++; });
  unixDecoy.on('connection', () => { connections++; });
  udpDecoy.on('message', () => { reached++; });
  const upstream = createServer((req, res) => {
    if (req.url === '/probe') { probes++; res.end('ok'); return; }
    if (req.url === '/write') { writes++; res.end(); return; }
    const location = req.url === '/redirect-local' ? '/write' : `http://127.0.0.1:${decoy.address().port}/write`;
    res.writeHead(307, { location }).end();
  });
  let boundary;
  try {
    for (const [server, address] of [[decoy, [0, '127.0.0.1']], [unixDecoy, [decoySocket]], [upstream, [0, '127.0.0.1']]]) {
      await listen(server, address);
    }
    udpDecoy.bind(0, '127.0.0.1');
    await once(udpDecoy, 'listening');
    // This is a real listener standing in for the proxy/shared service; it stays
    // open and has no business handler capable of generating side effects.
    process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.ALL_PROXY =
      process.env.OPENCODE_SERVICE_URL = `http://127.0.0.1:${decoy.address().port}`;
    writeFileSync(decoyConfig, 'synthetic configuration', { mode: 0o600 });
    mkdirSync(join(root, 'bin'), { mode: 0o700 });
    boundary = await openProcessBoundary({
      root, listener: upstream, paths: ['/probe', '/redirect-local', '/redirect-decoy'],
      readFiles: [entry, boundaryHelper, transportHelper],
      executables: [nc],
    });
    const child = boundary.spawnNode([
      entry, '--probe', String(decoy.address().port), decoySocket, decoyConfig, String(udpDecoy.address().port),
    ]);
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    assert.deepEqual({ probes, writes, connections, reached }, { probes: 1, writes: 0, connections: 0, reached: 0 });
    console.log('Owned mock served 1 probe. Both redirect targets, proxy, shared port and foreign Unix socket received 0 writes or connections.');
  } finally {
    await boundary?.close();
    await Promise.all([upstream, decoy, unixDecoy].map(close));
    udpDecoy.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(shadow, { recursive: true, force: true });
  }
}

const [mode, ...args] = process.argv.slice(2);
if (mode === '--probe') {
  await scopedProbe(...args);
} else if (mode === '--raw') {
  for (const target of JSON.parse(args[0])) await assertKernelDenied(target);
  const udp = createSocket('udp4');
  try {
    await assert.rejects(new Promise((resolve, reject) => {
      udp.once('error', reject);
      udp.send('fixture datagram', Number(args[1]), '127.0.0.1', error => error ? reject(error) : resolve());
    }), error => error.code === 'EPERM' || error.code === 'EACCES');
  } finally {
    udp.close();
  }
} else if (mode === '--poisoned-host') {
  await kernelCase();
} else {
  test('macOS process tree only sends HTTP through its owned fixture relay', { timeout: 20_000 }, async () => {
    assert.equal(process.platform, 'darwin', 'Run this test on a macOS host with Seatbelt');
    const child = spawn(process.execPath, [entry, '--poisoned-host'], {
      stdio: 'inherit', env: { NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--no-warnings' },
    });
    assert.deepEqual(await once(child, 'exit'), [0, null]);
  });
}
