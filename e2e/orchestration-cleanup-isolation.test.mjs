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
const checkout = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const nativeGit = '/Library/Developer/CommandLineTools/usr/bin/git';
const leaseFloor = 2 * 1024 ** 3;

const freeBytes = path => {
  const disk = statfsSync(path);
  return disk.bavail * disk.bsize;
};
const absent = path => !lstatSync(path, { throwIfNoEntry: false });

function nodePolicy() {
  const depEntry = join(checkout, 'node_modules');
  const deps = realpathSync(depEntry);
  return {
    readFiles: [
      'e2e/harness-node-process-preload.mjs', 'e2e/harness-process-boundary.mjs', 'e2e/harness-process-transport.mjs',
      'package.json', 'server/package.json', 'server/tsconfig.json',
    ].map(path => join(checkout, path)),
    readDirs: [join(checkout, 'server/src'), deps],
    readLinks: deps === depEntry ? [] : [depEntry],
    executables: [realpathSync(join(deps, '@esbuild', `darwin-${process.arch}`, 'bin/esbuild')), nativeGit],
  };
}

export default async function run({ origin, ownerHeaders, root, db, workspace, openNodeBoundary, listenLoopback }) {
  const { driveLocationProbes, requireProbeVolumeCapacity } = await import('../server/src/orchestration-location.test-helper.ts');
  const { setOrchestratorModel } = await import('../server/src/application/orchestration/planner.ts');
  await requireProbeVolumeCapacity(root);
  const [{ file: main }] = await db.$queryRaw`PRAGMA database_list`;
  assert.equal(main, join(root, 'fixture.db'));
  const request = async (path, data, status = 200) => {
    const response = await fetch(origin + path, {
      ...(data && { method: 'POST', body: JSON.stringify(data) }),
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, status, path);
    const body = await response.json();
    return status === 200 ? body.data : body.code;
  };
  const checkLocal = async () => {
    assert.ok(absent(join(root, 'data/sync-device.json')));
    assert.equal((await request('/api/v1/sync/status')).bound, false);
  };
  await checkLocal();
  assert.equal(await db.nodeJob.count(), 0);

  const runtime = join(root, 'node');
  const config = join(runtime, 'config.json');
  const bin = join(root, 'bin');
  mkdirSync(bin, { mode: 0o700 });
  symlinkSync(nativeGit, join(bin, 'git'));
  const repo = join(workspace, 'repo');
  const upstream = join(workspace, 'origin.git');
  const git = (cwd, ...args) => execFileSync(nativeGit, [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args,
  ], {
    cwd, env: { ...processFixtureEnv(root, origin), GIT_ALLOW_PROTOCOL: 'file' }, encoding: 'utf8', timeout: 5_000,
  }).trim();
  mkdirSync(repo);
  git(workspace, 'init', '-q', '--bare', '-b', 'main', upstream);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'Synthetic root');
  git(repo, 'remote', 'add', 'origin', upstream);
  git(repo, 'push', '-q', 'origin', 'main');
  const baseCommit = git(repo, 'rev-parse', 'HEAD');

  const { node, token, serverUrl } = await request('/api/nodes', { name: 'Isolated cleanup node' });
  assert.equal(serverUrl, origin);
  writeFileSync(config, JSON.stringify({ server: origin, token, roots: [workspace], maxConcurrent: 1 }), { mode: 0o600 });
  const project = await request('/api/projects', { name: 'Isolated cleanup project' });
  const probe = await request(`/api/projects/${project.id}/locations`, { nodeId: node.id, path: repo });

  const policy = nodePolicy();
  const nodeArgs = [
    '--import', import.meta.resolve('tsx'), '--import', join(checkout, 'e2e/harness-node-process-preload.mjs'),
    join(checkout, 'server/src/node-agent/index.ts'), '--data', runtime,
  ];
  const nodeRow = () => db.agentNode.findUniqueOrThrow({ where: { id: node.id } });
  let fakeConnections = 0;
  const decoy = await listenLoopback((_req, res) => res.writeHead(500).end());
  decoy.server.on('connection', () => { fakeConnections++; });
  let unexpectedModelCalls = 0;
  const restoreModel = setOrchestratorModel({ complete() {
    unexpectedModelCalls++;
    throw new Error('Cleanup fixture cannot run a planner model');
  } });
  async function completeJob(jobId, ready, timeout = 15_000) {
    const job = () => db.nodeJob.findUniqueOrThrow({ where: { id: jobId } });
    assert.equal((await job()).nodeId, node.id);
    const boundary = await openNodeBoundary(jobId, policy);
    try {
      const child = boundary.spawnNode(nodeArgs);
      const exited = once(child, 'exit');
      const deadline = Date.now() + timeout;
      while (true) {
        assert.equal(child.exitCode, null);
        assert.equal(child.signalCode, null);
        const row = await job();
        assert.notEqual(row.status, 'failed', row.error ?? row.kind);
        const capabilities = JSON.parse((await nodeRow()).capabilitiesJson);
        if (capabilities.freeBytes !== undefined) {
          assert.ok(typeof capabilities.freeBytes === 'number' && capabilities.freeBytes >= leaseFloor,
            `NodeAgent fixture capacity below lease floor: ${capabilities.freeBytes}`);
          assert.ok(capabilities.providers.every(provider => !provider.available), 'Cleanup fixture must not find a provider');
        }
        if (row.status === 'done' && await ready()) break;
        assert.ok(Date.now() < deadline, `${row.kind} fixture job did not settle: ${row.status}`);
        await delay(75);
      }
      child.kill('SIGTERM');
      assert.deepEqual(await exited, [0, null]);
      assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' });
    } finally {
      await boundary.close();
    }
  }

  try {
    await driveLocationProbes(db, [probe], ready => completeJob(probe.jobId, ready));
    const location = await db.projectLocation.findUniqueOrThrow({ where: { id: probe.location.id } });
    assert.equal(JSON.parse(location.fingerprintJson).rootCommit, baseCommit);
    const integration = join(runtime, 'worktrees/cleanup/integration');
    const dirty = join(runtime, 'worktrees/cleanup/subtask');
    mkdirSync(join(runtime, 'worktrees/cleanup'), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'orch/fixture-r1', integration, baseCommit);
    git(integration, 'commit', '-q', '--allow-empty', '-m', 'Synthetic integration');
    git(integration, 'push', '-q', '--set-upstream', 'origin', 'orch/fixture-r1');
    const integrationHead = git(integration, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'add', '-q', '-b', 'orch/fixture-subtask', dirty, baseCommit);
    const at = new Date().toISOString();
    const task = await db.task.create({ data: { title: 'Synthetic cleanup', createdAt: at, updatedAt: at } });
    const subtask = await db.task.create({ data: { title: 'Synthetic subtask', parentId: task.id, createdAt: at, updatedAt: at } });
    const round = await db.orchestration.create({ data: {
      taskId: task.id, round: 1, status: 'accepted', projectId: project.id, locationId: location.id,
      nodeId: node.id, repoPath: repo, integrationBranch: 'orch/fixture-r1', integrationPath: integration,
      baseCommit, integrationHead, createdAt: at, updatedAt: at, acceptedAt: at, pushedAt: at,
      steps: { create: {
        kind: 'develop', subtaskId: subtask.id, position: 0, status: 'succeeded', branch: 'orch/fixture-subtask',
        workPath: dirty, nodeId: node.id, locationId: location.id, repoPath: repo, resultCommit: baseCommit,
        createdAt: at, updatedAt: at,
      } },
    } });
    const preview = (paths, deleteBranches = false, status = 200) =>
      request('/api/worktree-cleanups', { nodeId: node.id, paths, deleteBranches }, status);
    const confirm = (id, status = 200) => request(`/api/worktree-cleanups/${id}/confirm`, {}, status);
    const overview = async () => (await request('/api/worktrees')).find(item => item.node.id === node.id);
    const refresh = async () => {
      const before = (await nodeRow()).inventoryAt;
      const { jobId } = await request(`/api/nodes/${node.id}/inventory`, {});
      await completeJob(jobId, async () => (await nodeRow()).inventoryAt !== before, 20_000);
    };
    assert.equal(await preview([integration], false, 409), 'INVENTORY_REQUIRED');
    await refresh();
    const entry = (await overview()).worktrees.find(item => item.path === integration);
    assert.equal(entry.action, 'remove');
    assert.equal(entry.usage.orchestrationId, round.id);
    assert.equal(entry.usage.pushed, true);
    writeFileSync(join(dirty, 'notes.txt'), 'keep me');
    await refresh();

    await db.orchestration.update({ where: { id: round.id }, data: { status: 'paused' } });
    const blocked = await preview([integration]);
    assert.equal(blocked.items[0].action, 'blocked');
    assert.equal(await confirm(blocked.id, 409), 'NOTHING_TO_REMOVE');
    await db.orchestration.update({ where: { id: round.id }, data: { status: 'accepted' } });

    const card = await preview([integration, dirty, join(workspace, 'missing')], true);
    assert.equal(card.status, 'pending');
    assert.deepEqual(card.items.map(item => item.action), ['remove', 'blocked', 'blocked']);
    assert.match(card.items[1].reason, /未提交或未跟踪/);
    assert.equal(await db.nodeJob.count({ where: { kind: 'cleanup' } }), 0);
    assert.ok((await overview()).pendingCards.some(item => item.id === card.id));
    const expired = await preview([integration]);
    await db.worktreeCleanup.update({ where: { id: expired.id }, data: { expiresAt: '2000-01-01T00:00:00.000Z' } });
    assert.equal(await confirm(expired.id, 409), 'CLEANUP_EXPIRED');

    assert.equal((await confirm(card.id)).status, 'confirmed');
    assert.equal(await confirm(card.id, 409), 'CLEANUP_NOT_PENDING');
    const { jobId } = await db.worktreeCleanup.findUniqueOrThrow({ where: { id: card.id } });
    const cleanupJob = await db.nodeJob.findUniqueOrThrow({ where: { id: jobId } });
    assert.deepEqual(JSON.parse(cleanupJob.payloadJson).worktrees, [integration]);
    await completeJob(jobId, async () => (await db.worktreeCleanup.findUniqueOrThrow({ where: { id: card.id } })).status === 'done', 20_000);
    const done = await request(`/api/worktree-cleanups/${card.id}`);
    assert.equal(done.status, 'done');
    assert.deepEqual(done.result.removed.map(item => [item.path, item.branchDeleted]), [[integration, true]]);
    assert.ok(absent(integration));
    assert.equal(readFileSync(join(dirty, 'notes.txt'), 'utf8'), 'keep me');
    assert.equal(git(upstream, 'rev-parse', 'refs/heads/orch/fixture-r1'), integrationHead);
    assert.ok(!(await overview()).worktrees.some(item => item.path === integration));
    assert.equal(await db.nodeJob.count(), 4);
    assert.equal(realpathSync(config), config);
    assert.equal(fakeConnections, 0);
    assert.equal(unexpectedModelCalls, 0);
    await checkLocal();
    const { DatabaseSync } = await import('node:sqlite');
    const disk = new DatabaseSync(main, { readOnly: true });
    try {
      assert.equal(disk.prepare('SELECT status FROM WorktreeCleanup WHERE id = ?').get(card.id).status, 'done');
    } finally {
      disk.close();
    }
    console.log(`Cleanup card done, Git probe verified, 2 inventory jobs done, dirty worktree and local upstream preserved; SQLite main=${main}; Node config=${config}; fixture free bytes=${freeBytes(root)}; fake connections=0; model calls=0`);
  } finally {
    setOrchestratorModel(restoreModel);
    await decoy.close();
  }
}

if (process.argv[1] === entry) {
  test('worktree cleanup runs through the isolated Dovun fixture and real NodeAgent', { timeout: 95_000 }, async t => {
    assert.equal(process.platform, 'darwin', 'The cleanup fixture requires macOS Seatbelt');
    const base = process.env.DOVUN_HARNESS_FIXTURE_TMP ?? '/private/tmp';
    assert.ok(isAbsolute(base), 'DOVUN_HARNESS_FIXTURE_TMP must be an absolute path');
    t.diagnostic(`Physical /private/tmp free bytes=${freeBytes('/private/tmp')}; fixture volume free bytes=${freeBytes(base)}`);
    assert.ok(freeBytes(base) >= leaseFloor, 'Use a short fixture volume with at least 2 GiB free for the original lease gate');
    const fixture = provisionHarnessFixture(base);
    let child;
    try {
      child = launchHarnessFixture(fixture, entry);
      assert.deepEqual(await once(child, 'exit'), [0, null]);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
      t.diagnostic(`Fixture payload KiB before deletion=${execFileSync('/usr/bin/du', ['-sk', fixture.root], { encoding: 'utf8' }).trim().split(/\s+/)[0]}`);
      rmSync(fixture.root, { recursive: true, force: true });
      assert.ok(absent(fixture.root));
      t.diagnostic('Removed the owned cleanup fixture directory');
    }
  });
}
