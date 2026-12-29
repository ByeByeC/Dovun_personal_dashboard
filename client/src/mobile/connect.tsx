import { digest, resumeRoom } from '../../../server/src/mobile-access/handshake.js';
import { authenticateMobile, browserIdentity, conversation, type BrowserIdentity } from './identity.js';
import { restoreMobileAccess, sealMobileAccess, verifyMobileAccess, type MobileStore } from './offline.js';
import { clearHarnessCache } from './harness-storage.js';
import type { PathReport } from './path-metrics.js';
import { PIPE_PATH } from '../../../server/src/mobile-access/signaling.js';
import { connectMobile } from './transport.js';
import { SharedTasks } from './SharedTasks.js';
import type { MobileConnect } from './start.js';

function identityFailure(error: unknown) {
  if (!(error instanceof Error)) return;
  switch (error.message) {
    case 'REPAIR': return 'reconnect';
    case 'STORAGE_CHECK_FAILED': return 'storageCheck';
    case 'STORAGE_UNAVAILABLE': return 'storage';
    case 'IDENTITY_READ_TIMEOUT': return 'readTimeout';
  }
}

export const connect: MobileConnect = async (invite, show, signal, drafts) => {
  let saved: BrowserIdentity | undefined;
  try { saved = invite ? undefined : await browserIdentity(); }
  catch (error) { return show({ kind: identityFailure(error) ?? 'reconnect' }); }
  const room = invite ? await digest(invite) : saved?.device;
  if (!room) return show({ kind: 'unpaired' });
  let connecting = false;
  let attempts = 0;
  let firstOpen = true;
  let previous: MobileStore | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function failedInvite(kind: 'expired' | 'denied' | 'unavailable') {
    // Only offer the choice. Do not open an existing workspace in response
    // to a QR link, or keep a key from this check for later authentication.
    const canResume = await browserIdentity().then(Boolean, () => false);
    show({ kind, canResume });
  }

  function retry() {
    if (signal.aborted || connecting) return;
    clearTimeout(timer);
    // A lost connection unmounts SharedTasks, including its resume listener.
    // Keep one retry on this connection attempt until visible or superseded.
    if (document.hidden) {
      document.addEventListener('visibilitychange', retry, { signal });
      return;
    }
    document.removeEventListener('visibilitychange', retry);
    void open().catch(() => show({ kind: 'unavailable' }));
  }

  const network = location.protocol === 'https:' && location.pathname === PIPE_PATH;
  function schedule() {
    if (signal.aborted) return;
    clearTimeout(timer);
    if (attempts < 3) timer = setTimeout(retry, 3000 * 2 ** attempts++);
    else if (network) timer = setTimeout(retry, 60_000 + Math.floor(Math.random() * 10_000));
  }

  async function offline(identity: BrowserIdentity) {
    try {
      const store = await restoreMobileAccess(identity);
      if (store) {
        previous ??= store;
        const view = await store.snapshot();
        show({ kind: 'ready', content: <SharedTasks key={view.scopeId} drafts={drafts(view.scopeId)} store={store} retry={retry} /> });
        schedule();
        return;
      }
      show({ kind: 'unavailable' });
      if (network) schedule();
    } catch { show({ kind: 'storage' }); }
  }

  async function open() {
    if (signal.aborted || connecting) return;
    connecting = true;
    try {
      if (!firstOpen && saved) {
        // Never reconnect with a key retained in a tab after the user cleared
        // site data or paired a different workspace in another tab.
        let current: BrowserIdentity | undefined;
        try { current = await browserIdentity(); }
        catch (error) { return show({ kind: identityFailure(error) ?? 'reconnect' }); }
        if (!current || current.device !== saved.device || current.workspace !== saved.workspace ||
            current.desktop !== saved.desktop) return show({ kind: 'reconnect' });
        if (previous) {
          try {
            if (await previous.superseded()) return show({ kind: 'otherTab' });
          } catch { return show({ kind: 'storage' }); }
        }
        saved = current;
      }
      firstOpen = false;
      const started = performance.now();
      let report: PathReport | undefined;
      const observe = (value: PathReport) => { report = value; };
      let fallback = false;
      let channel;
      try {
        try {
          channel = await connectMobile(invite ? room! : saved!.device, signal, observe);
        } catch (error) {
          if (!saved || !(error instanceof Error) || error.message !== 'ROOM_NOT_FOUND') throw error;
          // Lookup via the same computer. Missing signaling rooms alone cannot prove revocation.
          fallback = true;
          channel = await connectMobile(await resumeRoom(saved.desktop), signal, observe);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (saved) return await offline(saved);
        const expired = error instanceof Error && error.message === 'ROOM_NOT_FOUND';
        return failedInvite(expired ? 'expired' : 'unavailable');
      }
      if (signal.aborted) return channel.close();
      let confirming = false, live = false;
      const link = conversation(channel, signal, () => {
        if (!live || signal.aborted) return;
        live = false;
        show({ kind: 'connecting' });
        // Always recheck the grant before displaying an offline copy after a channel was lost.
        timer = setTimeout(retry, 180);
      });
      try {
        const grant = await authenticateMobile(link, invite, saved, (code, replacing) => {
          confirming = true;
          show({ kind: 'confirm', code, replacing });
        }, fallback);
        confirming = false;
        const active = await browserIdentity();
        if (!active || active.device !== grant.device) throw Error('REPAIR');
        saved = active;
        invite = undefined;
        const store = await verifyMobileAccess(active, grant);
        previous = store;
        const view = await store.snapshot();
        await clearHarnessCache(view.grant.sessions.length ? view.scopeId : undefined);
        if (link.closed) throw Error('DISCONNECTED');
        live = true;
        attempts = 0;
        show({ kind: 'ready', content: <SharedTasks key={view.scopeId} drafts={drafts(view.scopeId)} store={store} link={link} retry={retry}
          probe={location.protocol === 'https:' && grant.lists.length === 1 && grant.lists[0] === 'pilot-sample' &&
            !view.grant.writeLists.length && !view.grant.questionLists.length && !view.grant.sessions.length
            ? { started, read: () => report, pipe: channel.readPipeBytes } : undefined}
          onDenied={() => {
            live = false;
            link.end();
            show({ kind: 'unavailable' });
            void Promise.all([sealMobileAccess(active), clearHarnessCache()]).catch(() => show({ kind: 'storage' }));
          }} /> });
      } catch (error) {
        link.end();
        if (signal.aborted) return;
        const reason = error instanceof Error ? error.message : '';
        if (network && saved && !invite && reason === 'DISCONNECTED') {
          show({ kind: 'unavailable' });
          return schedule();
        }
        if (saved && (reason === 'REVOKED' || reason === 'REPAIR')) {
          try { await Promise.all([sealMobileAccess(saved), clearHarnessCache()]); } catch { return show({ kind: 'storage' }); }
        }
        const failure = identityFailure(error);
        if (failure) return show({ kind: failure });
        if (invite) return failedInvite(confirming ? 'denied' : 'unavailable');
        show({ kind: 'unavailable' });
      }
    } finally { connecting = false; }
  }
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  await open();
};
