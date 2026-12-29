import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const migrate = fileURLToPath(new URL('../../src/db-migrate.ts', import.meta.url));
const worker = fileURLToPath(new URL('./desktop-upgrade-worker.ts', import.meta.url));
const loader = import.meta.resolve('tsx');

// One disposable home per desktop. No inherited .env, live database, Hub or executor.
export async function withDesktopSample(profile, check) {
  if (!['empty', 'documents', 'hub', 'executor'].includes(profile)) throw Error('未知升级样本');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dovun-upgrade-')));
  try {
    const data = join(root, 'Application Support', 'dovun');
    mkdirSync(data, { recursive: true });
    const file = join(data, 'dovun.db');
    const env = Object.freeze({
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
      TMPDIR: root, TEMP: root, TMP: root, CHECKPOINT_DISABLE: '1',
      DOVUN_DATA_DIR: data, DATABASE_URL: 'file:' + file.replaceAll('\\', '/'),
      DOVUN_SERVER_MODE: '0', DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '',
      KNOWLEDGE_STORAGE_ROOT: join(data, 'knowledge-blobs'),
    });
    function run(entry, ...args) {
      return execFileSync(process.execPath, ['--import', loader, entry, ...args], {
        cwd: root, env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    const upgrade = () => { run(migrate); };
    upgrade();
    // Model the remote side on disk, never start a server, scheduler or node process.
    if (profile === 'hub' || profile === 'executor') copyFileSync(file, join(root, 'peer.db'));
    run(worker, 'seed', profile);
    const inspect = () => JSON.parse(run(worker, 'inspect', profile));
    return await check({ data, env, inspect, upgrade });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
