import { createHash } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMessageEvent, parseExternalParts, toolPreview, type ChatMessage, type HarnessDispatchPlanPart } from '@/chat.js';
import { workspaceReadBoundary } from './workspace-read-boundary.js';
import { dispatchClaimed, reserveDispatchClaim } from './harness-dispatch-claims.js';
import { authorizeDispatchPlan, canAuthorizeDispatch, dispatchClaimKey, readDispatchPlan, resolveDispatchDetails, verifyPlanWorkRequest } from './harness-dispatch-plan.js';

vi.mock('@/lib/task-editor-runtime.js', () => ({ isEditorRuntimeActive: (scope: string) => scope === 'local-owner/workspace' }));
const conversationId = 'original-chat';
const sessionId = 'original-native-session';
const original = { id: 'source-user', role: 'user', content: `请核对原会话 ${sessionId} 的数据。 ${'保留完整工作交代。'.repeat(90)}` } satisfies ChatMessage;
const requestId = 'dispatch-' + createHash('sha256').update(`${conversationId}\0${original.id}`).digest('hex').slice(0, 40);
const target = { nodeId: 'owner-computer', nodeName: '本机电脑', locationId: 'verified-project', projectName: '目标项目', path: '/synthetic/project', harness: 'codex', label: '本机电脑 · 目标项目' };
const part: HarnessDispatchPlanPart = {
  schemaVersion: 1, type: 'harness_dispatch', id: 'proposed-card', planId: 'owner-plan', requestId,
  instruction: original.content.slice(0, 500), targetLabel: target.label, status: 'pending_authorization',
};
const assistant: ChatMessage = {
  id: 'assistant', role: 'assistant', content: '提议',
  tools: [
    { toolCallId: 'other', name: 'dispatch_harness', arguments: { taskIds: ['other-task'] }, preview: '', status: 'done', result: { planId: 'other-plan', target: { ...target, path: '/synthetic/wrong' } } },
    { toolCallId: 'original', name: 'dispatch_harness', arguments: { sessionId, scope: '说明范围', acceptance: '检查结果' }, preview: '', status: 'done',
      result: { planId: part.planId, status: part.status, instruction: part.instruction, target } },
  ],
};
const nowPlan = () => ({ planId: part.planId, operationId: requestId, status: 'pending' as const, workRequestId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
const read = () => ({ scope: 'local-owner/workspace', generation: workspaceReadBoundary.get().generation });
const noSignal = () => new AbortController().signal;
const storeCalls = (message: ChatMessage) => ({ ...message, toolCalls: JSON.stringify(message.tools!.map(tool => ({
  id: tool.toolCallId, function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
}))) });
const load = (message = assistant, rows: ChatMessage[] = [original, message]) => resolveDispatchDetails(part, conversationId, storeCalls(message), rows, noSignal());
const endpoint = '/api/v1/work-dispatch-plans/' + part.planId;
const binding = { mode: 'local', bound: false, workspaceId: 'workspace' };
const ok = (data: unknown) => Response.json({ data });

beforeEach(() => {
  workspaceReadBoundary.invalidate();
  workspaceReadBoundary.observeStatus(workspaceReadBoundary.get().generation, binding);
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => vi.unstubAllGlobals());

describe('explicit dispatch authorization in the original chat', () => {
  it('renders a proposal part on its original message and verifies the full source rather than the nearest matching preview', async () => {
    expect(parseExternalParts(JSON.stringify([part, { ...part, workRequestId: 'another' }]))).toEqual([part]);
    expect(applyMessageEvent([original], { type: 'external_prompt', messageId: assistant.id, part })[1]).toMatchObject({ id: assistant.id, parts: [part] });
    expect(toolPreview('dispatch_harness', {}, { success: true, data: { status: 'pending_authorization' } })).not.toBe(
      toolPreview('dispatch_harness', {}, { success: true, data: { status: 'started' } }),
    );
    const neighbor = { ...original, id: 'later-unrelated-user', content: part.instruction + '追加无关内容' } satisfies ChatMessage;
    const verified = await load(assistant, [original, neighbor, assistant]);
    expect(verified).toMatchObject({ sourceMessageId: original.id, instruction: original.content, sessionId,
      target: { path: target.path, locationId: target.locationId }, scope: '说明范围', acceptance: '检查结果' });
    expect(await load(assistant, [neighbor, assistant])).toBeNull();
  });

  it('waits for readable stored arguments and rejects a conflicting target or unselected session', async () => {
    const malformed = JSON.stringify([{ id: 'original', function: { name: 'dispatch_harness', arguments: '[invalid]' } }]);
    for (const toolCalls of [null, malformed]) {
      const unreadable = { ...assistant, toolCalls };
      await expect(resolveDispatchDetails(part, conversationId, unreadable, [original, unreadable], noSignal())).resolves.toBeNull();
    }
    const mutate = (args: Record<string, unknown>) => ({ ...assistant, tools: assistant.tools!.map(tool => tool.toolCallId === 'original'
      ? { ...tool, arguments: { ...tool.arguments, ...args } } : tool) });
    await expect(load(mutate({ locationId: 'wrong-location' }))).resolves.toBeNull();
    await expect(load(mutate({ sessionId: 'unselected-session' }))).resolves.toBeNull();
  });

  it('retains the selected attachment identifiers and fences authorization when the frozen versions cannot be read', async () => {
    const withAttachments: ChatMessage = { ...assistant, tools: assistant.tools!.map(tool => tool.toolCallId === 'original'
      ? { ...tool, arguments: { ...tool.arguments, materialIds: ['selected-doc'], taskIds: ['selected-task'] } } : tool) };
    const details = await load(withAttachments);
    expect(details?.attachments).toEqual([{ kind: 'material', id: 'selected-doc' }, { kind: 'task', id: 'selected-task' }]);
    expect(canAuthorizeDispatch(nowPlan(), details)).toBe(false);
    expect(canAuthorizeDispatch({ ...nowPlan(), expiresAt: '2000-01-01T00:00:00.000Z' }, await load())).toBe(false);
  });

  it('reads without dispatching and atomically fences concurrent clicks and a lost authorization response', async () => {
    const issued: string[] = [];
    const plan = nowPlan();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (path, init) => {
      issued.push((init?.method ?? 'GET') + ' ' + String(path));
      if (path === '/api/v1/sync/status') return ok(binding);
      if (path === endpoint) return ok(plan);
      if (path === endpoint + '/authorize' && init?.method === 'POST') throw new TypeError('response lost');
      throw new Error(String(path));
    }));
    await expect(readDispatchPlan(read(), part, noSignal())).resolves.toEqual(plan);
    expect(issued).toEqual(['GET ' + endpoint]);
    const details = (await load())!;
    const submit = () => authorizeDispatchPlan(read(), part, details, noSignal(), () => true, reserveDispatchClaim);
    await Promise.all([submit(), submit()]);
    expect(issued.filter(item => item.startsWith('POST '))).toEqual(['POST ' + endpoint + '/authorize']);
    expect(await dispatchClaimed(dispatchClaimKey(read(), part))).toBe(true);
    await submit();
    expect(issued.filter(item => item.startsWith('POST '))).toHaveLength(1);
  });

  it('does not submit after a changed local binding, conflicting operation, or revoked plan read', async () => {
    const details = (await load())!;
    const reserve = vi.fn(async () => true);
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    fetch.mockResolvedValueOnce(ok({ ...binding, bound: true }));
    await expect(authorizeDispatchPlan(read(), part, details, noSignal(), () => true, reserve)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
    workspaceReadBoundary.observeStatus(workspaceReadBoundary.get().generation, binding);
    fetch.mockResolvedValueOnce(ok({ mode: 'local' }));
    await expect(authorizeDispatchPlan(read(), part, details, noSignal(), () => true, reserve)).rejects.toThrow('Unrecognized local owner status');
    fetch.mockResolvedValueOnce(ok(binding)).mockResolvedValueOnce(ok({ ...nowPlan(), operationId: 'other' }));
    await expect(authorizeDispatchPlan(read(), part, details, noSignal(), () => true, reserve)).rejects.toThrow('Unrecognized');
    fetch.mockResolvedValueOnce(ok(binding)).mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }));
    await expect(authorizeDispatchPlan(read(), part, details, noSignal(), () => true, reserve)).rejects.toMatchObject({ status: 403 });
    expect(reserve).not.toHaveBeenCalled();
    expect(fetch.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);
  });

  it('matches a used plan to its original work request and refuses a different working directory or session', async () => {
    const details = (await load())!;
    const used = { ...nowPlan(), status: 'used' as const, workRequestId: 'stored-work' };
    const work = {
      id: 'stored-work', requestId, tracking: 'direct', sourceKind: 'conversation', sourceConversationId: conversationId, sourceMessageId: original.id,
      target, brief: { instruction: original.content, scope: details.scope, acceptance: details.acceptance, attachments: [] },
      attempts: [{ sessionId }],
    };
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    fetch.mockResolvedValueOnce(ok(work)).mockResolvedValueOnce(ok({ ...work, target: { ...target, path: '/other' } }))
      .mockResolvedValueOnce(ok({ ...work, attempts: [{ sessionId: 'another-session' }] }));
    await expect(verifyPlanWorkRequest(read(), part, used, details, noSignal())).resolves.toMatchObject({ id: work.id });
    await expect(verifyPlanWorkRequest(read(), part, used, details, noSignal())).resolves.toBeNull();
    await expect(verifyPlanWorkRequest(read(), part, used, details, noSignal())).resolves.toBeNull();
  });
});
