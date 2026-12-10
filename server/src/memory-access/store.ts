import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Local files for memory-access evidence and shadow-policy state. They follow the database file.
//
// Every database file owns one folder, named after the file, inside `memory-access/` next to it, so two
// databases in one directory never see each other's state. Files lying directly in `memory-access/` were
// written before the folders existed: there is no telling which database they belonged to, so nothing
// reads, moves or removes them from here.
//
// They are deliberately not Prisma tables. This codebase derives the sync wire version and the backup
// schema version from the newest migration folder, so any new table makes every synced side upgrade in
// lockstep. A default-off diagnostics and shadow feature must not cost that. An isolated database
// always gets isolated files, nothing here is synced, and deleting the folder removes all evidence.

// The server package this module lives in, from `src/memory-access/` here and from a built `dist/memory-access/` alike.
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/**
 * Prisma resolves a relative SQLite path against the folder of the schema file its client was generated from,
 * `prisma/` inside the server package, whatever folder the process was started from (scripts/backup.mjs resolves
 * the same way). The store must agree: one folder too high and the state lands next to another path than the
 * database, and the same database written as a relative and as an absolute address gets two states.
 * store.location.test.ts holds this against the file the project's own connection reports, not against this sum.
 */
const schemaRoot = join(serverRoot, 'prisma');
const STORE_DIR = 'memory-access';
/** A file name that can be a folder name as it is. Hashed names start with "~", which no name matching this can produce. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The SQLite file behind `DATABASE_URL`, resolved the way Prisma resolves it. `null` when the datasource
 * is not a file on disk (in memory or a server): nothing is recorded then.
 */
function databaseFile(): string | null {
  const url = process.env.DATABASE_URL?.trim();
  if (!url?.startsWith('file:')) return null;
  const file = url.slice('file:'.length).split('?')[0];
  // An address that names no file. Nothing is recorded for it, in no folder. (The project's connection does
  // not keep `file::memory:` in memory either: it opens, and so creates, a file called ":memory:" beside the
  // schema. No code here uses that address; the store still records nothing for it.)
  if (!file || file === ':memory:') return null;
  return resolve(schemaRoot, file);
}

/** `null` when the datasource is not a file on disk: nothing is recorded then. */
export function memoryAccessDir(): string | null {
  const file = databaseFile();
  if (!file) return null;
  const name = basename(file);
  return join(dirname(file), STORE_DIR, SAFE_NAME.test(name) ? name : `~${createHash('sha256').update(file).digest('hex').slice(0, 16)}`);
}

function fileFor(name: string): string | null {
  const dir = memoryAccessDir();
  return dir ? join(dir, name) : null;
}

function withDir(file: string, run: () => void) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    run();
    return true;
  } catch {
    return false; // evidence is best effort: a full or read-only disk never surfaces in a run
  }
}

export type JournalRow = { expiresAt: string };

export type Journal<T extends JournalRow> = {
  readonly file: string;
  /** How many times this process has read the file in full. For tests and diagnosis. */
  readonly metrics: { reads: number };
  /** Appends one row. */
  append(row: T): boolean;
  /** Every intact row, oldest first. A torn last line after a crash is skipped. */
  read(): T[];
  /**
   * Whether a purge has a reason to look inside again: the file changed since the last pass, or the
   * earliest expiry it holds has passed. One stat call at most; it never reads the file, writes, or
   * creates anything.
   */
  due(now: Date): boolean;
  /** Rewrites the file with the rows `keep` accepts, oldest dropped first until it fits `maxBytes`. */
  compact(keep: (row: T) => boolean, maxBytes: number): { removed: number; overflow: number; bytes: number };
  clear(): void;
};

function parse<T>(text: string): T[] {
  const rows: T[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as T;
      if (row && typeof row === 'object') rows.push(row);
    } catch { /* torn tail */ }
  }
  return rows;
}

/** The earliest expiry among `rows`. A row whose expiry cannot be read makes the result NaN, which reads as due every time. */
const earliestExpiry = (rows: JournalRow[]): number | null => (rows.length ? rows.reduce((earliest, row) => Math.min(earliest, Date.parse(row.expiresAt)), Infinity) : null);

/**
 * Append-only JSON lines. Writes are small single appends, so the file stays consistent across a crash.
 * The purge skips a file that has not changed and holds nothing expired yet, so that a feature which is
 * off costs one stat call per interval instead of reading its files again and again.
 */
function createJournal<T extends JournalRow>(file: string): Journal<T> {
  let missing = false;
  let changed = true;
  /** Size and modification time of the file as it was when its rows were last read. Taken before the read, so it never describes a newer file than the rows. */
  let seen: { size: number; mtimeMs: number } | null = null;
  /** The earliest expiry among the rows last read; NaN when a row's expiry cannot be read, which always counts as due. */
  let earliest: number | null = null;
  const metrics = { reads: 0 };
  const load = (): T[] => {
    if (missing) return [];
    let text: string;
    let info: { size: number; mtimeMs: number };
    try {
      info = statSync(file);
      text = readFileSync(file, 'utf8');
    } catch { missing = true; return []; }
    metrics.reads += 1;
    seen = { size: info.size, mtimeMs: info.mtimeMs };
    const rows = parse<T>(text);
    earliest = earliestExpiry(rows);
    changed = false;
    return rows;
  };
  const forget = () => { missing = true; seen = null; earliest = null; };
  return {
    file,
    metrics,
    append(row) {
      missing = false;
      changed = true;
      return withDir(file, () => appendFileSync(file, `${JSON.stringify(row)}\n`));
    },
    read: load,
    due(now) {
      if (missing) return false;
      let info;
      try { info = statSync(file); } catch { missing = true; return false; }
      if (changed || !seen || info.size !== seen.size || info.mtimeMs !== seen.mtimeMs) return true;
      return earliest !== null && !(earliest > now.getTime());
    },
    compact(keep, maxBytes) {
      const rows = load();
      const kept = rows.filter(keep);
      let lines = kept.map((row) => `${JSON.stringify(row)}\n`);
      let bytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0);
      let dropped = rows.length - kept.length;
      let overflow = 0;
      while (lines.length > 1 && bytes > maxBytes) {
        bytes -= Buffer.byteLength(lines[0]!);
        lines = lines.slice(1);
        overflow += 1;
      }
      const removed = dropped + overflow;
      if (removed) {
        // An emptied journal is removed outright: no empty file is left behind.
        if (!lines.length) { try { rmSync(file, { force: true }); } catch { /* nothing to remove */ } forget(); }
        else if (withDir(file, () => {
          const temporary = `${file}.tmp`;
          writeFileSync(temporary, lines.join(''));
          renameSync(temporary, file);
        })) {
          // Rewritten: what it holds now is known, and it has not changed since.
          earliest = earliestExpiry(kept.slice(kept.length - lines.length));
          try { const info = statSync(file); seen = { size: info.size, mtimeMs: info.mtimeMs }; } catch { forget(); }
        } else {
          // The file could not be rewritten and still holds the old rows: the next pass looks again.
          changed = true;
        }
      }
      return { removed, overflow, bytes };
    },
    clear() {
      try { rmSync(file, { force: true }); } catch { /* nothing to remove */ }
      forget();
    },
  };
}

export type Document<T> = {
  readonly file: string;
  read(): T | null;
  /** Replaces the whole document. */
  write(value: T): boolean;
  /** Read-modify-write under a per-document lock, so concurrent corrections cannot overwrite each other. */
  update<R>(change: (current: T) => { value: T; result: R }): Promise<R>;
};

function createDocument<T>(file: string, fallback: T): Document<T> {
  const read = (): T => {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as T;
      return value && typeof value === 'object' ? value : fallback;
    } catch { return fallback; }
  };
  const write = (value: T) => withDir(file, () => {
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, JSON.stringify(value));
    renameSync(temporary, file);
  });
  let lock: Promise<unknown> = Promise.resolve();
  return {
    file,
    read,
    write,
    update(change) {
      const task = lock.then(async () => {
        const { value, result } = change(read());
        await write(value);
        return result;
      });
      lock = task.catch(() => undefined);
      return task;
    },
  };
}

// One instance per file for the life of the process: the journal's notion of what a purge has seen, and
// a document's lock, are only worth anything when every caller shares them.
const journals = new Map<string, Journal<JournalRow>>();
const documents = new Map<string, Document<unknown>>();

export function openJournal<T extends JournalRow>(name: string): Journal<T> | null {
  const file = fileFor(name);
  if (!file) return null;
  let open = journals.get(file);
  if (!open) {
    open = createJournal<JournalRow>(file);
    journals.set(file, open);
  }
  return open as Journal<T>;
}

/** One JSON document replaced atomically (temporary file and rename). */
export function openDocument<T>(name: string, fallback: T): Document<T> | null {
  const file = fileFor(name);
  if (!file) return null;
  let open = documents.get(file);
  if (!open) {
    open = createDocument(file, fallback);
    documents.set(file, open);
  }
  return open as Document<T>;
}

/** Removes this database's own folder. Other databases' folders, and files from before the folders existed, are not touched. */
export function removeStore(): void {
  const dir = memoryAccessDir();
  if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* nothing to remove */ } }
}
