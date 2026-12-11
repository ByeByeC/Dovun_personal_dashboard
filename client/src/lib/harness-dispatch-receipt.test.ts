import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyMessageEvent, parseExternalParts, type HarnessDispatchReceiptPart } from '@/chat.js';
import { workspaceReadBoundary } from './workspace-read-boundary.js';
import { loadDispatchReceipt, projectDispatchReceipt, verifyDispatchSession } from './harness-dispatch-receipt.js';

vi.mock('@/lib/task-editor-runtime.js', () => ({ isEditorRuntimeActive: (scope: string) => scope === 'owner/workspace' }));
const part: HarnessDispatchReceiptPart = {
  schemaVersion: 1, type: 'harness_dispatch', id: 'part-1', workRequestId: 'work-1', requestId: 'request-1',
  targetLabel: 'Computer', instruction: 'Frozen work', status: 'started',
};
const original = {
  id: 'attempt-1', sessionId: 'original', commandId: 'command-1', nativeThreadId: 'native-1',
  evidence: { nativeTurnId: 'turn-1', turnStatus: 'completed' },
  receipt: {
    status: 'completed', source: 'harness_command', attemptId: 'attempt-1', commandId: 'command-1',
    sessionId: 'original', epoch: 4, turnId: 'turn-1', turnStatus: 'completed', detail: 'Original result',
  },
} as const;
const response = {
  id: 'work-1', requestId: 'request-1', tracking: 'direct', receipt: original.receipt, attempts: [original],
};
const live = { id: 'original', epoch: 4, threadId: 'native-1', harness: 'codex', status: 'ready' };
const read = () => ({ scope: 'owner/workspace', generation: workspaceReadBoundary.get().generation });
const signal = () => new AbortController().signal;
const success = (data: unknown) => Response.json({ data });

afterEach(() => { workspaceReadBoundary.invalidate(); vi.unstubAllGlobals(); });

describe('original Harness dispatch receipt', () => {
  it('reads stored and streamed parts on the actual assistant message, including when the row has yet to arrive', () => {
    expect(parseExternalParts(JSON.stringify([part, { ...part, requestId: undefined }]))).toEqual([part]);
    const messages = applyMessageEvent([{ id: 'previous', role: 'assistant', content: 'Previous' }], {
      type: 'external_prompt', messageId: 'actual-row', runId: 'actual-run', part,
    });
    expect(messages[0].parts).toBeUndefined();
    expect(messages[1]).toMatchObject({ id: 'actual-row', runId: 'actual-run', parts: [part] });
  });

  it('does not display completion from a request projection or evidence for another attempt', () => {
    expect(projectDispatchReceipt(part, response)).toMatchObject({ status: 'completed', session: { id: 'original' } });
    const absent = { ...original, evidence: null };
    const differentTurn = { ...original, receipt: { ...original.receipt, turnId: 'different', detail: 'stale success' } };
    expect(projectDispatchReceipt(part, { ...response, attempts: [absent] })).toMatchObject({ status: 'unknown' });
    expect(projectDispatchReceipt(part, { ...response, attempts: [differentTurn] }).detail).toBeUndefined();
    const other = { ...original, id: 'attempt-2', receipt: { ...original.receipt, attemptId: 'attempt-2' as const } };
    expect(projectDispatchReceipt(part, { ...response, attempts: [original, other] })).toEqual({ status: 'unknown' });
    expect(projectDispatchReceipt({ ...part, attemptId: original.id }, { ...response, receipt: other.receipt, attempts: [original, other] }).session?.attemptId).toBe(original.id);
    expect(projectDispatchReceipt(part, { ...response, tracking: 'activity' })).toEqual({ status: 'unknown' });
  });

  it('re-reads receipt then verifies the original session over the owner GET route without dispatching', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(success(response)).mockResolvedValueOnce(success(live));
    vi.stubGlobal('fetch', fetch);
    const picked = projectDispatchReceipt(part, response).session!;
    await expect(verifyDispatchSession(read(), part, picked, signal(), () => true)).resolves.toEqual({ id: live.id, harness: live.harness });
    expect(fetch.mock.calls.map(([path, init]) => [path, init?.method, init?.cache])).toEqual([
      ['/api/v1/work-requests/work-1/receipt', undefined, 'no-store'],
      ['/api/v1/harness-sessions/original', undefined, 'no-store'],
    ]);
  });

  it('uses no session route after a new attempt, scope change or cancellation and rejects an unauthorized session', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    const picked = projectDispatchReceipt(part, response).session!;
    fetch.mockResolvedValueOnce(success({ ...response, attempts: [] }));
    await expect(verifyDispatchSession(read(), part, picked, signal(), () => true)).resolves.toBeNull();
    await expect(verifyDispatchSession(read(), part, picked, signal(), () => false)).resolves.toBeNull();
    const stale = read();
    workspaceReadBoundary.invalidate();
    await expect(loadDispatchReceipt(stale, part, signal())).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(success(response)).mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }));
    await expect(verifyDispatchSession(read(), part, picked, signal(), () => true)).rejects.toMatchObject({ status: 403 });
  });

  it('keeps the original panel closed if the owner read returns a stale or unestablished native session', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    const picked = projectDispatchReceipt(part, response).session!;
    for (const session of [{ ...live, epoch: 5 }, { ...live, threadId: '' }, { ...live, status: 'creating' }]) {
      fetch.mockResolvedValueOnce(success(response)).mockResolvedValueOnce(success(session));
      await expect(verifyDispatchSession(read(), part, picked, signal(), () => true)).resolves.toBeNull();
    }
  });
});
