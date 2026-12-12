import { AssistantDelivery } from '../workspace/AssistantDelivery.js';
import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ChatMessage, HarnessDispatchPart, HarnessDispatchReceiptPart } from '@/chat.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { loadDispatchReceipt, receiptScopeIsCurrent, verifyDispatchSession } from '@/lib/harness-dispatch-receipt.js';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';
import { VerifiedHarnessNavigation } from '@/lib/verified-harness-navigation.js';
import { Button } from '@/components/ui/button.js';
import { Surface } from '@/components/ui/surface.js';
import { HarnessDispatchPlanCard } from './HarnessDispatchPlanCard.js';

const ongoing = new Set(['received', 'waiting_device', 'accepted', 'running']);

export function HarnessDispatchCard({ part, message }: { part: HarnessDispatchPart; message: ChatMessage }) {
  if (part.planId !== undefined) {
    return <HarnessDispatchPlanCard part={part} message={message} renderReceipt={(workRequestId) =>
      <HarnessDispatchReceipt part={{ ...part, planId: undefined, workRequestId }} embedded />} />;
  }
  return <HarnessDispatchReceipt part={part} />;
}

function HarnessDispatchReceipt({ part, embedded = false }: { part: HarnessDispatchReceiptPart; embedded?: boolean }) {
  const { t } = useTranslation('chat');
  const scope = useEditorRuntime()?.scopeKey ?? '';
  const { generation } = useSyncExternalStore(workspaceReadBoundary.subscribe, workspaceReadBoundary.get);
  const read = { scope, generation };
  const navigate = useContext(VerifiedHarnessNavigation);
  const [opening, setOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const navigation = useRef<AbortController | null>(null);
  const authorized = receiptScopeIsCurrent(read);
  const query = useQuery({
    queryKey: ['work-request', 'receipt', scope, generation, part.workRequestId, part.requestId, part.attemptId],
    enabled: authorized,
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => loadDispatchReceipt(read, part, signal),
    refetchInterval: (current) => {
      const status = current.state.data?.status;
      return !current.state.error && status && ongoing.has(status) ? 2000 : false;
    },
  });
  // On policy or transport failure do not retain cached status or a previously enabled link.
  const receipt = authorized && query.isFetchedAfterMount && !query.error ? query.data : undefined;
  const session = receipt?.session;
  useLayoutEffect(() => () => navigation.current?.abort(), [scope, generation, part.workRequestId, part.requestId, part.attemptId]);

  const open = async () => {
    if (!session || navigation.current || !receiptScopeIsCurrent(read)) return;
    const attempt = new AbortController();
    navigation.current = attempt;
    setOpening(true);
    setOpenFailed(false);
    const unsubscribe = workspaceReadBoundary.subscribe(() => { if (!receiptScopeIsCurrent(read)) attempt.abort(); });
    try {
      const result = await navigate(
        current => verifyDispatchSession(read, part, session, attempt.signal, () => current() && receiptScopeIsCurrent(read)),
        attempt.signal,
      );
      if (result === 'unavailable' && !attempt.signal.aborted) setOpenFailed(true);
    } catch {
      if (!attempt.signal.aborted && receiptScopeIsCurrent(read)) setOpenFailed(true);
    } finally {
      unsubscribe();
      if (navigation.current === attempt) {
        navigation.current = null;
        setOpening(false);
      }
    }
  };

  const historical = <>
    {receipt ? <div role="status" className="task-batch-summary">
      <span className="font-medium">{t(`harnessDispatch.status.${receipt.status}`)}</span>
      {receipt.detail && <span> · {receipt.detail}</span>}
    </div> : authorized && !query.error && <p role="status" className="task-batch-summary">{t('harnessDispatch.loading')}</p>}
    {(!authorized || query.error) && <p role="alert" className="task-batch-summary text-destructive">{t('harnessDispatch.loadFailed')}</p>}
    {receipt?.commandId && <p className="task-batch-summary">{t('harnessDispatch.command', { command: receipt.commandId })}</p>}
    {receipt?.updatedAt && <p className="task-batch-summary">{t('harnessDispatch.updated', { at: new Date(receipt.updatedAt).toLocaleString() })}</p>}

  </>;
  const status = !part.attemptId && receipt && ['completed', 'failed', 'expired', 'unknown', 'interrupted', 'running'].includes(receipt.status)
    ? <AssistantDelivery id={part.workRequestId} requestId={part.requestId} fallback={historical} />
    : historical;
  const content = <>
    {status}
    {session && <Button variant="outline" size="sm" disabled={opening} onClick={() => void open()}>{t('harnessDispatch.openSession')}</Button>}
    {openFailed && <p role="alert" className="task-batch-summary text-destructive">{t('harnessDispatch.sessionUnavailable')}</p>}
  </>;
  return embedded ? content : <Surface as="section" tone="card" className="task-batch-card" data-testid="harness-dispatch-card" aria-live="polite">
    <h2 className="task-batch-title">{t('harnessDispatch.title')}</h2>
    <p className="task-batch-summary">{t('harnessDispatch.target', { target: part.targetLabel || t('harnessDispatch.targetPending') })}</p>
    {part.instruction && <p className="task-batch-summary">{t('harnessDispatch.instruction', { instruction: part.instruction })}</p>}
    {content}
  </Surface>;
}
