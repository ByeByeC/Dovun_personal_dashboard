// Boots the two processes behind a bound desktop for the browser fixture: a Hub in server mode, then an
// ordinary local server paired to it. The pairing file is written the way pairing leaves it, so the local
// server starts out bound. Everything stays on the fixture's loopback ports.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { databaseFile, hubCsrf, hubOrigin, hubPort, hubSession, tag } from './bound-desktop-fixture.mjs';

const root = process.cwd();
const replicaPort = Number(process.env.E2E_API_PORT ?? '3315');
const uiPort = Number(process.env.E2E_UI_PORT ?? '5475');
const replicaOrigin = `http://127.0.0.1:${replicaPort}`;
const replicaRoot = resolve(root, 'e2e/.data', `${tag}-browser-runtime`);
const hubRoot = resolve(root, 'e2e/.data', `${tag}-hub`);
const hubDatabaseUrl = 'file:' + join(hubRoot, 'dovun.db');
const replicaDatabaseUrl = process.env.E2E_DATABASE_URL;
if (!replicaDatabaseUrl || process.env.DOVUN_BOUND_DESKTOP_FIXTURE !== '1') {
  throw new Error('Run the bound desktop fixture through playwright.bound-desktop.config.ts');
}
for (const directory of [hubRoot, replicaRoot]) rmSync(directory, { recursive: true, force: true });
mkdirSync(hubRoot, { recursive: true, mode: 0o700 });
mkdirSync(replicaRoot, { recursive: true, mode: 0o700 });

const hash = value => createHash('sha256').update(value).digest('hex');
const storage = directory => ({
  AGENT_WORKSPACE_ROOT: directory, KNOWLEDGE_STORAGE_ROOT: join(directory, 'blobs'), DOVUN_RUNNER_DIR: join(directory, 'runner'),
  DOVUN_BIND_HOST: '127.0.0.1',
});
const children = [];
const stop = () => { for (const child of children) child.kill('SIGTERM'); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
const run = (args, env) => execFileSync(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: 'inherit' });
const start = env => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { cwd: root, env: { ...process.env, ...env }, stdio: 'inherit' });
  children.push(child);
  return child;
};
// Any owner session read answers 401 once the server listens; before that there is no connection.
async function listening(origin, child) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`The service on ${origin} exited with code ${child.exitCode}`);
    try {
      const response = await fetch(origin + '/api/v1/auth/session', { headers: { Cookie: 'dovun_session=probe' } });
      await response.arrayBuffer();
      return;
    } catch { /* not listening yet */ }
    await new Promise(done => setTimeout(done, 200));
  }
  throw new Error(`The service on ${origin} did not start`);
}

try {
  run(['--import', 'tsx', 'server/src/db-migrate.ts'], { DATABASE_URL: hubDatabaseUrl });
  const hub = start({ ...storage(hubRoot), DATABASE_URL: hubDatabaseUrl, PORT: String(hubPort), DOVUN_DATA_DIR: hubRoot,
    DOVUN_SERVER_MODE: '1', DOVUN_PUBLIC_URL: hubOrigin, DOVUN_OWNER_KEY: 'synthetic-bound-hub-' + randomUUID() });
  await listening(hubOrigin, hub);
  const hubDb = new PrismaClient({ datasourceUrl: hubDatabaseUrl + '?connection_limit=1' });
  try {
    await hubDb.localSession.create({ data: {
      id: 'bound-hub-owner', tokenHash: hash(hubSession), csrfHash: hash(hubCsrf), expiresAt: '2099-01-01T00:00:00.000Z',
      createdAt: new Date().toISOString(),
    } });
  } finally { await hubDb.$disconnect(); }
  const asOwner = { cookie: 'dovun_session=' + hubSession, 'x-csrf-token': hubCsrf, origin: hubOrigin, 'content-type': 'application/json' };
  const paired = await fetch(hubOrigin + '/api/v1/sync/devices', { method: 'POST', headers: asOwner,
    body: JSON.stringify({ name: '已绑定的桌面夹具' }) }).then(response => response.json());
  if (typeof paired?.data?.token !== 'string') throw new Error('Pairing the fixture desktop failed: ' + JSON.stringify(paired));
  const identity = await fetch(hubOrigin + '/api/v1/sync/identity', { headers: asOwner }).then(response => response.json());
  if (typeof identity?.data?.workspaceId !== 'string') throw new Error('The fixture Hub has no workspace identity');
  run(['e2e/prepare-db.mjs'], { E2E_DATABASE_FILE: databaseFile });
  writeFileSync(join(replicaRoot, 'sync-device.json'), JSON.stringify({
    url: hubOrigin, workspaceId: identity.data.workspaceId, token: paired.data.token,
  }), { mode: 0o600 });
  const replica = start({ ...storage(replicaRoot), DATABASE_URL: replicaDatabaseUrl, PORT: String(replicaPort), DOVUN_DATA_DIR: replicaRoot,
    DOVUN_SERVER_MODE: '0', CLIENT_ORIGIN: `http://127.0.0.1:${uiPort}` });
  await listening(replicaOrigin, replica);
  await new Promise(done => replica.once('exit', done));
} finally { stop(); }
