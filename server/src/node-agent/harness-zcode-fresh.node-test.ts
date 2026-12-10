import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HarnessController } from './harness-controller.js';
import { applyHarnessEvent, harnessSyncSchema, type HarnessDelivery, type HarnessSnapshot } from './harness-protocol.js';

test('opens a fresh ZCode draft and binds its first delivery to the new native session', { timeout: 8_000 }, async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dovun-zcode-fresh-')));
  const store = join(cwd, 'sessions.json');
  const database = new DatabaseSync(join(cwd, 'native.db'));
  const sessionId = 'dovun-new';
  const startId = 'create-new';
  const sendId = 'send-first';
  const prompt = 'First synthetic ZCode message';
  const receipts = new Map<string, string>();
  let projection: HarnessSnapshot | undefined;
  const controller = new HarnessController(cwd, 'zcode-fixture', [cwd], async (id, frame) => {
    assert.equal(id, sessionId);
    harnessSyncSchema.parse(frame);
    if (frame.type === 'snapshot') projection = frame;
    if (frame.type === 'events' && projection) {
      projection = { ...projection, view: frame.events.reduce((view, entry) => applyHarnessEvent(view, entry.event), projection.view) };
    }
    if (frame.type === 'receipt') receipts.set(frame.commandId, frame.status);
    return {};
  }, true, 'zcode');
  const overrides = {
    DOVUN_ZCODE_BIN: fileURLToPath(new URL('../../test/stub-harness-zcode.mjs', import.meta.url)),
    ZCODE_SESSION_DB_PATH: join(cwd, 'native.db'),
    ZCODE_DATA_BASE_DIR: cwd,
    HARNESS_TEST_ZCODE_STORE: store,
  };
  const previous = Object.keys(overrides).map((key) => [key, process.env[key]] as const);
  t.after(async () => {
    try { await controller.close(); }
    finally {
      database.close();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(cwd, { recursive: true, force: true });
    }
  });
  Object.assign(process.env, overrides);
  database.exec('CREATE TABLE session_runtime_presence (session_id TEXT, process_id INTEGER); CREATE TABLE session (id TEXT PRIMARY KEY, permission TEXT, time_deleted INTEGER)');
  await writeFile(store, '[]');

  const consume = (command: HarnessDelivery['command']) => controller.consume({
    sessionId, threadId: projection?.threadId ?? null, epoch: projection?.epoch ?? 0, snapshotRequested: true,
    commands: [{ sessionId, command, expiresAt: new Date(Date.now() + 15_000).toISOString() }],
  }, true, true, false, true);
  const snapshot = () => { assert.ok(projection); return projection; };
  const storedSessions = async () => JSON.parse(await readFile(store, 'utf8'));
  const materialized = () => database.prepare('SELECT id FROM session').all().map(({ id }) => id);

  await consume({ operation: 'start', commandId: startId, cwd });
  assert.equal(receipts.get(startId), 'accepted');
  const { threadId, epoch, view } = snapshot();
  assert.deepEqual(view.messages, []);
  assert.deepEqual(materialized(), []);
  assert.deepEqual((await storedSessions()).map(({ sessionId, createCommandId }: { sessionId: string; createCommandId: string }) =>
    [sessionId, createCommandId]), [[threadId, startId]]);

  await consume({ operation: 'send', commandId: sendId, expectedEpoch: epoch, text: prompt });
  assert.equal(receipts.get(sendId), 'accepted');
  for (let attempt = 0; attempt < 60 && snapshot().view.turn?.status !== 'completed'; attempt++) await delay(50);
  assert.equal(snapshot().view.turn?.status, 'completed');
  assert.equal(snapshot().threadId, threadId);
  assert.deepEqual(snapshot().view.messages.filter((message) => message.role === 'user')
    .map(({ text, clientCommandId }) => [text, clientCommandId]), [[prompt, sendId]]);
  assert.ok(snapshot().view.messages.some((message) => message.role === 'assistant' && message.text.includes(prompt)));
  assert.deepEqual(materialized(), [threadId]);
});
