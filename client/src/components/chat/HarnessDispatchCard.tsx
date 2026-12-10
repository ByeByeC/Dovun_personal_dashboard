import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { HarnessDispatchPart } from '@/chat.js';
import { api } from '@/lib/api.js';
import { harnessSessionsHash } from '@/lib/harness-navigation.js';
import { browserReplica } from '@/lib/offline-runtime.js';
import { Button } from '@/components/ui/button.js';
import { Surface } from '@/components/ui/surface.js';

type Receipt = {
  receipt: {
    status: string;
    label: string;
    detail: string;
    commandId?: string;
    sessionId?: string;
    turnId?: string;
    updatedAt: string;
    error?: string;
  };
  attempts: Array<{ id: string; sequence: number; commandId: string | null }>;
};
type PlanState = { planId: string; status: 'pending' | 'used' | 'expired'; expiresAt: string; workRequestId: string | null };

const terminal = new Set(['completed', 'failed', 'interrupted', 'expired']);

function statusKey(status: string) {
  return ['received', 'waiting_device', 'accepted', 'running', 'completed', 'failed', 'interrupted', 'expired', 'unknown'].includes(status)
    ? status : 'unknown';
}

/** A proposed direct dispatch. Nothing is queued until the owner presses the one explicit
 * confirmation here; after that it reads the original WorkRequest attempt and never resends. */
export function HarnessDispatchCard({ part }: { part: HarnessDispatchPart }) {
  const { t } = useTranslation('chat');
  const workspaceId = browserReplica()?.workspaceId ?? 'local';
  const [workRequestId, setWorkRequestId] = useState(part.workRequestId ?? '');
  const [authorizing, setAuthorizing] = useState(false);
  const [authorizeError, setAuthorizeError] = useState('');
  const planQuery = useQuery({
    queryKey: ['work-dispatch-plan', workspaceId, part.planId],
    queryFn: ({ signal }) => api<PlanState>(`/api/v1/work-dispatch-plans/${part.planId}`, { signal }),
    enabled: Boolean(part.planId && !workRequestId),
    refetchInterval: (current) => current.state.data?.status === 'pending' ? 3000 : false,
  });
  useEffect(() => {
    if (!workRequestId && planQuery.data?.workRequestId) setWorkRequestId(planQuery.data.workRequestId);
  }, [planQuery.data?.workRequestId, workRequestId]);
  const receiptQuery = useQuery({
    queryKey: ['work-request', 'receipt', workspaceId, workRequestId],
    queryFn: ({ signal }) => api<Receipt>(`/api/v1/work-requests/${workRequestId}/receipt`, { signal }),
    enabled: Boolean(workRequestId),
    refetchInterval: (current) => {
      if (current.state.error) return false;
      const status = current.state.data?.receipt.status;
      return status && !terminal.has(status) ? 2000 : false;
    },
  });
  // A 401/403/failed refresh must not keep showing the last receipt as current state.
  const receipt = receiptQuery.error ? undefined : receiptQuery.data?.receipt;
  const status = receipt ? statusKey(receipt.status) : null;
  const plan = planQuery.data;
  const planStatus = plan?.status ?? (workRequestId ? null : 'pending');
  const authorize = async () => {
    if (!part.planId) return;
    setAuthorizing(true);
    setAuthorizeError('');
    try {
      const result = await api<{ workRequestId?: string }>(`/api/v1/work-dispatch-plans/${part.planId}/authorize`, { method: 'POST' });
      if (result.workRequestId) setWorkRequestId(result.workRequestId);
      else setAuthorizeError(t('harnessDispatch.authorizeIncomplete'));
    } catch (error) {
      setAuthorizeError(error instanceof Error ? error.message : t('harnessDispatch.authorizeFailed'));
    } finally {
      setAuthorizing(false);
    }
  };
  return (
    <Surface as="section" tone="card" className="task-batch-card" data-testid="harness-dispatch-card" aria-live="polite">
      <h2 className="task-batch-title">{t('harnessDispatch.title')}</h2>
      <p className="task-batch-summary">{t('harnessDispatch.target', { target: part.targetLabel || t('harnessDispatch.targetPending') })}</p>
      {part.instruction && <p className="task-batch-summary">{t('harnessDispatch.instruction', { instruction: part.instruction })}</p>}
      <div role="status" className="task-batch-summary">
        {status ? <span className="font-medium">{t(`harnessDispatch.status.${status}`)}</span> : planStatus ? <span className="font-medium">{t(`harnessDispatch.plan.${planStatus}`)}</span> : receiptQuery.error ? null : <span>{t('harnessDispatch.loading')}</span>}
        {receipt?.detail ? <span> · {receipt.detail}</span> : null}
      </div>
      {!workRequestId && part.planId ? (
        <div className="task-batch-actions">
          <Button variant="default" size="sm" disabled={authorizing || planStatus !== 'pending'} onClick={() => void authorize()}>
            {authorizing ? t('harnessDispatch.authorizing') : t('harnessDispatch.authorize')}
          </Button>
          <span className="task-batch-summary">{t('harnessDispatch.authorizeHint')}</span>
        </div>
      ) : null}
      {authorizeError ? <p role="alert" className="task-batch-summary text-destructive">{authorizeError}</p> : null}
      {receiptQuery.error ? <p role="alert" className="task-batch-summary text-destructive">{t('harnessDispatch.loadFailed')}</p> : null}
      {planQuery.error ? <p role="alert" className="task-batch-summary text-destructive">{t('harnessDispatch.planLoadFailed')}</p> : null}
      {receipt?.commandId ? <p className="task-batch-summary">{t('harnessDispatch.command', { command: receipt.commandId })}</p> : null}
      {receipt?.updatedAt ? <p className="task-batch-summary">{t('harnessDispatch.updated', { at: new Date(receipt.updatedAt).toLocaleString() })}</p> : null}
      {receipt?.sessionId ? <Button variant="outline" size="sm" asChild><a href={`#${harnessSessionsHash({ id: receipt.sessionId })}`}>{t('harnessDispatch.openSession')}</a></Button> : null}
    </Surface>
  );
}
