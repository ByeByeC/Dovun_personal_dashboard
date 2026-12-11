import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Express } from 'express';
import type { PrismaClient } from '@prisma/client';
import { activeSyncBinding, syncStatus } from './application/sync-replica.js';
import { NodeAgent, type NodeConfig } from './node-agent/agent.js';
import { useSharedTestServer } from './test-loopback-registry.js';
// @ts-expect-error The standalone Node fixture intentionally has no TS build.
import { installFixtureNetwork } from '../../e2e/harness-isolated-network.mjs';
// @ts-expect-error The standalone Node fixture intentionally has no TS build.
import { openProcessBoundary } from '../../e2e/harness-process-boundary.mjs';

export type TestAgent = { pollOnce(): Promise<unknown>; idle(): Promise<unknown> };
const checkout = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const git = '/Library/Developer/CommandLineTools/usr/bin/git';
const gitCore = '/Library/Developer/CommandLineTools/usr/libexec/git-core';
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function controller(child: ChildProcess) {
  assert.ok(child.stdin && child.stdout && child.pid);
  let pending: ((value: string) => void) | undefined;
  const exited = once(child, 'exit');
  createInterface({ input: child.stdout }).on('line', line => {
    const prefix = 'ORCH_FIXTURE_REPLY ';
    if (line.startsWith(prefix)) pending?.(line.slice(prefix.length));
    else console.log(line);
  });
  child.stdin.on('error', error => pending?.(error.message));
  const command = async (name: string) => {
    assert.equal(pending, undefined, 'Concurrent control request to the same fixture node');
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const reply = new Promise<string>(resolve => { pending = resolve; });
    child.stdin!.write(name + '\n');
    try {
      const result = await Promise.race([reply, exited.then(([code, signal]) => `NodeAgent exited: ${code ?? signal}`)]);
      assert.equal(result, 'ok', `Fixture NodeAgent ${name} failed: ${result}`);
    } finally {
      pending = undefined;
    }
  };
  return {
    pollOnce: () => command('poll'), idle: () => command('idle'),
    async close() {
      if (child.exitCode === null && child.signalCode === null) await command('close');
      child.stdin!.end();
      assert.deepEqual(await exited, [0, null]);
      assert.throws(() => process.kill(-child.pid!, 0), { code: 'ESRCH' });
    },
  };
}

function taggedProcesses(root: string) {
  const pattern = root.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&');
  try {
    return execFileSync('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
  } catch (error) {
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

export async function openOrchestrationTestFixture(app: Express, db: PrismaClient) {
  const root = process.env.DOVUN_ORCH_FIXTURE_ROOT;
  if (!root) {
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    useSharedTestServer(app, server);
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return {
      origin: `http://127.0.0.1:${address.port}`,
      makeAgent: async (config: NodeConfig, _nodeId: string): Promise<TestAgent> => new NodeAgent(config),
      close: () => new Promise<void>(done => server.close(() => done())),
    };
  }

  const checkLocal = () => {
    assert.equal(process.env.DATABASE_URL, `file:${join(root, 'fixture.db')}`);
    assert.equal(process.env.DOVUN_DATA_DIR, join(root, 'data'));
    assert.equal(process.env.DOVUN_SYNC_URL, undefined);
    assert.equal(process.env.DOVUN_SYNC_TOKEN, undefined);
    assert.equal(activeSyncBinding(), null);
    assert.ok(!lstatSync(join(root, 'data/sync-device.json'), { throwIfNoEntry: false }));
  };
  assert.equal(realpathSync(root), root);
  assert.equal(lstatSync(root).mode & 0o777, 0o700);
  checkLocal();
  assert.equal((await syncStatus()).bound, false);
  const main = (await db.$queryRaw<Array<{ name: string; file: string }>>`PRAGMA database_list`)
    .find(row => row.name === 'main')?.file;
  assert.equal(main, join(root, 'fixture.db'));
  const listen = installFixtureNetwork();
  const api = await listen((req: Parameters<Express>[0], res: Parameters<Express>[1]) => {
    try {
      checkLocal();
      const origin = new URL(api.origin);
      assert.equal(req.headers.host, origin.host);
      assert.ok(!/^\/api\/v1\/sync\/bind\/?$/i.test(new URL(req.url, origin).pathname));
    } catch {
      res.writeHead(503).end();
      return;
    }
    app(req, res);
  });
  useSharedTestServer(app, api.server);
  let decoyConnections = 0;
  const decoy = await listen((_req: unknown, res: Parameters<Express>[1]) => res.writeHead(500).end());
  decoy.server.on('connection', () => { decoyConnections++; });
  const decoyPort = Number(new URL(decoy.origin).port);
  console.log(`Orchestration API=${api.origin}; fake=${decoy.origin}; SQLite main=${main}; bound=false`);
  const depEntry = join(checkout, 'node_modules');
  const deps = realpathSync(depEntry);
  const agents: Array<{ control: ReturnType<typeof controller>; boundary: { close(): Promise<void> } }> = [];
  let forwarded = 0;
  const progressJobs = new Set<string>();
  let denied = 0;
  const kinds = ['probe', 'prepare', 'run', 'push', 'pull_request', 'inventory', 'cleanup'];
  return {
    origin: api.origin,
    async makeAgent(config: NodeConfig, nodeId: string): Promise<TestAgent> {
      assert.equal(config.server, api.origin);
      const isFixturePath = (path: string) => path.startsWith(join(root, 'tmp') + sep) && realpathSync(path) === path;
      assert.ok(config.roots.every(isFixturePath));
      mkdirSync(config.dataDir, { mode: 0o700 });
      assert.ok(isFixturePath(config.dataDir));
      const log = process.env.STUB_LOG!;
      const gh = process.env.DOVUN_GH_BIN;
      assert.equal(realpathSync(join(log, '..')), join(log, '..'));
      assert.ok(log.startsWith(join(root, 'tmp') + sep));
      if (gh) assert.ok(isFixturePath(gh));
      const slot = String(agents.length);
      const path = join(root, `node-${slot}.json`);
      writeFileSync(path, JSON.stringify({ config, log, delay: process.env.STUB_DELAY_MS ?? '400', gh, decoyPort }),
        { flag: 'wx', mode: 0o600 });
      const boundary = await openProcessBoundary({
        root, listener: api.server, paths: ['/api/v1/node/lease'], slot,
        async authorize(path: string, authorization?: string) {
          checkLocal();
          if (authorization !== `Node ${config.token}`) { denied++; return false; }
          if (path === '/api/v1/node/lease') return true;
          const job = /^\/api\/v1\/node\/jobs\/([A-Za-z0-9_-]+)\/(progress|result)$/.exec(path);
          const permitted = !!job && await db.nodeJob.count({
            where: { id: job[1], nodeId, kind: { in: kinds }, status: { in: ['leased', 'lost', 'done', 'failed'] } },
          }) === 1;
          if (permitted && job) {
            forwarded++;
            if (job[2] === 'progress') progressJobs.add(job[1]);
          }
          else denied++;
          return permitted;
        },
        readFiles: [
          'e2e/orchestration-fixture-node.mjs', 'e2e/harness-process-transport.mjs', 'e2e/harness-process-boundary.mjs',
          'server/test/stub-orchestration-cli.mjs', 'package.json', 'server/package.json', 'server/tsconfig.json',
        ].map(file => join(checkout, file)),
        readDirs: [join(checkout, 'server/src'), deps, gitCore],
        readLinks: deps === depEntry ? [] : [depEntry],
        executables: [
          git, '/bin/sh', '/bin/bash', '/usr/bin/env', '/usr/bin/nc', join(deps, '@esbuild', `darwin-${process.arch}`, 'bin/esbuild'),
          ...(gh ? [gh] : []),
        ],
      });
      try {
        const child = boundary.spawnNode(
          ['--import', tsx, join(checkout, 'e2e/orchestration-fixture-node.mjs'), slot, path], { forwardStdout: false },
        );
        const control = controller(child);
        agents.push({ control, boundary });
        return control;
      } catch (error) {
        await boundary.close();
        throw error;
      }
    },
    async close() {
      try {
        const cleanup = await Promise.allSettled(agents.map(async ({ control, boundary }) => {
          try { await control.close(); } finally { await boundary.close(); }
        }));
        const failed = cleanup.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        assert.deepEqual(taggedProcesses(root), []);
        assert.equal(decoyConnections, 0);
        checkLocal();
        const kernelLog = process.env.STUB_LOG + '.kernel';
        const denialJobs = new Set(lstatSync(kernelLog, { throwIfNoEntry: false })
          ? readFileSync(kernelLog, 'utf8').trim().split('\n').filter(Boolean) : []);
        for (const job of progressJobs) assert.ok(denialJobs.has(job), 'Reported CLI launch lacks a native kernel denial');
        console.log(`Orchestration scoped nodes=${agents.length}; job progress/results=${forwarded}; native CLI denials=${denialJobs.size}; denied relay requests=${denied}; fake connections=0; tagged processes after close=0`);
      } finally {
        await Promise.all([api.close(), decoy.close()]);
      }
    },
  };
}
