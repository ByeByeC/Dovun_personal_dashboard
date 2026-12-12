import { createHash } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMessageEvent, parseExternalParts, toolPreview, type ChatMessage, type HarnessDispatchPlanPart } from '@/chat.js';
import { setCsrfToken } from '@/lib/api.js';
import { workspaceReadBoundary } from './workspace-read-boundary.js';
import { dispatchClaimed, reserveDispatchClaim } from './harness-dispatch-claims.js';
import { authorizeDispatchPlan, dispatchClaimKey, findDispatchSource, readDispatchPlan, verifyDispatchPreview, type DispatchPlan, type DispatchPreview } from './harness-dispatch-plan.js';

vi.mock('@/lib/task-editor-runtime.js', () => ({ isEditorRuntimeActive: (scope: string) => scope === 'local-owner/workspace' }));
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const conversationId = 'original-chat';
const runId = 'original-run';
const sessionId = 'original-native-session';
const stamp = '2026-12-10T06:00:00.000Z';
const context = {
  schemaVersion: 3, page: 'chat', scope: { kind: 'topic', topicId: 'original-list' }, taskId: null, materialId: 'selected-doc',
  selectedTaskIds: [], taskFilter: null, timeZone: 'UTC', referencedApprovalId: null, identityId: 'work',
  label: 'Original reference', section: null, mode: 'pinned', taskRevision: null, materialRevision: 7, materialVersionMode: 'historical',
  selectedMaterialIds: [], pageState: {}, attachments: [],
} as const;
const selection = { id: 'selected-excerpt', kind: 'selection', materialId: 'selected-doc', materialRevision: 3,
  title: 'Selected source', text: '精确选中的原文', unsaved: false } as const;
const original = {
  id: 'source-user', role: 'user', createdAt: stamp,
  content: `请续接原会话 ${sessionId} 核对数据。 ${'保留完整工作交代。'.repeat(90)}`,
  context: { ...context, selectedTaskIds: [], selectedMaterialIds: [], attachments: [selection] },
} satisfies ChatMessage;
const operationId = 'dispatch-' + digest(conversationId + '\0' + original.id).slice(0, 40);
const target: DispatchPreview['target'] = {
  nodeId: 'owner-computer', nodeName: '本机电脑', locationId: 'verified-project', projectName: '目标项目', projectId: 'project',
  kind: 'project', path: '/synthetic/project', registeredCwd: '/synthetic/project', harness: 'codex', pairingRevision: 2,
  label: '本机电脑 · 目标项目',
};
const part: HarnessDispatchPlanPart = {
  schemaVersion: 1, type: 'harness_dispatch', id: 'proposed-card', planId: 'owner-plan', conversationId, requestId: operationId,
  instruction: original.content.slice(0, 500), targetLabel: target.label, status: 'pending_authorization',
};
const assistant: ChatMessage = { id: 'assistant', runId, role: 'assistant', content: '提议', parts: [part] };
const preview: DispatchPreview = {
  source: {
    conversationId, messageId: original.id, runId, scope: original.context.scope, contextMode: 'pinned', taskId: null,
    binding: { scopeType: 'topic', scopeId: 'original-list', projectId: target.projectId!, updatedAt: stamp },
    contentHash: digest(JSON.stringify({ content: original.content, createdAt: stamp, role: 'user' })),
  },
  target,
  continuation: { sessionId, nativeThreadId: 'real-thread', epoch: 3, registeredCwd: target.registeredCwd },
  brief: { version: 1, instruction: original.content, scope: '说明范围', acceptance: '检查结果',
    attachments: [{ type: 'material', id: selection.materialId, revision: selection.materialRevision, hash: 'a'.repeat(64),
      title: selection.title, content: selection.text, selectionId: selection.id }], truncated: false, capturedAt: stamp },
  sendText: original.content + '\n\n范围：说明范围\n\n验收：检查结果\n\n【附件：Selected source】\n' + selection.text,
};
const nowPlan = () => ({
  planId: part.planId, operationId, conversationId, workspaceId: 'workspace', status: 'pending' as const, preview,
  planHash: 'b'.repeat(64), workRequestId: null, expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
const read = () => ({ scope: 'local-owner/workspace', generation: workspaceReadBoundary.get().generation });
const signal = () => new AbortController().signal;
const endpoint = '/api/v1/work-dispatch-plans/' + part.planId;
const scopedEndpoint = endpoint + '?conversationId=' + conversationId;
const binding = { mode: 'local', bound: false, workspaceId: 'workspace' };
const ok = (data: unknown) => Response.json({ data });

beforeEach(() => {
  setCsrfToken('synthetic-owner-csrf');
  workspaceReadBoundary.invalidate();
  workspaceReadBoundary.observeStatus(workspaceReadBoundary.get().generation, binding);
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => { setCsrfToken(''); vi.unstubAllGlobals(); });

describe('owner authorization of the frozen preview', () => {
  it('reads a conversation-scoped preview without dispatch and confirms the exact original row, scope and selection revision', async () => {
    const plan = nowPlan();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => ok(plan));
    vi.stubGlobal('fetch', fetch);
    expect(parseExternalParts(JSON.stringify([part, { ...part, workRequestId: 'another' }]))).toEqual([part]);
    expect(applyMessageEvent([original], { type: 'external_prompt', messageId: assistant.id, part })[1]).toMatchObject({ id: assistant.id, parts: [part] });
    expect(toolPreview('dispatch_harness', {}, { success: true, data: { status: 'pending_authorization' } })).not.toBe(
      toolPreview('dispatch_harness', {}, { success: true, data: { status: 'started' } }),
    );
    const loaded = await readDispatchPlan(read(), part, conversationId, signal());
    expect(fetch.mock.calls.map(([path, init]) => [path, init?.method, init?.cache])).toEqual([[scopedEndpoint, undefined, 'no-store']]);
    expect(loaded).toEqual(plan);
    const neighbor = { ...original, id: 'later-unrelated-user', content: part.instruction + '追加无关内容' };
    expect(findDispatchSource(preview, assistant, [original, neighbor, assistant])).toBe(original);
    expect(findDispatchSource(preview, assistant, [neighbor, assistant])).toBeUndefined();
    await expect(verifyDispatchPreview(plan, original, assistant, signal())).resolves.toBe(true);
    await expect(verifyDispatchPreview(plan, { ...original, content: original.content + '新内容' }, assistant, signal())).resolves.toBe(false);
    await expect(verifyDispatchPreview(plan, { ...original, createdAt: '2026-12-10T06:00:01.000Z' }, assistant, signal())).resolves.toBe(false);
    await expect(verifyDispatchPreview(plan, { ...original, context: { ...original.context, scope: { kind: 'inbox' } } }, assistant, signal())).resolves.toBe(false);
    const wrongRevision = { ...selection, materialRevision: 7 };
    await expect(verifyDispatchPreview(plan, { ...original, context: { ...original.context, attachments: [wrongRevision] } }, assistant, signal())).resolves.toBe(false);
    await expect(verifyDispatchPreview(plan, { ...original, context: { ...original.context, attachments: [] } }, assistant, signal())).resolves.toBe(false);
  });

  it('rejects an altered target directory or incomplete preview and never reads another conversation', async () => {
    const plan = nowPlan();
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    await expect(readDispatchPlan(read(), part, 'different-chat', signal())).rejects.toThrow('source conversation changed');
    expect(fetch).not.toHaveBeenCalled();
    for (const candidate of [
      { ...plan, preview: null },
      { ...plan, preview: { ...preview, sendText: undefined } },
      { ...plan, preview: { ...preview, target: { ...target, registeredCwd: '/wrong' } } },
      { ...plan, preview: { ...preview, continuation: { ...preview.continuation, nativeThreadId: '' } } },
      { ...plan, preview: { ...preview, brief: { ...preview.brief, attachments: [{ ...preview.brief.attachments[0], revision: undefined }] } } },
      { ...plan, workspaceId: 'other-workspace' },
    ]) {
      fetch.mockResolvedValueOnce(ok(candidate));
      await expect(readDispatchPlan(read(), part, conversationId, signal())).rejects.toThrow('Unrecognized');
    }
  });

  it('fences concurrent claims and sends only the viewed proof and original conversation using the owner CSRF', async () => {
    const plan = nowPlan();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (path, init) => {
      if (path === '/api/v1/sync/status') return ok(binding);
      if (path === scopedEndpoint) return ok(plan);
      if (path === endpoint + '/authorize' && init?.method === 'POST') throw new TypeError('response lost');
      throw new Error(String(path));
    });
    vi.stubGlobal('fetch', fetch);
    const submit = () => authorizeDispatchPlan(read(), part, plan, signal(), () => true, reserveDispatchClaim);
    await Promise.all([submit(), submit()]);
    await submit();
    const posts = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0][0]).toBe(endpoint + '/authorize');
    expect(JSON.parse(String(posts[0][1]?.body))).toEqual({ conversationId, planHash: plan.planHash });
    expect(new Headers(posts[0][1]?.headers).get('X-CSRF-Token')).toBe('synthetic-owner-csrf');
    expect(await dispatchClaimed(dispatchClaimKey(read(), plan))).toBe(true);
  });

  it('stops before reserving on drift, revoked owner, an expired plan or cancellation', async () => {
    const plan = nowPlan();
    const reserve = vi.fn(async () => true);
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    const submit = (active = () => true) => authorizeDispatchPlan(read(), part, plan, signal(), active, reserve);
    fetch.mockResolvedValueOnce(ok({ ...binding, bound: true }));
    await expect(submit()).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
    workspaceReadBoundary.observeStatus(workspaceReadBoundary.get().generation, binding);
    fetch.mockResolvedValueOnce(ok({ mode: 'local' }));
    await expect(submit()).rejects.toThrow('Unrecognized local owner status');
    fetch.mockResolvedValueOnce(ok(binding)).mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }));
    await expect(submit()).rejects.toMatchObject({ status: 403 });
    for (const shifted of [
      { ...plan, planHash: 'c'.repeat(64) },
      { ...plan, preview: { ...preview, sendText: preview.sendText + '\nNew content' } },
    ]) {
      fetch.mockResolvedValueOnce(ok(binding)).mockResolvedValueOnce(ok(shifted));
      await expect(submit()).rejects.toThrow('confirmation changed');
    }
    fetch.mockResolvedValueOnce(ok(binding)).mockResolvedValueOnce(ok({ ...plan, status: 'expired', preview: null }));
    await expect(submit()).resolves.toBe('checked');
    await expect(submit(() => false)).rejects.toMatchObject({ name: 'AbortError' });
    expect(reserve).not.toHaveBeenCalled();
    expect(fetch.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);
  });

  it('does not POST if the app leaves the source visit while its claim is being stored', async () => {
    const plan = nowPlan();
    let active = true;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(ok(binding)).mockResolvedValueOnce(ok(plan));
    vi.stubGlobal('fetch', fetch);
    const reserve = async () => { active = false; return true; };
    await expect(authorizeDispatchPlan(read(), part, plan, signal(), () => active, reserve)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch.mock.calls).toHaveLength(2);
    expect(fetch.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);
  });

  it('recovers a used legacy card only from its scoped workRequestId and retains an unverified receipt state', async () => {
    const { conversationId: _conversationId, ...oldPart } = part;
    const plan = nowPlan();
    const used: DispatchPlan = { ...plan, status: 'used', preview: null, workRequestId: 'original-work' };
    const unverified: DispatchPlan = { ...plan, status: 'unverified', preview: null, workRequestId: null };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok(used))
      .mockResolvedValueOnce(ok({ ...used, workRequestId: null }))
      .mockResolvedValueOnce(ok(unverified))
      .mockResolvedValueOnce(ok(plan));
    vi.stubGlobal('fetch', fetch);
    await expect(readDispatchPlan(read(), oldPart, conversationId, signal())).resolves.toEqual(used);
    await expect(readDispatchPlan(read(), oldPart, conversationId, signal())).rejects.toThrow('Unrecognized');
    await expect(readDispatchPlan(read(), oldPart, conversationId, signal())).resolves.toEqual(unverified);
    await expect(readDispatchPlan(read(), oldPart, conversationId, signal())).rejects.toThrow('Unrecognized');
    expect(fetch.mock.calls.every(([path, init]) => path === scopedEndpoint && init?.method !== 'POST')).toBe(true);
  });
});
