import { workspaceKey } from './paired-workspace.js';
import { networkApiMutation, ApiError } from './api.js';
import { isProductUsageView } from '../../../server/src/application/product-usage-views.js';
import {
  USAGE_BATCH_MAX,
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
  type UsageSurface,
} from './product-usage.js';

const DEVICE_KEY = workspaceKey('dovun.usage.device');
const SESSION_KEY = workspaceKey('dovun.usage.session');
const DB_NAME = workspaceKey('dovun-usage-outbox');
const STORE = 'events';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Scope = { scope: string; bound: boolean };
type NoteInput = { route: string; chatOpen: boolean; desktop: boolean; visible: boolean };

let chain: Promise<unknown> = Promise.resolve();
let memory: UsageQueueItem[] | null = null;
let lastScope: Scope | null = null;
let versionCache = '';
let lastNote: NoteInput = { route: 'today', chatOpen: false, desktop: false, visible: true };

function lock<T>(work: () => Promise<T>): Promise<T> {
  const run = chain.then(work, work);
  chain = run.then(() => undefined, () => undefined);
  return run;
}

function deviceId() {
  try {
    const existing = localStorage.getItem(DEVICE_KEY);
    if (existing && UUID.test(existing)) return existing;
    const id = crypto.randomUUID();
    localStorage.setItem(DEVICE_KEY, id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

function readSession(): UsageSessionState | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UsageSessionState;
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.startedAt !== 'number' || !Array.isArray(parsed.views)) return null;
    return { id: parsed.id, startedAt: parsed.startedAt, views: parsed.views.filter((view) => typeof view === 'string'), startedSent: parsed.startedSent === true };
  } catch {
    return null;
  }
}

function writeSession(session: UsageSessionState | null) {
  try {
    if (!session) sessionStorage.removeItem(SESSION_KEY);
    else sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch { /* storage unavailable */ }
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: 'eventId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

async function loadQueue() {
  if (memory) return memory;
  const db = await openDb();
  if (!db) { memory = []; return memory; }
  memory = await new Promise<UsageQueueItem[]>((resolve) => {
    const tx = db.transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).getAll();
    request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result as UsageQueueItem[] : []);
    request.onerror = () => resolve([]);
  });
  db.close();
  return memory;
}

async function saveQueue(queue: UsageQueueItem[]) {
  memory = queue;
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    store.clear();
    for (const item of queue) store.put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
  db.close();
}

// A camera can navigate an already open private tab to the invitation hash.
// Its old React tree can still receive popstate before the new gate boots.
// Keep any pending private events in that workspace's outbox for the next visit.
function leavingWorkspace() {
  return (typeof location !== 'undefined' && location.hash.startsWith('#invite='))
    || (typeof document !== 'undefined' && document.visibilityState === 'hidden');
}

async function currentScope(): Promise<Scope | null> {
  if (leavingWorkspace()) return null;
  try {
    const body = await networkApiMutation<{ bound: boolean; workspaceId: string | null }>('/api/v1/sync/status');
    const scope = usageScopeKey(body.data);
    if (!scope) return lastScope;
    lastScope = { scope, bound: body.data.bound };
    return lastScope;
  } catch {
    return lastScope;
  }
}

async function appVersion() {
  if (leavingWorkspace() || canStartUsageSession(versionCache)) return versionCache;
  try {
    const body = await networkApiMutation<{ version: string }>('/api/v1/server/info');
    versionCache = body.data.version ?? '';
  } catch { /* keep the last version */ }
  return versionCache;
}

function zone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

async function postBatch(items: UsageQueueItem[]) {
  if (leavingWorkspace()) return 'retry' as const;
  const events = items.map((item) => item.name === 'session_started'
    ? { eventId: item.eventId, sessionId: item.sessionId, deviceId: item.deviceId, name: item.name, surface: item.surface, bound: item.bound === true, appVersion: item.appVersion, occurredAt: item.occurredAt }
    : { eventId: item.eventId, sessionId: item.sessionId, deviceId: item.deviceId, name: item.name, surface: item.surface, view: item.view, occurredAt: item.occurredAt });
  try {
    const body = await networkApiMutation<{ disabled?: boolean }>('/api/usage/events', { method: 'POST', body: JSON.stringify({ tz: zone(), events }) });
    return body.data?.disabled ? 'disabled' as const : 'sent' as const;
  } catch (error) {
    return classifyUsageHttp(error instanceof ApiError ? Number(error.status) : 0);
  }
}

async function flushLocked(scope: Scope) {
  let queue = isolateUsageScope(await loadQueue(), scope.scope);
  await saveQueue(queue);
  while (queue.length > 0) {
    const batch = queue.slice(0, USAGE_BATCH_MAX);
    const result = await postBatch(batch);
    if (result === 'retry') return;
    const sent = new Set(batch.map((item) => item.eventId));
    queue = result === 'disabled' ? [] : queue.filter((item) => !sent.has(item.eventId));
    await saveQueue(queue);
    if (result === 'disabled') return;
  }
}

function eventBase(session: UsageSessionState, scope: Scope, surface: UsageSurface, now: number): Omit<UsageQueueItem, 'name' | 'eventId'> {
  return { scope: scope.scope, sessionId: session.id, deviceId: deviceId(), surface, occurredAt: new Date(now).toISOString() };
}

export function noteProductUsage(input: NoteInput) {
  lastNote = input;
  return lock(async () => {
    if (leavingWorkspace()) return;
    const now = Date.now();
    const scope = await currentScope();
    const version = await appVersion();
    let session = ensureUsageSession(readSession(), now, input.visible, () => crypto.randomUUID()).session;
    if (!session || !scope) {
      writeSession(session);
      return;
    }
    let queue = await loadQueue();
    if (!session.startedSent && canStartUsageSession(version)) {
      queue = enqueueUsage(queue, {
        ...eventBase(session, scope, usageSurface(input.desktop), now),
        eventId: crypto.randomUUID(),
        name: 'session_started',
        bound: scope.bound,
        appVersion: version,
      }, scope.scope);
      session = { ...session, startedSent: true };
    }
    if (input.visible) {
      const views = [input.route, ...(input.chatOpen && input.route !== 'chat' ? ['chat'] : [])];
      for (const view of views) {
        const next = takeUsageView(session, view);
        if (!next || !isProductUsageView(view)) continue;
        session = next;
        queue = enqueueUsage(queue, {
          ...eventBase(session, scope, usageSurface(input.desktop), now),
          eventId: crypto.randomUUID(),
          name: 'view_opened',
          view,
        }, scope.scope);
      }
    }
    writeSession(session);
    await saveQueue(queue);
    await flushLocked(scope);
  }).catch(() => undefined);
}

export function flushProductUsage() {
  return lock(async () => {
    const scope = await currentScope();
    if (scope) await flushLocked(scope);
  }).catch(() => undefined);
}

export function foregroundProductUsage() {
  return noteProductUsage({ ...lastNote, visible: typeof document === 'undefined' || document.visibilityState === 'visible' });
}
