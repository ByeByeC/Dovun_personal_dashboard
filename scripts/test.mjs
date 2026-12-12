import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { prismaClientIsCurrent } from './prisma-current.mjs';

const root = process.cwd();
// Each run owns a fresh temporary database, including destructive contract tests.
// POSIX keeps the explicit /tmp location; Windows has no /tmp, so use the user temp directory.
const directory = await mkdtemp(process.platform === 'win32' ? resolve(tmpdir(), 'dovun-unit-') : '/tmp/dovun-unit-');
const databasePath = resolve(directory, 'test.db');
const databaseUrl = `file:${databasePath.replaceAll('\\', '/')}`;
// Every local unit test owns a disposable runtime directory. Explicitly clear sync
// values so an inherited developer binding cannot turn a test server into a relay.
const runtimeDir = resolve(directory, 'runtime');
const testEnv = { ...process.env, DATABASE_URL: databaseUrl, DOVUN_DATA_DIR: runtimeDir, DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '', DOVUN_SERVER_MODE: '0' };

await mkdir(dirname(databasePath), { recursive: true });
await rm(databasePath, { force: true });

const command = process.platform === 'win32' ? 'cmd.exe' : 'npm';
const runScript = (script, ...flags) => {
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', `npm run ${[script, ...flags].join(' ')}`] : ['run', script, ...flags];
  execFileSync(command, args, { cwd: root, env: testEnv, stdio: 'inherit' });
};

if (!await prismaClientIsCurrent(root)) runScript('prisma:generate');
runScript('db:migrate');
runScript('test', '-w', 'server');
runScript('test', '-w', 'client');
await rm(directory, { recursive: true, force: true });
