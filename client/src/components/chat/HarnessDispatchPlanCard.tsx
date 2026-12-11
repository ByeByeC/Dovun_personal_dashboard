import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ContextType, type MouseEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ChatMessage, HarnessDispatchPlanPart } from '@/chat.js';
import { ApiError } from '@/lib/api.js';
import { dispatchClaimed, reserveDispatchClaim } from '@/lib/harness-dispatch-claims.js';
import {
  authorizeDispatchPlan, canAuthorizeDispatch, dispatchClaimKey, dispatchPlanScopeIsCurrent, readDispatchOwnerBinding, readDispatchPlan,
  resolveDispatchDetails, verifyPlanWorkRequest, type DispatchDetails,
} from '@/lib/harness-dispatch-plan.js';
import { receiptScopeIsCurrent, type ReceiptScope } from '@/lib/harness-dispatch-receipt.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';
import { Button } from '@/components/ui/button.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import { harnessNames, type HarnessKind } from '../../../../server/src/node-agent/harness-protocol.js';
import { DispatchPlanThread } from './DispatchPlanThread.js';

type Props = { part: HarnessDispatchPlanPart; message: ChatMessage; renderReceipt: (id: string) => ReactNode };
type Thread = NonNullable<ContextType<typeof DispatchPlanThread>>;

export function HarnessDispatchPlanCard(props: Props) {
  const thread = useContext(DispatchPlanThread);
  const scope = useEditorRuntime()?.scopeKey ?? '';
  const boundary = useSyncExternalStore(workspaceReadBoundary.subscribe, workspaceReadBoundary.get);
  if (!thread?.conversationId || !scope) return null;
  const read = { scope, generation: boundary.generation };
  return <DispatchPlan key={JSON.stringify([scope, boundary.generation, thread.visit, props.part.planId])}
    {...props} thread={thread} read={read} />;
}

function DispatchPlan({ part, message, renderReceipt, thread, read }: Props & { thread: Thread; read: ReceiptScope }) {
  const { t } = useTranslation('chat');
  const boundary = workspaceReadBoundary.get();
  const [details, setDetails] = useState<DispatchDetails | null>();
  const [authorizing, setAuthorizing] = useState(false);
  const [claimed, setClaimed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [expiredHere, setExpiredHere] = useState(false);
  const attemptRef = useRef<AbortController | null>(null);

  const authorization = useQuery({
    queryKey: ['dispatch-authority', read.scope, read.generation],
    enabled: receiptScopeIsCurrent(read) && !boundary.binding,
    gcTime: 0, retry: false,
    queryFn: ({ signal }) => readDispatchOwnerBinding(read, signal),
  });
  const authorized = dispatchPlanScopeIsCurrent(read) && !denied;
  const planQuery = useQuery({
    queryKey: ['dispatch-plan', read.scope, read.generation, part.planId, part.requestId],
    enabled: authorized,
    gcTime: 0, retry: false,
    queryFn: async ({ signal }) => {
      const plan = await readDispatchPlan(read, part, signal);
      return { plan, claimed: plan.status === 'pending' && !plan.workRequestId && await dispatchClaimed(dispatchClaimKey(read, part)) };
    },
    refetchInterval: query => {
      const plan = query.state.data?.plan;
      return !query.state.error && ((plan?.status === 'pending' && !plan.workRequestId && Date.parse(plan.expiresAt) > Date.now())
        || (plan?.status === 'used' && !plan.workRequestId && Date.parse(plan.expiresAt) > Date.now())) ? 3000 : false;
    },
  });
  const plan = authorized && planQuery.isFetchedAfterMount && !planQuery.isError ? planQuery.data?.plan : undefined;
  useEffect(() => {
    if (!plan) { setDetails(undefined); return; }
    const controller = new AbortController();
    setDetails(undefined);
    void resolveDispatchDetails(part, thread.conversationId, message, thread.messages, controller.signal)
      .then(value => { if (!controller.signal.aborted) setDetails(value); }, () => { if (!controller.signal.aborted) setDetails(null); });
    return () => controller.abort();
  }, [part, message.id, message.tools, message.toolCalls, thread.conversationId, thread.messages, Boolean(plan)]);
  useEffect(() => {
    if (!plan || plan.status !== 'pending') return;
    const delay = Math.max(0, Date.parse(plan.expiresAt) - Date.now());
    setExpiredHere(delay === 0);
    const timer = window.setTimeout(() => setExpiredHere(true), delay);
    return () => window.clearTimeout(timer);
  }, [plan?.status, plan?.expiresAt]);
  useLayoutEffect(() => () => attemptRef.current?.abort(), []);
  const workRequest = useQuery({
    queryKey: ['authorized-dispatch-work', read.scope, read.generation, part.planId, plan?.workRequestId],
    enabled: authorized && plan?.status === 'used' && !!plan.workRequestId && !!details,
    gcTime: 0, retry: false,
    queryFn: ({ signal }) => verifyPlanWorkRequest(read, part, plan!, details!, signal),
  });

  const checking = Boolean(claimed || planQuery.data?.claimed);
  const authorize = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!event.nativeEvent.isTrusted || attemptRef.current || !authorized || !plan || !details
      || checking || !canAuthorizeDispatch(plan, details)) return;
    const attempt = new AbortController();
    attemptRef.current = attempt;
    setAuthorizing(true);
    setFailed(false);
    const cancel = () => { if (!dispatchPlanScopeIsCurrent(read)) attempt.abort(); };
    const unsubscribe = workspaceReadBoundary.subscribe(cancel);
    const hash = window.location.hash;
    const onNavigation = () => { if (window.location.hash !== hash) attempt.abort(); };
    window.addEventListener('popstate', onNavigation);
    window.addEventListener('hashchange', onNavigation);
    const current = () => attemptRef.current === attempt && !attempt.signal.aborted
      && window.location.hash === hash && dispatchPlanScopeIsCurrent(read);
    try {
      const result = await authorizeDispatchPlan(read, part, details, attempt.signal, current, reserveDispatchClaim);
      if (current() && result === 'checking') setClaimed(true);
    } catch (error) {
      if (current()) {
        if (error instanceof ApiError && [401, 403].includes(error.status ?? 0)) setDenied(true);
        else setFailed(true);
      }
    } finally {
      unsubscribe();
      window.removeEventListener('popstate', onNavigation);
      window.removeEventListener('hashchange', onNavigation);
      if (current()) void planQuery.refetch();
      if (attemptRef.current === attempt) {
        attemptRef.current = null;
        setAuthorizing(false);
      }
    }
  };

  const unavailable = denied || authorization.isError || planQuery.isError
    || (boundary.binding !== null && !authorized) || !receiptScopeIsCurrent(read);
  const status = plan?.status === 'pending' && expiredHere ? 'expired' : plan?.status;
  const verified = plan?.status === 'used' && authorized && workRequest.isFetchedAfterMount && !workRequest.isError ? workRequest.data : null;
  const canAuthorize = status === 'pending' && !checking && plan && canAuthorizeDispatch(plan, details ?? null);
  return <Surface as="section" tone="card" className="task-batch-card" data-testid="harness-dispatch-card" aria-live="polite">
    <h2 className="task-batch-title">{t('harnessDispatch.title')}</h2>
    {unavailable ? <p role="alert" className="task-batch-summary">{t('harnessDispatch.planLoadFailed')}</p> :
      <p role="status" className="task-batch-summary">
        {status === 'pending' && !plan?.workRequestId && checking ? t('harnessDispatch.checking') :
          status ? t(`harnessDispatch.plan.${status}`) : t('harnessDispatch.loading')}
      </p>}
    {plan && details && <Disclosure>
      <DisclosureTrigger>{t('harnessDispatch.details')}</DisclosureTrigger>
      <div className="min-w-0 space-y-2 px-3 pb-3 pt-2 text-sm">
        <p>{t('harnessDispatch.detailsTarget', { computer: details.target.nodeName, project: details.target.projectName,
          harness: harnessNames[details.target.harness as HarnessKind] ?? details.target.harness })}</p>
        <p className="break-all">{t('harnessDispatch.directory', { path: details.target.path })}</p>
        <p className="break-all">{details.sessionId ? t('harnessDispatch.resumeSession', { id: details.sessionId }) : t('harnessDispatch.newSession')}</p>
        <h3 className="font-medium">{t('harnessDispatch.fullInstruction')}</h3>
        <p className="whitespace-pre-wrap break-words">{details.instruction}</p>
        {details.scope && <p className="whitespace-pre-wrap break-words">{t('harnessDispatch.detailScope', { content: details.scope })}</p>}
        {details.acceptance && <p className="whitespace-pre-wrap break-words">{t('harnessDispatch.detailAcceptance', { content: details.acceptance })}</p>}
        {details.attachments.length > 0 && <>
          <h3 className="font-medium">{t('harnessDispatch.selectedAttachments')}</h3>
          <ul className="list-inside list-disc break-all">{details.attachments.map(item => {
            const frozen = verified?.attachments.find(attachment => attachment.type === item.kind && attachment.id === item.id);
            const label = frozen?.title ?? item.title ?? item.id;
            return <li key={item.kind + ':' + item.id}>
              {frozen?.revision !== undefined ? t('harnessDispatch.frozenRevision', { label, revision: frozen.revision }) :
                item.selectionRevision !== undefined ? t('harnessDispatch.selectionRevision', { label, revision: item.selectionRevision }) : label}
            </li>;
          })}</ul>
          {details.attachments.some(item => !verified?.attachments.some(attachment =>
            attachment.type === item.kind && attachment.id === item.id && typeof attachment.revision === 'number')) &&
            <p role="status">{t('harnessDispatch.attachmentVersionUnavailable')}</p>}
        </>}
      </div>
    </Disclosure>}
    {plan && details === null && <p role="status" className="task-batch-summary">{t('harnessDispatch.detailsUnavailable')}</p>}
    {canAuthorize &&
      <Button type="button" size="sm" disabled={authorizing} onClick={event => void authorize(event)}>
        {t(authorizing ? 'harnessDispatch.authorizing' : 'harnessDispatch.authorize')}
      </Button>}
    {failed && authorized && <p role="alert" className="task-batch-summary">{t('harnessDispatch.authorizeFailed')}</p>}
    {status === 'used' && verified ? renderReceipt(verified.id) : status === 'used' && (workRequest.isError || workRequest.isSuccess && !verified) &&
      <p role="alert" className="task-batch-summary">{t('harnessDispatch.authorizeIncomplete')}</p>}
    {plan && !verified && (status === 'used' || checking || !!plan.workRequestId) &&
      <Button type="button" variant="outline" size="sm" disabled={planQuery.isFetching || workRequest.isFetching} onClick={() => {
        void planQuery.refetch();
        if (details && plan.workRequestId && plan.status === 'used') void workRequest.refetch();
      }}>{t('harnessDispatch.checkReceipt')}</Button>}
  </Surface>;
}
