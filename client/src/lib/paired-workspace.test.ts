import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.fn();
beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('fetch', native.mockReset());
  vi.stubGlobal('location', new URL('https://wwa.cby.red/'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('workspace selected before App startup', () => {
  it('copies only successful writes into the issuing connection and never retries a write on cache failure', async () => {
    const { setPairedFetch } = await import('./paired-workspace.js');
    const { networkApiMutation } = await import('./api.js');
    const result = { data: { id: 'one', title: 'from Mac' }, error: null };
    const original = vi.fn().mockRejectedValue(new Error('storage full'));
    const replacement = vi.fn().mockResolvedValue(undefined);
    let active = original;
    const send = vi.fn().mockImplementation(async () => {
      active = replacement;
      return Response.json(result);
    });
    setPairedFetch(send, 'mac', () => active);
    const write = { method: 'POST', body: JSON.stringify({ title: 'draft' }) };
    await expect(networkApiMutation('/api/tasks', write)).resolves.toEqual(result);
    expect(send).toHaveBeenCalledTimes(1);
    expect(original).toHaveBeenCalledWith('POST', '/api/tasks', result.data);
    await networkApiMutation('/api/tasks/one');
    send.mockResolvedValueOnce(Response.json(result, { status: 409 }));
    await expect(networkApiMutation('/api/tasks', write)).rejects.toMatchObject({ status: 409 });
    send.mockResolvedValueOnce(Response.json({ ...result, error: 'not accepted' }));
    await networkApiMutation('/api/tasks', write);
    const controller = new AbortController();
    send.mockImplementationOnce(async () => { controller.abort(); return Response.json(result); });
    await networkApiMutation('/api/tasks', { ...write, signal: controller.signal });
    expect(replacement).not.toHaveBeenCalled();
    expect(original).toHaveBeenCalledTimes(1);
    expect(native).not.toHaveBeenCalled();
  });

  it('keeps direct Web credentials, event source and storage keys in the unpaired App', async () => {
    class DirectEvents { constructor(readonly url: string, readonly options?: EventSourceInit) {} }
    vi.stubGlobal('EventSource', DirectEvents);
    const { workspaceFetch, workspaceKey } = await import('./paired-workspace.js');
    const { workspaceEvents } = await import('./workspace-events.js');
    native.mockResolvedValue(new Response('private'));
    await workspaceFetch('/api/topics', { credentials: 'include' });
    expect(native).toHaveBeenCalledWith('/api/topics', { credentials: 'include' });
    expect(workspaceKey('dovun.selectedTopic')).toBe('dovun.selectedTopic');
    expect(workspaceEvents('/api/v1/events', { withCredentials: true })).toBeInstanceOf(DirectEvents);
  });

  it('sends binary bodies and workspace headers to the computer without private Hub credentials', async () => {
    const { setPairedFetch, workspaceFetch, pairedWorkspace } = await import('./paired-workspace.js');
    const fetcher = vi.fn(async (request: Request) => {
      expect(request.method).toBe('PUT');
      expect(request.url).toBe('https://wwa.cby.red/api/v1/library/uploads/id/content');
      expect(request.credentials).toBe('omit');
      expect(request.redirect).toBe('error');
      expect(request.cache).toBe('no-store');
      expect(Object.fromEntries(request.headers)).toEqual({
        'content-type': 'application/octet-stream', 'x-dovun-workspace-id': 'computer', 'x-dovun-language': 'zh-CN',
      });
      expect(Array.from(new Uint8Array(await request.arrayBuffer()))).toEqual([0, 128, 255]);
      return new Response('ok');
    });
    setPairedFetch(fetcher, 'paired-device-1');
    expect(pairedWorkspace()).toBe('paired-device-1');
    expect(() => setPairedFetch(fetcher, 'paired-device-2')).toThrow('WORKSPACE_SCOPE_CHANGED');
    const response = await workspaceFetch('/api/v1/library/uploads/id/content', {
      method: 'PUT', credentials: 'include', body: Uint8Array.of(0, 128, 255),
      headers: {
        'Content-Type': 'application/octet-stream', 'X-Dovun-Workspace-Id': 'computer', 'X-Dovun-Language': 'zh-CN',
        'X-CSRF-Token': 'private', Cookie: 'private', Authorization: 'private',
      },
    });
    expect(await response.text()).toBe('ok');
    expect(native).not.toHaveBeenCalled();
  });

  it('rejects foreign, credential-bearing or cancelled requests and never retries against the private origin', async () => {
    const { setPairedFetch, workspaceFetch } = await import('./paired-workspace.js');
    const fetcher = vi.fn().mockRejectedValue(new Error('computer offline'));
    setPairedFetch(fetcher, 'pair');
    for (const path of ['https://other.invalid/api/tasks', 'https://a@wwa.cby.red/api/tasks', '/api/../index.html', '/api/tasks?ownerKey=invalid', '/api/tasks#private']) {
      await expect(workspaceFetch(path)).rejects.toThrow();
    }
    await expect(workspaceFetch('/api/tasks', { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(workspaceFetch('/api/tasks', { method: 'POST' })).rejects.toThrow('computer offline');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(native).not.toHaveBeenCalled();
  });

  it('keeps a same-tab scan from reporting a new view to the previous private workspace', async () => {
    const { noteProductUsage, flushProductUsage } = await import('./product-usage-browser.js');
    location.hash = '#invite=test';
    await noteProductUsage({ route: 'today', chatOpen: false, desktop: false, visible: true });
    await flushProductUsage();
    expect(native).not.toHaveBeenCalled();
  });

  it('reads fragmented named events, resumes with the cursor and cancels the active stream', async () => {
    const { setPairedFetch } = await import('./paired-workspace.js');
    const { workspaceEvents } = await import('./workspace-events.js');
    const bytes = new TextEncoder().encode('retry: 1000\r\nid: 723\r\nevent: change\r\ndata: 新\r\ndata: 行\r\n\r\n');
    const requests: Request[] = [];
    const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setPairedFetch(async request => {
      requests.push(request);
      return new Response(new ReadableStream({ start(controller) {
        if (requests.length === 1) {
          for (const b of bytes) controller.enqueue(Uint8Array.of(b));
          controller.close();
        }
      } }), { headers });
    }, 'pair');
    const stream = workspaceEvents('/api/v1/events');
    const received: string[] = [];
    stream.addEventListener('change', e => received.push(e.lastEventId + ':' + e.data));
    await new Promise<void>(resolve => { stream.onerror = () => resolve(); });
    expect(received).toEqual(['723:新\n行']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests.length).toBe(2);
    expect(requests[1]?.headers.get('Last-Event-ID')).toBe('723');
    stream.close();
    expect(requests[1]?.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toHaveLength(2);
    expect(native).not.toHaveBeenCalled();
  });

  it('does not migrate, overwrite or submit old private Web drafts, pending commands or replica state', async () => {
    const { setPairedFetch, workspaceKey } = await import('./paired-workspace.js');
    const rows = new Map([
      ['dovun.conversationId', 'old-chat'], ['dovun.pendingRequestBody', 'old-pending'],
      ['dovun.offline.scope', 'old-workspace'], ['todo.capture.inbox.inbox.root', 'old-title'],
      ['todo.capture.inbox.root', 'older-title'], ['harness-pending', '"old-message"'],
    ]);
    const original = new Map(rows);
    const storage = {
      getItem: (key: string) => rows.get(key) ?? null,
      setItem: (key: string, value: string) => { rows.set(key, value); },
      removeItem: (key: string) => { rows.delete(key); },
    } as Storage;
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('localStorage', storage);
    setPairedFetch(native, 'pair-a');
    const { createChatStorage } = await import('./chat-storage.js');
    const { captureDraftKey, readCaptureDraft } = await import('./todo.js');
    const { readHarnessDraft, writeHarnessDraft } = await import('./harness-image-drafts.js');
    const { enableBrowserReplica, restoreOfflineBrowserReplica, browserReplica } = await import('./offline-runtime.js');
    const chat = createChatStorage(workspaceKey('paired-actor'), storage);
    expect(chat.get('conversationId')).toBeNull();
    expect(chat.hasLegacyPending()).toBe(false);
    chat.set('conversationId', 'mac-chat');
    expect(chat.get('conversationId')).toBe('mac-chat');
    expect(await readHarnessDraft('harness-pending')).toBeNull();
    writeHarnessDraft('harness-pending', 'mac-message');
    expect(await readHarnessDraft('harness-pending')).toBe('mac-message');
    expect(readCaptureDraft(storage, 'inbox', null, null)).toBe('');
    storage.setItem(captureDraftKey('inbox', null, null), 'mac-title');
    expect(readCaptureDraft(storage, 'inbox', null, null)).toBe('mac-title');
    expect(await restoreOfflineBrowserReplica(native)).toBeNull();
    await enableBrowserReplica('paired-actor', 'server', native);
    expect(browserReplica()).toBeNull();
    expect(rows.has('dovun.chatScope')).toBe(false);
    for (const [key, value] of original) expect(rows.get(key)).toBe(value);
    expect(native).not.toHaveBeenCalled();
    vi.resetModules();
    const other = await import('./paired-workspace.js');
    other.setPairedFetch(native, 'pair-b');
    expect(other.workspaceKey('paired-actor')).not.toBe(workspaceKey('paired-actor'));
    expect((await import('./todo.js')).readCaptureDraft(storage, 'inbox', null, null)).toBe('');
    expect(await (await import('./harness-image-drafts.js')).readHarnessDraft('harness-pending')).toBeNull();
  });

  it('only renders object URLs for protected image previews, then releases those URLs on close', async () => {
    const { setPairedFetch } = await import('./paired-workspace.js');
    setPairedFetch(async () => new Response(Uint8Array.of(1), { headers: { 'Content-Type': 'image/png' } }), 'pair');
    const { mountWorkspaceImage } = await import('./workspace-files.js');
    const image = { src: '', removeAttribute: vi.fn(), dispatchEvent: vi.fn() } as unknown as HTMLImageElement;
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const release = mountWorkspaceImage(image, '/api/v1/library/resources/image/original');
    expect(image.src).toBe('');
    await vi.waitFor(() => expect(image.src).toMatch(/^blob:/));
    release();
    expect(revoke).toHaveBeenCalledWith(image.src);
    expect(native).not.toHaveBeenCalled();
  });
});
