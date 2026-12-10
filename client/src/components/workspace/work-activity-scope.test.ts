import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { networkApiMutation, setCsrfToken } from '@/lib/api.js';
import { chatSourceEvent, type ChatSourceRequest } from '@/lib/chat-source-navigation.js';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';
import {
  activityProblem, loadWorkActivityDetail, loadWorkActivityPage, openWorkActivitySource, workActivityHistoryOptions, workActivityScopeIsCurrent,
} from './work-activity-api.js';

const editor = vi.hoisted(() => ({ scope: 'owner-A' }));
vi.mock('@/lib/task-editor-runtime.js', () => ({
  isEditorRuntimeActive: (scope: string) => scope === editor.scope,
  useEditorRuntime: () => ({ scopeKey: editor.scope }),
}));

const success = (data: unknown) => Response.json({ data, error: null });
const failure = (status: number, code?: string) => Response.json({ code, error: 'Synthetic read failed' }, { status });
const reader = () => ({ scope: editor.scope, generation: workspaceReadBoundary.get().generation });
const signal = () => new AbortController().signal;
const local = { mode: 'local', bound: false, workspaceId: null };
const bound = { mode: 'local', bound: true, workspaceId: 'hub' };
const activityPage = { items: [], nextCursor: null };
const api = (path: string) => networkApiMutation(path);
const mocked = vi.fn<typeof fetch>();

function deferredResponse() {
  let finish!: (value: Response) => void;
  const response = new Promise<Response>((resolve) => { finish = resolve; });
  return { response, finish };
}

beforeEach(() => {
  editor.scope = 'owner-A';
  setCsrfToken('');
  setCsrfToken('owner-A-cookie-proof');
  mocked.mockReset();
  vi.stubGlobal('fetch', mocked);
});

afterEach(() => {
  vi.unstubAllGlobals();
  workspaceReadBoundary.invalidate();
});

describe('activity query workspace authorization', () => {
  it('discards in-flight pages, details and legacy history during bind, and uses fresh authorization after unbind', async () => {
    const pending = deferredResponse();
    const binding = deferredResponse();
    mocked.mockImplementation(async (input) => {
      const path = String(input);
      if (path === '/api/v1/sync/status') return success(local);
      if (path === '/api/v1/sync/bind') return binding.response;
      if (path.startsWith('/api/v1/work-activities')) return pending.response.then((response) => response.clone());
      throw new Error(path);
    });
    await api('/api/v1/sync/status');
    const old = reader();
    expect(workActivityScopeIsCurrent(old)).toBe(true);
    const oldViews = Promise.allSettled([
      loadWorkActivityPage(old, null, signal()),
      loadWorkActivityPage(old, 'old-cursor', signal()),
      loadWorkActivityDetail(old, 'old-id', signal()),
      workActivityHistoryOptions({ ...old, id: 'old-id' }).queryFn({ signal: signal() }),
    ]);
    await vi.waitFor(() => expect(mocked).toHaveBeenCalledTimes(5));
    const bindingRequest = networkApiMutation('/api/v1/sync/bind', { method: 'POST' });
    expect(workActivityScopeIsCurrent(old)).toBe(false);
    pending.finish(success(activityPage));
    const discarded = await oldViews;
    expect(discarded).toEqual(Array.from({ length: 4 }, () => ({
      status: 'rejected', reason: expect.objectContaining({ code: 'WORKSPACE_CHANGED' }),
    })));

    binding.finish(success({ url: 'https://fixture.invalid' }));
    await bindingRequest;
    expect(workActivityScopeIsCurrent(reader())).toBe(false);
    mocked.mockResolvedValueOnce(success(bound));
    await api('/api/v1/sync/status');
    expect(workActivityScopeIsCurrent(reader())).toBe(false);

    // Model an unbind notification without starting a sync service. The next status
    // response, rather than the mutation response, verifies the local workspace.
    mocked.mockResolvedValueOnce(success({}));
    await networkApiMutation('/api/v1/sync/unbind', { method: 'POST' });
    expect(workActivityScopeIsCurrent(reader())).toBe(false);
    mocked.mockResolvedValueOnce(success(local));
    await api('/api/v1/sync/status');
    const resumed = reader();
    expect(resumed.generation).toBeGreaterThan(old.generation);
    expect(workActivityScopeIsCurrent(resumed)).toBe(true);
    await expect(loadWorkActivityPage(old, 'old-cursor', signal())).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' });
    mocked.mockResolvedValueOnce(success(activityPage));
    await expect(loadWorkActivityPage(resumed, null, signal())).resolves.toEqual(activityPage);
    expect(mocked).toHaveBeenLastCalledWith('/api/v1/work-activities', expect.objectContaining({ cache: 'no-store' }));
  });

  it('ignores a late status or 401 from a different owner and preserves the new owner session', async () => {
    const oldStatus = deferredResponse();
    const oldActivity = deferredResponse();
    const expiration = vi.fn();
    const browser = new EventTarget();
    browser.addEventListener('workspace-session-expired', expiration);
    vi.stubGlobal('window', browser);

    mocked.mockResolvedValueOnce(success(local));
    await api('/api/v1/sync/status');
    const old = reader();
    mocked.mockImplementationOnce(() => oldStatus.response).mockImplementationOnce(() => oldActivity.response);
    const pendingStatus = api('/api/v1/sync/status');
    const pendingActivity = loadWorkActivityDetail(old, 'old-id', signal()).catch((error) => error);
    await vi.waitFor(() => expect(mocked).toHaveBeenCalledTimes(3));

    setCsrfToken('owner-B-cookie-proof');
    editor.scope = 'owner-B';
    mocked.mockResolvedValueOnce(success(local));
    await api('/api/v1/sync/status');
    const current = reader();
    oldStatus.finish(success(bound));
    oldActivity.finish(failure(401, 'AUTH_REQUIRED'));
    await pendingStatus;
    expect(await pendingActivity).toMatchObject({ status: 401 });
    expect(expiration).not.toHaveBeenCalled();
    expect(workActivityScopeIsCurrent(current)).toBe(true);
    expect(workActivityScopeIsCurrent(old)).toBe(false);
  });

  it.each([[403, 'FORBIDDEN'], [502, 'SYNC_AUTH_FAILED']] as const)(
    'revokes all views in the current scope on %s %s',
    async (status, code) => {
      mocked.mockResolvedValueOnce(success(local));
      await api('/api/v1/sync/status');
      const authorized = reader();
      mocked.mockResolvedValueOnce(failure(status, code));
      await expect(loadWorkActivityPage(authorized, 'next-cursor', signal())).rejects.toMatchObject({ code });
      expect(workspaceReadBoundary.get().denial).toBe('permission');
      expect(workActivityScopeIsCurrent(authorized)).toBe(false);
      expect(workActivityScopeIsCurrent(reader())).toBe(false);
      // A status refresh for the same binding is neither a new owner nor fresh permission.
      mocked.mockResolvedValueOnce(success(local));
      await api('/api/v1/sync/status');
      expect(workActivityScopeIsCurrent(reader())).toBe(false);
    },
  );

  it('requires a successful status read after 5xx, and permits explicit retry of a transient collection error', async () => {
    mocked.mockResolvedValueOnce(failure(503));
    const firstStatus = await api('/api/v1/sync/status').catch((error) => error);
    expect(activityProblem(firstStatus)).toBe('failed');
    expect(workActivityScopeIsCurrent(reader())).toBe(false);
    mocked.mockResolvedValueOnce(success(local));
    await api('/api/v1/sync/status');
    const checked = reader();
    mocked.mockResolvedValueOnce(failure(503));
    const firstPage = await loadWorkActivityPage(checked, null, signal()).catch((error) => error);
    expect(activityProblem(firstPage, true)).toBe('failed');
    mocked.mockResolvedValueOnce(success(activityPage));
    await expect(loadWorkActivityPage(checked, null, signal())).resolves.toEqual(activityPage);
    expect(mocked).toHaveBeenCalledTimes(4);
  });

  it('invalidates on a verified identity change without remounting the editor', async () => {
    mocked.mockResolvedValueOnce(success({ ...local, workspaceId: 'local-A' }));
    await api('/api/v1/sync/status');
    const previous = reader();
    mocked.mockResolvedValueOnce(success({ ...local, workspaceId: 'local-B' }));
    await api('/api/v1/sync/status');
    expect(workActivityScopeIsCurrent(previous)).toBe(false);
    expect(workActivityScopeIsCurrent(reader())).toBe(true);
  });
});

const exactSource = { kind: 'conversation', conversationId: 'before-page', messageId: 'the-original-message' } as const;
const activity = {
  id: 'activity-1', sourceAvailable: true, sourceKind: 'conversation',
  sourceConversationId: exactSource.conversationId, sourceMessageId: exactSource.messageId,
  requests: [],
};

it('reads the exact activity first and waits for the receiving App to focus its original message', async () => {
  mocked.mockResolvedValueOnce(success(local));
  await api('/api/v1/sync/status');
  mocked.mockResolvedValueOnce(success(activity));
  const targetWindow = new EventTarget();
  const wrongWindow = new EventTarget();
  const wrongListener = vi.fn();
  wrongWindow.addEventListener(chatSourceEvent, wrongListener);
  let request: ChatSourceRequest | undefined;
  targetWindow.addEventListener(chatSourceEvent, (event) => {
    event.preventDefault();
    request = (event as CustomEvent<ChatSourceRequest>).detail;
  });
  const openTask = vi.fn();
  const settled = vi.fn();
  const opened = openWorkActivitySource(reader(), activity.id, exactSource, signal(), openTask, targetWindow).then(settled);
  await vi.waitFor(() => expect(request?.target).toEqual({ scope: editor.scope, conversationId: exactSource.conversationId, messageId: exactSource.messageId }));
  expect(mocked.mock.calls.map(([path]) => path)).toEqual(['/api/v1/sync/status', '/api/v1/work-activities/activity-1']);
  expect(wrongListener).not.toHaveBeenCalled();
  expect(openTask).not.toHaveBeenCalled();
  expect(settled).not.toHaveBeenCalled();
  request!.finish('opened');
  await opened;
  expect(settled).toHaveBeenCalledWith('opened');
  expect(mocked.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
});

it('never dispatches from stale scope, changed source IDs, cancelled or deleted source', async () => {
  mocked.mockResolvedValueOnce(success(local));
  await api('/api/v1/sync/status');
  const read = reader();
  const host = new EventTarget();
  const openTask = vi.fn();
  const handler = vi.fn((event: Event) => {
    event.preventDefault();
    (event as CustomEvent<ChatSourceRequest>).detail.finish('cancelled');
  });
  host.addEventListener(chatSourceEvent, handler);
  mocked.mockResolvedValueOnce(success({ ...activity, sourceMessageId: 'another-message' }));
  await expect(openWorkActivitySource(read, activity.id, exactSource, signal(), openTask, host)).resolves.toBe('unavailable');
  mocked.mockResolvedValueOnce(failure(404));
  await expect(openWorkActivitySource(read, activity.id, exactSource, signal(), openTask, host)).rejects.toMatchObject({ status: 404 });
  expect(handler).not.toHaveBeenCalled();
  mocked.mockResolvedValueOnce(success(activity));
  await expect(openWorkActivitySource(read, activity.id, exactSource, signal(), openTask, host)).resolves.toBe('cancelled');
  expect(handler).toHaveBeenCalledTimes(1);
  setCsrfToken('owner-B-cookie-proof');
  await expect(openWorkActivitySource(read, activity.id, exactSource, signal(), openTask, host)).resolves.toBe('cancelled');
  expect(handler).toHaveBeenCalledTimes(1);
  expect(openTask).not.toHaveBeenCalled();
  expect(mocked).toHaveBeenCalledTimes(4);
});
