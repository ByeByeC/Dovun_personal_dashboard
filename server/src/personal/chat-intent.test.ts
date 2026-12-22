import { expect, it, vi } from 'vitest';
import type { ModelMessage } from '../agent.js';
import { proposeBranch, readIntentResponse } from './chat-intent.js';
import type { ContextOutput } from './context/contracts.js';

const signal = new AbortController().signal;
const proposal = { kind: 'read_branch', request: '帮我查一下', project: '甲 (A)', device: '办公室 Mac' };
function context(current: string, recent: string[] = []): ContextOutput {
  return { messages: [{ role: 'system', content: '应用说明' }, ...recent.map(text => ({
    role: 'user' as const, content: JSON.stringify({ kind: 'recent', parts: [{ role: 'user', text }] }),
  })), { role: 'user', content: current }], sourceRefs: [], recentSeqs: [],
  evidence: { budgetTokens: 5000, estimatedTokens: 100, clipped: false } };
}

it('does not classify a branch read or call the model', async () => {
  const decide = vi.fn(async (_messages: ModelMessage[]) => proposal);
  expect(await proposeBranch(context('你能帮我查一下办公室 Mac 上甲 (A) 的分支吗？'), decide, signal)).toBeUndefined();
  expect(decide).not.toHaveBeenCalled();
});

it.each([
  { finish_reason: null }, { finish_reason: 'length' }, { index: 1 },
  { message: { role: 'assistant', content: JSON.stringify(proposal), tool_calls: [] } },
  { message: { role: 'assistant', content: JSON.stringify(proposal).slice(0, -1) } },
])('never accepts a partial or ambiguous non-streaming choice', async patch => {
  const choice = { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(proposal) }, ...patch };
  expect(await readIntentResponse(Response.json({ choices: [choice] }))).toBeUndefined();
});
