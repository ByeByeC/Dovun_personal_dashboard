import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInsightStore, INSIGHT_RETENTION_MS, insightStorePath } from './stats-insight-store.js';

const payload = (headline: string) => ({ headline, notes: [] });
const iso = (ms: number) => new Date(ms).toISOString();
const savedKeys = async (file: string) => Object.keys(JSON.parse(await readFile(file, 'utf8')).insights).sort();

describe('stats insight store', () => {
  let dir: string;
  let file: string;
  let clock: number;
  const now = () => new Date(clock);
  /** Forces a modification time later than the previous read, whatever the filesystem resolution. */
  let later: number;
  const bump = () => utimes(file, later, later++);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'insight-store-'));
    file = insightStorePath(dir);
    clock = Date.parse('2099-03-08T06:32:00Z');
    later = clock / 1000 + 5;
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('keeps the file in the data directory', () => {
    expect(insightStorePath('/data')).toBe(join('/data', 'stats-insights.json'));
  });

  it('saves a conclusion and a fresh store reads it back', async () => {
    const entry = { payload: payload('保存过的结论'), generatedAt: iso(clock - 3_600_000) };
    await createInsightStore({ file, now }).save('2099-01-01|2099-01-01|UTC', entry);
    expect(await createInsightStore({ file, now }).load('2099-01-01|2099-01-01|UTC')).toEqual(entry);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, insights: { '2099-01-01|2099-01-01|UTC': entry } });
    expect(await createInsightStore({ file, now }).load('never-saved')).toBeNull();
  });

  it('reloads when the file appears or changes on disk', async () => {
    const store = createInsightStore({ file, now });
    expect(await store.load('k')).toBeNull();
    await writeFile(file, JSON.stringify({ version: 1, insights: { k: { payload: payload('第一版'), generatedAt: iso(clock) } } }));
    expect((await store.load('k'))?.payload.headline).toBe('第一版');
    await writeFile(file, JSON.stringify({ version: 1, insights: { k: { payload: payload('第二版'), generatedAt: iso(clock) } } }));
    await bump();
    expect((await store.load('k'))?.payload.headline).toBe('第二版');
  });

  it('treats a corrupt or unknown-version file as empty', async () => {
    const log = vi.fn();
    const store = createInsightStore({ file, now, log });
    await writeFile(file, '{ not json');
    expect(await store.load('k')).toBeNull();
    await writeFile(file, JSON.stringify({ version: 2, insights: { k: { payload: payload('未来版本'), generatedAt: iso(clock) } } }));
    await bump();
    expect(await store.load('k')).toBeNull();
    await writeFile(file, JSON.stringify({ version: 1, insights: { k: { generatedAt: iso(clock) } } }));
    await bump();
    expect(await store.load('k')).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('forgets the in-memory copy once a saved file disappears', async () => {
    const store = createInsightStore({ file, now });
    await store.save('k', { payload: payload('保存过的结论'), generatedAt: iso(clock) });
    expect(await store.load('k')).not.toBeNull();
    await rm(file);
    expect(await store.load('k')).toBeNull();
  });

  it('reads a conclusion past retention as absent and drops it on the next save', async () => {
    const store = createInsightStore({ file, now });
    await store.save('old', { payload: payload('很久以前'), generatedAt: iso(clock) });
    clock += INSIGHT_RETENTION_MS;
    expect(await store.load('old')).toBeNull();
    await store.save('fresh', { payload: payload('新的'), generatedAt: iso(clock) });
    expect(await savedKeys(file)).toEqual(['fresh']);
  });

  it('keeps serving from memory when the write fails', async () => {
    const blocker = join(dir, 'not-a-directory');
    await writeFile(blocker, 'x');
    const log = vi.fn();
    const store = createInsightStore({ file: join(blocker, 'stats-insights.json'), now, log });
    await expect(store.save('k', { payload: payload('没写进去'), generatedAt: iso(clock) })).resolves.toBeUndefined();
    expect((await store.load('k'))?.payload.headline).toBe('没写进去');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent saves', async () => {
    const store = createInsightStore({ file, now });
    await Promise.all(['a', 'b', 'c', 'd'].map((key, index) => store.save(key, { payload: payload(key), generatedAt: iso(clock + index) })));
    expect(await savedKeys(file)).toEqual(['a', 'b', 'c', 'd']);
  });
});
