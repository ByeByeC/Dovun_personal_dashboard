import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';

const host = '127.0.0.1';
const role = process.env.DOVUN_FIXTURE_ROLE;
const root = process.cwd();
const hubOrigin = process.env.DOVUN_FIXTURE_HUB;
const authorityMode = process.env.DOVUN_FIXTURE_AUTHORITY;
const restartPort = Number(process.env.DOVUN_FIXTURE_RESTART_PORT);
const canary = Number(process.env.DOVUN_FIXTURE_CANARY_PORT);
const dataDir = join(root, 'data');
const database = join(dataDir, 'fixture.db');
const bindingFile = join(dataDir, 'sync-device.json');
const roleWorkspace = role + '-scope';
const relay = '/api/v1/sync/relay';
const queries = ['/api/v1/work-requests', '/api/v1/work-requests/same-request',
  '/api/v1/work-requests/same-request/receipt', '/api/v1/work-activities', '/api/v1/work-activities/same-activity'];
const history = queries[4] + '/legacy-history';
const plan = '/api/v1/work-dispatch-authority/plans';
const planRoute = /^\/api\/v1\/work-dispatch-authority\/plans\/[\w-]+(\/authorize)?$/;
const ownerTrustRoute = '/api/v1/work-dispatch-authority/desktop-trust';
const ownerTrustsRoute = /^\/api\/v1\/work-dispatch-authority\/desktop-trusts(?:\/[\w-]+\/(?:approve|revoke))?(?:\?.*)?$/;
const workReceiptRoute = /^\/api\/v1\/(?:sync\/relay\/api\/v1\/)?work-requests\/[\w-]+\/receipt$/;
const readRoutes = new Set([...queries, history, ...queries.map(path => relay + path), relay + history]);
const hash = value => createHash('sha256').update(value).digest('hex');
const when = '2026-01-01T00:00:00.000Z';

const env = {
  DOVUN_FIXTURE_ROLE: role, DOVUN_FIXTURE_HUB: hubOrigin, DOVUN_FIXTURE_CANARY_PORT: String(canary),
  DOVUN_FIXTURE_AUTHORITY: authorityMode, DOVUN_FIXTURE_RESTART_PORT: String(restartPort),
  DOVUN_DATA_DIR: dataDir, DOVUN_SERVER_MODE: role === 'hub' ? '1' : '0',
  DOVUN_PUBLIC_URL: 'http://127.0.0.1', DATABASE_URL: 'file:' + database,
  HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), PATH: join(root, 'bin'),
  NODE_ENV: 'test', CHECKPOINT_DISABLE: '1',
  PRISMA_SCHEMA_ENGINE_BINARY: process.env.PRISMA_SCHEMA_ENGINE_BINARY,
  PRISMA_QUERY_ENGINE_LIBRARY: process.env.PRISMA_QUERY_ENGINE_LIBRARY,
  ESBUILD_BINARY_PATH: process.env.ESBUILD_BINARY_PATH,
};
const inherited = { ...process.env };
delete inherited.__CF_USER_TEXT_ENCODING;
assert.ok(Object.keys(inherited).length === Object.keys(env).length &&
  Object.entries(env).every(([name, value]) => value !== undefined && inherited[name] === value), 'Unexpected peer environment');
assert.ok(process.connected && ['hub', 'desktop'].includes(role));
assert.ok(['0', '1'].includes(authorityMode) && Number.isInteger(restartPort) && restartPort >= 0);
assert.ok(!restartPort || role === 'hub' && authorityMode === '1');
assert.ok(Number.isInteger(canary) && canary > 0);
assert.ok(role === 'hub' ? hubOrigin === '' : /^http:\/\/127\.0\.0\.1:\d+$/.test(hubOrigin));
for (const dir of [root, dataDir, env.HOME, env.TMPDIR, env.PATH]) {
  const stat = lstatSync(dir);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700 && realpathSync(dir) === dir);
}
for (const path of ['.env', 'server/.env', ...(restartPort ? [] : [database]), bindingFile]) {
  assert.ok(!lstatSync(path, { throwIfNoEntry: false }), 'The peer must start with an empty config and database');
}

function probe(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    socket.setTimeout(2_000, () => socket.destroy(new Error('Kernel probe timed out')));
    socket.once('connect', () => { socket.destroy(); resolve(); });
    socket.once('error', reject);
  });
}
await assert.rejects(probe(canary), error => ['EPERM', 'EACCES'].includes(error.code));
if (role === 'desktop') await probe(Number(new URL(hubOrigin).port));

const fetchNative = globalThis.fetch;
function authorityRoute(method, path) {
  if (authorityMode !== '1') return false;
  if (method === 'POST' && path === ownerTrustRoute) return true;
  const match = planRoute.exec(path);
  return Boolean(match && (match[1] ? method === 'POST' : ['GET', 'HEAD'].includes(method)));
}
const traffic = { sent: [], received: [] };
globalThis.fetch = (url, init) => {
  const target = new URL(url);
  traffic.sent.push({ method: init?.method, path: target.pathname });
  assert.ok(role === 'desktop' && target.origin === hubOrigin && !target.username && !target.password && !target.hash
    && init.redirect === 'error' && !init.headers.has('cookie') && !init.headers.has('x-csrf-token')
    && ((authorityRoute(init.method, target.pathname.slice(relay.length))
      && (target.pathname.startsWith(relay + plan + '/') || target.pathname === relay + ownerTrustRoute))
      || ['GET', 'HEAD'].includes(init?.method)
        && (queries.some(path => target.pathname === relay + path) || workReceiptRoute.test(target.pathname))), 'Unexpected peer egress');
  return fetchNative(target, init);
};

let app;
let redirect = false;
let loseReply = false;
const previousOwnerKeys = [];
const server = createServer((req, res) => {
  const path = req.url.split('?', 1)[0];
  const dispatchPath = path.startsWith(relay + '/') ? path.slice(relay.length) : path;
  const nodeRoute = role === 'hub' && req.method === 'POST'
    && /^\/api\/v1\/node\/(?:lease|harness-sessions\/[^/]+\/sync)$/.test(path);
  if (!nodeRoute && !authorityRoute(req.method, dispatchPath) && !ownerTrustsRoute.test(req.url) && !workReceiptRoute.test(path)
    && (!['GET', 'HEAD'].includes(req.method) || !readRoutes.has(path))) {
    res.writeHead(405).end();
    return;
  }
  traffic.received.push({ method: req.method, path });
  if (redirect && (path === relay + queries[0] || authorityRoute(req.method, dispatchPath))) {
    redirect = false;
    res.writeHead(302, { location: relay + queries[1] }).end();
    return;
  }
  if (loseReply && req.method === 'POST' && (path.startsWith(plan + '/') || path.startsWith(relay + plan + '/'))) {
    loseReply = false;
    // Reset the wire after the real route has committed and serialized its response.
    res.end = () => { res.destroy(); return res; };
  }
  if (app) app(req, res);
  else res.writeHead(503).end();
});
server.listen(restartPort, host);
await once(server, 'listening');
assert.equal(server.address().address, host);

const { prisma, personalStore } = await import('../src/infrastructure/prisma.ts');
const mainFile = async () => (await prisma.$queryRawUnsafe('PRAGMA database_list')).find(row => row.name === 'main').file;
assert.equal(await mainFile(), database);
assert.equal(realpathSync(database), database);
if (restartPort) {
  assert.equal(await prisma.syncWorkspace.count(), 1);
  ({ app } = await import('../src/app.ts'));
} else {
  assert.equal((await prisma.$queryRawUnsafe("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'"))[0].count, 0n);
}
const { activeSyncBinding, readSyncBinding, writeSyncBinding } = await import('../src/application/sync-replica.ts');
assert.equal(activeSyncBinding(), null);
assert.equal(readSyncBinding(), null);

const snapshot = async () => ({
  mutations: String((await prisma.$queryRawUnsafe('SELECT total_changes() AS count'))[0].count),
  files: readdirSync(dataDir, { recursive: true }).sort(),
  records: await prisma.workRequest.findMany({ orderBy: { id: 'asc' }, include: { attempts: true } }),
  dispatches: await prisma.harnessDispatch.count(),
  plans: await prisma.harnessDispatchPlan.count(),
  commands: await prisma.harnessCommand.count(),
  runs: await prisma.run.count(),
});

async function seed(session) {
  assert.ok(!app && /^[\w-]{32,}$/.test(session));
  const { migrateDatabase } = await import('../src/db-migrate.ts');
  await migrateDatabase(env.DATABASE_URL);
  assert.equal(await mainFile(), database);
  await prisma.syncWorkspace.create({ data: { id: 'workspace', workspaceId: roleWorkspace, createdAt: when } });
  await prisma.localSession.create({ data: {
    id: 'owner-session', tokenHash: hash(session), csrfHash: hash(hash('csrf:' + session)),
    expiresAt: '2099-01-01T00:00:00Z', createdAt: when,
  } });
  const task = await prisma.task.create({ data: { id: 'same-task', title: role + '-task' } });
  await prisma.workRequest.createMany({ data: [['same-request', 'direct'], ['same-activity', 'activity']].map(([id, tracking]) => ({
    id, tracking, ownerId: 'local-owner', requestId: role + '-' + id, requestHash: hash(id),
    sourceKind: 'task', sourceTaskId: task.id, sourceSnapshotJson: JSON.stringify({ kind: 'task', title: task.title }),
    briefJson: JSON.stringify({ instruction: role + '-brief', attachments: [], capturedAt: when }), briefHash: hash(role),
    targetNodeId: 'fixture-node', targetLocationId: 'fixture-location', targetHarness: 'codex', targetJson: '{}',
    groupId: role + '-' + id, createdAt: when,
  })) });
  await prisma.handoff.create({ data: {
    id: 'same-legacy-handoff', taskId: task.id, provider: 'codex', mode: 'local', status: 'running',
    instruction: role + '-history', inputSnapshot: '{}', inputHash: 'fixture', createdAt: when, updatedAt: when,
    runs: { create: { id: 'same-legacy-run', mode: 'local', provider: 'codex', status: 'running',
      resultJson: JSON.stringify({ summary: role + '-history' }), createdAt: when, updatedAt: when } },
  } });
  ({ app } = await import('../src/app.ts'));
  if (role === 'hub') {
    const { pairSyncDevice } = await import('../src/application/sync-log.ts');
    return (await pairSyncDevice('isolated loopback replica')).token;
  }
}

const actions = {
  seed,
  snapshot,
  traffic: () => traffic,
  redirect: () => { assert.equal(role, 'hub'); redirect = true; },
  loseReply: () => { assert.equal(role, 'hub'); loseReply = true; },
  async seedPlan(tag) {
    assert.equal(role, 'hub');
    assert.ok(/^[a-z-]{1,30}$/.test(tag));
    const { createWorkDispatchPlan } = await import('../src/application/work-dispatch.ts');
    const { ownerActor } = await import('../src/application/security.ts');
    const { HARNESS_FEATURE } = await import('../src/node-agent/harness-protocol.ts');
    const at = new Date().toISOString();
    const nodeId = 'fixture-dispatch-node';
    const locationId = 'fixture-dispatch-location';
    await prisma.agentNode.upsert({ where: { id: nodeId }, update: {}, create: {
      id: nodeId, name: 'isolated-node', tokenHash: hash('fixture-node'), platform: 'darwin', version: 'test',
      status: 'active', capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }),
      lastSeenAt: at, createdAt: at, updatedAt: at,
    } });
    await prisma.project.upsert({ where: { id: 'fixture-dispatch-project' }, update: {}, create: {
      id: 'fixture-dispatch-project', name: 'isolated-project', createdAt: at, updatedAt: at,
      locations: { create: { id: locationId, nodeId, path: join(dataDir, 'home'), status: 'verified', createdAt: at, updatedAt: at } },
    } });
    const conversationId = tag + '-conversation';
    const messageId = tag + '-user';
    const sessionId = tag + '-native-session';
    await prisma.harnessSession.create({ data: {
      id: sessionId, nodeId, activeNodeId: nodeId, locationId, projectName: 'isolated-project',
      startCommandId: tag + '-historic-start', threadId: tag + '-native-thread', cwd: join(dataDir, 'home'),
      status: 'ready', createdAt: at, updatedAt: at,
    } });
    await prisma.conversation.create({ data: { id: conversationId, identityId: 'work', createdAt: at, updatedAt: at } });
    await prisma.message.create({ data: { id: messageId, conversationId, role: 'user', content: '请交给 codex 执行隔离验收，继续会话 ' + sessionId, createdAt: at } });
    const run = await prisma.agentRun.create({ data: {
      conversationId, sourceUserMessageId: messageId, requestKey: tag, requestHash: hash(tag), state: 'completed',
      contextJson: JSON.stringify({ schemaVersion: 2, page: 'chat', scope: { kind: 'inbox' }, taskId: null,
        materialId: null, selectedTaskIds: ['same-task'], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null, identityId: 'work' }),
      modelMessagesJson: '[]', cursorJson: '{}', createdAt: at, updatedAt: at,
    } });
    const proposed = await createWorkDispatchPlan(ownerActor, { conversationId, messageId, sessionId, taskIds: ['same-task'] }, { runId: run.id });
    assert.equal(proposed.status, 'pending_authorization');
    return prisma.harnessDispatchPlan.findUniqueOrThrow({ where: { id: proposed.planId }, select: {
      id: true, planHash: true, operationId: true, conversationId: true, sourceMessageId: true,
    } });
  },
  async seedFreshPlan(tag) {
    assert.equal(role, 'hub');
    assert.ok(/^[a-z-]{1,30}$/.test(tag));
    const { createWorkDispatchPlan } = await import('../src/application/work-dispatch.ts');
    const { ownerActor } = await import('../src/application/security.ts');
    const { HARNESS_FEATURE } = await import('../src/node-agent/harness-protocol.ts');
    const at = new Date().toISOString();
    const nodeId = 'fixture-dispatch-node';
    const locationId = 'fixture-dispatch-location';
    await prisma.agentNode.upsert({ where: { id: nodeId }, update: {}, create: {
      id: nodeId, name: 'isolated-node', tokenHash: hash('fixture-node'), platform: 'darwin', version: 'test',
      status: 'active', capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }),
      lastSeenAt: at, createdAt: at, updatedAt: at,
    } });
    await prisma.project.upsert({ where: { id: 'fixture-dispatch-project' }, update: {}, create: {
      id: 'fixture-dispatch-project', name: 'isolated-project', createdAt: at, updatedAt: at,
      locations: { create: { id: locationId, nodeId, path: join(dataDir, 'home'), status: 'verified', createdAt: at, updatedAt: at } },
    } });
    const conversationId = tag + '-conversation';
    const messageId = tag + '-user';
    await prisma.conversation.create({ data: { id: conversationId, identityId: 'work', createdAt: at, updatedAt: at } });
    await prisma.message.create({ data: { id: messageId, conversationId, role: 'user', content: '完成测试：请交给 codex 执行隔离验收', createdAt: at } });
    const run = await prisma.agentRun.create({ data: {
      conversationId, sourceUserMessageId: messageId, requestKey: tag, requestHash: hash(tag), state: 'completed',
      contextJson: JSON.stringify({ schemaVersion: 2, page: 'chat', scope: { kind: 'inbox' }, taskId: null,
        materialId: null, selectedTaskIds: ['same-task'], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null, identityId: 'work' }),
      modelMessagesJson: '[]', cursorJson: '{}', createdAt: at, updatedAt: at,
    } });
    const proposed = await createWorkDispatchPlan(ownerActor, { conversationId, messageId, taskIds: ['same-task'] }, { runId: run.id });
    assert.equal(proposed.status, 'pending_authorization');
    return prisma.harnessDispatchPlan.findUniqueOrThrow({ where: { id: proposed.planId }, select: {
      id: true, planHash: true, operationId: true, conversationId: true, sourceMessageId: true,
    } });
  },
  async configuration(change) {
    if (change === 'move') return prisma.projectLocation.update({ where: { id: 'fixture-dispatch-location' }, data: { path: join(dataDir, 'moved') } });
    if (change === 'move-back') return prisma.projectLocation.update({ where: { id: 'fixture-dispatch-location' }, data: { path: join(dataDir, 'home') } });
    if (change === 'change-task') return prisma.task.update({ where: { id: 'same-task' }, data: { description: 'changed attachment' } });
    if (change === 'restore-task') return prisma.task.update({ where: { id: 'same-task' }, data: { description: '' } });
    if (change === 'same-port-new-workspace') return prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: 'other-hub-scope' } });
    if (change === 'drop-binding') {
      assert.equal(role, 'desktop');
      await prisma.syncState.create({ data: { id: 'local', updatedAt: when } });
      (await import('node:fs')).unlinkSync(bindingFile);
      return;
    }
    throw new Error('unknown fixture change');
  },
  async dispatchState(operationId) {
    return {
      workspaceId: (await prisma.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' } })).workspaceId,
      plan: await prisma.harnessDispatchPlan.findFirst({ where: { operationId }, select: { id: true, usedAt: true } }),
      requests: await prisma.workRequest.findMany({ where: { requestId: operationId }, include: { attempts: true } }),
      outbox: await prisma.harnessDispatch.findMany({ where: { operationId } }),
      commands: await prisma.harnessCommand.count(), sessions: await prisma.harnessSession.count(),
      sessionRows: await prisma.harnessSession.findMany({ where: { nodeId: 'fixture-dispatch-node' }, select: { id: true, status: true, error: true, epoch: true, threadId: true, startCommandId: true } }),
    };
  },
  async receipt(operationId) {
    assert.equal(role, 'hub');
    const { readWorkReceipt } = await import('../src/application/work-requests.ts');
    const { ownerActor } = await import('../src/application/security.ts');
    const request = await prisma.workRequest.findFirstOrThrow({ where: { requestId: operationId } });
    return readWorkReceipt(ownerActor, request.id);
  },
  async nodeState(nodeId) {
    assert.equal(role, 'hub');
    const node = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    return node && { id: node.id, status: node.status, lastSeenAt: node.lastSeenAt };
  },
  async tick() {
    const { runWorkDispatchOnce } = await import('../src/application/work-dispatch.ts');
    await runWorkDispatchOnce();
  },
  async activate() {
    assert.equal(role, 'hub');
    const { runHubDispatchLeaseOnce } = await import('../src/application/work-dispatch.ts');
    return runHubDispatchLeaseOnce();
  },
  async reserveExistingAttempt(operationId) {
    assert.equal(role, 'hub');
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { operationId, state: 'awaiting_hub_lease' } });
    assert.ok(intent.pinnedSession && intent.sessionId);
    const { reserveWorkAttempt } = await import('../src/application/work-requests.ts');
    const { ownerActor } = await import('../src/application/security.ts');
    return reserveWorkAttempt(ownerActor, intent.workRequestId, { sessionId: intent.sessionId, commandId: intent.sendCommandId });
  },
  async bind(token) {
    assert.ok(role === 'desktop' && app && !readSyncBinding() && /^[\w-]{32,}$/.test(token));
    writeSyncBinding({ url: hubOrigin, token, workspaceId: 'hub-scope' });
    let ownerKey = null;
    if (authorityMode === '1') {
      const { ensureDesktopOwnerKey } = await import('../src/application/sync-replica.ts');
      ownerKey = await ensureDesktopOwnerKey({ url: hubOrigin, token, workspaceId: 'hub-scope' });
      assert.ok(ownerKey?.publicKey && ownerKey.privateKey && ownerKey.deviceId, 'Desktop did not register its owner key');
    }
    const stat = lstatSync(bindingFile);
    const saved = JSON.parse(readFileSync(bindingFile, 'utf8'));
    assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && realpathSync(bindingFile) === bindingFile
      && saved.url === hubOrigin && saved.token === token && saved.workspaceId === 'hub-scope'
      && (!ownerKey || saved.ownerKey?.publicKey === ownerKey.publicKey && saved.ownerKey.deviceId === ownerKey.deviceId)
      && (!ownerKey || saved.ownerTrustRequested === true));
    return ownerKey ? {
      deviceId: ownerKey.deviceId, publicKey: ownerKey.publicKey,
      trustId: ownerKey.trustId, state: ownerKey.trustState,
    } : null;
  },
  async pairDevice(name) {
    assert.equal(role, 'hub');
    assert.ok(/^[a-z-]{1,30}$/.test(name));
    const { pairSyncDevice } = await import('../src/application/sync-log.ts');
    return pairSyncDevice(name);
  },
  async ownerState() {
    assert.equal(role, 'hub');
    const rows = await prisma.desktopDispatchTrust.findMany({
      where: { workspaceId: 'hub-scope' }, orderBy: [{ requestedAt: 'desc' }, { id: 'asc' }],
    });
    return rows.map(row => ({
      id: row.id, workspaceId: row.workspaceId, deviceId: row.deviceId, ownerId: row.ownerId,
      publicKey: row.publicKey, state: row.state, revision: row.revision, scope: JSON.parse(row.scopeJson),
    }));
  },
  async rotateOwnerKey() {
    assert.equal(role, 'desktop');
    const binding = readSyncBinding();
    assert.ok(binding?.ownerKey?.privateKey);
    previousOwnerKeys.push(binding.ownerKey);
    const { desktopOwnerKeyPair } = await import('../src/application/desktop-owner-proof.ts');
    const { ensureDesktopOwnerKey } = await import('../src/application/sync-replica.ts');
    const keys = desktopOwnerKeyPair();
    writeSyncBinding({ ...binding, ownerKey: keys, ownerTrustRequested: false });
    const requested = await ensureDesktopOwnerKey({ ...binding, ownerKey: keys, ownerTrustRequested: false });
    return { publicKey: requested.publicKey, deviceId: requested.deviceId, trustId: requested.trustId, state: requested.trustState };
  },
  async signWithPreviousKey(facts) {
    assert.equal(role, 'desktop');
    const previous = previousOwnerKeys.at(-1);
    assert.ok(previous?.privateKey && previous.publicKey);
    const { signDesktopOwnerProof } = await import('../src/application/desktop-owner-proof.ts');
    return { publicKey: previous.publicKey, signedAt: facts.signedAt, signature: signDesktopOwnerProof(previous.privateKey, facts) };
  },
  async trustOwner(ownerId) {
    assert.equal(role, 'hub');
    return prisma.desktopDispatchTrust.updateMany({ where: { workspaceId: 'hub-scope', state: 'active' }, data: { ownerId } });
  },
  async forgeOwnerProof(facts) {
    assert.ok(role === 'hub' || role === 'desktop');
    const { desktopOwnerKeyPair, signDesktopOwnerProof } = await import('../src/application/desktop-owner-proof.ts');
    const keys = desktopOwnerKeyPair();
    return { publicKey: keys.publicKey, signedAt: facts.signedAt, signature: signDesktopOwnerProof(keys.privateKey, facts) };
  },
  async signOwnerProof(facts) {
    assert.equal(role, 'desktop');
    const binding = readSyncBinding();
    assert.ok(binding?.ownerKey?.publicKey && binding.ownerKey.privateKey);
    const { signDesktopOwnerProof } = await import('../src/application/desktop-owner-proof.ts');
    return { publicKey: binding.ownerKey.publicKey, signedAt: facts.signedAt, signature: signDesktopOwnerProof(binding.ownerKey.privateKey, facts) };
  },
  async seedForeignPlan(tag) {
    const plan = await actions.seedPlan(tag);
    await prisma.harnessDispatchPlan.update({ where: { id: plan.id }, data: { ownerId: 'other-owner' } });
    return plan;
  },
};
process.on('message', async ({ action, data }) => {
  try {
    assert.ok(Object.hasOwn(actions, action), 'Unknown peer command');
    process.send({ result: await actions[action](data) });
  } catch (error) {
    process.send({ error: error.message });
  }
});
process.once('disconnect', async () => {
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await personalStore.$disconnect();
});
process.send({ ready: { pid: process.pid, port: server.address().port, database, deniedCanary: true } });
