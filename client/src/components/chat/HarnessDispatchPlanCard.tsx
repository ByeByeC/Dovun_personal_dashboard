import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ContextType, type MouseEvent, type ReactNode } from 'react';
import { onlineManager, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ChatMessage, HarnessDispatchPlanPart } from '@/chat.js';
import { ApiError } from '@/lib/api.js';
import { dispatchClaimed, reserveDispatchClaim } from '@/lib/harness-dispatch-claims.js';
import {
  authorizeDispatchPlan, dispatchClaimKey, dispatchPlanIsLive, dispatchPlanScopeIsCurrent, findDispatchSource,
  readDispatchOwnerBinding, readDispatchPlan, verifyDispatchPreview, type DispatchPlan as Plan, type DispatchPreview,
} from '@/lib/harness-dispatch-plan.js';
import { receiptScopeIsCurrent, type ReceiptScope } from '@/lib/harness-dispatch-receipt.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';
import { Button } from '@/components/ui/button.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import { harnessNames } from '../../../../server/src/node-agent/harness-protocol.js';
import { DispatchPlanThread } from './DispatchPlanThread.js';

type Props = { part: HarnessDispatchPlanPart; message: ChatMessage; renderReceipt: (id: string) => ReactNode };
type Thread = NonNullable<ContextType<typeof DispatchPlanThread>>;
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const onlineNow = () => onlineManager.isOnline();

export function HarnessDispatchPlanCard(props: Props) {
  const thread = useContext(DispatchPlanThread);
  const scope = useEditorRuntime()?.scopeKey ?? '';
  const boundary = useSyncExternalStore(workspaceReadBoundary.subscribe, workspaceReadBoundary.get);
  if (!thread?.conversationId || !scope || (props.part.conversationId !== undefined && props.part.conversationId !== thread.conversationId)) return null;
  const read = { scope, generation: boundary.generation };
  return <DispatchPlan key={JSON.stringify([scope, boundary.generation, thread.conversationId, thread.visit, props.part.planId])}
    {...props} thread={thread} read={read} />;
}

function DispatchPlan({ part, message, renderReceipt, thread, read }: Props & { thread: Thread; read: ReceiptScope }) {
  const { t } = useTranslation('chat');
  const boundary = workspaceReadBoundary.get();
  const online = useSyncExternalStore(subscribeOnline, onlineNow);
  const [verified, setVerified] = useState<{ preview: DispatchPreview; source: ChatMessage; runId: string } | null>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const [claimed, setClaimed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [expiredHere, setExpiredHere] = useState(false);
  const attemptRef = useRef<AbortController | null>(null);
  const viewedPlan = useRef<Plan | null>(null);

  const authorization = useQuery({
    queryKey: ['dispatch-authority', read.scope, read.generation],
    enabled: online && receiptScopeIsCurrent(read) && !boundary.binding,
    gcTime: 0, retry: false,
    queryFn: ({ signal }) => readDispatchOwnerBinding(read, signal),
  });
  const authorized = online && dispatchPlanScopeIsCurrent(read) && !denied && !authorization.isError;
  const planQuery = useQuery({
    queryKey: ['dispatch-plan', read.scope, read.generation, thread.conversationId, thread.visit, part.planId, part.requestId],
    enabled: authorized,
    gcTime: 0, retry: false,
    queryFn: async ({ signal }) => {
      const plan = await readDispatchPlan(read, part, thread.conversationId, signal);
      return { plan, claimed: plan.status === 'pending' && await dispatchClaimed(dispatchClaimKey(read, plan)) };
    },
    refetchInterval: query => query.state.data?.plan.status === 'pending' && !query.state.error
      && dispatchPlanIsLive(query.state.data.plan) ? 3000 : false,
  });
  const plan = authorized && planQuery.isFetchedAfterMount && !planQuery.isError ? planQuery.data?.plan : undefined;
  const pending = plan?.status === 'pending' ? plan : undefined;
  const preview = pending?.preview;
  const source = preview && findDispatchSource(preview, message, thread.messages);
  useEffect(() => {
    if (!pending || !source || !message.runId) return;
    const controller = new AbortController();
    void verifyDispatchPreview(pending, source, message, controller.signal).then(matches => {
      if (!controller.signal.aborted) setVerified(matches ? { preview: pending.preview, source, runId: message.runId! } : null);
    }, () => { if (!controller.signal.aborted) setVerified(null); });
    return () => controller.abort();
  }, [pending, source, message.runId]);
  useEffect(() => {
    if (!pending) return;
    const delay = Math.max(0, Date.parse(pending.expiresAt) - Date.now());
    setExpiredHere(delay === 0);
    const timer = window.setTimeout(() => setExpiredHere(true), delay);
    return () => window.clearTimeout(timer);
  }, [pending?.expiresAt]);

  const checking = Boolean(claimed || planQuery.data?.claimed);
  const status = pending && (expiredHere || !dispatchPlanIsLive(pending)) ? 'expired' : plan?.status;
  const details = status === 'pending' && verified && verified.preview === preview && verified.source === source && verified.runId === message.runId
    ? verified.preview : null;
  useLayoutEffect(() => {
    viewedPlan.current = details ? pending ?? null : null;
  }, [details, pending]);
  useLayoutEffect(() => () => attemptRef.current?.abort(), []);

  const authorize = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!event.nativeEvent.isTrusted || attemptRef.current || !authorized || !pending || !details
      || checking || !dispatchPlanIsLive(pending)) return;
    const attempt = new AbortController();
    attemptRef.current = attempt;
    setAuthorizing(true);
    setFailed(false);
    const cancel = () => { if (!dispatchPlanScopeIsCurrent(read) || !onlineNow()) attempt.abort(); };
    const unsubscribe = workspaceReadBoundary.subscribe(cancel);
    const unsubscribeOnline = subscribeOnline(cancel);
    const hash = window.location.hash;
    const onNavigation = () => { if (window.location.hash !== hash) attempt.abort(); };
    window.addEventListener('popstate', onNavigation);
    window.addEventListener('hashchange', onNavigation);
    const current = () => attemptRef.current === attempt && !attempt.signal.aborted && window.location.hash === hash
      && onlineNow() && dispatchPlanScopeIsCurrent(read);
    try {
      const result = await authorizeDispatchPlan(read, part, pending, attempt.signal, () => current() && viewedPlan.current === pending, reserveDispatchClaim);
      if (current() && result === 'checking') setClaimed(true);
    } catch (error) {
      if (current() && viewedPlan.current === pending) {
        if (error instanceof ApiError && [401, 403].includes(error.status ?? 0)) setDenied(true);
        else {
          setVerified(null);
          setFailed(true);
        }
      }
    } finally {
      unsubscribe();
      unsubscribeOnline();
      window.removeEventListener('popstate', onNavigation);
      window.removeEventListener('hashchange', onNavigation);
      if (current()) void planQuery.refetch();
      if (attemptRef.current === attempt) {
        attemptRef.current = null;
        setAuthorizing(false);
      }
    }
  };

  const unavailable = denied || authorization.isError || planQuery.isError || !online
    || (boundary.binding !== null && !authorized) || !receiptScopeIsCurrent(read);
  return <Surface as="section" tone="card" className="task-batch-card" data-testid="harness-dispatch-card" aria-live="polite">
    <h2 className="task-batch-title">{t('harnessDispatch.title')}</h2>
    {unavailable ? <p role="alert" className="task-batch-summary">{t('harnessDispatch.planLoadFailed')}</p> :
      <p role="status" className="task-batch-summary">
        {status === 'pending' && checking ? t('harnessDispatch.checking') :
          status ? t(`harnessDispatch.plan.${status}`) : t('harnessDispatch.loading')}
      </p>}
    {details && <>
      <p className="task-batch-summary">{t('harnessDispatch.detailsTarget', { computer: details.target.nodeName,
        project: details.target.projectName, harness: harnessNames[details.target.harness] })}</p>
      <DispatchPlanDetails details={details} />
    </>}
    {status === 'pending' && !details && !failed && <p role="status" className="task-batch-summary">{t('harnessDispatch.detailsUnavailable')}</p>}
    {details && !checking && <Button type="button" size="sm" disabled={authorizing} onClick={event => void authorize(event)}>
      {t(authorizing ? 'harnessDispatch.authorizing' : 'harnessDispatch.authorize')}
    </Button>}
    {failed && authorized && !unavailable && <p role="alert" className="task-batch-summary">{t('harnessDispatch.authorizeFailed')}</p>}
    {plan?.status === 'used' && renderReceipt(plan.workRequestId)}
    {status === 'pending' && checking && <Button type="button" variant="outline" size="sm" disabled={planQuery.isFetching}
      onClick={() => void planQuery.refetch()}>{t('harnessDispatch.checkReceipt')}</Button>}
  </Surface>;
}

function DispatchPlanDetails({ details }: { details: DispatchPreview }) {
  const { t } = useTranslation('chat');
  const { source, target, continuation, brief, sendText } = details;
  const scope = source.scope.kind === 'topic'
    ? t('harnessDispatch.sourceTopic', { id: source.scope.topicId })
    : t(`harnessDispatch.sourceScope.${source.scope.kind}`);
  return <Disclosure>
    <DisclosureTrigger>{t('harnessDispatch.details')}</DisclosureTrigger>
    <div className="min-w-0 space-y-2 px-3 pb-3 pt-2 text-sm">
      <p className="break-all">{t('harnessDispatch.sourceMessage', { id: source.messageId, scope })}</p>
      {source.taskId && <p className="break-all">{t('harnessDispatch.sourceTask', { id: source.taskId })}</p>}
      <p className="break-all">{t('harnessDispatch.directory', { path: target.registeredCwd })}</p>
      <p className="break-all">{continuation ? t('harnessDispatch.resumeSession', { id: continuation.sessionId }) : t('harnessDispatch.newSession')}</p>
      {continuation && <p className="break-all">{t('harnessDispatch.nativeThread', { id: continuation.nativeThreadId })}</p>}
      {brief.attachments.length > 0 && <>
        <h3 className="font-medium">{t('harnessDispatch.selectedAttachments')}</h3>
        <ul className="list-inside list-disc break-all">{brief.attachments.map(item =>
          <li key={JSON.stringify([item.type, item.id, item.selectionId])}>
            {t('harnessDispatch.frozenRevision', { label: item.title || item.id, revision: item.revision })}
          </li>)}</ul>
      </>}
      <h3 className="font-medium">{t('harnessDispatch.fullInstruction')}</h3>
      <p className="whitespace-pre-wrap break-words">{sendText}</p>
    </div>
  </Disclosure>;
}
