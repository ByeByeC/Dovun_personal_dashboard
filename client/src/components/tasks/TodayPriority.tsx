import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Play, Star } from 'lucide-react';
import { MinuteDial } from '@/components/ui/minute-dial.js';
import { TurnedRelief } from '@/components/ui/turned-relief.js';
import { Button } from '@/components/ui/button.js';
import { Surface } from '@/components/ui/surface.js';
import { clickedTaskBody, TaskCompletion } from './TaskCompletion.js';
import { TaskActions, TaskMenuButton, type TaskActionProps } from './TaskActionsMenu.js';
import { TaskList } from './TaskList.js';
import { useFocus } from '@/components/focus/FocusProvider.js';
import { useTask } from '@/hooks/useTodo.js';
import { remainingMs } from '@/lib/focus.js';
import { scheduleLabel, isOverdue } from '@/lib/schedule.js';
import { workspaceKey } from '@/lib/paired-workspace.js';
import type { Task } from '@/lib/api.js';

type RowActions = TaskActionProps & { selectedTaskId?: string };
type Props = {
  groups: Array<{ name: string; items: Task[] }>;
  actions: RowActions;
  today: string;
  onFocus: () => void;
};
function Spotlight({
  task,
  today,
  actions,
  onFocus,
  pin,
  pinned,
}: {
  task: Task;
  actions: RowActions;
  today: string;
  onFocus: () => void;
  pin: () => void;
  pinned: boolean;
}) {
  const { t } = useTranslation('app');
  const [expanded, setExpanded] = useState(false);
  const { state, dispatch, now, remainingLabel } = useFocus();
  const running = state.phase !== 'idle';
  const active = running && state.taskId === task.id;
  const { data: detail } = useTask(task.id);
  const steps = detail?.children ?? task.children ?? [];
  const next = steps.find((s) => s.status !== 'done');
  const done = steps.filter((s) => s.status === 'done').length;
  const stamp = scheduleLabel(task);
  const start = () => {
    if (!running && !actions.readonly)
      dispatch({ type: 'START', taskId: task.id, taskTitle: task.title, now: Date.now() });
    onFocus();
  };
  return (
    <div className="por-spot" data-testid="today-priority">
      <TaskActions task={task} {...actions}>
        <Surface
          as="article"
          tone="sheet"
          data-testid={'task-row-' + task.id}
          className="por-hero"
          onClick={(event) => {
            if (clickedTaskBody(event) && !(event.target as Element).closest('.por-watch')) actions.onOpen(task.id);
          }}
          data-selected={task.id === actions.selectedTaskId || undefined}
        >
          <div className="por-stage">
            <div className="por-rings">
              <TurnedRelief />
            </div>
            <div className="por-copy">
              <div className="por-byline">
                <Button
                  variant="plain"
                  size="bare"
                  onClick={pin}
                  aria-pressed={pinned}
                  aria-label={t(pinned ? 'porcelain.unpin' : 'porcelain.pin')}
                >
                  <Star size={15} fill={pinned ? 'currentColor' : 'none'} />
                  {t(active ? 'porcelain.nowFocus' : 'porcelain.priority')}
                </Button>
                <span>
                  {task.topic?.name ?? actions.topics.find((g) => g.id === task.topicId)?.name ?? t('nav.inbox')}
                </span>
                <TaskMenuButton />
              </div>
              <div className="por-title">
                <TaskCompletion
                  task={task}
                  className="por-complete"
                  disabled={actions.busy || actions.readonly}
                  onToggle={actions.onToggle}
                />
                <Button variant="plain" size="bare" onClick={() => actions.onOpen(task.id)}>
                  {task.title}
                </Button>
              </div>
              {!!stamp && (task.scheduledStart || isOverdue(task, today) || task.recurrenceRule) && (
                <small data-overdue={isOverdue(task, today) || undefined}>
                  {isOverdue(task, today) ? t('shell.overdue') + ' · ' : ''}
                  {stamp}
                </small>
              )}
              {!!steps.length && (
                <Button
                  variant="plain"
                  size="bare"
                  className="por-next"
                  aria-expanded={expanded}
                  onClick={() => setExpanded(!expanded)}
                >
                  <span>{t(next ? 'porcelain.step' : 'porcelain.allDone')}</span>
                  {next && <strong>{next.title}</strong>}
                  <ChevronDown size={15} />
                </Button>
              )}
              <div className="por-start">
                <Button disabled={!running && actions.readonly} onClick={start}>
                  <Play size={14} fill="currentColor" />
                  {t(running ? 'porcelain.resume' : 'porcelain.start')}
                </Button>
                {!!steps.length && (
                  <Button
                    variant="plain"
                    size="bare"
                    aria-expanded={expanded}
                    aria-label={t('porcelain.steps')}
                    onClick={() => setExpanded(!expanded)}
                  >
                    <span className="por-meter">
                      {steps.slice(0, 8).map((s) => (
                        <i key={s.id} data-done={s.status === 'done' || undefined} />
                      ))}
                    </span>
                    {done} / {steps.length}
                  </Button>
                )}
              </div>
            </div>
            <div data-mobile-nav-ignore className="por-watch">
              <MinuteDial
                max={120}
                value={running ? remainingMs(state, now) / 60000 : state.plannedMinutes}
                label={t(running ? 'porcelain.remaining' : 'porcelain.time')}
                valueText={running ? remainingLabel : t('porcelain.minutesLabel', { n: state.plannedMinutes })}
                onChange={
                  running
                    ? undefined
                    : (minutes) =>
                        dispatch({ type: 'SET_DURATIONS', plannedMinutes: minutes, breakMinutes: state.breakMinutes })
                }
              >
                {running ? (
                  <strong>{remainingLabel}</strong>
                ) : (
                  <>
                    {state.plannedMinutes}
                    <small>{t('porcelain.minutes')}</small>
                  </>
                )}
              </MinuteDial>
            </div>
          </div>
        </Surface>
      </TaskActions>
      {expanded && (
        <section className="por-steps">
          {steps.map((step) => (
            <div key={step.id}>
              <TaskCompletion
                className="por-complete"
                task={step}
                onToggle={actions.onToggle}
                disabled={actions.busy || actions.readonly}
              />
              <Button
                size="bare"
                variant="row"
                data-done={step.status === 'done' || undefined}
                onClick={() => actions.onOpen(step.id)}
              >
                {step.title}
              </Button>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

export function TodayPriority({ groups, actions, today, onFocus }: Props) {
  const { t } = useTranslation('app');
  const { state } = useFocus();
  const key = workspaceKey('dovun.today.priority');
  const [pinned, setPinned] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null') as { day: string; id: string } | null;
    } catch {
      return null;
    }
  });
  const choice = pinned?.day === today ? pinned.id : '';
  function choose(id: string) {
    const next = id ? { day: today, id } : null;
    setPinned(next);
    try {
      if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {
      /* In-memory display preference remains usable. */
    }
  }
  const rows = groups.flatMap((g) => g.items);
  const hero =
    (state.phase !== 'idle' && rows.find((t) => t.id === state.taskId)) ||
    rows.find((t) => t.id === choice) ||
    rows.find((t) => t.status === 'doing') ||
    rows.find((t) => t.priority === 'high') ||
    rows.find((t) => t.dueDate === today && !t.scheduledStart) ||
    rows[0];
  if (!hero) return null;
  const overdue = groups.find((g) => g.name === t('shell.overdue'))?.items.length ?? 0;
  const overdueHero = isOverdue(hero, today);
  const others = rows.filter((t) => t.id !== hero.id);
  const byId = new Map(groups.flatMap((g) => g.items.map((task) => [task.id, g.name] as const)));
  const [first, ...rest] = groups;
  return (
    <>
      {overdueHero && (
        <h2 className="por-due-heading">
          {t('shell.overdue')} · {overdue}
        </h2>
      )}
      <Spotlight
        key={hero.id}
        task={hero}
        today={today}
        actions={actions}
        onFocus={onFocus}
        pinned={choice === hero.id}
        pin={() => choose(choice === hero.id ? '' : hero.id)}
      />
      {!!others.length && (
        <section className="por-others">
          <h2>
            {t('porcelain.other')} <small>{others.length}</small>
          </h2>
          <TaskList
            {...actions}
            tasks={others}
            sections={{
              order: [first, ...rest].map((g) => g.name),
              of: (item) => byId.get(item.id)!,
              render: (name, count, body) =>
                count ? (
                  <section aria-label={name} className="por-section">
                    {!overdueHero && name === t('shell.overdue') && (
                      <h3>
                        {name} · {count}
                      </h3>
                    )}
                    {body}
                  </section>
                ) : null,
              badge: (item) => (
                <Button
                  size="bare"
                  variant="plain"
                  className="por-pin"
                  aria-label={t('porcelain.pinFor', { title: item.title })}
                  aria-pressed={choice === item.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    choose(choice === item.id ? '' : item.id);
                  }}
                >
                  <Star size={15} fill={choice === item.id ? 'currentColor' : 'none'} />
                </Button>
              ),
            }}
          />
        </section>
      )}
    </>
  );
}
