import { digest, resumeRoom } from '../../../server/src/mobile-access/handshake.js';
import { setPairedFetch } from '@/lib/paired-workspace.js';
import { authenticateMobile, browserIdentity, conversation, type BrowserIdentity } from './identity.js';
import { connectMobile } from './transport.js';
import { restoreMobileAccess, sealMobileAccess, verifyMobileAccess, type MobileStore } from './offline.js';
import { hasPairedWorkspace, markPairedWorkspace } from './workspace-choice.js';
import { connectionView } from './workspace-choice-view.js';
import { workspaceChannel } from './workspace-channel.js';
import { workspaceSnapshot } from './workspace-snapshot.js';

const reload = () => location.reload();
type Fetcher = ReturnType<typeof workspaceChannel>;
const message = (error: unknown) => error instanceof Error ? error.message : '';
const same = (a: BrowserIdentity, b?: BrowserIdentity) => a.device === b?.device &&
  a.desktop === b.desktop && a.workspace === b.workspace && a.route === b.route;

export async function enterWorkspace(invite: string | null | undefined, launch: () => Promise<unknown>) {
  const view = connectionView();
  const explicit = new URLSearchParams(location.search).get('workspace') === 'mac';
  if (explicit) history.replaceState(null, '', '/');
  if (location.hash.startsWith('#invite=')) { history.replaceState(null, '', '/'); invite = null; }
  let saved: BrowserIdentity | undefined;
  if (invite === undefined) {
    try { saved = await browserIdentity(); }
    catch { view.show({ step: 'storage', retry: reload }); return; }
    if (!saved) {
      if (hasPairedWorkspace() || explicit) { view.show({ step: 'revoked' }); return; }
      return launch();
    }
    markPairedWorkspace();
  }
  if (invite === null) return view.show({ step: 'expired', resume: hasPairedWorkspace() ? reload : undefined });
  if (import.meta.env.PROD && 'serviceWorker' in navigator) void navigator.serviceWorker.register('/offline-worker.js').catch(() => {});
  let mounted = false, opening = false, stopped = false, failures = 0;
  let connection: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let peer: { send: Fetcher; snapshot: ReturnType<typeof workspaceSnapshot> } | undefined;
  let currentScope: string | undefined;
  let participate = false;
  const tabs = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('dovun.paired.web') : undefined;
  function stop() {
    stopped = true;
    clearTimeout(timer);
    peer = undefined;
    connection?.abort();
    tabs?.close();
  }
  if (tabs) tabs.onmessage = event => {
    if (event.data !== 'connected' || invite || stopped) return;
    stop();
    view.show({ step: 'other', retry: reload });
  };
  window.addEventListener('pagehide', () => { stop(); view.clear(); });
  window.addEventListener('pageshow', event => { if (event.persisted) reload(); });
  const retry = () => {
    if (!stopped && !opening && !peer && !document.hidden) void open();
  };
  window.addEventListener('online', retry);
  window.addEventListener('focus', retry);
  document.addEventListener('visibilitychange', retry);
  function schedule(delay: number) {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(retry, delay);
  }
  function cacheAction(store: MobileStore) {
    return () => { stop(); void view.cached(store).catch(() => view.show({ step: 'storage', retry: reload })); };
  }
  async function unavailable() {
    if (stopped) return;
    const cached = saved && await restoreMobileAccess(saved).catch(() => undefined);
    if (stopped || peer) return;
    const available = cached && await cached.snapshot().catch(() => undefined);
    if (stopped || peer) return;
    view.show({ step: 'offline', retry, offline: cached && (available?.status === 'ready' || available?.pending)
      ? cacheAction(cached) : undefined });
    schedule(Math.min(30_000, 1500 * 2 ** Math.min(5, failures++)));
  }
  async function open() {
    if (stopped || opening) return;
    opening = true;
    clearTimeout(timer);
    connection?.abort();
    const session = new AbortController();
    connection = session;
    const { signal } = session;
    let ready = false;
    try {
      if (saved && !same(saved, await browserIdentity())) throw Error('REPAIR');
      if (!failures) view.show({ step: mounted ? 'paused' : 'connect' });
      const [secret, route] = invite ? invite.split('.') : [undefined, saved!.route];
      const room = secret ? await digest(secret) : saved!.device;
      let fallback = false, channel;
      try { channel = await connectMobile(room, signal, undefined, route); }
      catch (error) {
        if (!saved || message(error) !== 'ROOM_NOT_FOUND') throw error;
        fallback = true;
        channel = await connectMobile(await resumeRoom(saved.desktop), signal, undefined, route);
      }
      if (signal.aborted || stopped) return channel.close();
      const link = conversation(channel, signal, () => {
        if (!ready || session !== connection || stopped) return;
        ready = false;
        peer = undefined;
        session.abort();
        view.show({ step: 'paused' });
        schedule(350);
      });
      const grant = await authenticateMobile(link, secret, saved, (code, replacing) =>
        view.show({ step: 'code', code, replacing }), fallback, route);
      const identity = await browserIdentity();
      if (!identity || identity.device !== grant.device || (saved && !same(saved, identity))) throw Error('REPAIR');
      saved = identity;
      invite = undefined;
      markPairedWorkspace();
      if (!participate) { participate = true; tabs?.postMessage('connected'); }
      const store = await verifyMobileAccess(identity, grant);
      // Resume outstanding operations with their original receipt IDs. Only
      // switch protocols after the final reply, without replaying Web writes.
      await store.flush(request => link.request(JSON.stringify(request)), { signal });
      const outstanding = (await store.snapshot()).pending;
      const reply = await link.request('workspace.open.v1') as { v?: number; op?: string };
      if (signal.aborted || stopped || link.closed) throw Error('DISCONNECTED');
      if (reply?.v !== 1 || reply.op !== 'workspace.ready') {
        session.abort();
        if (reply?.op === 'workspace.upgrade') {
          view.show({ step: 'upgrade', device: saved.device, retry });
          failures++;
          schedule(5000);
        } else {
          stop();
          view.show({ step: 'update', retry: reload });
        }
        return;
      }
      const scope = await digest(JSON.stringify([identity.desktop, identity.workspace, identity.device, grant.revision]));
      if (signal.aborted || stopped || link.closed) throw Error('DISCONNECTED');
      if (currentScope && currentScope !== scope) return reload();
      const send = workspaceChannel(channel, signal);
      const snapshot = workspaceSnapshot(store, grant.lists, send, signal);
      ready = true;
      peer = { send, snapshot };
      failures = 0;
      const start = async () => {
        if (!ready || signal.aborted) return;
        if (!mounted) {
          currentScope = scope;
          setPairedFetch(request => peer ? peer.send(request) : Promise.reject(new TypeError('DISCONNECTED')),
            scope, () => peer?.snapshot.observe);
          mounted = true;
          try { await launch(); } catch { stop(); view.show({ step: 'storage', retry: reload }); return; }
        } else {
          const { queryClient } = await import('@/lib/query-client.js');
          void queryClient.invalidateQueries();
          window.dispatchEvent(new Event('online'));
        }
        if (!ready || signal.aborted) return;
        view.hide();
        void snapshot.refresh();
      };
      if (outstanding) view.show({ step: 'queue', offline: cacheAction(store), retry: () => void start() });
      else await start();
    } catch (error) {
      if (stopped) return;
      session.abort();
      const reason = message(error);
      if (reason === 'REVOKED' || reason === 'REPAIR' || reason === 'ACCESS_CHANGED') {
        stop();
        if (saved && reason === 'REVOKED') await sealMobileAccess(saved).catch(() => {});
        view.show({ step: 'revoked' });
      } else if (/STORAGE|IDENTITY_READ/.test(reason)) {
        stop();
        view.show({ step: 'storage', retry: reload });
      } else if (invite) {
        stop();
        view.show({ step: 'expired', resume: await browserIdentity().then(old => old ? reload : undefined, () => undefined) });
      } else await unavailable();
    } finally { opening = false; }
  }
  await open();
}
