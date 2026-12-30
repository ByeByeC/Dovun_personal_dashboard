import { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight, PanelRightClose, Plus, Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { MonthGrid } from '@/components/ui/month-grid.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog.js';
import { useTasks } from '@/hooks/useTodo.js';
import { addDays, shiftMonth, formatTime, localDateTime, scheduleLabel } from '@/lib/schedule.js';
import { planAgenda, planFocus } from '@/lib/plan-focus.js';
import { intlLocale } from '@/i18n/index.js';

type Props = {
  today: string;
  mobile: boolean;
  close: () => void;
  open: (id: string) => void;
  plan: (day: string, create: boolean) => void;
};
export function TodayAgenda({ today, mobile, close, open, plan }: Props) {
  const { t } = useTranslation('app');
  const [day, pick] = useState(today);
  const [now, setNow] = useState(localDateTime);
  useEffect(() => {
    const timer = setInterval(() => setNow(localDateTime()), 30000);
    return () => clearInterval(timer);
  }, []);
  const month = new Date(day + 'T12:00:00');
  const first = day.slice(0, 7) + '-01';
  const calendar = useTasks({
    status: 'all',
    scheduledFrom: addDays(first, -6),
    scheduledTo: addDays(shiftMonth(first, 1), 6),
  });
  const tasks = calendar.data ?? [];
  const { timed, allDay } = planAgenda(tasks, day);
  const { current, next } = planFocus(tasks, now);
  const locale = intlLocale();
  const fmt = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options);
  const weekdays = Array.from({ length: 7 }, (_, i) => fmt({ weekday: 'narrow' }).format(new Date(2024, 0, 1 + i)));
  const label = fmt({ dateStyle: 'full' });
  const key = (date: string) => label.format(new Date(date + 'T12:00:00'));
  const content = (
    <div className="por-agenda" data-testid="today-agenda">
      <PanelHeader
        nav={mobile ? { close: { label: t('porcelain.closeDay'), onClick: close } } : undefined}
        actions={
          <>
            <NavIconButton
              icon={<ChevronLeft />}
              label={t('porcelain.previous')}
              onClick={() => pick(shiftMonth(day, -1))}
            />
            <Button
              variant="plain"
              size="bare"
              className="por-reset"
              aria-label={t('porcelain.back')}
              onClick={() => pick(today)}
            >
              {t('nav.today')}
            </Button>
            <NavIconButton
              icon={<ChevronRight />}
              label={t('porcelain.next')}
              onClick={() => pick(shiftMonth(day, 1))}
            />
          </>
        }
      >
        <h2>{fmt({ year: 'numeric', month: 'long' }).format(month)}</h2>
      </PanelHeader>
      <MonthGrid
        month={month}
        today={today}
        value={day}
        weekdays={weekdays}
        label={key}
        onPick={pick}
        className="por-month"
        renderMark={(d) => (tasks.some((t) => t.scheduledStart?.startsWith(d)) ? <i /> : null)}
      />
      <div className="por-line">
        <h2>
          {day === today
            ? t('porcelain.agenda')
            : fmt({ month: 'long', day: 'numeric', weekday: 'short' }).format(month)}
        </h2>
        <NavIconButton
          icon={<Plus />}
          label={t('tasks:listPageHeader.newTask') + ' · ' + key(day)}
          onClick={() => plan(day, true)}
        />
      </div>
      {calendar.isLoading ? (
        <p>{t('shell.loadingTasks')}</p>
      ) : calendar.error ? (
        <p role="alert">{calendar.error.message}</p>
      ) : (
        <>
          {!timed.length && !allDay.length && <p>{t('porcelain.none')}</p>}
          {timed.map(({ task, continued }) => (
            <Button
              size="bare"
              variant="row"
              className="por-event"
              data-done={task.status === 'done' || undefined}
              key={task.id}
              onClick={() => open(task.id)}
            >
              <i>{task.status === 'done' && <Check size={11} />}</i>
              <span>
                <time>
                  {continued || (task.scheduledEnd && task.scheduledEnd.slice(0, 10) !== day)
                    ? scheduleLabel(task)
                    : formatTime(task.scheduledStart!) +
                      (task.scheduledEnd ? ' – ' + formatTime(task.scheduledEnd) : '')}
                </time>
                <strong>{task.title}</strong>
              </span>
              {day === today && (task.id === current?.id || task.id === next?.id) && (
                <small>{t(task.id === current?.id ? 'porcelain.now' : 'porcelain.nextItem')}</small>
              )}
            </Button>
          ))}
          {allDay.length > 0 && (
            <Button variant="plain" size="bare" className="por-all-day" onClick={() => plan(day, false)}>
              {t('porcelain.noTime')} · {allDay.length}
              <ChevronRight size={15} />
            </Button>
          )}
        </>
      )}
      <Button className="por-plan" variant="plain" size="bare" onClick={() => plan(day, false)}>
        {t('porcelain.week')}
        <ArrowUpRight size={15} />
      </Button>
      {!mobile && (
        <Button variant="plain" size="bare" className="por-fold" onClick={close}>
          <PanelRightClose size={15} />
          {t('porcelain.collapse')}
        </Button>
      )}
    </div>
  );
  return mobile ? (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <DialogContent showCloseButton={false} aria-describedby={undefined} className="por-agenda-sheet">
        <DialogTitle className="sr-only">{t('porcelain.agenda')}</DialogTitle>
        {content}
      </DialogContent>
    </Dialog>
  ) : (
    <aside aria-label={t('porcelain.agenda')} className="por-agenda-side">
      {content}
    </aside>
  );
}
