import { expect, it } from 'vitest';
import type { HarnessMessage, HarnessTurn, HarnessView } from './harness-protocol.js';
import { adoptLiveTurnIdentities, adoptsLiveTurnIdentities } from './harness-history.js';

const user = (id: string, turnId: string, text: string, command?: string): HarnessMessage =>
  ({ id, turnId, role: 'user', text, ...(command ? { clientCommandId: command } : {}) });
const answer = (id: string, turnId: string, text: string): HarnessMessage =>
  ({ id, turnId, role: 'assistant', text, phase: 'final_answer' });
const turn = (id: string, status: HarnessTurn['status'] = 'completed'): HarnessTurn => ({ id, status });
const view = (messages: HarnessMessage[], turns: HarnessTurn[], tools: HarnessView['tools'] = undefined): HarnessView =>
  ({ messages, turns, ...(tools ? { tools } : {}), turn: null, approvals: [], error: null });

it('adopts live command ids for Grok history as well as Kimi', () => {
  expect(adoptsLiveTurnIdentities('grok')).toBe(true);
  expect(adoptsLiveTurnIdentities('kimi')).toBe(true);
  expect(adoptsLiveTurnIdentities('dsh')).toBe(false);
});

it('adopts the live command id for the native turn it already rendered', () => {
  const live = view([
    user('kimi-turn-1:user', 'kimi-turn-1', '原 Kimi 历史消息'),
    answer('kimi-turn-1:answer:0', 'kimi-turn-1', '原 Kimi 历史回复'),
    user('command-2:user', 'command-2', '从手机接着聊', 'command-2'),
    answer('command-2:thought:0', 'command-2', '先核对请求'),
    answer('command-2:answer:1', 'command-2', 'Kimi stub 记得 从手机接着聊'),
  ], [turn('kimi-turn-1'), turn('command-2')], [{ id: '0:tool_fixture', turnId: 'command-2', kind: 'command', title: 'printf hello', status: 'completed' }]);
  const history = view([
    user('kimi-turn-1:user', 'kimi-turn-1', '原 Kimi 历史消息'),
    answer('kimi-turn-1:answer:0', 'kimi-turn-1', '原 Kimi 历史回复'),
    user('kimi-turn-2:user', 'kimi-turn-2', '从手机接着聊'),
    answer('kimi-turn-2:thought:0', 'kimi-turn-2', '先核对请求'),
    answer('kimi-turn-2:answer:1', 'kimi-turn-2', 'Kimi stub 记得 从手机接着聊'),
  ], [turn('kimi-turn-1'), turn('kimi-turn-2')], [{ id: '0:tool_fixture', turnId: 'kimi-turn-2', kind: 'command', title: 'printf hello', status: 'completed' }]);

  const merged = adoptLiveTurnIdentities(history, live);
  expect(merged.messages.map((message) => [message.id, message.turnId, message.text])).toEqual([
    ['kimi-turn-1:user', 'kimi-turn-1', '原 Kimi 历史消息'],
    ['kimi-turn-1:answer:0', 'kimi-turn-1', '原 Kimi 历史回复'],
    ['command-2:user', 'command-2', '从手机接着聊'],
    ['command-2:thought:0', 'command-2', '先核对请求'],
    ['command-2:answer:1', 'command-2', 'Kimi stub 记得 从手机接着聊'],
  ]);
  expect(merged.messages[2].clientCommandId).toBe('command-2');
  expect(merged.turns?.map((item) => item.id)).toEqual(['kimi-turn-1', 'command-2']);
  expect(merged.tools?.map((tool) => [tool.id, tool.turnId])).toEqual([['0:tool_fixture', 'command-2']]);
});

it('keeps identical text in two different turns as two turns', () => {
  const live = view([
    user('command-a:user', 'command-a', '再来一次', 'command-a'), answer('command-a:answer:0', 'command-a', '相同正文'),
    user('command-b:user', 'command-b', '再来一次', 'command-b'), answer('command-b:answer:0', 'command-b', '相同正文'),
  ], [turn('command-a'), turn('command-b')]);
  const history = view([
    user('kimi-turn-1:user', 'kimi-turn-1', '再来一次'), answer('kimi-turn-1:answer:0', 'kimi-turn-1', '相同正文'),
    user('kimi-turn-2:user', 'kimi-turn-2', '再来一次'), answer('kimi-turn-2:answer:0', 'kimi-turn-2', '相同正文'),
  ], [turn('kimi-turn-1'), turn('kimi-turn-2')]);

  const merged = adoptLiveTurnIdentities(history, live);
  expect(merged.turns?.map((item) => item.id)).toEqual(['command-a', 'command-b']);
  expect(merged.messages.filter((message) => message.text === '相同正文').map((message) => message.id))
    .toEqual(['command-a:answer:0', 'command-b:answer:0']);
});

it('leaves a native turn written elsewhere alone when the tail user text differs', () => {
  const live = view([
    user('command-a:user', 'command-a', '从手机接着聊', 'command-a'), answer('command-a:answer:0', 'command-a', 'Kimi stub 记得 从手机接着聊'),
  ], [turn('command-a')]);
  const history = view([
    user('kimi-turn-1:user', 'kimi-turn-1', '桌面端后来发的话'), answer('kimi-turn-1:answer:0', 'kimi-turn-1', '另一条回复'),
  ], [turn('kimi-turn-1')]);

  expect(adoptLiveTurnIdentities(history, live)).toBe(history);
});

it('does not merge a running live turn with an older native turn that shares its text', () => {
  const live = view([
    user('command-a:user', 'command-a', '再来一次', 'command-a'), answer('command-a:answer:0', 'command-a', '第一份回复'),
    user('command-b:user', 'command-b', '再来一次', 'command-b'), answer('command-b:answer:0', 'command-b', ''),
  ], [turn('command-a'), turn('command-b', 'inProgress')]);
  const history = view([
    user('kimi-turn-1:user', 'kimi-turn-1', '再来一次'), answer('kimi-turn-1:answer:0', 'kimi-turn-1', '第一份回复'),
  ], [turn('kimi-turn-1')]);

  expect(adoptLiveTurnIdentities(history, live)).toBe(history);
});

it('keeps the Codex error type and reason in history without forwarding provider diagnostics', async () => {
  const { projectCodexHistory } = await import('./harness-history.js');
  const { view } = await projectCodexHistory([{ id: 'original', status: 'failed', items: [], error: {
    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
    message: 'Provider unavailable at https://user:pass@private.invalid/rpc Bearer sample-secret {"request":"private-body"}\nsecret-stack',
    additionalDetails: 'internal-token',
  } }], '/tmp', ['/tmp'], true);
  expect(view.turn).toEqual({
    id: 'original', status: 'failed', error: 'httpConnectionFailed · HTTP 503 · Provider unavailable at [REDACTED] [REDACTED]',
  });
});
