import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prismaClientIsCurrent } from '../scripts/prisma-current.mjs';
import { installFixtureNetwork } from './harness-isolated-network.mjs';
import { openProcessBoundary } from './harness-process-boundary.mjs';

const entry = fileURLToPath(import.meta.url);
const repo = fileURLToPath(new URL('../', import.meta.url));
const prefix = 'dovun-harness-isolated-';
const directories = {
  DOVUN_DATA_DIR: 'data', DOVUN_NODE_DATA: 'node', DOVUN_RUNNER_DIR: 'runner',
  AGENT_WORKSPACE_ROOT: 'workspace', KNOWLEDGE_STORAGE_ROOT: 'blobs',
  HOME: 'home', USERPROFILE: 'home', TMPDIR: 'tmp',
  XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'xdg-data', XDG_STATE_HOME: 'state',
  XDG_CACHE_HOME: 'cache', XDG_RUNTIME_DIR: 'runtime',
};

function fixtureEnv(root) {
  return {
    ...Object.fromEntries(Object.entries(directories).map(([key, directory]) => [key, join(root, directory)])),
    PATH: '/usr/bin:/bin', NODE_ENV: 'test', DOVUN_SERVER_MODE: '0', CHECKPOINT_DISABLE: '1',
    DATABASE_URL: `file:${join(root, 'fixture.db')}`,
  };
}

export function provisionHarnessFixture(tempBase = tmpdir()) {
  const root = mkdtempSync(join(realpathSync(tempBase), prefix));
  for (const directory of new Set(Object.values(directories))) mkdirSync(join(root, directory), { mode: 0o700 });
  return { root, env: fixtureEnv(root) };
}

export function launchHarnessFixture({ root, env }, driver) {
  return spawn(process.execPath, ['--import', import.meta.resolve('tsx'), entry, '--child', driver], {
    cwd: root, env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
}

function assertAbsent(path, label) {
  // Check metadata only, including unreadable files or dangling symlinks.
  assert.ok(!lstatSync(path, { throwIfNoEntry: false }), label);
}

function assertNoSyncEnvironment() {
  assert.ok(process.env.DOVUN_SYNC_URL === undefined && process.env.DOVUN_SYNC_TOKEN === undefined,
    'Harness fixture refuses sync configuration');
}

function assertNoBindingFile(dataDir) {
  assertAbsent(join(dataDir, 'sync-device.json'), 'Harness fixture refuses any sync binding file');
}

function assertPrivateDirectory(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && (stat.mode & 0o777) === 0o700 && stat.uid === process.getuid()
    && realpathSync(path) === path, 'Harness fixture requires private, direct directories');
}

export async function prepareHarnessFixture() {
  const root = process.cwd();
  assert.ok(process.send && basename(root).startsWith(prefix), 'Launch through run-harness-isolated.mjs');
  assertPrivateDirectory(root);
  // Reject unknown or incomplete environments before importing Prisma or app.ts.
  const expected = fixtureEnv(root);
  assertNoSyncEnvironment();
  if (process.platform === 'darwin') delete process.env.__CF_USER_TEXT_ENCODING;
  for (const key of new Set([...Object.keys(expected), ...Object.keys(process.env)])) {
    assert.ok(process.env[key] === expected[key], `Unexpected Harness fixture environment key: ${key}`);
  }
  const expectedDirectories = [...new Set(Object.values(directories))];
  for (const directory of expectedDirectories) assertPrivateDirectory(join(root, directory));
  assertNoBindingFile(expected.DOVUN_DATA_DIR);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    assertAbsent(join(root, `fixture.db${suffix}`), 'Harness fixture requires a new SQLite database');
  }
  // The process cwd is empty. Prisma can also look relative to its checkout/schema.
  for (const base of [root, repo]) {
    for (const file of ['.env', 'server/.env', 'server/prisma/.env', 'node_modules/.prisma/client/.env']) {
      assertAbsent(join(base, file), 'Harness fixture requires a checkout and cwd without dotenv files');
    }
  }
  assert.ok(readdirSync(root).every(name => expectedDirectories.includes(name)), 'Harness fixture requires a fresh root');
  for (const directory of expectedDirectories) {
    assert.ok(readdirSync(join(root, directory)).length === 0, 'Harness fixture requires empty runtime directories');
  }
  assert.ok(await prismaClientIsCurrent(repo), 'Harness fixture requires a current, already-generated Prisma client');

  const listenLoopback = installFixtureNetwork();
  const { migrateDatabase } = await import('../server/src/db-migrate.ts');
  await migrateDatabase();
  const { activeSyncBinding, syncStatus } = await import('../server/src/application/sync-replica.ts');
  const { desktopDataDir, isServerMode } = await import('../server/src/application/desktop-paths.ts');
  const { personalStore: db } = await import('../server/src/infrastructure/prisma.ts');
  const checkLocal = () => {
    assert.ok(desktopDataDir() === expected.DOVUN_DATA_DIR && !isServerMode(), 'Harness fixture requires its own local app');
    assertPrivateDirectory(expected.DOVUN_DATA_DIR);
    assertNoSyncEnvironment();
    assertNoBindingFile(expected.DOVUN_DATA_DIR);
    assert.ok(activeSyncBinding() === null, 'Harness fixture relay must be inactive');
  };
  try {
    checkLocal();
    assert.equal((await syncStatus()).bound, false);
    return { root, expected, listenLoopback, checkLocal, db };
  } catch (error) {
    await db.$disconnect();
    throw error;
  }
}

async function runChild(driverPath) {
  const { root, expected, listenLoopback, checkLocal, db } = await prepareHarnessFixture();
  try {
    const { app } = await import('../server/src/app.ts');
    const { createOwnerBootstrapToken } = await import('../server/src/application/security.ts');
    checkLocal();
    const api = await listenLoopback((req, res) => {
      try {
        checkLocal();
        assert.equal(req.headers.host, new URL(api.origin).host);
        const path = new URL(req.url, api.origin).pathname;
        assert.ok(!/^\/api\/v1\/sync\/bind\/?$/i.test(path), 'Harness fixtures cannot bind sync');
      } catch {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'HARNESS_FIXTURE_ISOLATION_REQUIRED' }));
        return;
      }
      app(req, res);
    });
    try {
      const { origin } = api;
      process.env.CLIENT_ORIGIN = origin;
      process.env.PORT = new URL(origin).port;
      const login = await fetch(`${origin}/api/v1/auth/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ bootstrapToken: createOwnerBootstrapToken() }),
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(login.status, 200, 'Fixture owner login failed');
      const ownerHeaders = {
        Origin: origin, Cookie: login.headers.get('set-cookie').split(';')[0],
        'X-CSRF-Token': (await login.json()).data.csrfToken,
      };
      const response = await fetch(`${origin}/api/v1/sync/status`, { headers: ownerHeaders, signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 200);
      const status = (await response.json()).data;
      assert.equal(status.mode, 'local');
      assert.equal(status.bound, false);
      checkLocal();
      console.log(`Harness fixture ready: ${origin}; activeSyncBinding=null; bound=false; root=${root}`);
      const { default: run } = await import(pathToFileURL(driverPath));
      const openNodeBoundary = (jobId, options) => {
        checkLocal();
        assert.match(jobId, /^[A-Za-z0-9_-]+$/);
        return openProcessBoundary({
          ...options, root, listener: api.server, paths: ['/api/v1/node/lease', `/api/v1/node/jobs/${jobId}/result`],
        });
      };
      await run({ origin, ownerHeaders, root, db, workspace: expected.AGENT_WORKSPACE_ROOT, listenLoopback, openNodeBoundary });
    } finally {
      await api.close();
    }
  } finally {
    await db.$disconnect();
    if (process.connected) process.disconnect();
  }
}

async function main() {
  if (process.argv[2] === '--child') {
    await runChild(process.argv[3]);
  } else {
    assert.equal(process.argv.length, 3, 'Usage: node e2e/run-harness-isolated.mjs path/to/driver.mjs');
    const driver = realpathSync(process.argv[2]);
    const child = launchHarnessFixture(provisionHarnessFixture(), driver);
    const stop = () => child.kill();
    process.once('SIGINT', stop).once('SIGTERM', stop);
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === entry) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
