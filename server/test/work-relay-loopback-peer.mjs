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
const canary = Number(process.env.DOVUN_FIXTURE_CANARY_PORT);
const dataDir = join(root, 'data');
const database = join(dataDir, 'fixture.db');
const bindingFile = join(dataDir, 'sync-device.json');
const roleWorkspace = role + '-scope';
const relay = '/api/v1/sync/relay';
const queries = ['/api/v1/work-requests', '/api/v1/work-requests/same-request',
  '/api/v1/work-requests/same-request/receipt', '/api/v1/work-activities', '/api/v1/work-activities/same-activity'];
const history = queries[4] + '/legacy-history';
const readRoutes = new Set([...queries, history, ...queries.map(path => relay + path), relay + history]);
const hash = value => createHash('sha256').update(value).digest('hex');
const when = '2026-01-01T00:00:00.000Z';

const env = {
  DOVUN_FIXTURE_ROLE: role, DOVUN_FIXTURE_HUB: hubOrigin, DOVUN_FIXTURE_CANARY_PORT: String(canary),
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
assert.ok(Number.isInteger(canary) && canary > 0);
assert.ok(role === 'hub' ? hubOrigin === '' : /^http:\/\/127\.0\.0\.1:\d+$/.test(hubOrigin));
for (const dir of [root, dataDir, env.HOME, env.TMPDIR, env.PATH]) {
  const stat = lstatSync(dir);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700 && realpathSync(dir) === dir);
}
for (const path of ['.env', 'server/.env', database, bindingFile]) {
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
const traffic = { sent: [], received: [] };
globalThis.fetch = (url, init) => {
  const target = new URL(url);
  traffic.sent.push({ method: init?.method, path: target.pathname });
  assert.ok(role === 'desktop' && target.origin === hubOrigin && !target.username && !target.password && !target.hash
    && ['GET', 'HEAD'].includes(init?.method) && init.redirect === 'error'
    && queries.some(path => target.pathname === relay + path), 'Unexpected peer egress');
  return fetchNative(target, init);
};

let app;
let redirect = false;
const server = createServer((req, res) => {
  const path = req.url.split('?', 1)[0];
  if (!['GET', 'HEAD'].includes(req.method) || !readRoutes.has(path)) {
    res.writeHead(405).end();
    return;
  }
  traffic.received.push({ method: req.method, path });
  if (redirect && path === relay + queries[0]) {
    redirect = false;
    res.writeHead(302, { location: relay + queries[1] }).end();
    return;
  }
  if (app) app(req, res);
  else res.writeHead(503).end();
});
server.listen(0, host);
await once(server, 'listening');
assert.equal(server.address().address, host);

const { prisma, personalStore } = await import('../src/infrastructure/prisma.ts');
const mainFile = async () => (await prisma.$queryRawUnsafe('PRAGMA database_list')).find(row => row.name === 'main').file;
assert.equal(await mainFile(), database);
assert.equal(realpathSync(database), database);
assert.equal((await prisma.$queryRawUnsafe("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'"))[0].count, 0n);
const { activeSyncBinding, readSyncBinding, writeSyncBinding } = await import('../src/application/sync-replica.ts');
assert.equal(activeSyncBinding(), null);
assert.equal(readSyncBinding(), null);

const snapshot = async () => ({
  mutations: String((await prisma.$queryRawUnsafe('SELECT total_changes() AS count'))[0].count),
  files: readdirSync(dataDir, { recursive: true }).sort(),
  records: await prisma.workRequest.findMany({ orderBy: { id: 'asc' }, include: { attempts: true } }),
  dispatches: await prisma.harnessDispatch.count(),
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
  bind: token => {
    assert.ok(role === 'desktop' && app && !readSyncBinding() && /^[\w-]{32,}$/.test(token));
    writeSyncBinding({ url: hubOrigin, token, workspaceId: 'hub-scope' });
    const stat = lstatSync(bindingFile);
    const saved = JSON.parse(readFileSync(bindingFile, 'utf8'));
    assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && realpathSync(bindingFile) === bindingFile
      && saved.url === hubOrigin && saved.token === token && saved.workspaceId === 'hub-scope');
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
