import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Bookmark, Check, CircleCheck, Plus, QrCode, ShieldCheck, Smartphone } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/ui/button.js';
import { Surface } from '@/components/ui/surface.js';
import { ConfirmDialog } from '@/components/dialogs/ConfirmDialog.js';
import { intlLocale } from '@/i18n/index.js';
import { networkApiMutation } from '@/lib/api.js';
import { inDesktopShell } from '@/lib/desktop-shell.js';
import { browserReplica } from '@/lib/offline-runtime.js';

type Phone = { id: string; fullAccess?: true; workspaceAccess?: true; lastSeen: number; online: boolean };
type Invite = { url: string; expiresAt: number; code?: string; claimId?: string };
type Access = {
  mode: 'local' | 'hub' | 'web' | 'unavailable';
  entryUrl?: string;
  workspaceMode?: boolean;
  enabled: boolean;
  pairingPaused?: boolean;
  registration?: 'connecting' | 'retrying' | 'interrupted';
  devices: Phone[];
  invite?: Invite;
};
type Action =
  | { op: 'enable' | 'pause' | 'invite' | 'cancel' | 'reconnect' }
  | { op: 'approveFull' | 'approveWorkspace' | 'reject'; claimId: string }
  | { op: 'upgrade' | 'upgradeWorkspace' | 'revoke'; id: string };
type Controls = { busy: boolean; run: (action: Action) => Promise<void> };
type Notice = 'expired' | 'cancel' | 'reject' | 'approveFull' | 'approveWorkspace' | 'upgradeWorkspace' | 'upgrade' | 'revoke';

// The one-time link must never enter a query cache, persistent storage or an offline queue.
async function request(action?: Action) {
  const response = await networkApiMutation<Access>('/api/v1/desktop/mobile-access', {
    cache: 'no-store',
    ...(action && { method: 'POST', body: JSON.stringify(action), keepalive: action.op === 'cancel' }),
  });
  return response.data;
}

function validInvite(invite: Invite) {
  if (!Number.isSafeInteger(invite.expiresAt) || invite.expiresAt <= Date.now()) return false;
  if (invite.claimId || invite.code) return Boolean(invite.claimId && /^\d{6}$/.test(invite.code ?? ''));
  try {
    const url = new URL(invite.url);
    return !url.username && !url.password && !url.search && /^#invite=[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/.test(url.hash)
      && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'));
  } catch { return false; }
}

// Only a canonical public page can be bookmarked. Never derive it from the one-time QR.
function bookmark(value?: string, workspace?: boolean) {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    // Exact comparison also rejects empty query/fragment markers and userinfo.
    if (url.protocol === 'https:' && value === url.origin + url.pathname
      && (workspace ? url.pathname === '/' : /^\/(?:[\w.~-]+\/)*mobile\.html$/.test(url.pathname))) return value;
  } catch { /* Hide an invalid address. */ }
}

function useMobileAccess() {
  const [status, setStatus] = useState<Access>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const pending = useRef(false);
  const generation = useRef(0);
  // Only show and cancel an invitation created from this mounted settings page.
  const ownedUntil = useRef<number | undefined>(undefined);
  const run = useCallback(async (action?: Action) => {
    if (pending.current) return;
    const id = ++generation.current;
    if (action) {
      pending.current = true;
      setBusy(true);
      setNotice(undefined);
    }
    let creating = action?.op === 'invite';
    try {
      let result = await request(action);
      if (id === generation.current && action?.op === 'enable' && result.mode === 'local'
          && result.enabled && !result.devices.length && !result.invite) {
        creating = true;
        result = await request({ op: 'invite' });
      }
      if (id !== generation.current) {
        if (creating && result.invite) void request({ op: 'cancel' }).catch(() => {});
        return;
      }
      const { invite, ...summary } = result;
      summary.entryUrl = bookmark(summary.entryUrl, summary.workspaceMode);
      if (action && action.op !== 'enable' && action.op !== 'pause' && action.op !== 'invite' && action.op !== 'reconnect') setNotice(action.op);
      const owned = creating || (action?.op === 'enable' && !result.devices.length) ||
        (ownedUntil.current !== undefined && ownedUntil.current === invite?.expiresAt);
      if (summary.mode === 'local' && summary.enabled && invite && owned && validInvite(invite)) {
        ownedUntil.current = invite.expiresAt;
        setStatus({ ...summary, invite: invite.claimId ? { ...invite, url: '' } : invite });
      } else {
        if ((!action && ownedUntil.current) || creating) setNotice('expired');
        ownedUntil.current = undefined;
        setStatus(summary);
      }
      setFailed(false);
    } catch {
      if (id === generation.current) {
        setStatus(undefined);
        setFailed(true);
      }
    } finally {
      if (action && id === generation.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    void run();
    function close() {
      generation.current++;
      pending.current = false;
      if (ownedUntil.current) void request({ op: 'cancel' }).catch(() => {});
      ownedUntil.current = undefined;
    }
    // A restored tab must recheck access, not show an old QR or consent form.
    function hide() {
      close();
      flushSync(() => { setStatus(undefined); setBusy(false); setNotice(undefined); });
    }
    function restore(event: PageTransitionEvent) { if (event.persisted) void run(); }
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restore);
      close();
    };
  }, [run]);

  useEffect(() => {
    if (!status?.enabled || status.mode !== 'local' || busy) return;
    const timer = window.setTimeout(() => void run(), status.registration === 'connecting' ? 350
      : status.invite || status.registration === 'retrying' ? 1000 : 8000);
    return () => window.clearTimeout(timer);
  }, [status, busy, run]);

  const expiresAt = status?.invite?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setTimeout(() => {
      setStatus(current => current && { ...current, invite: undefined });
      setNotice('expired');
      ownedUntil.current = undefined;
    }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  return { status, run, busy, notice, failed };
}

export function MobileAccessSettings() {
  const { t } = useTranslation('settings');
  if (browserReplica()) return <p>{t('mobileAccess.hub')}</p>;
  if (!inDesktopShell()) return <p>{t('mobileAccess.web')}</p>;
  return <DesktopAccess />;
}

function DesktopAccess() {
  const { t } = useTranslation('settings');
  const { status, run, busy, notice, failed } = useMobileAccess();
  const invitation = useRef<HTMLElement>(null);
  // Announce a new step without focusing an approval button. Status polling
  // must not move the user's scroll position or steal keyboard focus.
  useLayoutEffect(() => {
    const step = invitation.current;
    if (!step) return;
    if (document.activeElement === document.body || step.contains(document.activeElement)) {
      step.focus({ preventScroll: true });
    }
    step.scrollIntoView({ block: 'nearest' });
  }, [status?.invite?.expiresAt, status?.invite?.claimId]);

  if (failed) return <div role="alert" className="space-y-3 text-sm">
    <p>{t('mobileAccess.error')}</p>
    <Button className="min-h-11" variant="outline" onClick={() => void run()}>{t('actions.retry')}</Button>
  </div>;
  if (!status) return <p role="status">{t('layout.hints.loading')}</p>;
  if (status.mode !== 'local') return <p>{t(`mobileAccess.${status.mode}`)}</p>;

  const { enabled, invite, devices, entryUrl, pairingPaused, registration, workspaceMode } = status;
  const canUpgrade = enabled && !pairingPaused && !invite;
  const pause = <Button variant="ghost" className="min-h-11" disabled={busy}
    onClick={() => void run({ op: 'pause' })}>{t('mobileAccess.pause')}</Button>;

  return <section className="space-y-5 text-sm leading-relaxed">
    {enabled && registration && <Surface tone="subtle" className="flex flex-wrap items-center gap-3 rounded-xl p-3">
      <p role="status" className="min-w-0 flex-1 basis-56">{t(`mobileAccess.${registration}`)}</p>
      {registration === 'interrupted' && <Button variant="outline" className="min-h-11" disabled={busy}
        onClick={() => void run({ op: 'reconnect' })}>{t('mobileAccess.reconnect')}</Button>}
    </Surface>}
    {pairingPaused && <p role="status">{t('mobileAccess.pairingPaused')}</p>}
    {notice && <p role="status" className="flex items-start gap-2">
      {(notice === 'approveFull' || notice === 'upgrade' || notice === 'approveWorkspace' || notice === 'upgradeWorkspace') && <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />}
      {t(`mobileAccess.notice.${notice}`)}
    </p>}

    {invite ? <section ref={invitation} tabIndex={-1} className="scroll-my-3 outline-none"
      aria-label={t(invite.claimId ? 'mobileAccess.claim' : 'mobileAccess.qr')}>
      {invite.claimId
        ? <ConfirmPhone workspaceMode={workspaceMode} claimId={invite.claimId} code={invite.code!} expiresAt={invite.expiresAt}
            busy={busy} run={run} paused={pairingPaused} />
        : <div className="flex flex-wrap items-center justify-center gap-5">
            {!registration && !pairingPaused && <QRCodeSVG role="img" aria-label={t('mobileAccess.qr')} value={invite.url}
              marginSize={4} size={200} level="M" className="h-auto max-w-full rounded-lg" />}
            <div className="min-w-0 flex-1 basis-56 space-y-3">
              {!registration && !pairingPaused && <>
                <h3 className="text-lg font-semibold">{t(new URL(invite.url).hostname === '127.0.0.1'
                  ? 'mobileAccess.loopback' : 'mobileAccess.scan')}</h3>
                <p>{t('mobileAccess.afterScan')}</p>
                <p className="text-[13px] text-muted-foreground">{t('mobileAccess.validTo', {
                  time: new Date(invite.expiresAt).toLocaleTimeString(intlLocale()),
                })}</p>
              </>}
              <Button variant="outline" className="min-h-11" disabled={busy}
                onClick={() => void run({ op: 'cancel' })}>{t('mobileAccess.cancel')}</Button>
            </div>
          </div>}
    </section> : <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-lg font-semibold">{t(enabled ? 'mobileAccess.on' : devices.length ? 'mobileAccess.paused' : 'mobileAccess.off')}</h3>
        {enabled && <div className="flex flex-wrap gap-2">
          {!pairingPaused && !registration && devices.length < 32 &&
            <Button className="min-h-11" disabled={busy} onClick={() => void run({ op: 'invite' })}>
              <Plus aria-hidden />{t('mobileAccess.add')}
            </Button>}
          {pause}
        </div>}
      </div>
      {enabled && devices.length >= 32 && <p>{t('mobileAccess.maxDevices')}</p>}
      {!devices.length && <p>{t(workspaceMode ? 'mobileAccess.scanWorkspace' : entryUrl ? 'mobileAccess.scanOnce' : 'mobileAccess.intro')}</p>}
      {!enabled && <>
        {workspaceMode && !devices.length && <p className="text-[13px] text-muted-foreground">{t('mobileAccess.autoPrivacy')}</p>}
        {devices.length > 0 && <p>{t('mobileAccess.resumed')}</p>}
        <Button className="min-h-11" disabled={busy || pairingPaused} onClick={() => void run({ op: 'enable' })}>
          {!devices.length && <QrCode aria-hidden />}{t(devices.length ? 'mobileAccess.resume' : 'mobileAccess.enable')}
        </Button>
      </>}
    </div>}

    {devices.length > 0 && <div className="border-t pt-4">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-semibold">{t('mobileAccess.devices')}</h4>
        {invite && pause}
      </div>
      {canUpgrade && devices.some(device => workspaceMode ? !device.workspaceAccess : !device.fullAccess) && <div className="mt-3"><FullAccessDetails workspaceMode={workspaceMode} /></div>}
      <div className="divide-y">
        {devices.map(device => <Device key={device.id} workspaceMode={workspaceMode} run={run} busy={busy} device={device} canUpgrade={canUpgrade} />)}
      </div>
    </div>}

    {entryUrl && <div className="space-y-1 border-t pt-4">
      <h4 className="flex items-center gap-2 font-semibold"><Bookmark aria-hidden className="size-4" />{t('mobileAccess.bookmarkTitle')}</h4>
      <p dir="ltr" className="select-all wrap-anywhere font-mono text-[13px]">{entryUrl}</p>
      <p className="text-[13px] text-muted-foreground">{t('mobileAccess.bookmarkHint')}</p>
    </div>}
    <div className="space-y-1 text-[13px] text-muted-foreground">
      <p>{t('mobileAccess.privacy')}</p>
      <p>{t('mobileAccess.changeDevice')}</p>
    </div>
  </section>;
}

function FullAccessDetails({ workspaceMode }: { workspaceMode?: boolean }) {
  const { t } = useTranslation('settings');
  return <div className="space-y-1">
    <h4 className="flex items-center gap-2 font-semibold"><ShieldCheck aria-hidden className="size-4" />{t(workspaceMode ? 'mobileAccess.workspace' : 'mobileAccess.full')}</h4>
    <p>{t(workspaceMode ? 'mobileAccess.workspaceScope' : 'mobileAccess.scope')}</p>
    <p className="text-[13px] text-muted-foreground">{t(workspaceMode ? 'mobileAccess.workspaceLimits' : 'mobileAccess.limits')}</p>
  </div>;
}

function ConfirmPhone({ run, busy, claimId, code, expiresAt, paused, workspaceMode }: Controls & {
  workspaceMode?: boolean;
  claimId: string; code: string; expiresAt: number; paused?: boolean;
}) {
  const { t } = useTranslation('settings');
  return <div className="space-y-4">
    <div className="space-y-2">
      <h3 className="text-lg font-semibold">{t('mobileAccess.compare')}</h3>
      <p dir="ltr" className="font-mono text-4xl font-semibold tracking-widest tabular-nums">{code}</p>
      <p>{t('mobileAccess.match')}</p>
    </div>
    <FullAccessDetails workspaceMode={workspaceMode} />
    <div className="flex flex-wrap gap-2">
      <Button className="min-h-11" disabled={busy || paused} onClick={() => {
        if (Date.now() < expiresAt) void run({ op: workspaceMode ? 'approveWorkspace' : 'approveFull', claimId });
      }}><Check aria-hidden />{t('mobileAccess.confirm')}</Button>
      <Button className="min-h-11" variant="outline" disabled={busy}
        onClick={() => void run({ op: 'reject', claimId })}>{t('mobileAccess.reject')}</Button>
    </div>
  </div>;
}

function Device({ device, run, busy, canUpgrade, workspaceMode }: Controls & { workspaceMode?: boolean; device: Phone; canUpgrade: boolean }) {
  const { t } = useTranslation('settings');
  const [confirm, setConfirm] = useState(false);
  const label = t('mobileAccess.device', { id: device.id.slice(0, 8) });
  return <section aria-label={label} className="flex flex-wrap items-center justify-between gap-3 py-3 last:pb-0">
    <div className="flex min-w-0 items-start gap-2.5">
      <Smartphone aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
      <div>
        <h5 className="font-medium">{label} · {t(device.online ? 'mobileAccess.online' : 'mobileAccess.offline')}</h5>
        <p className="text-[13px] text-muted-foreground">
          {t(device.workspaceAccess ? 'mobileAccess.workspace' : device.fullAccess ? (workspaceMode ? 'mobileAccess.previous' : 'mobileAccess.full') : 'mobileAccess.limited')}
          {' · '}{t('mobileAccess.seen', { time: new Date(device.lastSeen).toLocaleString(intlLocale()) })}
        </p>
      </div>
    </div>
    <div className="flex flex-wrap gap-1">
      {(workspaceMode ? !device.workspaceAccess : !device.fullAccess) && canUpgrade && <Button variant="outline" className="min-h-11" disabled={busy}
        onClick={() => void run({ op: workspaceMode ? 'upgradeWorkspace' : 'upgrade', id: device.id })}>{t(workspaceMode ? 'mobileAccess.upgradeWorkspace' : 'mobileAccess.upgrade')}</Button>}
      <Button variant="ghost" className="min-h-11" disabled={busy} onClick={() => setConfirm(true)}>{t('mobileAccess.revoke')}</Button>
    </div>
    {confirm && <ConfirmDialog title={t('mobileAccess.revokeTitle')} description={t('mobileAccess.revokeBody')} itemName={label}
      confirmLabel={t('mobileAccess.confirmRevoke')} busy={busy} onCancel={() => setConfirm(false)}
      onConfirm={() => void run({ op: 'revoke', id: device.id })} />}
  </section>;
}
