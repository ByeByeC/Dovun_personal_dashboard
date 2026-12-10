import { existsSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Where does the project's own database connection put a database URL, and what does the memory-access
// store derive for it? Run as a child process, with whatever working directory and DATABASE_URL the
// caller wants to try:
//
//   node --import tsx server/test/prisma-database-file.mjs where
//   node --import tsx server/test/prisma-database-file.mjs seed <marker>
//   node --import tsx server/test/prisma-database-file.mjs write <run id>
//   node --import tsx server/test/prisma-database-file.mjs read
//   node --import tsx server/test/prisma-database-file.mjs remove
//
// One line is printed, `PRAGMA-DATABASE-FILE ` followed by JSON, then the process exits. Where the
// database file is comes from one read-only query to the project's connection (PRAGMA database_list);
// no path is worked out by hand here. `seed`, `write` and `remove` change the database and the state
// beside it, so they are for a throwaway database only. They act inside the repository and nowhere else:
// when the store names a state folder outside it, that is reported (`refused`) and nothing is written or
// removed, so that a wrong answer costs nothing beyond the case failing.

const [command = 'where', argument = ''] = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? '';
const path = url.startsWith('file:') ? url.slice('file:'.length).split('?')[0] : '';
// An address that names no file is not opened. (The project's connection does not treat `file::memory:`
// as a database in memory: it opens, and so creates, a file called ":memory:" beside the schema.)
const onDisk = Boolean(path) && path !== ':memory:';

// The project's connection, exactly as the application builds it.
const { personalStore } = await import('../src/infrastructure/prisma.ts');
const store = await import('../src/memory-access/store.ts');
const out = { cwd: process.cwd(), url, main: null, stateDir: store.memoryAccessDir() };
// This file lies in `<repository>/server/test/`. Counted by hand once too many when this guard was first
// written, which let the very writes it exists to stop go through: so the answer is checked against
// something that does not depend on the counting.
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
if (!existsSync(resolve(repository, 'server', 'prisma', 'schema.prisma'))) throw new Error(`仓库根目录算错了：${repository}`);
const outside = Boolean(out.stateDir) && !out.stateDir.startsWith(`${repository}/`);

if (onDisk) {
  const databases = await personalStore.$queryRawUnsafe('PRAGMA database_list');
  out.main = databases.find((row) => row.name === 'main')?.file ?? null;
  if (command === 'seed' && !outside) {
    // A table of its own makes this a real database, and the marker tells two of them apart.
    await personalStore.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS sml_throwaway (id TEXT NOT NULL)');
    await personalStore.$executeRaw`INSERT INTO sml_throwaway (id) VALUES (${argument})`;
    out.markers = (await personalStore.$queryRaw`SELECT id FROM sml_throwaway ORDER BY rowid`).map((row) => row.id);
  }
}
if (!outside && (command === 'write' || command === 'read')) {
  const { setMemoryAccessFlags } = await import('../src/memory-access/flags.ts');
  const { readMemoryTraceRows, writeMemoryTrace } = await import('../src/memory-access/trace.ts');
  setMemoryAccessFlags({ diagnostics: true });
  if (command === 'write') {
    out.written = await writeMemoryTrace({
      runId: argument, turnId: 'turn_1', round: 0, attemptId: 'attempt_1', identityId: 'work', items: [], trimmed: [],
      now: new Date('2099-06-01T00:00:00.000Z'),
    });
  }
  out.rows = (await readMemoryTraceRows()).map((row) => row.runId);
}
if (command === 'remove' && !outside) store.removeStore();
if (outside) out.refused = 'store 把状态目录算到了仓库之外，没有写也没有删';
await personalStore.$disconnect();
writeSync(1, `PRAGMA-DATABASE-FILE ${JSON.stringify(out)}\n`);
process.exit(0);
