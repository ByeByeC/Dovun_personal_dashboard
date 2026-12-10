import { describe, expect, it } from 'vitest';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { desktopDataDir } from './application/desktop-paths.js';
import { activeSyncBinding, readSyncBinding } from './application/sync-replica.js';

/**
 * Guardrail for the local test harness. An inherited developer binding or SYNC_URL
 * must never turn a test server into a workspace relay. `scripts/test.mjs`,
 * `scripts/test-bdd.mjs` and the Playwright configs set a fresh absolute data dir and
 * clear the sync values; this test fails loudly if that contract regresses.
 */
describe('local test runtime isolation', () => {
  it('never activates workspace relay from inherited sync config or a developer binding', () => {
    expect(process.env.DOVUN_SYNC_URL ?? '').toBe('');
    expect(process.env.DOVUN_SYNC_TOKEN ?? '').toBe('');
    expect(activeSyncBinding()).toBeNull();
    expect(readSyncBinding()).toBeNull();
  });

  it('uses a disposable absolute data dir and SQLite database outside the installed workspace', () => {
    const dataDir = process.env.DOVUN_DATA_DIR ?? '';
    expect(isAbsolute(dataDir)).toBe(true);
    expect(desktopDataDir()).toBe(dataDir);
    const installed = resolve(homedir(), 'Library', 'Application Support', 'dovun');
    expect(resolve(dataDir)).not.toBe(installed);
    expect(resolve(dataDir).startsWith(`${installed}/`)).toBe(false);

    const database = process.env.DATABASE_URL ?? '';
    expect(database.startsWith('file:')).toBe(true);
    const databasePath = database.slice('file:'.length);
    expect(isAbsolute(databasePath)).toBe(true);
    expect(resolve(databasePath)).not.toBe(resolve(installed, 'dovun.db'));
    expect(resolve(databasePath).startsWith(`${installed}/`)).toBe(false);
  });
});
