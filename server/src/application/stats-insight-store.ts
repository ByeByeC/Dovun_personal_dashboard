/**
 * Persistence for stats insights: one JSON file in the deployment's data directory.
 * Insights are derived commentary we can regenerate, so the file deliberately stays
 * out of the database: no migration, no task-sync schema bump, not in snapshots.
 *
 * The file is the source of truth and a parsed copy stays in memory. The copy is
 * reloaded whenever the file's modification time changes, so a file written by
 * hand or restored from elsewhere is honoured without a restart.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { desktopDataDir } from './desktop-paths.js';
import type { StatsInsightPayload } from './stats-insight.js';

export type StoredInsight = { payload: StatsInsightPayload; generatedAt: string };

export type InsightStore = {
  /** The saved conclusion for a range, or null when none is saved or it has passed retention. */
  load(key: string): Promise<StoredInsight | null>;
  /** Saves a conclusion and drops the ones past retention. Never throws: a failed write is logged. */
  save(key: string, entry: StoredInsight): Promise<void>;
};

export const INSIGHT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

type FileShape = { version?: unknown; insights?: unknown };

export function insightStorePath(dataDir = desktopDataDir()) {
  return join(dataDir, 'stats-insights.json');
}

function readEntries(raw: FileShape): Map<string, StoredInsight> {
  const entries = new Map<string, StoredInsight>();
  if (raw.version !== 1 || !raw.insights || typeof raw.insights !== 'object') return entries;
  for (const [key, value] of Object.entries(raw.insights as Record<string, unknown>)) {
    const payload = (value as { payload?: { headline?: unknown } } | null)?.payload;
    const generatedAt = (value as { generatedAt?: unknown } | null)?.generatedAt;
    if (payload && typeof payload.headline === 'string' && typeof generatedAt === 'string') {
      entries.set(key, { payload: payload as StatsInsightPayload, generatedAt });
    }
  }
  return entries;
}

export function createInsightStore(options: { file?: string; now?: () => Date; log?: (message: string) => void } = {}): InsightStore {
  const file = options.file ?? insightStorePath();
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((message: string) => console.error(message));
  let entries = new Map<string, StoredInsight>();
  // NaN until a file has been read, so a missing file never clears the in-memory copy.
  let loadedMtime = Number.NaN;
  let writes: Promise<unknown> = Promise.resolve();

  const expired = (generatedAt: string) => now().getTime() - Date.parse(generatedAt) >= INSIGHT_RETENTION_MS;

  async function reload() {
    let mtime: number;
    try { mtime = (await stat(file)).mtimeMs; }
    catch {
      if (!Number.isNaN(loadedMtime)) entries = new Map();
      loadedMtime = Number.NaN;
      return;
    }
    if (mtime === loadedMtime) return;
    let raw: FileShape = {};
    try { raw = JSON.parse(await readFile(file, 'utf8')); }
    catch { log(`[stats-insight] saved insights are unreadable, starting empty: ${file}`); }
    entries = readEntries(raw);
    loadedMtime = mtime;
  }

  /** Write-then-rename keeps readers from seeing a half-written file. */
  async function persist(snapshot: Map<string, StoredInsight>) {
    await mkdir(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify({ version: 1, insights: Object.fromEntries(snapshot) }), { mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(temp, file); return; }
      catch (error) {
        // Windows can refuse to replace a file that another process has open for a moment.
        if (attempt >= 4) { await unlink(temp).catch(() => undefined); throw error; }
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
  }

  return {
    async load(key) {
      await reload();
      const entry = entries.get(key);
      return entry && !expired(entry.generatedAt) ? entry : null;
    },
    save(key, entry) {
      const write = writes.then(async () => {
        await reload();
        const next = new Map(entries);
        next.set(key, entry);
        for (const [savedKey, saved] of next) if (expired(saved.generatedAt)) next.delete(savedKey);
        // The in-memory copy leads, so this process keeps serving the conclusion even if the write fails.
        entries = next;
        try {
          await persist(next);
          loadedMtime = (await stat(file)).mtimeMs;
        } catch (error) {
          log(`[stats-insight] could not save insights to ${file}: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
      writes = write.catch(() => undefined);
      return write;
    },
  };
}

let shared: InsightStore | undefined;
export function sharedInsightStore() {
  return shared ??= createInsightStore();
}
