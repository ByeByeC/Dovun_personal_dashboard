import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';

import { KimiHarnessRuntime } from './node-agent/harness-kimi.js';
import { readKimiTurns } from './node-agent/harness-kimi-library.js';
import { adoptLiveTurnIdentities, codexMessage } from './node-agent/harness-history.js';
import type { HarnessMessage, HarnessView } from './node-agent/harness-protocol.js';

// Opt-in real Kimi Code 2.9.0 probe for the exact reason the product history read fails while a
// live Kimi session is held, and whether the same-process session/load replay still pairs with the
// live snapshot. Synthetic cwd/session; installed login used normally; no credential is read.
const real = process.env.DOVUN_REAL_KIMI_HISTORY_LOCK === '1';
let cwd = '';

afterAll(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

it.runIf(real)('real Kimi exposes the live-session history lock and the same-process replay identity', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dovun-kimi-history-lock-'));
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const runtime = new KimiHarnessRuntime(cwd, (method, params) => notifications.push({ method, params }), () => undefined);
  const started = await runtime.request('thread/start', { cwd });
  const threadId = String((started.thread as Record<string, unknown>)?.id ?? '');
  expect(threadId).not.toBe('');
  const commandId = 'kimi48-lock-command';
  await runtime.request('turn/start', { threadId, clientUserMessageId: commandId,
    input: [{ type: 'text', text: 'Reply with KIMI48_LOCK_OK and nothing else.' }] });
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const done = notifications.some((entry) => entry.method === 'turn/completed');
    if (done) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const completed = notifications.filter((entry) => entry.method === 'turn/completed').at(-1);
  const liveTurnStatus = String((completed?.params.turn as Record<string, unknown>)?.status ?? '');
  expect(liveTurnStatus).toBe('completed');

  // Same ACP process: the live runtime can replay the same session through session/load.
  const sameProcess = await runtime.request('thread/turns/list', { threadId, limit: 12 }) as unknown as {
    data: Array<{ id: string; status: string; items: Array<Record<string, unknown>> }>; nextCursor: string | null;
  };
  const sameProcessTurns = sameProcess.data;

  // Product history read while the live runtime still owns the session: this opens a new CLI.
  let whileLive = '';
  try {
    const page = await readKimiTurns(threadId, cwd, null, 12) as { data: unknown[] };
    whileLive = `ok:${JSON.stringify(page.data).slice(0, 200)}`;
  } catch (error) {
    whileLive = `error:${String((error as Error).message ?? error).slice(0, 300)}`;
  }

  // Build the live view from the exact notifications the product consumed.
  const items = notifications.filter((entry) => entry.method === 'item/completed')
    .map((entry) => entry.params.item as Record<string, unknown>);
  const messages: HarnessMessage[] = items.flatMap((item) => {
    const message = codexMessage(item, commandId);
    return message ? [message] : [];
  });
  const live: HarnessView = { turn: { id: commandId, status: 'completed' }, turns: [{ id: commandId, status: 'completed' }],
    messages, tools: [], artifacts: [], approvals: [], error: null };
  const history: HarnessView = { turn: null,
    turns: sameProcessTurns.map((turn) => ({ id: turn.id, status: turn.status as 'completed' | 'interrupted' })),
    messages: sameProcessTurns.flatMap((turn) => turn.items.flatMap((item) => {
      const message = codexMessage(item, turn.id);
      return message ? [message] : [];
    })), tools: [], artifacts: [], approvals: [], error: null };
  const paired = adoptLiveTurnIdentities(history, live);

  // Releasing the live runtime should allow the separate CLI history read.
  await runtime.close();
  let afterClose = '';
  try {
    const page = await readKimiTurns(threadId, cwd, null, 12) as { data: Array<{ id: string; status: string }> };
    afterClose = `ok:turns=${page.data.length}:ids=${page.data.map((turn) => turn.id).join(',')}`;
  } catch (error) {
    afterClose = `error:${String((error as Error).message ?? error).slice(0, 300)}`;
  }

  const out = {
    version: '2.9.0', threadId, commandId, liveTurnStatus,
    sameProcess: { turns: sameProcessTurns.map((turn) => [turn.id, turn.status]) },
    whileLive, afterClose,
    paired: {
      turnId: paired.turns?.at(-1)?.id ?? null,
      messageIds: paired.messages.map((message) => message.id),
      clientCommandId: paired.messages.find((message) => message.role === 'user')?.clientCommandId ?? null,
    },
  };
  console.log(JSON.stringify({ event: 'real-kimi-history-lock', ...out }));

  expect(sameProcessTurns.length).toBeGreaterThan(0);
  expect(paired.turns?.at(-1)?.id).toBe(commandId);
  expect(paired.messages.find((message) => message.role === 'user')?.clientCommandId).toBe(commandId);
  expect(whileLive).toMatch(/^error:/);
  expect(afterClose).toMatch(/^ok:/);
}, 300_000);
