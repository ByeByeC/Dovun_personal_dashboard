import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { toast } from 'sonner';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api.js';
import { flushLocalEditors, hasEditorComposition } from '@/lib/editor-flush.js';
import { pairedWorkspace } from '@/lib/paired-workspace.js';
import { hasPairedWorkspace, supportsPairedWeb } from '@/mobile/workspace-choice.js';
import { Button } from '@/components/ui/button.js';
import { DesktopTrustSettings } from './DesktopTrustSettings.js';

export type ServerInfo = { mode: 'local' | 'server'; version: string };

export const serverInfoQueryOptions = { queryKey: ['server-info'], queryFn: () => api<ServerInfo>('/api/v1/server/info') };

function WorkspaceSwitch() {
  const { t } = useTranslation('workspace');
  const [busy, setBusy] = useState(false);
  const paired = pairedWorkspace();
  if (!supportsPairedWeb() || (!paired && !hasPairedWorkspace())) return null;
  const switchWorkspace = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (hasEditorComposition() || !await flushLocalEditors()) {
        toast.error(t('session.keepDrafts'));
        return;
      }
      window.location.assign(paired ? '/?workspace=private' : '/?workspace=mac');
    } finally { setBusy(false); }
  };
  return <Button type="button" variant="outline" disabled={busy} className="mt-4 min-h-11" onClick={() => void switchWorkspace()}>
    {t(paired ? 'session.switchToPrivate' : 'session.switchToMac')}
  </Button>;
}

export function ServerSettings() {
  const { t } = useTranslation('settings');
  const infoQuery = useQuery<ServerInfo>(serverInfoQueryOptions);
  if (infoQuery.isError) return (
    <section aria-labelledby="settings-server-title">
      <h3 id="settings-server-title" className="text-lg font-semibold">{t('server.title')}</h3>
      <p role="alert" className="mt-3 text-sm">{infoQuery.error instanceof Error ? infoQuery.error.message : t('server.title')}<Button variant="ghost" size="sm" onClick={() => void infoQuery.refetch()}>{t('actions.retry')}</Button></p>
      <WorkspaceSwitch />
    </section>
  );
  const info = infoQuery.data;
  return (
    <section aria-labelledby="settings-server-title">
      <h3 id="settings-server-title" className="text-lg font-semibold">{t('server.title')}</h3>
      <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
        {pairedWorkspace() ? t('workspace:session.pairedDescription') : info?.mode === 'server' ? t('server.serverMode') : t('server.localMode')}
      </p>
      <dl className="glass-subtle mt-4 grid gap-3 rounded-xl p-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs text-muted-foreground">{t('server.mode')}</dt>
          <dd className="mt-0.5">{pairedWorkspace() ? t('workspace:session.pairedLabel') : info ? (info.mode === 'server' ? t('server.serverValue') : t('server.localValue')) : '…'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('server.version')}</dt>
          <dd className="mt-0.5 font-mono">{info?.version ?? '…'}</dd>
        </div>
      </dl>
      <WorkspaceSwitch />
      {!pairedWorkspace() && <DesktopTrustSettings />}
    </section>
  );
}
