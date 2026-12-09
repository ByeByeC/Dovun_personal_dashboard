import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Local files for memory-access evidence and shadow-policy state, kept next to the database.
//
// They are deliberately not Prisma tables. This codebase derives the sync wire version and the backup
// schema version from the newest migration folder, so any new table makes every synced side upgrade in
// lockstep. A default-off diagnostics and shadow feature must not cost that. An isolated database
// always gets isolated files, nothing here is synced, and deleting the folder removes all evidence.

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const STORE_DIR = 'memory-access';

/** `null` when the datasource is not a file (in-memory or a server): nothing is recorded then. */
export function memoryAccessDir(): string | null {
  const url = process.env.DATABASE_URL?.trim();
  if (!url?.startsWith('file:')) return null;
  const file = url.slice('file:'.length).split('?')[0];
  return file ? join(dirname(resolve(serverRoot, file)), STORE_DIR) : null;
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
  /** Appends one row. */
  append(row: T): boolean;
  /** Every intact row, oldest first. A torn last line after a crash is skipped. */
  read(): T[];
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

/** Append-only JSON lines. Writes are small single appends, so the file stays consistent across a crash. */
export function openJournal<T extends JournalRow>(name: string): Journal<T> | null {
  const file = fileFor(name);
  if (!file) return null;
  let missing = false;
  const read = (): T[] => {
    if (missing) return [];
    try { return parse<T>(readFileSync(file, 'utf8')); } catch { missing = true; return []; }
  };
  return {
    file,
    append(row) {
      missing = false;
      return withDir(file, () => appendFileSync(file, `${JSON.stringify(row)}\n`));
    },
    read,
    compact(keep, maxBytes) {
      const rows = read();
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
        if (!lines.length) { try { rmSync(file, { force: true }); } catch { /* nothing to remove */ } }
        else withDir(file, () => {
          const temporary = `${file}.tmp`;
          writeFileSync(temporary, lines.join(''));
          renameSync(temporary, file);
        });
      }
      return { removed, overflow, bytes };
    },
    clear() {
      try { rmSync(file, { force: true }); } catch { /* nothing to remove */ }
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

/** One JSON document replaced atomically (temporary file and rename). */
export function openDocument<T>(name: string, fallback: T): Document<T> | null {
  const file = fileFor(name);
  if (!file) return null;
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

export function removeStore(): void {
  const dir = memoryAccessDir();
  if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* nothing to remove */ } }
}
