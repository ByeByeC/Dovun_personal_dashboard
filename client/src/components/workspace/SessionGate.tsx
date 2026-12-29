import { Surface } from '@/components/ui/surface.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { MonitorSmartphone } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { desktopSentinel, markDesktopShell, nativeDesktopLogin } from '@/lib/desktop-shell.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { api, networkApiMutation, setCsrfToken } from '@/lib/api.js';
import { pairedWorkspace, workspaceKey } from '@/lib/paired-workspace.js';
import { hasPairedWorkspace, supportsPairedWeb } from '@/mobile/workspace-choice.js';
import { announceOfflineFileScope, browserReplica, enableBrowserReplica, pauseBrowserReplica, restoreOfflineBrowserReplica } from '@/lib/offline-runtime.js';
import { EditorRuntime, markEditorSessionExpired, TaskEditorRuntimeProvider, useBeforeunloadGuard } from '@/lib/task-editor-runtime.js';
import { UnsyncedTasksButton } from '@/components/tasks/task-save-status.js';
import { BrandMark } from '@/components/layout/BrandMark.js';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { OfflineReplicaStatus } from './OfflineReplicaStatus.js';

function EditorRuntimeMount({ runtime, children }: { runtime: EditorRuntime | null; children: ReactNode }) {
  useBeforeunloadGuard();
  return <TaskEditorRuntimeProvider runtime={runtime}>
    {children}
    <OfflineReplicaStatus />
    <UnsyncedTasksButton onOpenTask={(taskId) => { window.dispatchEvent(new CustomEvent('dovun-open-task', { detail: { taskId } })); }} />
  </TaskEditorRuntimeProvider>;
}

export function SessionGate({ children }: { children: ReactNode }) {
  return pairedWorkspace() ? <PairedSession>{children}</PairedSession> : <StandardSession>{children}</StandardSession>;
}

// A disconnected Mac must never restore a private browser replica, consume a
// login link, or fall through to the key form on this same origin.
function PairedSession({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { t } = useTranslation('workspace');
  const [runtime, setRuntime] = useState<EditorRuntime | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const expired = () => {
      if (signal.aborted) return;
      controller.abort();
      markEditorSessionExpired(true);
      setRuntime(null);
      setFailed(true);
    };
    // The transport may reconnect between opening the App and receiving
    // the first session response. Re-arm only this gate on that signal.
    const resume = () => {
      if (!signal.aborted) return;
      setFailed(false);
      setAttempt(value => value + 1);
    };
    window.addEventListener('online', resume);
    window.addEventListener('workspace-session-expired', expired);
    markEditorSessionExpired(true);
    const timeout = window.setTimeout(expired, 60_000);
    async function start() {
      const [{ data: session }, { data: status }] = await Promise.all([
        networkApiMutation<{ authenticated: boolean; actor?: { id: string } }>('/api/v1/auth/session', { signal }),
        networkApiMutation<{ workspaceId?: string }>('/api/v1/sync/status', { signal }),
      ]);
      if (signal.aborted) return;
      if (!session.authenticated || !session.actor?.id || !status.workspaceId) return expired();
      const editor = await EditorRuntime.open(workspaceKey(session.actor.id), queryClient, status.workspaceId);
      if (signal.aborted) return;
      markEditorSessionExpired(false);
      setRuntime(editor);
    }
    void start().catch(expired).finally(() => clearTimeout(timeout));
    return () => {
      controller.abort();
      clearTimeout(timeout);
      window.removeEventListener('online', resume);
      window.removeEventListener('workspace-session-expired', expired);
    };
  }, [attempt, queryClient]);
  if (runtime) return <EditorRuntimeMount runtime={runtime}>{children}</EditorRuntimeMount>;
  return <main className="flex min-h-dvh items-center justify-center bg-background p-5">
    <Surface tone="card" className="w-full max-w-md space-y-5 rounded-2xl p-6">
      <BrandMark />
      <p role={failed ? 'alert' : 'status'} className="text-sm text-muted-foreground">{t(failed ? 'session.pairedUnavailable' : 'session.pairedConnecting')}</p>
      {failed && <Button className="min-h-11 w-full" onClick={() => location.reload()}>{t('session.pairedReconnect')}</Button>}
    </Surface>
  </main>;
}

function StandardSession({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { t } = useTranslation('workspace');
  const [state, setState] = useState<'loading' | 'locked' | 'ready'>('loading');
  const [runtime, setRuntime] = useState<EditorRuntime | null>(null);
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [remote, setRemote] = useState(supportsPairedWeb);
  const busy = useRef(false);
  const recoveries = useRef<number[]>([]);
  const desktop = nativeDesktopLogin();
  const pairing = !desktop && supportsPairedWeb();
  const [privateOpen, setPrivateOpen] = useState(() => pairing && new URLSearchParams(location.search).get('workspace') === 'private');
  const armRuntime = async (actorId: string | undefined, offline = false) => {
    // 未确认登录身份时不启动同步。
    if (!actorId) return;
    const previousScope = browserReplica()?.scope;
    markEditorSessionExpired(true);
    if (!offline) {
      const info = (await networkApiMutation<{ mode: 'local' | 'server' }>('/api/v1/server/info')).data;
      setRemote(info.mode === 'server');
      await enableBrowserReplica(actorId, info.mode, networkApiMutation);
    }
    if (previousScope && previousScope !== browserReplica()?.scope) queryClient.clear();
    try {
      const syncInfo = offline ? undefined : (await networkApiMutation<{workspaceId?:string|null;legacyDraftsImported?:boolean}>('/api/v1/sync/status')).data;
      const workspaceId = browserReplica() ? (await browserReplica()?.status())?.workspaceId : offline ? undefined : syncInfo?.workspaceId ?? undefined;
      if (workspaceId) announceOfflineFileScope(JSON.stringify([location.origin, workspaceId, actorId]));
      const opened = await EditorRuntime.open(actorId, queryClient, workspaceId, syncInfo?.legacyDraftsImported);
      setRuntime(opened);
      markEditorSessionExpired(false);
    } catch { /* 草稿仓库不可用时仍可查看，稍后重试 */ }
  };
  async function login(credential?: string) {
    if (busy.current) return;
    busy.current = true; setError('');
    try {
      if (desktop) setState('loading');
      const body = desktop ? { bootstrapToken: await desktop() }
        : remote ? { ownerKey: credential } : { bootstrapToken: credential };
      const { data: session } = await networkApiMutation<{ csrfToken: string; actor: { id: string } }>('/api/v1/auth/session', {
        method: 'POST', body: JSON.stringify(body), redirect: 'error',
      });
      if (!session?.csrfToken || !session.actor?.id) throw Error(t('session.loginFailed'));
      setCsrfToken(session.csrfToken); setToken('');
      await armRuntime(session.actor.id); setState('ready');
    } catch (reason) {
      setError(desktop ? '' : reason instanceof Error ? reason.message : t('session.loginFailed'));
      setState('locked');
    }
    finally { busy.current = false; }
  }
  useEffect(() => {
    let alive = true;
    // The desktop shell navigates here with ?launcher=1 and watches for the sentinel
    // redirect below; it cancels the navigation and marks the launch confirmed.
    if (new URLSearchParams(window.location.search).get('launcher') === '1') {
      markDesktopShell();
      window.history.replaceState(null, '', `${window.location.pathname}#/today`);
      if (!desktop) window.location.assign(desktopSentinel('launcher-done'));
    }
    void api<{ mode: 'local' | 'server' }>('/api/v1/server/info').then((info) => { if (alive) setRemote(info.mode === 'server'); }).catch(() => {});
    const expired = () => {
      if (busy.current && desktop) return;
      setCsrfToken('');
      markEditorSessionExpired(true);
      pauseBrowserReplica();
      if (desktop) {
        const now = Date.now();
        recoveries.current = recoveries.current.filter(at => now - at < 60_000);
        if (recoveries.current.length < 2) {
          recoveries.current.push(now);
          void login();
          return;
        }
      }
      setState('locked');
    };
    const params = new URLSearchParams(window.location.hash.slice(1));
    const initialToken = params.get('owner-token');
    if (initialToken) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/today`);
    }
    if (initialToken && !desktop) {
      void login(initialToken);
    } else {
      void api<{ authenticated: boolean; csrfToken?: string; actor?: { id: string } }>('/api/v1/auth/session').then(async (session) => {
        if (!alive) return;
        setCsrfToken(session.csrfToken ?? '');
        if (session.authenticated) { await armRuntime(session.actor?.id); if (alive) setState('ready'); }
        else if (desktop) await login();
        else expired();
      }).catch(async (reason) => {
        if (!alive) return;
        const status = reason && typeof reason === 'object' && 'status' in reason ? Number(reason.status) : undefined;
        if (desktop) { expired(); return; }
        if (!status || status >= 500) {
          const actorId = await restoreOfflineBrowserReplica(networkApiMutation).catch(() => null);
          if (actorId) { await armRuntime(actorId, true); if (alive) { setRemote(true); setState('ready'); } return; }
        }
        setError(reason.message); setState('locked');
      });
    }
    const online = () => {
      if (!browserReplica()?.needsRecovery || busy.current) return;
      busy.current = true;
      void networkApiMutation<{ authenticated: boolean; csrfToken?: string; actor?: { id: string } }>('/api/v1/auth/session').then(async ({ data: session }) => {
        if (!alive) return;
        if (!session.authenticated) { expired(); return; }
        setCsrfToken(session.csrfToken ?? '');
        await armRuntime(session.actor?.id); setState('ready');
      }).catch(() => {}).finally(() => { busy.current = false; });
    };
    window.addEventListener('workspace-session-expired', expired);
    window.addEventListener('online', online);
    window.addEventListener('focus', online);
    window.addEventListener('dovun-replica-reconnect', online);
    const recovery = window.setInterval(online, 10_000);
    return () => { alive = false; clearInterval(recovery); window.removeEventListener('workspace-session-expired', expired); window.removeEventListener('online', online); window.removeEventListener('focus', online); window.removeEventListener('dovun-replica-reconnect', online); };
  }, []);
  if (state === 'ready') return <EditorRuntimeMount runtime={runtime}>{children}</EditorRuntimeMount>;
  const loginFields = <>
    <p className="text-sm text-muted-foreground">{remote ? t('session.remoteHint') : t('session.localHint')}</p>
    <Input aria-label={remote ? t('session.accessKey') : t('session.launchCredential')} type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} required />
    <Button className="min-h-11 w-full" disabled={!token.trim() || busy.current}>{t('session.enter')}</Button>
  </>;
  return <main className="flex min-h-dvh items-center justify-center bg-background p-5"><Surface as="form" tone="card" className="w-full max-w-md space-y-5 rounded-2xl p-6 sm:p-7" onSubmit={(event) => { event.preventDefault(); if (state === 'locked' && (!pairing || privateOpen)) void login(token); }}>
    <BrandMark />
    <h1 className="text-xl font-semibold">{t(pairing && !privateOpen ? 'session.pairTitle' : 'session.title')}</h1>
    {state === 'loading' ? <p role="status" className="text-sm text-muted-foreground">{t(pairing ? 'session.checking' : 'session.connecting')}</p> : desktop ? <>
      <p role="alert" className="text-sm text-muted-foreground">{t('session.reconnectHint')}</p>
      <Button type="submit" className="min-h-11 w-full">{t('session.reconnect')}</Button>
    </> : pairing ? <>
      <div className="flex items-start gap-3">
        <MonitorSmartphone aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <p className="text-sm leading-relaxed">{t('session.pairHint')}</p>
      </div>
      {hasPairedWorkspace() && <Button type="button" className="min-h-11 w-full" onClick={() => location.assign('/?workspace=mac')}>{t('session.switchToMac')}</Button>}
      <Disclosure className="border-t pt-2" open={privateOpen} onToggle={event => setPrivateOpen(event.currentTarget.open)}>
        <DisclosureTrigger className="min-h-11 text-sm text-muted-foreground">{t('session.privateLogin')}</DisclosureTrigger>
        {privateOpen && <div className="mt-2 space-y-4">{loginFields}</div>}
      </Disclosure>
    </> : loginFields}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </Surface></main>;
}
