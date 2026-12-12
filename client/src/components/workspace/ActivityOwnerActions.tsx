import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge.js';
import { Button } from '@/components/ui/button.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { Surface } from '@/components/ui/surface.js';
import { Textarea } from '@/components/ui/textarea.js';
import { intlLocale } from '../../i18n/index.js';
import { ApiError } from '@/lib/api.js';
import {
  activityProblem, authorizeWorkActivityPlan, confirmWorkActivityCompletion, createWorkActivityPlan,
  decideWorkActivityProposal, previewWorkActivityCompletion, recordWorkActivityReview,
  type ActivityAction, type WorkActivityAttempt, type WorkActivityCompletionPreview, type WorkActivityDetail,
  type WorkActivityPlan, type WorkActivityReadScope,
} from './work-activity-api.js';

/**
 * Owner actions for one activity: plan a first send / continuation / rework, review the frozen
 * final result, and complete the source task through an explicit impact preview. Every action
 * is addressed to the same workspace generation it was started in, and the server refuses an
 * expired plan, a changed preview, a repeated operation or an unverified result.
 */

const actionProblemKeys: Record<string, string> = {
  ACTIVITY_PLAN_EXPIRED: 'expiredPlan',
  ACTIVITY_PLAN_CHANGED: 'changedPlan',
  ACTIVITY_PLAN_INVALID: 'invalidPlan',
  ACTIVITY_PLAN_UNVERIFIED: 'unverifiedPlan',
  ACTIVITY_PLAN_NOT_FOUND: 'missingPlan',
  ACTIVITY_ALREADY_STARTED: 'alreadyStarted',
  ACTIVITY_NOT_STARTED: 'notStarted',
  ACTIVITY_REQUIRED: 'notActivity',
  ACTIVITY_NOT_FOUND: 'missingActivity',
  WORKSPACE_CHANGED: 'workspaceChanged',
  WORK_ACTIVITY_LOCAL_ONLY: 'localOnly',
  WORKSPACE_BOUND: 'workspaceChanged',
  PREVIEW_EXPIRED: 'expiredPreview',
  VERSION_CONFLICT: 'versionConflict',
  WORK_ACTIVITY_RESULT_UNVERIFIED: 'unverifiedResult',
  WORK_ACTIVITY_ALREADY_REVIEWED: 'alreadyReviewed',
  WORK_ACTIVITY_ATTEMPT_STALE: 'staleAttempt',
  WORK_ACTIVITY_TASK_SOURCE_MISMATCH: 'taskMismatch',
  REASON_REQUIRED: 'reasonRequired',
  REQUEST_CONFLICT: 'requestConflict',
  IDEMPOTENCY_CONFLICT: 'requestConflict',
  REVIEW_REQUIRED: 'refreshPreview',
  PREVIEW_REQUIRED: 'refreshPreview',
  TASK_NOT_EDITABLE: 'taskNotEditable',
  SUBTASKS_INCOMPLETE: 'subtasksIncomplete',
};

export function actionProblemKey(error: unknown) {
  if (error instanceof ApiError && error.code && actionProblemKeys[error.code]) return `actions.errors.${actionProblemKeys[error.code]}`;
  const problem = activityProblem(error);
  return `actions.errors.${problem === 'permission' ? 'permission' : problem === 'missing' ? 'missingActivity' : 'failed'}`;
}

function useAction<T>() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [result, setResult] = useState<T>();
  const pending = useRef<AbortController | null>(null);
  const run = async (work: (signal: AbortSignal) => Promise<T | undefined>) => {
    if (pending.current) return undefined;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const value = await work(controller.signal);
      if (!controller.signal.aborted && value !== undefined) setResult(value);
      return value;
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure);
      return undefined;
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  };
  return { busy, error, result, run, setResult };
}

function ActionProblem({ error }: { error: unknown }) {
  const { t } = useTranslation('workspace');
  if (!error) return null;
  return <p role="alert" className="text-sm text-destructive">{t(actionProblemKey(error))}</p>;
}

export function ActivitySendActions({ read, activity, onChanged }: {
  read: WorkActivityReadScope; activity: WorkActivityDetail; onChanged: () => void;
}) {
  const { t } = useTranslation('workspace');
  const [plan, setPlan] = useState<WorkActivityPlan>();
  const [busy, setBusy] = useState<ActivityAction | 'confirm' | null>(null);
  const [problem, setProblem] = useState<string>();
  const [sent, setSent] = useState<string>();
  const planPanel = useRef<HTMLDivElement>(null);
  useEffect(() => { if (plan) planPanel.current?.focus(); }, [plan?.planId]);
  const started = activity.requests.some((request) => request.attempts.length > 0);
  const actionLabel: Record<ActivityAction, string> = {
    first_send: t('actions.firstSend'), continue: t('actions.continue'), rework: t('actions.rework'),
  };
  const choose = async (action: ActivityAction) => {
    if (busy) return;
    setBusy(action);
    setProblem(undefined);
    setSent(undefined);
    try {
      setPlan(await createWorkActivityPlan(read, activity.id, action, AbortSignal.timeout(30_000)));
    } catch (error) {
      setProblem(actionProblemKey(error));
    } finally {
      setBusy(null);
    }
  };
  const confirm = async () => {
    if (!plan || busy) return;
    setBusy('confirm');
    setProblem(undefined);
    try {
      const result = await authorizeWorkActivityPlan(read, plan.planId, plan.planHash, AbortSignal.timeout(60_000));
      setSent(t(`actions.receiptStatus.${result.receipt?.status ?? 'received'}`));
      setPlan({ ...plan, status: 'used', workRequestId: result.workRequestId });
      onChanged();
    } catch (error) {
      setProblem(actionProblemKey(error));
      // A changed or expired plan cannot be reconfirmed; keep its frozen text visible.
      setPlan({ ...plan, status: 'expired' });
    } finally {
      setBusy(null);
    }
  };
  return <Surface tone="sheet" className="space-y-3 p-3">
    <h3 className="text-sm font-medium">{t('actions.title')}</h3>
    <p className="text-xs text-muted-foreground">{t('actions.hint')}</p>
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" className="min-h-11" disabled={!!busy || started}
        onClick={() => void choose('first_send')}>{t('actions.firstSend')}</Button>
      <Button type="button" variant="outline" className="min-h-11" disabled={!!busy || !started}
        onClick={() => void choose('continue')}>{t('actions.continue')}</Button>
      <Button type="button" variant="outline" className="min-h-11" disabled={!!busy || !started}
        onClick={() => void choose('rework')}>{t('actions.rework')}</Button>
    </div>
    {problem && <p role="alert" className="text-sm text-destructive">{t(problem)}</p>}
    {sent && <p role="status" className="text-sm">{t('actions.sent', { status: sent })}</p>}
    {plan && <div ref={planPanel} tabIndex={-1} role="group" aria-label={t('actions.planAria')} className="space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{actionLabel[plan.action]}</Badge>
        <span className="text-xs text-muted-foreground">{t('actions.planExpires', {
          time: new Date(plan.expiresAt).toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' }),
        })}</span>
        <span className="break-all text-xs text-muted-foreground">{t('actions.planHash', { hash: plan.planHash.slice(0, 12) })}</span>
      </div>
      <p className="whitespace-pre-wrap break-words text-sm">{plan.instruction}</p>
      <dl className="space-y-1 text-sm">
        <div><dt className="font-medium">{t('actions.planTarget')}</dt>
          <dd className="break-all">{plan.target.label || [plan.target.nodeName, plan.target.projectName].filter(Boolean).join(' · ') || '—'}
            {typeof plan.target.path === 'string' && <span className="block break-all text-xs text-muted-foreground">{plan.target.path}</span>}
          </dd></div>
        {plan.action === 'continue' && plan.sessionId && <div><dt className="font-medium">{t('actions.planSession')}</dt>
          <dd className="break-all text-xs">{plan.sessionId}</dd></div>}
        {plan.action === 'rework' && plan.previousRequestId && <div><dt className="font-medium">{t('actions.planPrevious')}</dt>
          <dd className="break-all text-xs">{plan.previousRequestId}</dd></div>}
        <div><dt className="font-medium">{t('actions.planAttempt')}</dt><dd>{t('actions.attemptNumber', { number: plan.attemptSequence })}</dd></div>
      </dl>
      {plan.status !== 'pending'
        ? <p role="status" className="text-sm text-muted-foreground">{t('actions.planNoLongerValid')}</p>
        : <div className="flex flex-wrap gap-2">
          <Button type="button" className="min-h-11" disabled={!!busy} onClick={() => void confirm()}>{t('actions.confirmSend')}</Button>
          <Button type="button" variant="outline" className="min-h-11" disabled={!!busy}
            onClick={() => { setPlan(undefined); setProblem(undefined); }}>{t('actions.cancel')}</Button>
        </div>}
    </div>}
  </Surface>;
}

function reviewSummary(attempt: WorkActivityAttempt) {
  const reviews = attempt.reviews ?? [];
  return reviews[reviews.length - 1];
}

export function AttemptResult({ read, activity, attempt, onChanged }: {
  read: WorkActivityReadScope; activity: WorkActivityDetail;
  attempt: WorkActivityAttempt; onChanged: () => void;
}) {
  const { t } = useTranslation('workspace');
  const [rejecting, setRejecting] = useState(false);
  const [comment, setComment] = useState('');
  const [preview, setPreview] = useState<WorkActivityCompletionPreview>();
  const [impactId, setImpactId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [proposal, setProposal] = useState<{ proposalId: string; proposalRevision: number }>();
  const [notice, setNotice] = useState<string>();
  const final = attempt.finalResult;
  const reviews = attempt.reviews ?? [];
  const reviewed = reviews.length > 0;
  const taskId = activity.sourceKind === 'task' ? activity.sourceTaskId : null;
  const target = preview?.preview.map((item) => item.detail?.target).find(Boolean);

  const submitReview = async (decision: 'accept' | 'reject', text: string) => {
    if (!final || busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await recordWorkActivityReview(read, activity.id, {
        activityId: activity.id, attemptId: attempt.id, resultId: final.resultId,
        operationId: crypto.randomUUID(), decision, comment: text,
      }, AbortSignal.timeout(30_000));
      setRejecting(false);
      setComment('');
      onChanged();
    } catch (error) {
      setProblem(actionProblemKey(error));
    } finally {
      setBusy(false);
    }
  };

  // The impact preview resolves the current task revision; the confirmation reuses that same
  // operation id and submits exactly the revision and child set the preview showed.
  // Marking a parent done with open subtasks is refused by the task rules, so the owner
  // preview always includes the exact child set instead of offering an invalid choice.
  const openImpact = async (nextChildren: boolean) => {
    if (!final || !taskId || busy) return;
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    const operationId = impactId ?? crypto.randomUUID();
    if (!impactId) setImpactId(operationId);
    try {
      const value = await previewWorkActivityCompletion(read, activity.id, {
        activityId: activity.id, attemptId: attempt.id, resultId: final.resultId,
        operationId, taskId, completeChildren: nextChildren,
      }, AbortSignal.timeout(30_000));
      setPreview(value);
    } catch (error) {
      setProblem(actionProblemKey(error));
      setPreview(undefined);
    } finally {
      setBusy(false);
    }
  };

  const confirmImpact = async (approval: 'owner_confirmation' | 'proposal') => {
    if (!final || !taskId || !preview || !target || !impactId || target.revision === null || busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const result = await confirmWorkActivityCompletion(read, activity.id, {
        activityId: activity.id, attemptId: attempt.id, resultId: final.resultId, operationId: impactId,
        decision: 'accept', comment: '',
        completeTask: {
          taskId, expectedTaskRevision: target.revision, completeChildren: target.completeChildren,
          expectedChildRevisions: Object.fromEntries(target.children.map((child) => [child.id, child.revision])),
        },
        approval,
      }, preview.previewToken, AbortSignal.timeout(60_000));
      setPreview(undefined);
      if (result?.status === 'pending_approval' && typeof result.proposalId === 'string') {
        setProposal({ proposalId: result.proposalId, proposalRevision: Number(result.proposalRevision ?? 1) });
        setNotice(t('actions.proposedNote'));
      } else {
        setNotice(t('actions.completeDone'));
        onChanged();
      }
    } catch (error) {
      setProblem(actionProblemKey(error));
      // A stale preview cannot be reconfirmed: the next preview reads the new revisions.
      setPreview(undefined);
      setImpactId(undefined);
    } finally {
      setBusy(false);
    }
  };

  const decideProposal = async (decision: 'approve' | 'reject') => {
    if (!proposal || busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await decideWorkActivityProposal(read, activity.id, proposal.proposalId, decision, {
        expectedRevision: proposal.proposalRevision, requestId: crypto.randomUUID(),
        ...(decision === 'reject' ? { reason: t('actions.proposalWithdrawn') } : {}),
      }, AbortSignal.timeout(30_000));
      setNotice(t(decision === 'approve' ? 'actions.completeDone' : 'actions.proposalRejected'));
      setProposal(undefined);
      onChanged();
    } catch (error) {
      setProblem(actionProblemKey(error));
    } finally {
      setBusy(false);
    }
  };

  return <div className="space-y-2">
    {final ? <div className="space-y-1 rounded-md border p-2">
      <div className="flex flex-wrap items-center gap-2">
        <h5 className="text-sm font-medium">{t('actions.finalResult')}</h5>
        <Badge variant="default">{t('actions.reviewable')}</Badge>
      </div>
      <p className="whitespace-pre-wrap break-words text-sm">{final.text}</p>
      <p className="break-all text-xs text-muted-foreground">{t('actions.finalHash', { id: final.resultId, hash: final.contentHash })}</p>
      {!final.availability.nodeOnline && <p className="text-xs text-muted-foreground">{t('actions.finalStoredOnly')}</p>}
    </div> : <p className="text-sm text-muted-foreground">{t('actions.unverified')}</p>}

    {reviews.map((review) => <div key={`${review.operationId ?? ''}:${review.createdAt}`} className="rounded-md border p-2 text-sm">
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant={review.decision === 'accept' ? 'default' : 'secondary'}>
          {t(review.decision === 'accept' ? 'actions.accepted' : 'actions.rejected')}
        </Badge>
        <span className="text-xs text-muted-foreground">{t('actions.reviewedAt', {
          time: new Date(review.createdAt).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' }),
        })}</span>
      </p>
      {review.comment && <p className="whitespace-pre-wrap break-words text-muted-foreground">{review.comment}</p>}
    </div>)}

    {problem && <p role="alert" className="text-sm text-destructive">{t(problem)}</p>}
    {notice && <p role="status" className="text-sm">{notice}</p>}

    {final && !reviewed && <>
      {rejecting
        ? <div className="space-y-2">
          <Textarea aria-label={t('actions.rejectReason')} placeholder={t('actions.rejectPlaceholder')}
            value={comment} onChange={(event) => setComment(event.target.value)} />
          <div className="flex flex-wrap gap-2">
            <Button type="button" className="min-h-11" variant="destructive" disabled={busy || !comment.trim()}
              onClick={() => void submitReview('reject', comment.trim())}>{t('actions.confirmReject')}</Button>
            <Button type="button" className="min-h-11" variant="outline" disabled={busy}
              onClick={() => { setRejecting(false); setComment(''); }}>{t('actions.cancel')}</Button>
          </div>
        </div>
        : <div className="flex flex-wrap gap-2">
          <Button type="button" className="min-h-11" disabled={busy} onClick={() => void submitReview('accept', '')}>
            {t('actions.accept')}
          </Button>
          <Button type="button" className="min-h-11" variant="outline" disabled={busy} onClick={() => setRejecting(true)}>
            {t('actions.reject')}
          </Button>
        </div>}
      <p className="text-xs text-muted-foreground">{t('actions.acceptKeepsTask')}</p>
    </>}

    {final && !reviewed && taskId && !preview && !proposal && <div className="space-y-2 border-t pt-2">
      <Button type="button" variant="outline" className="min-h-11" disabled={busy}
        onClick={() => void openImpact(true)}>{t('actions.completeTask')}</Button>
    </div>}

    {preview && target && <Surface tone="sheet" className="space-y-2 p-3">
      <h5 className="font-medium">{t('actions.completeTitle')}</h5>
      <p className="text-sm">{t('actions.completeRevision', { revision: target.revision ?? '—' })}</p>
      {target.children.length > 0
        ? <label className="flex items-center gap-2 text-sm">
          <Checkbox checked disabled />
          {t('actions.completeChildren', { count: target.children.length })}
        </label>
        : <p className="text-sm text-muted-foreground">{t('actions.noChildren')}</p>}
      <p className="text-xs text-muted-foreground">{t('actions.completeHint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="min-h-11" disabled={busy} onClick={() => void confirmImpact('owner_confirmation')}>
          {t('actions.confirmComplete')}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void confirmImpact('proposal')}>
          {t('actions.submitProposal')}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={busy}
          onClick={() => { setPreview(undefined); setImpactId(undefined); setProblem(undefined); }}>{t('actions.cancel')}</Button>
      </div>
    </Surface>}

    {proposal && <div className="flex flex-wrap gap-2">
      <Button type="button" className="min-h-11" disabled={busy} onClick={() => void decideProposal('approve')}>
        {t('actions.approveProposal')}
      </Button>
      <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void decideProposal('reject')}>
        {t('actions.rejectProposal')}
      </Button>
    </div>}
  </div>;
}
