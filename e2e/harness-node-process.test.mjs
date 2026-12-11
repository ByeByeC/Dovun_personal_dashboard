import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { processFixtureEnv } from './harness-process-boundary.mjs';
import { launchHarnessFixture, provisionHarnessFixture } from './run-harness-isolated.mjs';

const entry = fileURLToPath(import.meta.url);
const repo = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const git = '/Library/Developer/CommandLineTools/usr/bin/git';
const preload = join(repo, 'e2e/harness-node-process-preload.mjs');
const nodeEntry = join(repo, 'server/src/node-agent/index.ts');
const minLeaseBytes = 2 * 1024 ** 3;

export default async function run({ origin, ownerHeaders, root, db, workspace, openNodeBoundary, listenLoopback }) {
  const request = async (path, body) => {
    const response = await fetch(origin + path, {
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' }, redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200, path);
    return (await response.json()).data;
  };
  const connection = await db.$queryRaw`PRAGMA database_list`;
  const main = connection.find(database => database.name === 'main').file;
  assert.equal(main, join(root, 'fixture.db'));
  assert.ok(lstatSync(main).isFile() && realpathSync(main) === main);
  assert.equal((await request('/api/v1/sync/status')).bound, false);
  assert.ok(!lstatSync(join(root, 'data', 'sync-device.json'), { throwIfNoEntry: false }));
  assert.equal(await db.agentNode.count(), 0);
  assert.equal(await db.project.count(), 0);
  assert.equal(await db.nodeJob.count(), 0);

  const bin = join(root, 'bin');
  mkdirSync(bin, { mode: 0o700 });
  symlinkSync(git, join(bin, 'git'));
  const gitFixture = args => execFileSync(git, args, { cwd: workspace, env: processFixtureEnv(root, origin), encoding: 'utf8' }).trim();
  gitFixture(['init', '-q', '-b', 'fixture']);
  gitFixture(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Synthetic root']);
  const commit = gitFixture(['rev-parse', 'HEAD']);
  const { node, token, serverUrl } = await request('/api/nodes', { name: 'Seatbelt NodeAgent fixture' });
  assert.equal(serverUrl, origin);
  const project = await request('/api/projects', { name: 'Process isolation fixture' });
  const { location, jobId } = await request(`/api/projects/${project.id}/locations`, { nodeId: node.id, path: workspace });
  const depEntry = join(repo, 'node_modules');
  const deps = realpathSync(depEntry);
  const tsx = import.meta.resolve('tsx');
  const esbuild = realpathSync(join(deps, '@esbuild', `darwin-${process.arch}`, 'bin/esbuild'));
  const runtime = join(root, 'node');
  const config = join(runtime, 'config.json');
  const state = join(runtime, 'state.json');
  const spawnArgs = ['--import', tsx, '--import', preload, nodeEntry, '--data', runtime];
  let decoyRequests = 0;
  const decoy = await listenLoopback((_req, res) => { decoyRequests++; res.writeHead(500).end(); });
  let boundary;
  try {
    boundary = await openNodeBoundary(jobId, {
      readFiles: [
        preload, join(repo, 'e2e/harness-process-transport.mjs'), join(repo, 'e2e/harness-process-boundary.mjs'),
        join(repo, 'package.json'), join(repo, 'server/package.json'), join(repo, 'server/tsconfig.json'),
      ],
      readDirs: [join(repo, 'server/src'), deps],
      readLinks: deps === depEntry ? [] : [depEntry],
      executables: [esbuild, git],
    });
    const gitProbe = boundary.spawnNode(['-e', `
      const { execFileSync } = require('node:child_process');
      const directory = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
      require('node:assert/strict').equal(directory, process.cwd());
    `]);
    assert.deepEqual(await once(gitProbe, 'exit'), [0, null]);
    const saveConfig = server => writeFileSync(config, JSON.stringify({ server, token, roots: [workspace], maxConcurrent: 1 }), { mode: 0o600 });
    const job = () => db.nodeJob.findUniqueOrThrow({ where: { id: jobId } });
    const registeredNode = () => db.agentNode.findUniqueOrThrow({ where: { id: node.id } });
    const storedProjectLocation = () => db.projectLocation.findUniqueOrThrow({ where: { id: location.id } });
    saveConfig(decoy.origin);
    assert.deepEqual(await once(boundary.spawnNode(spawnArgs), 'exit'), [1, null]);
    assert.equal(decoyRequests, 0);
    assert.equal((await job()).status, 'queued');
    assert.equal((await registeredNode()).lastSeenAt, null);
    assert.ok(!lstatSync(state, { throwIfNoEntry: false }));
    console.log('Foreign saved origin: NodeAgent refused before registration heartbeat, lease, or state write');

    saveConfig(origin);
    const child = boundary.spawnNode(spawnArgs);
    const finished = once(child, 'exit');
    const deadline = Date.now() + 15_000;
    let result = await job();
    let storedLocation = await storedProjectLocation();
    while (result.status !== 'failed' && (result.status !== 'done' || storedLocation.status === 'pending') && Date.now() < deadline) {
      assert.equal(child.exitCode, null, 'NodeAgent exited before reporting its probe');
      assert.equal(child.signalCode, null, 'NodeAgent terminated before reporting its probe');
      const { freeBytes } = JSON.parse((await registeredNode()).capabilitiesJson);
      assert.ok(freeBytes === undefined || (typeof freeBytes === 'number' && freeBytes >= minLeaseBytes),
        `NodeAgent sees ${freeBytes} available bytes. Use a fixture filesystem with at least 2 GiB free for the unmodified Dovun lease gate.`);
      await delay(100);
      result = await job();
      storedLocation = await storedProjectLocation();
    }
    assert.equal(result.status, 'done', result.error ?? 'NodeAgent did not report the probe');
    const receipt = JSON.parse(result.resultJson);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.result.head, commit);
    assert.equal(receipt.result.toplevel, workspace);
    const saved = JSON.parse(readFileSync(config, 'utf8'));
    assert.equal(realpathSync(config), config);
    assert.equal(lstatSync(config).mode & 0o777, 0o600);
    assert.ok(saved.server === origin && saved.token === token);
    assert.deepEqual(saved.roots, [workspace]);
    const registered = JSON.parse(readFileSync(state, 'utf8'));
    assert.equal(registered.nodeId, node.id);
    assert.equal(registered.server, origin);
    const storedNode = await registeredNode();
    assert.equal(typeof storedNode.lastSeenAt, 'string');
    const capabilities = JSON.parse(storedNode.capabilitiesJson);
    assert.ok(typeof capabilities.freeBytes === 'number' && capabilities.freeBytes >= minLeaseBytes);
    assert.deepEqual(capabilities.allowedRoots, [workspace]);
    assert.ok(capabilities.providers.every(provider => !provider.available));
    assert.deepEqual([storedLocation.status, storedLocation.path], ['verified', workspace]);
    assert.equal((await request('/api/v1/sync/status')).bound, false);
    assert.equal(decoyRequests, 0);
    child.kill('SIGTERM');
    assert.deepEqual(await finished, [0, null]);
    const { DatabaseSync } = await import('node:sqlite');
    const disk = new DatabaseSync(main, { readOnly: true });
    try {
      assert.equal(disk.prepare('SELECT status FROM NodeJob WHERE id = ?').get(jobId).status, 'done');
    } finally {
      disk.close();
    }
    console.log(`SQLite main=${main}; registered config=${config}; NodeAgent=${storedNode.version}; workspace=${workspace}`);
    console.log('Real NodeAgent reported one completed Git probe and verified location. Sync remained unbound and decoy received 0 requests.');
  } finally {
    await boundary?.close();
    await decoy.close();
  }
}

if (process.argv[1] === entry) {
  test('isolated Dovun and real NodeAgent register and verify a synthetic Git workspace', { timeout: 45_000 }, async () => {
    assert.equal(process.platform, 'darwin', 'Run this test on a macOS host with Seatbelt');
    assert.ok(lstatSync(git).isFile(), 'This test requires the native Git from macOS Command Line Tools');
    const base = process.env.DOVUN_HARNESS_FIXTURE_TMP ?? '/private/tmp';
    assert.ok(isAbsolute(base), 'DOVUN_HARNESS_FIXTURE_TMP must be an absolute path');
    const disk = statfsSync(base);
    assert.ok(disk.bavail * disk.bsize >= minLeaseBytes, 'Dovun lease requires at least 2 GiB free. Set DOVUN_HARNESS_FIXTURE_TMP to a short absolute directory on a volume with sufficient space.');
    const fixture = provisionHarnessFixture(base);
    let child;
    try {
      child = launchHarnessFixture(fixture, entry);
      assert.deepEqual(await once(child, 'exit'), [0, null]);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}
