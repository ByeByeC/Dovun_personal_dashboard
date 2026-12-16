import { describe, expect, it } from 'vitest';
import {
  USAGE_QUEUE_CAP,
  USAGE_SESSION_MAX_MS,
  canStartUsageSession,
  classifyUsageHttp,
  enqueueUsage,
  ensureUsageSession,
  isolateUsageScope,
  takeUsageView,
  usageScopeKey,
  usageSurface,
  type UsageQueueItem,
  type UsageSessionState,
} from './product-usage.js';

function item(id: string, scope: string): UsageQueueItem {
  return { scope, eventId: id, sessionId: '11111111-1111-4111-8111-111111111111', deviceId: '22222222-2222-4222-8222-222222222222', name: 'view_opened', surface: 'web', occurredAt: '2026-12-16T00:00:00.000Z', view: 'today' };
}

describe('product usage client', () => {
  it('keeps web and the desktop shell apart and does not invent a hub scope without a workspace id', () => {
    expect(usageSurface(false)).toBe('web');
    expect(usageSurface(true)).toBe('mac_app');
    expect(usageScopeKey({ bound: false, workspaceId: 'left-behind' })).toBe('local');
    expect(usageScopeKey({ bound: true, workspaceId: 'hub-1' })).toBe('hub:hub-1');
    expect(usageScopeKey({ bound: true, workspaceId: null })).toBeNull();
    expect(canStartUsageSession('0.6.21')).toBe(true);
    expect(canStartUsageSession('unknown')).toBe(false);
  });

  it('drops another workspace scope and the oldest events past the cap', () => {
    const queued = [item('old', 'local'), item('keep', 'hub:a')];
    expect(isolateUsageScope(queued, 'hub:a').map((entry) => entry.eventId)).toEqual(['keep']);
    const capped = Array.from({ length: USAGE_QUEUE_CAP }, (_, index) => item(String(index), 'local'))
      .reduce((queue, entry) => enqueueUsage(queue, entry, 'local'), [] as UsageQueueItem[]);
    expect(capped).toHaveLength(USAGE_QUEUE_CAP);
    const rolled = enqueueUsage(capped, item('newest', 'local'), 'local');
    expect(rolled[rolled.length - 1]?.eventId).toBe('newest');
    expect(enqueueUsage(capped, item('moved', 'hub:b'), 'hub:b')).toEqual([item('moved', 'hub:b')]);
  });

  it('starts one foreground session, expires it, and records each fixed page once', () => {
    const minted = ensureUsageSession(null, 1_000, true, () => 'session-a');
    expect(minted.started).toBe(true);
    const again = ensureUsageSession(minted.session, 1_000 + 60_000, true, () => 'session-b');
    expect(again).toMatchObject({ started: false, session: { id: 'session-a' } });
    expect(ensureUsageSession(minted.session, 1_000, false, () => 'session-c').started).toBe(false);
    expect(ensureUsageSession(minted.session, minted.session!.startedAt + USAGE_SESSION_MAX_MS, true, () => 'session-d').session?.id).toBe('session-d');
    expect(ensureUsageSession(minted.session, minted.session!.startedAt - 1, true, () => 'session-e').session?.id).toBe('session-e');
    const hidden = ensureUsageSession(null, 1_000, false, () => 'session-f');
    expect(hidden.session).toBeNull();
    let session = minted.session as UsageSessionState;
    session = takeUsageView(session, 'today')!;
    expect(takeUsageView(session, 'today')).toBeNull();
    expect(takeUsageView(session, 'board')).toBeNull();
    expect(takeUsageView(session, 'chat')?.views).toEqual(['today', 'chat']);
  });

  it('retries transport failures and drops a schema rejection', () => {
    expect(classifyUsageHttp(200)).toBe('sent');
    expect(classifyUsageHttp(400)).toBe('drop');
    expect(classifyUsageHttp(401)).toBe('retry');
    expect(classifyUsageHttp(502)).toBe('retry');
    expect(classifyUsageHttp(0)).toBe('retry');
  });
});
