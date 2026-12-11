import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AiHistoryDialog } from '@/components/orchestration/AiHistoryDialog.js';
import { Badge } from '@/components/ui/badge.js';
import { Button } from '@/components/ui/button.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { Surface } from '@/components/ui/surface.js';
import { intlLocale } from '../../i18n/index.js';
import {
  activityProblem, loadWorkActivityDetail, useWorkActivityDetail, workActivityScopeIsCurrent,
  type ActivityProblem, type WorkActivityDetail, type WorkActivityReadScope,
  type WorkActivitySummary, type useWorkActivityList,
} from './work-activity-api.js';

type SourceActions = {
  onOpenTask: (id: string) => void;
};

function activityDate(value: string) {
  return new Date(value).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });
}

function ActivityError({ problem, retry }: { problem: ActivityProblem; retry?: () => void }) {
  const { t } = useTranslation('workspace');
  return <div className="space-y-2">
    <p className="text-sm text-muted-foreground" role="alert">{t(`workActivities.errors.${problem}`)}</p>
    {retry && <Button variant="outline" className="min-h-11" onClick={retry}>{t('workActivities.retry')}</Button>}
  </div>;
}

function SourceBadge({ sourceKind }: Pick<WorkActivitySummary, 'sourceKind'>) {
  const { t } = useTranslation('workspace');
  return <Badge variant="secondary">{t(sourceKind === 'task' ? 'workActivities.task' : 'workActivities.conversation')}</Badge>;
}

function SourceAction({ activity, onOpenTask }: SourceActions & { activity: WorkActivityDetail }) {
  const { t } = useTranslation('workspace');
  if (!activity.sourceAvailable) return <p className="text-sm text-muted-foreground">{t('workActivities.sourceUnavailable')}</p>;
  if (activity.sourceKind === 'task' && activity.sourceTaskId) {
    const id = activity.sourceTaskId;
    return <Button className="min-h-11" variant="outline" onClick={() => onOpenTask(id)}>{t('workActivities.openTask')}</Button>;
  }
  if (activity.sourceKind === 'conversation') {
    return <p className="text-sm text-muted-foreground">{t('workActivities.sourceMessageUnavailable')}</p>;
  }
  return null;
}

export function ActivityHistory({ activity, activityScope, ...sourceActions }: {
  activity: WorkActivityDetail;
  activityScope?: WorkActivityReadScope;
} & SourceActions) {
  const { t } = useTranslation('workspace');
  const [historyOpen, setHistoryOpen] = useState(false);
  const taskId = activity.sourceAvailable && activity.sourceKind === 'task' ? activity.sourceTaskId : null;
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <SourceBadge sourceKind={activity.sourceKind} />
      <SourceAction activity={activity} {...sourceActions} />
      {taskId && activityScope && <>
        <Button className="min-h-11" variant="outline" onClick={() => setHistoryOpen(true)}>{t('workActivities.openLegacyHistory')}</Button>
        <AiHistoryDialog taskId={taskId} activity={{ ...activityScope, id: activity.id }} open={historyOpen} onOpenChange={setHistoryOpen} />
      </>}
    </div>
    {activity.requests.map((request) => <Surface key={request.id} as="article" tone="sheet" className="min-w-0 space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{t('workActivities.frozenBrief')}</h3>
        <time className="text-xs text-muted-foreground" dateTime={request.createdAt}>{activityDate(request.createdAt)}</time>
      </div>
      <p className="break-words text-sm text-muted-foreground">
        {request.source.kind === 'task'
          ? t('workActivities.taskVersion', { title: request.source.title, revision: request.source.revision })
          : t('workActivities.sourceMessage', { id: request.source.messageId })}
      </p>
      <p className="whitespace-pre-wrap break-words text-sm">{request.brief.instruction}</p>
      {(request.brief.scope || request.brief.acceptance) && <dl className="space-y-2 text-sm">
        {request.brief.scope && <div><dt className="font-medium">{t('workActivities.scope')}</dt><dd className="whitespace-pre-wrap break-words">{request.brief.scope}</dd></div>}
        {request.brief.acceptance && <div><dt className="font-medium">{t('workActivities.acceptance')}</dt><dd className="whitespace-pre-wrap break-words">{request.brief.acceptance}</dd></div>}
      </dl>}
      {request.brief.attachments.length > 0 && <div className="space-y-1 text-sm">
        <h4 className="font-medium">{t('workActivities.attachments')}</h4>
        <ul className="list-inside list-disc break-words">{request.brief.attachments.map((item) => <li key={`${item.type}:${item.id}`}>{item.title}</li>)}</ul>
        {request.brief.truncated && <p className="text-muted-foreground">{t('workActivities.attachmentsTruncated')}</p>}
      </div>}
      <div className="space-y-2 border-t pt-3">
        <h4 className="text-sm font-medium">{t('workActivities.receipt')}</h4>
        <p className="break-words text-xs text-muted-foreground">
          {t('workActivities.recorded', { id: request.id })}
        </p>
        <p className="break-all text-xs text-muted-foreground">{t('workActivities.briefHash', { hash: request.briefHash })}</p>
        {request.attempts.length === 0 ? <p className="text-sm text-muted-foreground">{t('workActivities.noAttempts')}</p> :
          <ul className="space-y-2">{request.attempts.map((attempt) => <li className="space-y-1" key={attempt.id}>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>{t('workActivities.attempt', { number: attempt.sequence })}</span>
              <Badge variant={attempt.finalResult ? 'default' : 'secondary'}>
                {t(attempt.finalResult ? 'workActivities.reviewable' : 'workActivities.unverified')}
              </Badge>
              <time dateTime={attempt.createdAt} className="text-xs text-muted-foreground">{activityDate(attempt.createdAt)}</time>
            </div>
            <p className="break-all text-xs text-muted-foreground">{t('workActivities.attemptId', { id: attempt.id })}</p>
            {attempt.commandId && <p className="break-all text-xs text-muted-foreground">{t('workActivities.commandId', { id: attempt.commandId })}</p>}
            {attempt.finalResult && <div className="space-y-1 rounded-md border p-2">
              <h5 className="text-sm font-medium">{t('workActivities.finalResult')}</h5>
              <p className="whitespace-pre-wrap break-words text-sm">{attempt.finalResult.text}</p>
              <p className="break-all text-xs text-muted-foreground">
                {t('workActivities.finalResultHash', { id: attempt.finalResult.resultId, hash: attempt.finalResult.contentHash })}
              </p>
              {!attempt.finalResult.availability.nodeOnline && <p className="text-xs text-muted-foreground">
                {t('workActivities.finalResultStored')}
              </p>}
            </div>}
          </li>)}</ul>}
      </div>
    </Surface>)}
  </>;
}

type ActivityProps = SourceActions & {
  feed: ReturnType<typeof useWorkActivityList>;
  activityId?: string;
  onSelect: (id: string | null) => void;
};

export function WorkActivities({ feed, activityId, onSelect, ...sourceActions }: ActivityProps) {
  const { t } = useTranslation('workspace');
  const { read, list, available, problem } = feed;
  const detail = useWorkActivityDetail(read, activityId ?? '', available);
  const hadPanelFocus = useRef(false);
  const [sourceFailure, setSourceFailure] = useState<{ id: string; generation: number; problem: ActivityProblem }>();
  const sourceProblem = sourceFailure?.id === activityId && sourceFailure?.generation === read.generation
    ? sourceFailure?.problem : undefined;
  const heading = useRef<HTMLHeadingElement>(null);
  const selectedRow = useRef<HTMLButtonElement>(null);
  const lastSelected = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (activityId) {
      lastSelected.current = activityId;
      heading.current?.focus();
    } else if (lastSelected.current) {
      (selectedRow.current ?? heading.current)?.focus();
    }
  }, [activityId]);
  useLayoutEffect(() => {
    if (hadPanelFocus.current && document.activeElement === document.body) heading.current?.focus();
  }, [available, detail.isError, read.generation]);
  const openTask = async (taskId: string) => {
    if (!activityId || !workActivityScopeIsCurrent(read)) return;
    setSourceFailure(undefined);
    const origin = window.location.hash;
    try {
      const live = await loadWorkActivityDetail(read, activityId, AbortSignal.timeout(15_000));
      if (!workActivityScopeIsCurrent(read) || window.location.hash !== origin) return;
      if (!live?.sourceAvailable || live.sourceKind !== 'task' || live.sourceTaskId !== taskId) {
        setSourceFailure({ id: activityId, generation: read.generation, problem: 'sourceUnavailable' });
        return;
      }
      sourceActions.onOpenTask(taskId);
    } catch (error) {
      if (workActivityScopeIsCurrent(read) && window.location.hash === origin) {
        setSourceFailure({ id: activityId, generation: read.generation, problem: activityProblem(error) });
      }
    }
  };
  const rows = list.data?.pages.flatMap((page) => page.items) ?? [];
  const loading = <p role="status" className="text-sm text-muted-foreground">{t('workActivities.loading')}</p>;
  let content: ReactNode = loading;
  if (!read.scope) {
    content = <ActivityError problem="unavailable" />;
  } else if (!available) {
    if (problem) content = <ActivityError problem={problem} retry={problem === 'failed' ? () => void feed.retry() : undefined} />;
  } else if (activityId) {
    if (detail.isError) {
      const reason = activityProblem(detail.error);
      content = <ActivityError problem={reason} retry={reason === 'failed' ? () => void detail.refetch() : undefined} />;
    } else if (detail.isFetchedAfterMount && detail.data) {
      content = <>
        <ActivityHistory key={detail.data.id}
          activity={sourceProblem === 'sourceUnavailable' ? { ...detail.data, sourceAvailable: false } : detail.data}
          activityScope={read} onOpenTask={(id) => void openTask(id)} />
        {sourceProblem && sourceProblem !== 'sourceUnavailable' && <ActivityError problem={sourceProblem} />}
      </>;
    }
  } else {
    content = <>
      {rows.length === 0 ? <p className="py-6 text-sm text-muted-foreground">{t('workActivities.empty')}</p> :
        <Surface as="ul" tone="sheet" className="workspace-rows divide-y">
          {rows.map((row) => <li key={row.id}>
            <Button ref={lastSelected.current === row.id ? selectedRow : undefined}
              type="button" variant="row" size="bare" className="flex min-h-11 w-full flex-col items-start gap-1 px-4 py-2 text-left" onClick={() => onSelect(row.id)}>
              <span className="line-clamp-2 max-w-full break-words text-sm font-medium">{row.instructionPreview || t('workActivities.detail')}</span>
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <SourceBadge sourceKind={row.sourceKind} />
                {!row.sourceAvailable && <span>{t('workActivities.sourceUnavailable')}</span>}
                <time dateTime={row.createdAt}>{activityDate(row.createdAt)}</time>
              </span>
            </Button>
          </li>)}
        </Surface>}
      {list.isFetchNextPageError && <ActivityError problem="failed" />}
      {list.hasNextPage && <Button variant="outline" className="min-h-11" disabled={list.isFetching}
        onClick={() => void list.fetchNextPage()}>
        {t(list.isFetchingNextPage ? 'workActivities.loading' : list.isFetchNextPageError ? 'workActivities.retry' : 'workActivities.loadMore')}
      </Button>}
    </>;
  }
  return <section id="runs-panel-activities" role="tabpanel" aria-label={t('workActivities.tab')} className="space-y-4"
    onFocusCapture={() => { hadPanelFocus.current = true; }}
    onBlurCapture={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) hadPanelFocus.current = false;
    }}>
    <PanelHeader nav={activityId ? { back: { label: t('workActivities.back'), onClick: () => onSelect(null) } } : undefined}>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">{t(activityId ? 'workActivities.detail' : 'workActivities.tab')}</h2>
    </PanelHeader>
    {content}
  </section>;
}
