import { isProductUsageView, type ProductUsageView } from '../../../server/src/application/product-usage-views.js';

export const USAGE_QUEUE_CAP = 200;
export const USAGE_SESSION_MAX_MS = 12 * 60 * 60 * 1000;
export const USAGE_BATCH_MAX = 20;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

export type UsageSurface = 'mac_app' | 'web';
export type UsageQueueItem = {
  scope: string;
  eventId: string;
  sessionId: string;
  deviceId: string;
  name: 'session_started' | 'view_opened';
  surface: UsageSurface;
  occurredAt: string;
  bound?: boolean;
  appVersion?: string;
  view?: ProductUsageView;
};

export type UsageSessionState = { id: string; startedAt: number; views: string[]; startedSent: boolean };

export function usageSurface(desktop: boolean): UsageSurface {
  return desktop ? 'mac_app' : 'web';
}

export function usageScopeKey(status: { bound: boolean; workspaceId?: string | null }) {
  return status.bound && status.workspaceId ? `hub:${status.workspaceId}` : status.bound ? null : 'local';
}

export function canStartUsageSession(version: string) {
  return VERSION.test(version);
}

export function isolateUsageScope(queue: UsageQueueItem[], scope: string) {
  return queue.filter((item) => item.scope === scope);
}

/** Keep only the active workspace scope. Other scopes are dropped and never sent. */
export function enqueueUsage(queue: UsageQueueItem[], item: UsageQueueItem, scope: string) {
  const next = [...isolateUsageScope(queue, scope), item];
  return next.length > USAGE_QUEUE_CAP ? next.slice(next.length - USAGE_QUEUE_CAP) : next;
}

export function ensureUsageSession(stored: UsageSessionState | null, now: number, visible: boolean, mint: () => string) {
  const live = stored && now >= stored.startedAt && now - stored.startedAt < USAGE_SESSION_MAX_MS ? stored : null;
  if (!visible) return { session: live, started: false };
  if (live) return { session: live, started: false };
  return { session: { id: mint(), startedAt: now, views: [], startedSent: false }, started: true };
}

export function takeUsageView(session: UsageSessionState, view: string): UsageSessionState | null {
  if (!isProductUsageView(view) || session.views.includes(view)) return null;
  return { ...session, views: [...session.views, view] };
}

export function classifyUsageHttp(status: number): 'sent' | 'drop' | 'retry' {
  if (status >= 200 && status < 300) return 'sent';
  if (status === 400) return 'drop';
  return 'retry';
}
