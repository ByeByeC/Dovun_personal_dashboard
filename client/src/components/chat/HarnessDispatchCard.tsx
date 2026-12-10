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

const terminal = new Set(['completed', 'failed', 'interrupted', 'expired']);

function statusKey(status: string) {
  return ['received', 'waiting_device', 'accepted', 'running', 'completed', 'failed', 'interrupted', 'expired', 'unknown'].includes(status)
    ? status : 'unknown';
}

/** The original chat receipt. It reads the same WorkRequest attempt the server sent; it never
 * offers a resend, so an unknown result stays with its original command. */
export function HarnessDispatchCard({ part }: { part: HarnessDispatchPart }) {
  const { t } = useTranslation('chat');
  const workspaceId = browserReplica()?.workspaceId ?? 'local';
  const query = useQuery({
    queryKey: ['work-request', 'receipt', workspaceId, part.workRequestId],
    queryFn: ({ signal }) => api<Receipt>(`/api/v1/work-requests/${part.workRequestId}/receipt`, { signal }),
    refetchInterval: (current) => {
      if (current.state.error) return false;
      const status = current.state.data?.receipt.status;
      return status && !terminal.has(status) ? 2000 : false;
    },
  });
  // A 401/403/failed refresh must not keep showing the last receipt as current state.
  const receipt = query.error ? undefined : query.data?.receipt;
  const status = receipt ? statusKey(receipt.status) : null;
  return (
    <Surface as="section" tone="card" className="task-batch-card" data-testid="harness-dispatch-card" aria-live="polite">
      <h2 className="task-batch-title">{t('harnessDispatch.title')}</h2>
      <p className="task-batch-summary">{t('harnessDispatch.target', { target: part.targetLabel || t('harnessDispatch.targetPending') })}</p>
      {part.instruction && <p className="task-batch-summary">{t('harnessDispatch.instruction', { instruction: part.instruction })}</p>}
      <div role="status" className="task-batch-summary">
        {status ? <span className="font-medium">{t(`harnessDispatch.status.${status}`)}</span> : query.error ? null : <span>{t('harnessDispatch.loading')}</span>}
        {receipt?.detail ? <span> · {receipt.detail}</span> : null}
      </div>
      {query.error ? <p role="alert" className="task-batch-summary text-destructive">{t('harnessDispatch.loadFailed')}</p> : null}
      {receipt?.commandId ? <p className="task-batch-summary">{t('harnessDispatch.command', { command: receipt.commandId })}</p> : null}
      {receipt?.updatedAt ? <p className="task-batch-summary">{t('harnessDispatch.updated', { at: new Date(receipt.updatedAt).toLocaleString() })}</p> : null}
      {receipt?.sessionId ? <Button variant="outline" size="sm" asChild><a href={`#${harnessSessionsHash({ id: receipt.sessionId })}`}>{t('harnessDispatch.openSession')}</a></Button> : null}
    </Surface>
  );
}
