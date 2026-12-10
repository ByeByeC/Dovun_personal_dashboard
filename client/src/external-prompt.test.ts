import { describe, expect, it } from 'vitest';
import { applyMessageEvent, parseExternalParts } from './chat.js';

const part = {
  schemaVersion: 1 as const,
  type: 'external_prompt' as const,
  id: 'prompt-1',
  capability: 'web_research',
  limitation: '我目前不能联网查资料。',
  title: '需要具备联网能力的 AI',
  prompt: '目标\n查一下\n\n请按以下格式返回\n结论',
};

describe('external prompt card data', () => {
  it('keeps the prompt on the assistant message and does not treat it as an approval', () => {
    const messages = applyMessageEvent([{ id: 'm1', role: 'assistant', content: '我目前不能联网查资料。', status: 'completed' }], { type: 'external_prompt', messageId: 'm1', part });
    expect(messages[0]?.parts).toEqual([part]);
    expect((messages[0]?.parts?.[0] as typeof part | undefined)?.prompt).toContain('目标');
    expect((messages[0]?.parts?.[0] as typeof part | undefined)?.prompt).toContain('请按以下格式返回');
    expect((messages[0]?.parts?.[0] as typeof part | undefined)?.prompt).not.toContain('sk-secret');
  });

  it('restores the same card from partsJson', () => {
    expect(parseExternalParts(JSON.stringify([part]))).toEqual([part]);
    expect(parseExternalParts('[]')).toEqual([]);
    expect(parseExternalParts('{oops')).toEqual([]);
  });
});

describe('harness dispatch receipt card data', () => {
  const dispatch = {
    schemaVersion: 1 as const, type: 'harness_dispatch' as const, id: 'dispatch-card-1',
    workRequestId: 'wr-1', requestId: 'dispatch-1', targetLabel: '我的电脑 · 项目', instruction: '请把这件事交给 Harness 执行', status: 'waiting_device',
  };

  it('attaches the receipt to the original assistant message and restores it without a resend action', () => {
    const messages = applyMessageEvent([{ id: 'm1', role: 'assistant', content: '', status: 'streaming' }], { type: 'external_prompt', messageId: 'm1', part: dispatch });
    expect(messages[0]?.parts).toEqual([dispatch]);
    expect(parseExternalParts(JSON.stringify([dispatch, { type: 'harness_dispatch', id: 'x' }]))).toEqual([dispatch]);
    expect(parseExternalParts(JSON.stringify([{ schemaVersion: 1, type: 'harness_dispatch', id: 'plan-card', planId: 'plan-1', requestId: 'op', targetLabel: 't', instruction: 'i', status: 'pending_authorization' }]))).toHaveLength(1);
    expect(JSON.stringify(dispatch)).not.toContain('resend');
  });
});

describe('worktree cleanup card data', () => {
  const cleanup = { schemaVersion: 1 as const, type: 'worktree_cleanup' as const, id: 'card-1', cleanupId: 'wc1', nodeName: '我的电脑', removableCount: 2, blockedCount: 1, reason: '已验收的轮次' };

  it('attaches the cleanup card to the assistant message and restores it from partsJson', () => {
    const messages = applyMessageEvent([{ id: 'm1', role: 'assistant', content: '', status: 'streaming' }], { type: 'external_prompt', messageId: 'm1', part: cleanup });
    expect(messages[0]?.parts).toEqual([cleanup]);
    expect(parseExternalParts(JSON.stringify([part, cleanup, { type: 'worktree_cleanup', id: 'x' }, { type: 'unknown', id: 'y' }]))).toEqual([part, cleanup]);
  });
});
