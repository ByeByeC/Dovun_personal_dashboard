import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// The repository's full server suite shares one migrated SQLite file. Business suites create
// work requests, activities, plans, reviews and conversations that later files assume absent,
// so a single shared run is order-dependent. Reset business rows before each test file while
// keeping the migration journal; each file then starts from the same clean schema state it
// would get from a fresh database. This is test infrastructure only: no product contract or
// assertion is changed.
const url = process.env.DATABASE_URL;
if (process.env.VITEST && typeof url === 'string' && url.startsWith('file:')) {
  const file = url.slice('file:'.length).split('?')[0];
  if (file && existsSync(file)) {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA foreign_keys = OFF');
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_prisma_migrations'").all() as Array<{ name: string }>;
      db.exec('BEGIN');
      try {
        for (const { name } of rows) db.exec(`DELETE FROM "${name.replaceAll('"', '""')}"`);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }
    } finally {
      db.close();
    }
  }
}
