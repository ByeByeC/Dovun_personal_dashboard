import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { ZCodeHarnessRuntime } from './harness-zcode.js';

it('restores the saved effort for the first turn in the same unmaterialized ZCode draft', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dovun-zcode-draft-'));
  const database = join(cwd, 'native.db');
  const store = join(cwd, 'sessions.json');
  const threadId = 'sess_original_draft';
  const runtime = new ZCodeHarnessRuntime(cwd, vi.fn(), vi.fn(), vi.fn(), vi.fn(), true, () => true);
  try {
    const db = new DatabaseSync(database);
    try {
      db.exec('CREATE TABLE session_runtime_presence (session_id TEXT, process_id INTEGER); CREATE TABLE session (id TEXT PRIMARY KEY, permission TEXT, time_deleted INTEGER)');
    } finally { db.close(); }
    await writeFile(store, '[]');
    vi.stubEnv('DOVUN_ZCODE_BIN', fileURLToPath(new URL('../../test/stub-harness-zcode.mjs', import.meta.url)));
    vi.stubEnv('ZCODE_SESSION_DB_PATH', database);
    vi.stubEnv('ZCODE_DATA_BASE_DIR', cwd);
    vi.stubEnv('HARNESS_TEST_ZCODE_STORE', store);
    await runtime.request('thread/resume', { threadId, draftCommandId: 'create-original',
      draftSettings: { model: 'account%3Afixture-coding-plan/model-b', effort: 'low', permissionMode: 'guarded', mode: 'default' } });
    expect((await runtime.liveView())?.view.settings).toMatchObject({ model: 'account%3Afixture-coding-plan/model-b', effort: 'low' });
    await runtime.request('turn/start', { threadId, clientUserMessageId: 'first-send', input: [{ type: 'text', text: 'first turn' }] });
    await expect.poll(async () => JSON.parse(await readFile(store, 'utf8'))).toMatchObject([
      { sessionId: threadId, createCommandId: 'create-original', lastTurnThought: 'low' },
    ]);
  } finally {
    await runtime.close();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('recovers a delayed CLI receipt from the original native session and keeps the stream attached', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dovun-zcode-receipt-'));
  const database = join(cwd, 'native.db');
  const store = join(cwd, 'sessions.json');
  const gate = join(cwd, 'receipt-gate');
  const threadId = 'sess_cli_original';
  const notify = vi.fn();
  const runtime = new ZCodeHarnessRuntime(cwd, notify, vi.fn(), vi.fn(), vi.fn(), false);
  try {
    const db = new DatabaseSync(database);
    try {
      db.exec(`
        CREATE TABLE session_runtime_presence (session_id TEXT, process_id INTEGER);
        CREATE TABLE session (id TEXT PRIMARY KEY, permission TEXT, time_deleted INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);
        CREATE TABLE part (session_id TEXT, message_id TEXT, sequence INTEGER, data TEXT);
      `);
      db.prepare('INSERT INTO session VALUES (?, ?, NULL)').run(threadId, '{}');
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('old-user', threadId, 1, JSON.stringify({ role: 'user' }));
    } finally { db.close(); }
    await writeFile(store, JSON.stringify([{ sessionId: threadId, rows: [] }]));
    vi.stubEnv('DOVUN_ZCODE_BIN', fileURLToPath(new URL('../../test/stub-harness-zcode.mjs', import.meta.url)));
    vi.stubEnv('ZCODE_SESSION_DB_PATH', database);
    vi.stubEnv('ZCODE_DATA_BASE_DIR', cwd);
    vi.stubEnv('HARNESS_TEST_ZCODE_STORE', store);
    vi.stubEnv('HARNESS_TEST_ZCODE_RECEIPT_GATE', gate);
    const originalTimeout = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      (...args: Parameters<typeof setTimeout>) => originalTimeout(args[0], args[1] === 15_000 ? 800 : args[1], ...args.slice(2)),
    );
    try {
      await expect(runtime.request('turn/start', {
        threadId, clientUserMessageId: 'cli-command', input: [{ type: 'text', text: 'original cli prompt' }],
      })).resolves.toEqual({ turn: { id: 'native-user', status: 'inProgress' } });
    } finally { timer.mockRestore(); }
    expect(runtime.hasUnsettledTurn()).toBe(true);
    await writeFile(gate, '');
    await expect.poll(() => runtime.hasUnsettledTurn()).toBe(false);
    expect(notify.mock.calls.filter(([method]) => method === 'turn/started')).toHaveLength(1);
    expect(notify).toHaveBeenCalledWith('item/agentMessage/delta',
      expect.objectContaining({ turnId: 'native-user', delta: 'partial reply' }));
    expect(notify).toHaveBeenCalledWith('turn/completed', { threadId, turn: {
      id: 'native-user', status: 'failed', error: 'Unavailable · Provider busy [REDACTED]',
    } });
  } finally {
    await runtime.close();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});
