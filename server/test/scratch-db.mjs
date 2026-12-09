import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// A private database for one test file.
//
// Several memory-access suites rebuild personal timelines or seed synthetic memories, which they must not do
// in the database the whole suite shares. Call useScratchDatabase() first thing in beforeAll: it points the
// environment at a new, migrated database, so every module loaded afterwards gets that database.
// A module loaded before the call, by a static import, keeps the suite's database: import server modules
// dynamically, after the call. close() fails the file if that happened and the shared database was written to.

const SYNTHETIC_MEMORY_IDS = ['syn-wm-%', 'adj-%', 'sh-%', 'entry-%', 'bench-%'];

function sharedDatabaseFile(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return null;
  const file = url.slice('file:'.length).split('?')[0];
  return file || null;
}

/** Throws when rows that only the memory-access suites create are in the shared suite database. */
export function assertSuiteDatabaseUntouched(previousUrl) {
  const file = sharedDatabaseFile(previousUrl);
  if (!file) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const memory = db.prepare(`SELECT COUNT(*) AS n FROM Memory WHERE ${SYNTHETIC_MEMORY_IDS.map(() => 'id LIKE ?').join(' OR ')}`).get(...SYNTHETIC_MEMORY_IDS).n;
    const access = db.prepare("SELECT COUNT(*) AS n FROM PersonalFactAccess WHERE timelineId = 'entry-timeline'").get().n;
    if (memory || access) {
      throw new Error(`这个测试文件往整套共用的数据库里写了 ${memory} 条合成记忆和 ${access} 条授权行。原因是某个业务模块在 useScratchDatabase() 之前就被静态引入了。`);
    }
  } finally {
    db.close();
  }
}

export async function useScratchDatabase(prefix) {
  const previous = { DATABASE_URL: process.env.DATABASE_URL, DOVUN_DATA_DIR: process.env.DOVUN_DATA_DIR };
  const directory = mkdtempSync(join(tmpdir(), prefix));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db')}`;
  process.env.DOVUN_DATA_DIR = join(directory, 'data');
  const { migrateDatabase } = await import('../src/db-migrate.js');
  await migrateDatabase(process.env.DATABASE_URL);
  return {
    url: process.env.DATABASE_URL,
    directory,
    /** Call last in afterAll, after disconnecting the client. */
    async close() {
      assertSuiteDatabaseUntouched(previous.DATABASE_URL);
      for (const key of ['DATABASE_URL', 'DOVUN_DATA_DIR']) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
