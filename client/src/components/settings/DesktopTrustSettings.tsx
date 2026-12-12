import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';

type DesktopTrust = {
  id: string;
  workspaceId: string;
  deviceId: string;
  ownerId: string;
  publicKey: string;
  scope: string[];
  state: 'pending' | 'active' | 'revoked';
  revision: number;
  requestedAt: string;
  approvedAt: string | null;
  revokedAt: string | null;
  updatedAt: string;
};
type SyncStatus = { mode: 'local' | 'server'; workspaceId: string | null };
type WorkspaceIdentity = { workspaceId: string };

const stateLabels: Record<DesktopTrust['state'], string> = {
  pending: 'desktopTrust.statePending',
  active: 'desktopTrust.stateActive',
  revoked: 'desktopTrust.stateRevoked',
};

function shortKey(value: string) {
  return value.length > 22 ? `${value.slice(0, 12)}…${value.slice(-8)}` : value;
}

/**
 * Hub-owner control for a bound desktop's first dispatch confirmation. A paired device can only
 * request trust; this panel is the owner's explicit approve/revoke surface. It is hidden in local
 * mode and never accepts a client-supplied workspace different from the authenticated server.
 */
export function DesktopTrustSettings() {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const status = useQuery<SyncStatus>({ queryKey: ['sync-status'], queryFn: () => api<SyncStatus>('/api/v1/sync/status') });
  const identity = useQuery<WorkspaceIdentity>({
    queryKey: ['sync-identity'], enabled: status.data?.mode === 'server',
    queryFn: () => api<WorkspaceIdentity>('/api/v1/sync/identity'),
  });
  const workspaceId = status.data?.mode === 'server' ? identity.data?.workspaceId ?? null : null;
  const trusts = useQuery<DesktopTrust[]>({
    queryKey: ['desktop-trusts', workspaceId],
    enabled: Boolean(workspaceId),
    queryFn: () => api<DesktopTrust[]>(`/api/v1/work-dispatch-authority/desktop-trusts?workspaceId=${encodeURIComponent(workspaceId!)}`),
  });
  const decide = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'approve' | 'revoke' }) =>
      api<DesktopTrust>(`/api/v1/work-dispatch-authority/desktop-trusts/${encodeURIComponent(id)}/${action}`, {
        method: 'POST', body: JSON.stringify({ workspaceId }),
      }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['desktop-trusts', workspaceId] }),
  });
  if (!workspaceId) return null;

  return (
    <section aria-labelledby="settings-desktop-trust-title" className="mt-6">
      <h3 id="settings-desktop-trust-title" className="text-lg font-semibold">{t('desktopTrust.title')}</h3>
      <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{t('desktopTrust.description')}</p>
      {trusts.isError ? (
        <p role="alert" className="mt-3 text-sm">
          {trusts.error instanceof Error ? trusts.error.message : t('desktopTrust.loadFailed')}
          <Button variant="ghost" size="sm" onClick={() => void trusts.refetch()}>{t('actions.retry')}</Button>
        </p>
      ) : trusts.isLoading ? (
        <p className="mt-3 text-sm text-muted-foreground">{t('desktopTrust.loading')}</p>
      ) : !trusts.data?.length ? (
        <p className="mt-3 text-sm text-muted-foreground">{t('desktopTrust.empty')}</p>
      ) : (
        <ul className="mt-3 grid gap-2">
          {trusts.data.map((trust) => (
            <li key={trust.id} className="glass-subtle rounded-xl p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-medium">{t(stateLabels[trust.state])} <span className="ml-1 font-mono text-xs text-muted-foreground">{trust.deviceId}</span></p>
                  <p className="mt-1 break-all font-mono text-xs text-muted-foreground" title={trust.publicKey}>{shortKey(trust.publicKey)}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{t('desktopTrust.requestedAt', { value: new Date(trust.requestedAt).toLocaleString() })}</p>
                </div>
                <div className="flex shrink-0 gap-2">
                  {trust.state === 'pending' && (
                    <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: trust.id, action: 'approve' })}>
                      {t('desktopTrust.approve')}
                    </Button>
                  )}
                  {trust.state === 'active' && (
                    <Button size="sm" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate({ id: trust.id, action: 'revoke' })}>
                      {t('desktopTrust.revoke')}
                    </Button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {decide.isError && (
        <p role="alert" className="mt-2 text-sm">{decide.error instanceof Error ? decide.error.message : t('desktopTrust.failed')}</p>
      )}
    </section>
  );
}
