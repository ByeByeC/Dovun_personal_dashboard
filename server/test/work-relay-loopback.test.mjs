import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, Socket } from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Use a schema-matched Prisma Client and an empty launcher environment.
const host = '127.0.0.1';
const checkout = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const node = realpathSync(process.execPath);
const relay = '/api/v1/sync/relay';
const queries = [
  '/api/v1/work-requests?tracking=direct&limit=1', '/api/v1/work-requests/same-request',
  '/api/v1/work-requests/same-request/receipt', '/api/v1/work-activities?limit=1', '/api/v1/work-activities/same-activity',
];
const history = '/api/v1/work-activities/same-activity/legacy-history';
const scope = 'x-dovun-workspace-id';
const approvedPorts = new Set();
const ownOrigin = port => 'http://' + host + ':' + port;

function restrictDriverSockets() {
  const original = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    const [options] = Array.isArray(args[0]) ? args[0] : args;
    assert.ok(options?.host === host && !options.path && approvedPorts.has(Number(options.port)), 'Unapproved driver connection');
    return original.apply(this, args);
  };
  return () => { Socket.prototype.connect = original; };
}

async function verifyProcessGroupExited(pid) {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    try { process.kill(-pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await delay(20);
  }
  process.kill(-pid, 'SIGKILL');
  throw new Error('A fixture process group needed emergency cleanup');
}

function profile({ root, readRoots, programs, hubPort }) {
  const rule = (operations, kind, paths) => paths.map(path => {
    assert.ok(!/[\u0000-\u001f\\"]/.test(path) && realpathSync(path) === path, 'Noncanonical Seatbelt path');
    return '(allow ' + operations + ' (' + kind + ' "' + path + '"))';
  });
  return [
    '(version 1)', '(deny default)',
    '(allow process-fork sysctl-read)',
    '(allow signal (target self) (target children))',
    '(allow file-read* (literal "/"))',
    '(allow file-write-data (literal "/dev/null"))',
    ...rule('process-exec', 'literal', programs),
    ...rule('file-read* file-map-executable', 'literal', [...programs, '/dev/null', '/dev/urandom']),
    ...rule('file-read* file-map-executable', 'subpath', [root, '/System/Library', '/usr/lib', ...readRoots]),
    ...rule('file-read-metadata', 'path-ancestors', [root, ...readRoots, ...programs]),
    ...rule('file-write*', 'subpath', [join(root, 'data'), join(root, 'home'), join(root, 'tmp')]),
    '(allow system-socket (socket-domain AF_INET))',
    '(allow system-socket (socket-domain AF_UNIX))',
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    ...(hubPort ? ['(allow network-outbound (remote ip "localhost:' + hubPort + '"))'] : []),
  ].join('\n');
}

function reply(child, command) {
  const cleanup = new AbortController();
  const signal = AbortSignal.any([cleanup.signal, AbortSignal.timeout(22_000)]);
  const next = Promise.race([
    once(child, 'message', { signal }).then(([message]) => {
      if (message.error) throw new Error(message.error);
      return message;
    }),
    once(child, 'exit', { signal }).then(([status, signalName]) => {
      throw new Error('Sandboxed peer exited: ' + (status ?? signalName));
    }),
  ]);
  if (command) child.send(command);
  return next.finally(() => cleanup.abort());
}

async function launch(root, role, canaryPort, peers, hubPort) {
  const base = join(root, role);
  for (const path of [base, ...['data', 'home', 'tmp', 'bin'].map(name => join(base, name))]) mkdirSync(path, { mode: 0o700 });
  const prismaPackage = realpathSync(fileURLToPath(import.meta.resolve('prisma/package.json')));
  const engines = join(dirname(dirname(prismaPackage)), '@prisma/engines');
  const schemaEngine = realpathSync(join(engines, 'schema-engine-darwin-' + process.arch));
  const queryEngine = realpathSync(join(engines, 'libquery_engine-darwin-' + process.arch + '.dylib.node'));
  const esbuild = realpathSync(fileURLToPath(import.meta.resolve('@esbuild/darwin-' + process.arch + '/bin/esbuild')));
  const env = {
    DOVUN_FIXTURE_ROLE: role, DOVUN_FIXTURE_HUB: hubPort ? ownOrigin(hubPort) : '',
    DOVUN_FIXTURE_CANARY_PORT: String(canaryPort), DOVUN_DATA_DIR: join(base, 'data'),
    DOVUN_SERVER_MODE: role === 'hub' ? '1' : '0', DOVUN_PUBLIC_URL: 'http://127.0.0.1',
    DATABASE_URL: 'file:' + join(base, 'data', 'fixture.db'), HOME: join(base, 'home'),
    TMPDIR: join(base, 'tmp'), PATH: join(base, 'bin'), NODE_ENV: 'test', CHECKPOINT_DISABLE: '1',
    PRISMA_SCHEMA_ENGINE_BINARY: schemaEngine, PRISMA_QUERY_ENGINE_LIBRARY: queryEngine, ESBUILD_BINARY_PATH: esbuild,
  };
  const readRoots = [...new Set([
    checkout, realpathSync(join(checkout, 'node_modules')), dirname(dirname(prismaPackage)),
    realpathSync(join(checkout, 'server/node_modules')),
  ])];
  const profilePath = join(base, 'peer.sb');
  writeFileSync(profilePath, profile({ root: base, readRoots, programs: [node, schemaEngine, esbuild], hubPort }), { mode: 0o600, flag: 'wx' });
  const child = spawn('/usr/bin/sandbox-exec', ['-f', profilePath, node, '--import', import.meta.resolve('tsx'),
    fileURLToPath(new URL('./work-relay-loopback-peer.mjs', import.meta.url))],
  { cwd: base, env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-8000); });
  const stopped = once(child, 'exit');
  let stopping;
  const peer = {
    child, base, role, output: () => output,
    stop() {
      stopping ??= (async () => {
        if (child.connected) child.disconnect();
        const force = setTimeout(() => {
          if (!child.pid) return;
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }, 3_000);
        try {
          const [status, signal] = await stopped;
          assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
          await verifyProcessGroupExited(child.pid);
          assert.ok(status === 0 && !signal, role + ' did not exit cleanly');
        } finally {
          clearTimeout(force);
        }
      })();
      return stopping;
    },
  };
  peers.push(peer);
  const { ready } = await reply(child);
  assert.ok(ready.deniedCanary && ready.pid === child.pid && ready.database === join(base, 'data', 'fixture.db'));
  assert.ok(Number.isInteger(ready.port) && ready.port > 0 && ready.port !== canaryPort && ready.port !== hubPort);
  assert.ok(!approvedPorts.has(ready.port));
  peer.port = ready.port;
  peer.database = ready.database;
  approvedPorts.add(ready.port);
  peer.control = async (action, data) => (await reply(child, { action, data })).result;
  return peer;
}

function read(peer, path, { method = 'GET', headers = {} } = {}) {
  assert.ok(approvedPorts.has(peer.port) && /^\/api\/v1\/(?:sync\/relay\/api\/v1\/)?work-(?:requests|activities)(?:[/?]|$)/.test(path));
  assert.ok(['GET', 'HEAD'].includes(method));
  return new Promise((resolve, reject) => {
    const wire = request({ host, port: peer.port, path, method, headers, agent: false, signal: AbortSignal.timeout(6_000) }, async res => {
      try {
        assert.ok(res.statusCode < 300 || res.statusCode >= 400, 'The test client refuses redirects');
        const chunks = [];
        let bytes = 0;
        for await (const chunk of res) {
          bytes += chunk.length;
          assert.ok(bytes < 64 * 1024, 'Fixture response exceeded its expected size');
          chunks.push(chunk);
        }
        const body = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, body, json: body ? JSON.parse(body) : undefined });
      } catch (error) { res.destroy(); reject(error); }
    });
    wire.once('error', reject);
    wire.end();
  });
}

test('work record reads over isolated two-process loopback', { timeout: 60_000 }, async t => {
  assert.equal(process.platform, 'darwin');
  assert.ok(lstatSync('/usr/bin/sandbox-exec').isFile());
  assert.ok(!Object.keys(process.env).some(name => /^(?:DOVUN_|WWA_|DATABASE_URL$|VITEST$)|PROXY/i.test(name)));
  const free = statfsSync('/private/tmp');
  t.diagnostic('Free fixture bytes: ' + free.bavail * free.bsize);
  const root = mkdtempSync('/private/tmp/dovun-relay-loopback.');
  const restoreSockets = restrictDriverSockets();
  const peers = [];
  let attemptedCanary = 0;
  let failed = false;
  const canary = createServer(socket => { attemptedCanary += 1; socket.destroy(); });
  try {
    canary.listen(0, host);
    await once(canary, 'listening');
    const hub = await launch(root, 'hub', canary.address().port, peers);
    const desktop = await launch(root, 'desktop', canary.address().port, peers, hub.port);
    assert.equal(attemptedCanary, 0);
    await t.test('both peers prove kernel denies an unlisted live loopback port before seeding', () => {
      assert.equal(attemptedCanary, 0);
      assert.notEqual(hub.child.pid, desktop.child.pid);
      assert.notEqual(hub.database, desktop.database);
      t.diagnostic('Hub PID=' + hub.child.pid + ', SQLite main=' + hub.database);
      t.diagnostic('Desktop PID=' + desktop.child.pid + ', SQLite main=' + desktop.database);
    });
    const desktopSession = randomBytes(32).toString('base64url');
    const hubSession = randomBytes(32).toString('base64url');
    const token = await hub.control('seed', hubSession);
    await desktop.control('seed', desktopSession);
    const localOwner = { cookie: 'dovun_session=' + desktopSession };
    const hubOwner = { cookie: 'dovun_session=' + hubSession, [scope]: 'hub-scope' };
    const device = { authorization: 'Bearer ' + token, [scope]: 'hub-scope' };
    const desktopUnbound = await desktop.control('snapshot');
    const hubBefore = await hub.control('snapshot');

    await t.test('unbound desktop and direct Hub return their own five GET and HEAD resources', async () => {
      for (const path of queries) {
        for (const [peer, headers] of [[desktop, localOwner], [hub, hubOwner]]) {
          const result = await read(peer, path, { headers });
          assert.equal(result.status, 200);
          assert.ok(result.body.includes(peer.role + '-') && !result.body.includes((peer === hub ? 'desktop' : 'hub') + '-'));
          const head = await read(peer, path, { method: 'HEAD', headers });
          assert.equal(head.status, 200);
          assert.equal(head.body, '');
          assert.equal(head.headers['cache-control'], 'no-store');
        }
      }
      const legacy = await read(desktop, history, { headers: localOwner });
      assert.equal(legacy.status, 200);
      assert.equal(legacy.json.data.legacy[0].runs[0].summary, 'desktop-history');
      assert.equal((await read(desktop, history, { method: 'HEAD', headers: localOwner })).status, 200);
      assert.equal((await desktop.control('traffic')).sent.length, 0);
      assert.deepEqual(await desktop.control('snapshot'), desktopUnbound);
      assert.deepEqual(await hub.control('snapshot'), hubBefore);
    });
    await desktop.control('bind', token);
    const desktopBefore = await desktop.control('snapshot');
    assert.deepEqual(desktopBefore, { ...desktopUnbound, files: [...desktopUnbound.files, 'sync-device.json'].sort() });

    await t.test('bound desktop uses the authenticated Hub workspace for all five GET and HEAD reads', async () => {
      for (const path of queries) {
        const paired = await read(desktop, path, { headers: { ...localOwner, [scope]: 'hub-scope' } });
        const direct = await read(hub, path, { headers: hubOwner });
        assert.equal(paired.status, 200);
        assert.deepEqual(paired.json, direct.json);
        assert.equal(paired.headers['cache-control'], 'no-store');
        const head = await read(desktop, path, { method: 'HEAD', headers: localOwner });
        assert.equal(head.status, 200);
        assert.equal(head.body, '');
        assert.equal(head.headers['cache-control'], 'no-store');
      }
      const before = (await desktop.control('traffic')).sent.length;
      assert.equal(before, 10);
      assert.equal((await read(desktop, queries[0], { headers: { ...localOwner, [scope]: 'desktop-scope' } })).json.code, 'WORKSPACE_CHANGED');
      assert.equal((await read(desktop, queries[0])).status, 401);
      assert.equal((await read(hub, relay + queries[0], { headers: { authorization: device.authorization } })).json.code, 'WORKSPACE_CHANGED');
      assert.equal((await read(hub, relay + queries[0], { headers: { ...hubOwner, 'x-dovun-replica': '1' } })).status, 401);
      assert.equal((await desktop.control('traffic')).sent.length, before);
    });

    await t.test('legacy-history stays local and a live Hub redirect is refused', async () => {
      const before = (await desktop.control('traffic')).sent.length;
      const inbound = (await hub.control('traffic')).received.length;
      for (const method of ['GET', 'HEAD']) {
        assert.equal((await read(desktop, history, { method, headers: localOwner })).status, 403);
        assert.equal((await read(hub, history, { method, headers: hubOwner })).status, 403);
        assert.equal((await read(hub, relay + history, { method, headers: device })).status, 403);
      }
      assert.equal((await desktop.control('traffic')).sent.length, before);
      assert.equal((await hub.control('traffic')).received.length, inbound + 4);
      await hub.control('redirect');
      const redirected = await read(desktop, queries[0], { headers: localOwner });
      assert.equal(redirected.status, 502);
      assert.equal(redirected.json.code, 'SYNC_UNAVAILABLE');
      assert.equal((await hub.control('traffic')).received.length, inbound + 5);
      assert.deepEqual(await hub.control('snapshot'), hubBefore);
      assert.equal((await hub.control('traffic')).sent.length, 0);
    });

    await hub.stop();
    await t.test('loss of the actual Hub listener fails closed without mutating local records', async () => {
      for (const path of queries) {
        const offline = await read(desktop, path, { headers: localOwner });
        assert.equal(offline.status, 502);
        assert.deepEqual({ code: offline.json.code, data: offline.json.data }, { code: 'SYNC_UNAVAILABLE', data: null });
        assert.equal(offline.headers['x-dovun-offline'], undefined);
        const head = await read(desktop, path, { method: 'HEAD', headers: localOwner });
        assert.equal(head.status, 502);
        assert.equal(head.body, '');
      }
      assert.deepEqual(await desktop.control('snapshot'), desktopBefore);
      assert.equal(attemptedCanary, 0);
    });
  } catch (error) {
    failed = true;
    for (const peer of peers) if (peer.output()) t.diagnostic(peer.role + ':\n' + peer.output());
    throw error;
  } finally {
    const stopped = await Promise.allSettled(peers.map(peer => peer.stop()));
    const closed = once(canary, 'close');
    canary.close();
    await closed;
    restoreSockets();
    approvedPorts.clear();
    rmSync(root, { recursive: true });
    assert.equal(lstatSync(root, { throwIfNoEntry: false }), undefined);
    t.diagnostic('Removed owned fixture ' + root);
    for (const result of stopped) {
      if (result.status !== 'rejected') continue;
      if (!failed) throw result.reason;
      t.diagnostic(result.reason.message);
    }
    if (stopped.length === 2 && stopped.every(result => result.status === 'fulfilled')) t.diagnostic('Both fixture PIDs and process groups exited cleanly');
  }
});
