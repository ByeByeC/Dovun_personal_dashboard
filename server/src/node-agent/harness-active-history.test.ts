import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

import { HarnessController } from './harness-controller.js';
import { KimiHarnessRuntime } from './harness-kimi.js';
import type { HarnessReadTask, HarnessView } from './harness-protocol.js';

let cwd = '';

afterAll(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
});

const history = (): Extract<HarnessReadTask, { kind: 'history' }> =>
  ({ kind: 'history', id: 'read-1', cwd, threadId: 'kimi-thread-1', cursor: null, harness: 'kimi' });

function setup() {
  const controller = new HarnessController(cwd, 'active-history-node', [cwd], async () => ({ snapshotRequested: false }), true, 'kimi');
  const runtime = new KimiHarnessRuntime(cwd, () => undefined, () => undefined);
  (controller as unknown as { binding: Record<string, unknown> }).binding = {
    sessionId: 'session-1', threadId: 'kimi-thread-1', cwd, epoch: 1,
  };
  (controller as unknown as { app: KimiHarnessRuntime | null }).app = runtime;
  (controller as unknown as { view: HarnessView }).view = { messages: [], turn: null, approvals: [], error: null };
  return { controller, runtime };
}

const page = {
  data: [{
    id: 'kimi-turn-1', status: 'completed', items: [
      { id: 'kimi-turn-1:user', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] },
      { id: 'kimi-turn-1:answer:0', type: 'agentMessage', text: 'KIMI_OK', phase: 'final_answer' },
    ],
  }],
  nextCursor: null,
};

it('reads an active Kimi history through the live ACP connection', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dovun-active-history-'));
  const { controller, runtime } = setup();
  const request = vi.spyOn(runtime, 'request').mockResolvedValue(page);
  const result = await controller.readActiveHistory(history());
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('thread/turns/list', { threadId: 'kimi-thread-1', cursor: null, limit: 12 });
  expect(result?.view.turns?.map((turn) => [turn.id, turn.status])).toEqual([['kimi-turn-1', 'completed']]);
  expect(result?.view.messages.map((message) => [message.id, message.role, message.text])).toEqual([
    ['kimi-turn-1:user', 'user', 'hello'],
    ['kimi-turn-1:answer:0', 'assistant', 'KIMI_OK'],
  ]);
  expect(result?.nextCursor).toBeNull();
});

it('refuses an active history read while a turn or command is running', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dovun-active-history-'));
  const { controller, runtime } = setup();
  vi.spyOn(runtime, 'request').mockResolvedValue(page);
  (controller as unknown as { view: HarnessView }).view = {
    messages: [], turn: { id: 'kimi-turn-1', status: 'inProgress' }, approvals: [], error: null,
  };
  await expect(controller.readActiveHistory(history())).rejects.toThrow('正在处理当前轮');
  (controller as unknown as { view: HarnessView }).view = { messages: [], turn: null, approvals: [], error: null };
  (controller as unknown as { work: Promise<void> | null }).work = Promise.resolve();
  await expect(controller.readActiveHistory(history())).rejects.toThrow('正在处理当前轮');
});

it('returns null for another thread or a closed controller so the library fallback stays possible', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dovun-active-history-'));
  const { controller, runtime } = setup();
  const request = vi.spyOn(runtime, 'request').mockResolvedValue(page);
  expect(await controller.readActiveHistory({ ...history(), threadId: 'other-thread' })).toBeNull();
  expect(request).not.toHaveBeenCalled();
  (controller as unknown as { app: KimiHarnessRuntime | null }).app = null;
  expect(await controller.readActiveHistory(history())).toBeNull();
  (controller as unknown as { app: KimiHarnessRuntime }).app = runtime;
  (controller as unknown as { stopped: boolean }).stopped = true;
  expect(await controller.readActiveHistory(history())).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('refuses a concurrent history read on the same live connection', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dovun-active-history-'));
  const { controller, runtime } = setup();
  vi.spyOn(runtime, 'request').mockResolvedValue(page);
  (controller as unknown as { historyRead: Promise<void> }).historyRead = new Promise(() => undefined);
  await expect(controller.readActiveHistory(history())).rejects.toThrow('正在读取历史');
});
