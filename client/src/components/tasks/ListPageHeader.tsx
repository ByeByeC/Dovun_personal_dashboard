import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Library } from 'lucide-react';
import type { Topic, View } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';
import { intlLocale } from '@/i18n/index.js';
import { cn } from '@/lib/utils.js';
import { TaskFilterSummary } from './TaskFilterBar.js';
import { TaskPageHeader } from './TaskPageHeader.js';
import type { InboxFocus } from '@/lib/inbox-focus.js';

const plusDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

type Props = {
  page: View;
  title: string;
  archived: boolean;
  today: string;
  detail?: Topic;
  briefNotes: string;
  filterSummary: string;
  onOpenKnowledge: () => void;
  onNewTask: () => void;
  /** The page "···" filter menu. Always the last control of the title row, as on Today. */
  filterBar?: ReactNode;
  leading?:ReactNode;
  /** Clears the menu filters from the visible summary line. */
  onClearFilters?: () => void;
  /** Inbox v2 focus counts from real tasks (lib/inbox-focus). Omitted while filters are active. */
  inbox?: InboxFocus;
};

export function ListPageHeader({ leading,page, title, archived, today, detail, briefNotes, filterSummary, onOpenKnowledge, onNewTask, filterBar, onClearFilters, inbox }: Props) {
  const { t } = useTranslation('tasks');
  const taskHome = page === 'today' || page === 'inbox' || page === 'board';
  const canCreate = !archived && taskHome && (page !== 'board' || Boolean(detail));
  const summary = filterSummary && onClearFilters ? <TaskFilterSummary summary={filterSummary} onClear={onClearFilters} /> : filterSummary ? <p className="text-xs text-muted-foreground">{filterSummary}</p> : null;
  return (
    <TaskPageHeader
      leading={leading} title={title}
      className={page === 'today' ? 'dovun-today-header' : undefined}
      testId={page === 'inbox' ? 'inbox-focus' : undefined}
      compactTitle={page === 'inbox'}
      wrap={!taskHome}
      eyebrow={page === 'today' && <p className="dovun-page-date">
        <span className="por-date-full">{new Intl.DateTimeFormat(intlLocale(), { month: 'long', day: 'numeric', weekday: 'long' }).format(new Date(`${today}T12:00:00`))}</span>
        <span className="por-date-short">{new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric' }).format(new Date(`${today}T12:00:00`))}</span>
      </p>}
      titleDetail={!taskHome && summary}
      onNewTask={canCreate ? onNewTask : undefined}
      more={(page !== 'board' || detail) && filterBar}>
      {page === 'inbox' && (inbox?.overdue ? <div className="inbox-overdue-focus mt-2 space-y-1">
        <p className="font-semibold break-words">{t('listPageHeader.inboxFocusTitle', { title: inbox.overdue.title })}</p>
        <p className="inbox-description">{t('listPageHeader.inboxFocusSub', { days: inbox.overdue.days, count: inbox.overdue.days, today: inbox.today, later: inbox.later })}</p>
        <p className="text-xs text-muted-foreground">{t('listPageHeader.inboxCount', { count: inbox.total })}</p>
      </div> : <p className="inbox-description">{t('listPageHeader.inboxHint')}</p>)}
      {page === 'board' && detail && <div className="mt-1 space-y-1">
        {Boolean(detail.goal || detail.goalDueDate) && <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"><span className="line-clamp-2 whitespace-pre-wrap">{detail.goal}</span>{detail.goalDueDate && <span className={cn('task-meta-pill shrink-0', detail.goalDueDate < today ? 'text-destructive' : detail.goalDueDate <= plusDays(today, 7) && 'text-warning')}>{t('listPageHeader.goalDue', { date: new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric' }).format(new Date(`${detail.goalDueDate}T12:00:00`)) })}{detail.goalDueDate < today ? ` · ${t('listPageHeader.goalOverdue')}` : ''}</span>}</p>}
        <Button variant="plain" size="bare" type="button" className="topic-jump" onClick={onOpenKnowledge}><Library aria-hidden />{t('listPageHeader.workContext')}<ChevronRight aria-hidden /></Button>
        {briefNotes && <p className="line-clamp-2 text-sm whitespace-pre-wrap text-muted-foreground">{briefNotes}</p>}
      </div>}
      {taskHome && summary}
      {archived && <p className="text-sm text-muted-foreground">{t('listPageHeader.archivedReadonly')}</p>}
    </TaskPageHeader>
  );
}
