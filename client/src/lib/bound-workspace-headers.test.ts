import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentBoundWorkspaceHeaders } from './harness-dispatch-receipt.js';
import { boundWorkspaceHeaders, workspaceReadBoundary } from './workspace-read-boundary.js';

const status = (data: unknown, code = 200) => vi.fn(async (_url: string, _init?: RequestInit) =>
  new Response(JSON.stringify({ data, error: null }), { status: code, headers: { 'content-type': 'application/json' } }));

describe('the workspace a work write names', () => {
  afterEach(() => { vi.unstubAllGlobals(); workspaceReadBoundary.invalidate(); });

  it('is the bound workspace once the binding is known', () => {
    const boundary = workspaceReadBoundary;
    boundary.invalidate();
    expect(boundWorkspaceHeaders()).toEqual({});
    boundary.observeStatus(boundary.get().generation, { mode: 'local', bound: true, workspaceId: 'hub-workspace' });
    expect(boundWorkspaceHeaders()).toEqual({ 'X-Dovun-Workspace-Id': 'hub-workspace' });
    // While a binding change is under way no write names a workspace that may no longer be the bound one.
    const finish = boundary.beginBindingChange();
    expect(boundWorkspaceHeaders()).toEqual({});
    finish();
    boundary.observeStatus(boundary.get().generation, { mode: 'local', bound: false, workspaceId: null });
    expect(boundWorkspaceHeaders()).toEqual({});
  });

  it('is read again before a write when an invalidation or a reconnect cleared it', async () => {
    // Registering a key during the first confirmation emits a binding event, which clears the remembered binding.
    workspaceReadBoundary.invalidate();
    const fetchMock = status({ mode: 'local', bound: true, workspaceId: 'hub-workspace' });
    vi.stubGlobal('fetch', fetchMock);
    expect(await currentBoundWorkspaceHeaders()).toEqual({ 'X-Dovun-Workspace-Id': 'hub-workspace' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/api\/v1\/sync\/status$/);
    // The retry after the Hub owner's approval therefore still names the workspace, without asking again.
    expect(await currentBoundWorkspaceHeaders()).toEqual({ 'X-Dovun-Workspace-Id': 'hub-workspace' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('is left out when the desktop is unbound or its own server cannot be asked', async () => {
    workspaceReadBoundary.invalidate();
    vi.stubGlobal('fetch', status({ mode: 'local', bound: false, workspaceId: null }));
    expect(await currentBoundWorkspaceHeaders()).toEqual({});
    workspaceReadBoundary.invalidate();
    vi.stubGlobal('fetch', status(null, 503));
    expect(await currentBoundWorkspaceHeaders()).toEqual({});
  });
});
