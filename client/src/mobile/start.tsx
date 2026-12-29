import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ThemeProvider } from 'next-themes';
import { PairingPage } from './PairingPage.js';
import { registerMobileShell } from './shell-registration.js';
import { pageDrafts } from './task-drafts.js';
import './language.js';
import './mobile.css';

export type MobileView =
  | { kind: 'unpaired' | 'reconnect' | 'connecting' | 'preparing' | 'storageCheck' | 'invalid' | 'storage' | 'readTimeout' | 'otherTab' }
  | { kind: 'expired' | 'denied' | 'unavailable'; canResume?: boolean }
  | { kind: 'confirm'; code: string; replacing?: boolean }
  | { kind: 'ready'; content: ReactNode };

export type MobileConnect = (
  invite: string | undefined, show: (state: MobileView) => void, signal: AbortSignal, drafts: ReturnType<typeof pageDrafts>,
) => void | Promise<void>;

// mobile.html removes the invitation before loading the application.
declare const takeMobileInvite: () => string | null | undefined;

export function startMobileWeb(connect?: MobileConnect, initialInvite = takeMobileInvite()) {
  const root = createRoot(document.getElementById('root')!);
  let current: AbortController | undefined;
  let retryWhenOnline = false;

  let drafts = pageDrafts();
  async function open(invite?: string | null) {
    current?.abort();
    current = new AbortController();
    const { signal } = current;
    let pairing = !!invite;
    const retry = () => { if (!signal.aborted) void open(); };
    const show = (state: MobileView) => {
      if (signal.aborted) return;
      if (state.kind === 'confirm' && !/^\d{6}$/.test(state.code)) state = { kind: 'invalid' };
      if (state.kind === 'ready') pairing = false;
      retryWhenOnline = !pairing && state.kind === 'unavailable';
      root.render(<ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="dovun.theme">
        {state.kind === 'ready' ? state.content : <PairingPage state={state} retry={retry} />}
      </ThemeProvider>);
    };
    if (invite === null) return show({ kind: 'invalid' });
    if (!connect) return show({ kind: invite ? 'unavailable' : 'unpaired' });
    show({ kind: invite ? 'preparing' : 'connecting' });
    try { await connect(invite, show, signal, drafts); }
    catch { show({ kind: 'unavailable' }); }
  }

  window.addEventListener('hashchange', () => { drafts = pageDrafts(); void open(takeMobileInvite()); });
  window.addEventListener('online', () => { if (retryWhenOnline && !current?.signal.aborted) void open(); });
  window.addEventListener('pagehide', () => {
    current?.abort();
    drafts = pageDrafts();
    // Never restore a previously authorised screen straight from the back-forward cache.
    flushSync(() => root.render(null));
  });
  window.addEventListener('pageshow', event => { if (event.persisted) void open(); });
  void open(initialInvite);
  void registerMobileShell();
}
