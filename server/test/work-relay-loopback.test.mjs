import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
const plans = '/api/v1/work-dispatch-authority/plans';
const relayTrustPath = '/api/v1/sync/relay/api/v1/work-dispatch-authority/desktop-trust';
const ownerTrustsPath = '/api/v1/work-dispatch-authority/desktop-trusts';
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

async function launch(root, role, canaryPort, peers, hubPort, { authority = false, restartPort = 0 } = {}) {
  const base = join(root, role);
  if (!restartPort) for (const path of [base, ...['data', 'home', 'tmp', 'bin'].map(name => join(base, name))]) mkdirSync(path, { mode: 0o700 });
  const prismaPackage = realpathSync(fileURLToPath(import.meta.resolve('prisma/package.json')));
  const engines = join(dirname(dirname(prismaPackage)), '@prisma/engines');
  const schemaEngine = realpathSync(join(engines, 'schema-engine-darwin-' + process.arch));
  const queryEngine = realpathSync(join(engines, 'libquery_engine-darwin-' + process.arch + '.dylib.node'));
  const esbuild = realpathSync(fileURLToPath(import.meta.resolve('@esbuild/darwin-' + process.arch + '/bin/esbuild')));
  const env = {
    DOVUN_FIXTURE_ROLE: role, DOVUN_FIXTURE_HUB: hubPort ? ownOrigin(hubPort) : '',
    DOVUN_FIXTURE_AUTHORITY: authority ? '1' : '0', DOVUN_FIXTURE_RESTART_PORT: String(restartPort),
    DOVUN_FIXTURE_CANARY_PORT: String(canaryPort), DOVUN_DATA_DIR: join(base, 'data'),
    DOVUN_SERVER_MODE: role === 'hub' ? '1' : '0', DOVUN_PUBLIC_URL: 'http://127.0.0.1',
    DATABASE_URL: 'file:' + join(base, 'data', 'fixture.db'), HOME: join(base, 'home'),
    TMPDIR: join(base, 'tmp'), PATH: join(base, 'bin'), NODE_ENV: 'test', CHECKPOINT_DISABLE: '1',
    PRISMA_SCHEMA_ENGINE_BINARY: schemaEngine, PRISMA_QUERY_ENGINE_LIBRARY: queryEngine, ESBUILD_BINARY_PATH: esbuild,
  };
  const readRoots = [...new Set([
    checkout, realpathSync(join(checkout, 'node_modules')), dirname(dirname(prismaPackage)),
    realpathSync(join(checkout, 'server/node_modules')), dirname(dirname(esbuild)),
  ])];
  const profilePath = join(base, restartPort ? 'peer-restart.sb' : 'peer.sb');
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

function read(peer, path, { method = 'GET', headers = {}, body: input } = {}) {
  const authority = /^\/api\/v1\/(?:sync\/relay\/api\/v1\/)?work-dispatch-authority\/plans\/[\w-]+(\/authorize)?(?:\?|$)/.exec(path);
  const relayTrust = path === relayTrustPath;
  const ownerTrust = /^\/api\/v1\/work-dispatch-authority\/desktop-trusts(?:\/[\w-]+\/(?:approve|revoke))?(?:\?.*)?$/.test(path);
  const posting = Boolean(authority?.[1] || relayTrust || /\/approve$|\/revoke$/.test(path));
  assert.ok(approvedPorts.has(peer.port) && (authority || relayTrust || ownerTrust || /^\/api\/v1\/(?:sync\/relay\/api\/v1\/)?work-(?:requests|activities)(?:[/?]|$)/.test(path)));
  assert.ok(posting ? method === 'POST' : ['GET', 'HEAD'].includes(method));
  const payload = input === undefined ? undefined : JSON.stringify(input);
  if (payload) headers = { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) };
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
    wire.end(payload);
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

test('Hub frozen dispatch authority over isolated two-process loopback', { timeout: 70_000 }, async t => {
  assert.equal(process.platform, 'darwin');
  assert.ok(!Object.keys(process.env).some(name => /^(?:DOVUN_|WWA_|DATABASE_URL$|VITEST$)|PROXY/i.test(name)));
  const root = mkdtempSync('/private/tmp/dovun-dispatch-authority.');
  const restoreSockets = restrictDriverSockets();
  const peers = [];
  let canaryHits = 0;
  const canary = createServer(socket => { canaryHits += 1; socket.destroy(); });
  try {
    canary.listen(0, host);
    await once(canary, 'listening');
    const canaryPort = canary.address().port;
    const options = { authority: true };
    const hub = await launch(root, 'hub', canaryPort, peers, undefined, options);
    const desktop = await launch(root, 'desktop', canaryPort, peers, hub.port, options);
    assert.equal(canaryHits, 0);
    assert.notEqual(hub.database, desktop.database);
    t.diagnostic('Hub SQLite main=' + hub.database + ', desktop SQLite main=' + desktop.database);
    const owner = () => {
      const session = randomBytes(32).toString('base64url');
      return { session, headers: { cookie: 'dovun_session=' + session, [scope]: 'hub-scope',
        'x-csrf-token': createHash('sha256').update('csrf:' + session).digest('hex') } };
    };
    const hubOwner = owner(), desktopOwner = owner();
    const token = await hub.control('seed', hubOwner.session);
    await desktop.control('seed', desktopOwner.session);
    const bound = await desktop.control('bind', token);
    assert.ok(bound.deviceId && bound.publicKey);
    const device = { authorization: 'Bearer ' + token, [scope]: 'hub-scope' };
    const pendingTrusts = await hub.control('ownerState');
    assert.equal(pendingTrusts.length, 1);
    const pendingTrust = pendingTrusts[0];
    assert.equal(pendingTrust.deviceId, bound.deviceId);
    assert.equal(pendingTrust.publicKey, bound.publicKey);
    assert.equal(pendingTrust.state, 'pending');
    assert.equal(pendingTrust.scope.includes('work-dispatch.first-confirmation'), true);
    const plan = await hub.control('seedPlan', 'frozen');
    const planPath = plans + '/' + plan.id;
    const query = planPath + '?conversationId=' + plan.conversationId;
    const bodyFor = (item) => ({ conversationId: item.conversationId, planHash: item.planHash });
    const postPlan = (peer, headers, item, prefix = '') =>
      read(peer, prefix + plans + '/' + item.id + '/authorize', { method: 'POST', headers, body: bodyFor(item) });
    const post = (peer, headers, body = bodyFor(plan), prefix = '') =>
      read(peer, prefix + planPath + '/authorize', { method: 'POST', headers, body });
    const proofHeaders = (proof) => ({
      'x-dovun-owner-proof-key': proof.publicKey, 'x-dovun-owner-proof-at': proof.signedAt,
      'x-dovun-owner-proof-signature': proof.signature,
    });
    const proofFacts = (item, signedAt = new Date().toISOString()) => ({
      planId: item.id, planHash: item.planHash, conversationId: item.conversationId,
      workspaceId: 'hub-scope', ownerId: 'local-owner', signedAt,
    });
    const beforeDesktop = await desktop.control('snapshot');
    const beforeHub = await hub.control('dispatchState', plan.operationId);
    assert.equal(beforeDesktop.plans, 0);
    // A device request is pending; only the Hub owner can make it active.
    const unapproved = await post(desktop, desktopOwner.headers);
    assert.equal(unapproved.status, 403);
    assert.equal(unapproved.json.code, 'HUB_OWNER_TRUST_REQUIRED');
    assert.equal((await read(hub, ownerTrustsPath + '/' + pendingTrust.id + '/approve', {
      method: 'POST', headers: device, body: { workspaceId: 'hub-scope' },
    })).status, 401);
    assert.equal((await read(hub, ownerTrustsPath + '/' + pendingTrust.id + '/approve', {
      method: 'POST', headers: hubOwner.headers, body: { workspaceId: 'other-scope' },
    })).json.code, 'WORKSPACE_CHANGED');
    const approvedTrust = await read(hub, ownerTrustsPath + '/' + pendingTrust.id + '/approve', {
      method: 'POST', headers: hubOwner.headers, body: { workspaceId: 'hub-scope' },
    });
    assert.equal(approvedTrust.status, 200);
    assert.equal(approvedTrust.json.data.state, 'active');
    assert.equal(approvedTrust.json.data.ownerId, 'local-owner');
    assert.deepEqual((await hub.control('ownerState')).filter((row) => row.state === 'active').map((row) => row.id), [pendingTrust.id]);
    assert.deepEqual(await hub.control('dispatchState', plan.operationId), beforeHub);
    t.diagnostic('A pending device key could not confirm until the Hub owner approved its exact workspace trust');
    const preview = await read(desktop, query, { headers: desktopOwner.headers });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers['cache-control'], 'no-store');
    assert.deepEqual(preview.json, (await read(hub, query, { headers: hubOwner.headers })).json);
    assert.equal(preview.json.data.planHash, plan.planHash);
    assert.equal(preview.json.data.operationId, plan.operationId);
    assert.equal(preview.json.data.workspaceId, 'hub-scope');
    assert.equal(preview.json.data.preview.source.messageId, plan.sourceMessageId);
    assert.equal(preview.json.data.preview.target.nodeId, 'fixture-dispatch-node');
    assert.equal(preview.json.data.preview.continuation.sessionId, 'frozen-native-session');
    assert.equal(preview.json.data.preview.brief.attachments[0].id, 'same-task');
    assert.equal(preview.json.data.preview.brief.attachments[0].title, 'hub-task');
    assert.ok(preview.json.data.preview.brief.attachments[0].hash);
    assert.equal((await read(desktop, query, { method: 'HEAD', headers: desktopOwner.headers })).body, '');
    assert.equal((await read(desktop, query.replace(plan.conversationId, 'wrong-conversation'), { headers: desktopOwner.headers })).json.code, 'DISPATCH_PLAN_NOT_FOUND');
    t.diagnostic('Hub and relayed GET/HEAD share the original conversation, target, attachment version and plan hash');

    assert.equal((await post(desktop, { [scope]: 'hub-scope' })).status, 401);
    assert.equal((await post(desktop, { ...desktopOwner.headers, 'x-csrf-token': '' })).json.code, 'CSRF_REQUIRED');
    assert.equal((await post(hub, { ...hubOwner.headers, 'x-csrf-token': '' })).json.code, 'CSRF_REQUIRED');
    assert.equal((await post(desktop, { ...desktopOwner.headers, [scope]: 'desktop-scope' })).json.code, 'WORKSPACE_CHANGED');
    assert.equal((await post(hub, { [scope]: 'hub-scope', 'x-dovun-replica': '1' }, undefined, relay)).status, 401);
    assert.equal((await post(hub, { ...device, authorization: 'Bearer ' + randomBytes(32).toString('base64url') }, undefined, relay)).status, 401);
    assert.equal((await post(hub, device, undefined, relay)).json.code, 'HUB_OWNER_CONFIRMATION_REQUIRED');
    assert.equal((await post(hub, hubOwner.headers, { conversationId: plan.conversationId, planHash: 'f'.repeat(64) })).json.code, 'DISPATCH_PLAN_CHANGED');
    await hub.control('configuration', 'move');
    assert.equal((await post(hub, hubOwner.headers)).json.code, 'HARNESS_TARGET_MISMATCH');
    await hub.control('configuration', 'move-back');
    await hub.control('configuration', 'change-task');
    assert.equal((await post(hub, hubOwner.headers)).json.code, 'DISPATCH_PLAN_CHANGED');
    await hub.control('configuration', 'restore-task');
    await hub.control('redirect');
    const beforeRedirect = (await hub.control('traffic')).received.length;
    assert.equal((await post(desktop, desktopOwner.headers)).json.code, 'SYNC_UNAVAILABLE');
    assert.equal((await hub.control('traffic')).received.length, beforeRedirect + 1);
    assert.deepEqual(await hub.control('dispatchState', plan.operationId), beforeHub);
    assert.deepEqual(await desktop.control('snapshot'), beforeDesktop);
    t.diagnostic('Identity, CSRF, workspace, hash, attachment, cwd and redirect rejections wrote no business state');

    // A second paired device keeps sync access but cannot authorize a plan by asking first.
    const old = await hub.control('pairDevice', 'old-device');
    assert.notEqual(old.deviceId, bound.deviceId);
    const oldHeaders = { authorization: 'Bearer ' + old.token, [scope]: 'hub-scope' };
    const oldPlan = await hub.control('seedPlan', 'old-device');
    assert.equal((await postPlan(hub, oldHeaders, oldPlan, relay)).json.code, 'HUB_OWNER_CONFIRMATION_REQUIRED');
    const forged = await hub.control('forgeOwnerProof', proofFacts(oldPlan));
    const oldRequest = await read(hub, relayTrustPath, {
      method: 'POST', headers: oldHeaders, body: { publicKey: forged.publicKey },
    });
    assert.equal(oldRequest.status, 200);
    assert.equal(oldRequest.json.data.state, 'pending');
    assert.equal((await read(hub, relayTrustPath, {
      method: 'POST', headers: { ...oldHeaders, [scope]: 'other-scope' }, body: { publicKey: forged.publicKey },
    })).json.code, 'WORKSPACE_CHANGED');
    assert.equal((await postPlan(hub, { ...oldHeaders, ...proofHeaders(forged) }, oldPlan, relay)).json.code, 'HUB_OWNER_TRUST_REQUIRED');
    assert.equal((await hub.control('ownerState')).find((row) => row.deviceId === old.deviceId)?.state, 'pending');
    assert.deepEqual((await hub.control('dispatchState', oldPlan.operationId)).requests, []);
    t.diagnostic('A second device can only request trust; sync bearer and being first do not authorize it');

    // A corrupt or stale desktop proof is rejected before the plan is claimed.
    const proofPlan = await hub.control('seedPlan', 'proof-check');
    const tampered = await postPlan(hub, {
      ...device, 'x-dovun-owner-proof-key': bound.publicKey,
      'x-dovun-owner-proof-at': new Date().toISOString(), 'x-dovun-owner-proof-signature': 'A'.repeat(86),
    }, proofPlan, relay);
    assert.equal(tampered.json.code, 'DESKTOP_OWNER_PROOF_INVALID');
    const stale = await desktop.control('signOwnerProof', proofFacts(proofPlan, '2000-01-01T00:00:00.000Z'));
    assert.equal((await postPlan(hub, { ...device, ...proofHeaders(stale) }, proofPlan, relay)).json.code, 'DESKTOP_OWNER_PROOF_EXPIRED');
    assert.deepEqual((await hub.control('dispatchState', proofPlan.operationId)).requests, []);
    t.diagnostic('Tampered and stale desktop proofs were rejected without a work request');

    // The independently bound desktop with the correct owner writes the plan once at the Hub.
    const beforeCommit = await hub.control('dispatchState', plan.operationId);
    await hub.control('loseReply');
    const lost = await post(desktop, desktopOwner.headers);
    assert.equal(lost.status, 502);
    assert.equal(lost.json.code, 'SYNC_UNAVAILABLE');
    const committed = await hub.control('dispatchState', plan.operationId);
    assert.ok(committed.plan.usedAt);
    assert.equal(committed.requests.length, 1);
    assert.equal(committed.requests[0].requestHash, plan.planHash);
    assert.deepEqual(committed.requests[0].attempts, []);
    assert.equal(committed.outbox.length, 1);
    assert.equal(committed.outbox[0].authorizationId, plan.id);
    assert.equal(committed.outbox[0].state, 'awaiting_hub_lease');
    assert.equal(committed.outbox[0].requestHash, plan.planHash);
    const authorization = JSON.parse(committed.outbox[0].authorizationJson);
    assert.equal(authorization.planHash, plan.planHash);
    assert.equal(authorization.desktopOwner.deviceId, bound.deviceId);
    assert.equal(authorization.desktopOwner.trustId, pendingTrust.id);
    assert.equal(authorization.desktopOwner.trustRevision, 2);
    assert.match(authorization.desktopOwner.publicKeyHash, /^[a-f0-9]{64}$/);
    assert.ok(authorization.desktopOwner.signedAt);
    assert.equal(committed.sessions, beforeCommit.sessions);
    assert.equal(committed.commands, 0);
    const replay = await post(desktop, desktopOwner.headers);
    assert.equal(replay.status, 200);
    assert.equal(replay.json.data.workRequestId, committed.requests[0].id);
    assert.equal(replay.json.data.execution, 'awaiting_hub_lease');
    assert.deepEqual(await hub.control('dispatchState', plan.operationId), committed);
    await hub.control('tick');
    assert.deepEqual(await hub.control('dispatchState', plan.operationId), committed);
    // Exercise recovery with a preexisting reserved attempt without scheduling its send.
    const attempt = await hub.control('reserveExistingAttempt', plan.operationId);
    const accepted = await hub.control('dispatchState', plan.operationId);
    assert.equal(accepted.requests[0].attempts[0].id, attempt.id);
    assert.equal(accepted.commands, 0);
    assert.deepEqual(await desktop.control('snapshot'), beforeDesktop);
    t.diagnostic('The bound desktop wrote one Hub request, one outbox item and no session or command');

    await hub.stop();
    approvedPorts.delete(hub.port);
    assert.equal((await post(desktop, desktopOwner.headers)).json.code, 'SYNC_UNAVAILABLE');
    assert.deepEqual(await desktop.control('snapshot'), beforeDesktop);

    const restarted = await launch(root, 'hub', canaryPort, peers, undefined, { ...options, restartPort: hub.port });
    assert.notEqual(restarted.child.pid, hub.child.pid);
    assert.equal(restarted.database, hub.database);
    const retry = await post(desktop, desktopOwner.headers);
    assert.equal(retry.status, 200);
    assert.equal(retry.headers['cache-control'], 'no-store');
    assert.equal(retry.json.data.operationId, plan.operationId);
    assert.equal(retry.json.data.execution, 'awaiting_hub_lease');
    assert.equal(retry.json.data.workRequestId, committed.requests[0].id);
    assert.equal(retry.json.data.attempts[0].id, attempt.id);
    assert.equal(retry.json.data.attempts[0].commandId, committed.outbox[0].sendCommandId);
    assert.deepEqual(retry.json, (await post(restarted, hubOwner.headers)).json);
    assert.deepEqual(await restarted.control('dispatchState', plan.operationId), accepted);
    assert.deepEqual(await desktop.control('snapshot'), beforeDesktop);
    t.diagnostic('Lost response, offline window and same-Hub restart recovered the same operation and frozen receipt');

    // The Hub releases the parked row only through its activation lease; no local fallback.
    const released = await restarted.control('activate');
    assert.equal(released.activated, 1);
    const leasedState = await restarted.control('dispatchState', plan.operationId);
    assert.ok(leasedState.outbox[0].hubLeaseId);
    assert.equal(leasedState.outbox[0].state, 'pending_session');
    assert.equal(leasedState.commands, 0);
    t.diagnostic('The Hub activation lease made the exact parked row runnable without a local send');

    // Owner revoke stops new confirmations, old approve replay and old signatures, while the
    // existing request and receipt remain readable.
    const activeTrust = (await restarted.control('ownerState')).find((row) => row.state === 'active');
    assert.equal(activeTrust.id, pendingTrust.id);
    const revoked = await read(restarted, ownerTrustsPath + '/' + activeTrust.id + '/revoke', {
      method: 'POST', headers: hubOwner.headers, body: { workspaceId: 'hub-scope' },
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.data.state, 'revoked');
    const revokedPlan = await restarted.control('seedPlan', 'revoked');
    assert.equal((await postPlan(desktop, desktopOwner.headers, revokedPlan)).json.code, 'HUB_OWNER_TRUST_REQUIRED');
    assert.deepEqual((await restarted.control('dispatchState', revokedPlan.operationId)).requests, []);
    assert.equal((await read(restarted, ownerTrustsPath + '/' + activeTrust.id + '/approve', {
      method: 'POST', headers: hubOwner.headers, body: { workspaceId: 'hub-scope' },
    })).json.code, 'DESKTOP_TRUST_REVOKED');
    const usedReceipt = await read(desktop, '/api/v1/work-requests/' + committed.requests[0].id + '/receipt', { headers: desktopOwner.headers });
    assert.equal(usedReceipt.status, 200);
    assert.equal(usedReceipt.json.data.id, committed.requests[0].id);
    const usedReplay = await post(desktop, desktopOwner.headers);
    assert.equal(usedReplay.status, 200);
    assert.equal(usedReplay.json.data.workRequestId, committed.requests[0].id);
    t.diagnostic('Revocation stopped new confirmations and approve replay while the original receipt stayed readable');

    // Replacing the trusted key revokes the old key; an old signature cannot confirm.
    const oldKeyPlan = await restarted.control('seedPlan', 'old-key');
    const oldKeyProof = await desktop.control('signOwnerProof', proofFacts(oldKeyPlan));
    const rotated = await desktop.control('rotateOwnerKey');
    assert.ok(rotated.publicKey && rotated.trustId);
    assert.notEqual(rotated.publicKey, bound.publicKey);
    const replacement = await read(restarted, ownerTrustsPath + '/' + rotated.trustId + '/approve', {
      method: 'POST', headers: hubOwner.headers, body: { workspaceId: 'hub-scope' },
    });
    assert.equal(replacement.status, 200);
    assert.equal(replacement.json.data.state, 'active');
    assert.equal((await postPlan(hub, { ...device, ...proofHeaders(oldKeyProof) }, oldKeyPlan, relay)).json.code, 'HUB_OWNER_TRUST_REQUIRED');
    assert.deepEqual((await restarted.control('dispatchState', oldKeyPlan.operationId)).requests, []);
    const newPlan = await restarted.control('seedPlan', 'new-key');
    const newConfirmed = await postPlan(desktop, desktopOwner.headers, newPlan);
    assert.equal(newConfirmed.status, 200);
    assert.ok(newConfirmed.json.data.workRequestId);
    t.diagnostic('Replacing the trusted key rejected the old key and accepted the new key once');

    // The active trust is bound to the approving owner.
    await restarted.control('trustOwner', 'other-owner');
    const wrongOwnerPlan = await restarted.control('seedPlan', 'wrong-owner');
    assert.equal((await postPlan(desktop, desktopOwner.headers, wrongOwnerPlan)).json.code, 'HUB_OWNER_TRUST_REQUIRED');
    assert.deepEqual((await restarted.control('dispatchState', wrongOwnerPlan.operationId)).requests, []);
    await restarted.control('trustOwner', 'local-owner');
    t.diagnostic('A trust approved for another owner could not confirm');

    // The Hub owner session keeps its own first-confirmation authority.
    const hubPlan = await restarted.control('seedPlan', 'hub-owner-first');
    const hubWritten = await postPlan(restarted, hubOwner.headers, hubPlan);
    assert.equal(hubWritten.status, 200);
    assert.equal(hubWritten.json.data.execution, 'awaiting_hub_lease');
    const hubState = await restarted.control('dispatchState', hubPlan.operationId);
    assert.ok(hubState.plan.usedAt);
    assert.equal(hubState.requests.length, 1);
    assert.equal(hubState.outbox[0].state, 'awaiting_hub_lease');
    t.diagnostic('The Hub owner session still confirms a first dispatch without a desktop proof');

    const foreign = await restarted.control('seedForeignPlan', 'foreign-owner');
    assert.equal((await postPlan(desktop, desktopOwner.headers, foreign)).json.code, 'DISPATCH_PLAN_NOT_FOUND');
    assert.deepEqual((await restarted.control('dispatchState', foreign.operationId)).requests, []);
    t.diagnostic('A plan owned by another owner was rejected before any write');

    await restarted.control('configuration', 'same-port-new-workspace');
    assert.equal((await post(desktop, desktopOwner.headers)).json.code, 'WORKSPACE_CHANGED');
    await desktop.control('configuration', 'drop-binding');
    const sent = (await desktop.control('traffic')).sent.length;
    assert.equal((await post(desktop, desktopOwner.headers)).json.code, 'WORK_BINDING_INVALID');
    assert.equal((await desktop.control('traffic')).sent.length, sent);
    assert.deepEqual(await desktop.control('dispatchState', plan.operationId).then(state => state.requests), []);
    assert.equal(canaryHits, 0);
  } catch (error) {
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
    for (const result of stopped) if (result.status === 'rejected') throw result.reason;
    t.diagnostic('All fixture PIDs and process groups exited cleanly');
  }
});

test('two Express processes plus a real NodeAgent complete one Hub-leased dispatch and recover the same final result', { timeout: 90_000 }, async t => {
  assert.equal(process.platform, 'darwin');
  assert.ok(!Object.keys(process.env).some(name => /^(?:DOVUN_|WWA_|DATABASE_URL$|VITEST$)|PROXY/i.test(name)));
  const root = mkdtempSync('/private/tmp/dovun-dispatch-real-node.');
  const restoreSockets = restrictDriverSockets();
  const peers = [];
  let canaryHits = 0;
  const canary = createServer(socket => { canaryHits += 1; socket.destroy(); });
  let nodeChild;
  try {
    canary.listen(0, host);
    await once(canary, 'listening');
    const canaryPort = canary.address().port;
    const options = { authority: true };
    const hub = await launch(root, 'hub', canaryPort, peers, undefined, options);
    const desktop = await launch(root, 'desktop', canaryPort, peers, hub.port, options);
    assert.equal(canaryHits, 0);
    assert.notEqual(hub.database, desktop.database);
    t.diagnostic('Hub SQLite main=' + hub.database + ', desktop SQLite main=' + desktop.database);

    const owner = () => {
      const session = randomBytes(32).toString('base64url');
      return { session, headers: { cookie: 'dovun_session=' + session, [scope]: 'hub-scope',
        'x-csrf-token': createHash('sha256').update('csrf:' + session).digest('hex') } };
    };
    const hubOwner = owner(), desktopOwner = owner();
    const token = await hub.control('seed', hubOwner.session);
    await desktop.control('seed', desktopOwner.session);
    const bound = await desktop.control('bind', token);
    assert.ok(bound.deviceId && bound.publicKey);
    const pending = (await hub.control('ownerState'))[0];
    assert.equal(pending.state, 'pending');
    const approved = await read(hub, ownerTrustsPath + '/' + pending.id + '/approve', {
      method: 'POST', headers: hubOwner.headers, body: { workspaceId: 'hub-scope' },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.data.state, 'active');

    const plan = await hub.control('seedFreshPlan', 'real-node');
    const body = { conversationId: plan.conversationId, planHash: plan.planHash };
    const confirmed = await read(desktop, plans + '/' + plan.id + '/authorize', { method: 'POST', headers: desktopOwner.headers, body });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.data.execution, 'awaiting_hub_lease');
    const parking = await hub.control('dispatchState', plan.operationId);
    assert.equal(parking.outbox.length, 1);
    assert.equal(parking.outbox[0].state, 'awaiting_hub_lease');
    assert.equal(parking.commands, 0);
    assert.equal(parking.sessions, 0);

    // Spawn the real NodeAgent under its own Seatbelt profile. It can only reach the Hub port
    // and only read this synthetic project; the Codex entry stays the reviewed stub.
    const agentBase = join(root, 'agent');
    mkdirSync(join(hub.base, 'data', 'home'), { recursive: true, mode: 0o700 });
    for (const name of ['data', 'data/library', 'home', 'tmp', 'bin']) mkdirSync(join(agentBase, name), { recursive: true, mode: 0o700 });
    const prismaPackage = realpathSync(fileURLToPath(import.meta.resolve('prisma/package.json')));
    const engines = join(dirname(dirname(prismaPackage)), '@prisma/engines');
    const schemaEngine = realpathSync(join(engines, 'schema-engine-darwin-' + process.arch));
    const esbuild = realpathSync(fileURLToPath(import.meta.resolve('@esbuild/darwin-' + process.arch + '/bin/esbuild')));
    const readRoots = [...new Set([
      checkout, realpathSync(join(checkout, 'node_modules')), dirname(dirname(prismaPackage)),
      realpathSync(join(checkout, 'server/node_modules')), dirname(dirname(esbuild)),
      join(hub.base, 'data', 'home'),
    ])];
    const agentProfile = join(agentBase, 'node.sb');
    writeFileSync(agentProfile, profile({ root: agentBase, readRoots, programs: [node, schemaEngine, esbuild], hubPort: hub.port }), { mode: 0o600 });
    const stub = fileURLToPath(new URL('./stub-harness-codex.mjs', import.meta.url));
    const childScript = fileURLToPath(new URL('./final-result-node-agent-child.mjs', import.meta.url));
    nodeChild = spawn('/usr/bin/sandbox-exec', ['-f', agentProfile, node, '--import', import.meta.resolve('tsx'), childScript], {
      cwd: agentBase,
      env: {
        ...process.env,
        HOME: join(agentBase, 'home'), TMPDIR: join(agentBase, 'tmp'), PATH: join(agentBase, 'bin'),
        NODE_ENV: 'test', CHECKPOINT_DISABLE: '1',
        DOVUN_CHILD_NODE_CONFIG: JSON.stringify({
          server: ownOrigin(hub.port), token: 'fixture-node',
          roots: [join(hub.base, 'data', 'home')], dataDir: join(agentBase, 'data', 'agent'),
        }),
        DOVUN_CODEX_BIN: stub,
        HARNESS_TEST_HISTORY: join(agentBase, 'data', 'history.json'),
        HARNESS_TEST_CALLS: join(agentBase, 'data', 'calls.log'),
        HARNESS_TEST_LIBRARY: join(agentBase, 'data', 'library'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childOutput = '';
    for (const stream of [nodeChild.stdout, nodeChild.stderr]) stream.on('data', chunk => { childOutput = (childOutput + chunk).slice(-4000); });
    const nodeId = 'fixture-dispatch-node';
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const state = await hub.control('nodeState', nodeId);
      if (state?.lastSeenAt) break;
      await delay(50);
    }

    const released = await hub.control('activate');
    assert.equal(released.activated, 1);
    const leased = await hub.control('dispatchState', plan.operationId);
    assert.equal(leased.outbox[0].state, 'pending_session');
    assert.ok(leased.outbox[0].hubLeaseId && leased.outbox[0].hubLeaseAt);
    await hub.control('tick');

    let receipt;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      await hub.control('tick');
      receipt = await hub.control('receipt', plan.operationId);
      if (receipt?.attempts?.[0]?.finalResult) break;
      await delay(100);
    }
    if (!receipt?.attempts?.[0]?.finalResult) {
      const debug = await hub.control('dispatchState', plan.operationId);
      assert.fail('real NodeAgent did not produce a final result: ' + childOutput + '\nSTATE=' + JSON.stringify(debug) + '\nRECEIPT=' + JSON.stringify(receipt));
    }
    const result = receipt.attempts[0].finalResult;
    assert.equal(result.turnStatus, 'completed');
    assert.match(result.resultId, /^[a-f0-9]{64}$/);
    assert.match(result.text, /已回复/);
    const stateAfter = await hub.control('dispatchState', plan.operationId);
    assert.equal(stateAfter.requests.length, 1);
    assert.equal(stateAfter.requests[0].attempts.length, 1);
    assert.equal(stateAfter.commands, 2);
    assert.equal((await hub.control('receipt', plan.operationId)).attempts[0].finalResult.resultId, result.resultId);
    t.diagnostic('One Hub lease, one real NodeAgent start/send and one immutable final result');

    nodeChild.kill('SIGTERM');
    await Promise.race([once(nodeChild, 'exit'), delay(3_000)]);
    nodeChild = undefined;

    const requestId = stateAfter.requests[0].id;
    await hub.stop();
    approvedPorts.delete(hub.port);
    const offline = await read(desktop, '/api/v1/work-requests/' + requestId + '/receipt', { headers: desktopOwner.headers });
    assert.equal(offline.status, 502);
    assert.equal(offline.json.code, 'SYNC_UNAVAILABLE');
    const restarted = await launch(root, 'hub', canaryPort, peers, undefined, { ...options, restartPort: hub.port });
    const recovered = await read(desktop, '/api/v1/work-requests/' + requestId + '/receipt', { headers: desktopOwner.headers });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.json.data.attempts[0].finalResult.resultId, result.resultId);
    assert.equal(recovered.json.data.attempts[0].finalResult.text, result.text);
    assert.equal(canaryHits, 0);
    t.diagnostic('The same final result survives Hub restart and desktop readback');
  } finally {
    if (nodeChild) {
      nodeChild.kill('SIGTERM');
      await Promise.race([once(nodeChild, 'exit'), delay(3_000)]).catch(() => undefined);
    }
    for (const peer of peers) await peer.stop().catch(() => undefined);
    canary.close();
    restoreSockets();
    rmSync(root, { recursive: true, force: true });
  }
});
