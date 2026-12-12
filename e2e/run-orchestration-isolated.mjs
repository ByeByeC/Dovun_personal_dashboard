import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, realpathSync, rmSync, statfsSync, symlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareHarnessFixture, provisionHarnessFixture } from './run-harness-isolated.mjs';

const entry = fileURLToPath(import.meta.url);
const checkout = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const floor = 2 * 1024 ** 3;
const suites = ['orchestration.test.ts', 'orchestration-phase2.test.ts'];
const free = path => {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
};

async function verifyProcessCleanup(root) {
  const pattern = root.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&');
  const find = () => {
    try {
      return execFileSync('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
    } catch (error) {
      if (error.status === 1) return [];
      throw error;
    }
  };
  const leftover = find();
  for (const pid of leftover) {
    try { process.kill(pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  const deadline = Date.now() + 1_000;
  while (find().length && Date.now() < deadline) await delay(30);
  assert.deepEqual(find(), []);
  console.log(`Fixture tagged processes after cleanup=0; emergency terminations=${leftover.length}`);
  if (leftover.length) process.exitCode = 1;
}

async function runVitest(suite, name) {
  assert.ok(suites.includes(suite));
  const { root, checkLocal, db } = await prepareHarnessFixture();
  try {
    checkLocal();
    const main = (await db.$queryRaw`PRAGMA database_list`).find(row => row.name === 'main').file;
    assert.equal(main, join(root, 'fixture.db'));
    console.log(`Orchestration runner SQLite main=${main}; fixture free bytes=${free(root)}; activeSyncBinding=null`);
    const bin = join(root, 'bin');
    mkdirSync(bin, { mode: 0o700 });
    symlinkSync('/Library/Developer/CommandLineTools/usr/bin/git', join(bin, 'git'));
    symlinkSync(process.execPath, join(bin, 'node'));
    Object.assign(process.env, {
      DOVUN_ORCH_FIXTURE_ROOT: root,
      PATH: bin, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
      GIT_EXEC_PATH: '/Library/Developer/CommandLineTools/usr/libexec/git-core',
      GIT_TEMPLATE_DIR: join(root, 'config'),
    });
    const { startVitest } = await import('vitest/node');
    const context = await startVitest('test', [`src/${suite}`], {
      root: join(checkout, 'server'), config: join(checkout, 'server/test/vitest.orchestration.config.ts'),
      watch: false, ...(name ? { testNamePattern: name } : {}),
    });
    await context.close();
    checkLocal();
  } finally {
    await db.$disconnect();
    if (process.connected) process.disconnect();
  }
}

async function main() {
  if (process.argv[2] === '--child') {
    await runVitest(process.argv[3], process.argv[4]);
    return;
  }
  assert.equal(process.platform, 'darwin', 'This orchestration process fixture requires macOS Seatbelt');
  assert.ok(process.argv.length === 2 || process.argv[2] === '--cleanup' && process.argv.length === 3,
    'Usage: node e2e/run-orchestration-isolated.mjs [--cleanup]');
  const base = process.env.DOVUN_HARNESS_FIXTURE_TMP ?? '/private/tmp';
  assert.ok(isAbsolute(base));
  console.log(`Physical /private/tmp free bytes=${free('/private/tmp')}; fixture volume free bytes=${free(base)}`);
  assert.ok(free(base) >= floor, 'The unchanged lease gate requires 2 GiB on the actual fixture volume');
  const single = process.argv[2] === '--cleanup';
  for (const suite of single ? [suites[1]] : suites) {
    const fixture = provisionHarnessFixture(base);
    try {
      const child = spawn(process.execPath, [
        '--import', import.meta.resolve('tsx'), entry, '--child', suite,
        ...(single ? ['lists worktrees per machine'] : []),
      ], { cwd: fixture.root, env: fixture.env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      const stop = () => child.kill('SIGTERM');
      process.once('SIGINT', stop).once('SIGTERM', stop);
      try {
        const [code, signal] = await once(child, 'exit');
        if (code !== 0) {
          process.exitCode = 1;
          console.error(`${suite} exited with ${code ?? signal}`);
        }
      } finally {
        process.off('SIGINT', stop).off('SIGTERM', stop);
      }
    } finally {
      await verifyProcessCleanup(fixture.root);
      console.log(`Fixture allocated KiB=${execFileSync('/usr/bin/du', ['-sk', fixture.root], { encoding: 'utf8' }).trim().split(/\s+/)[0]}`);
      rmSync(fixture.root, { recursive: true, force: true });
      assert.ok(!lstatSync(fixture.root, { throwIfNoEntry: false }));
      console.log(`Removed owned orchestration fixture ${fixture.root}`);
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
