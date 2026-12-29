import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, Circle, CircleCheck, ListChecks, SquareTerminal } from 'lucide-react';
import { BrandMark } from '@/components/layout/BrandMark.js';
import { Button } from '@/components/ui/button.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Input } from '@/components/ui/input.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { Surface } from '@/components/ui/surface.js';
import { localDate } from '@/lib/todo.js';
import { occursOn } from '@/lib/schedule-days.js';
import type { PathReport } from './path-metrics.js';
import type { Conversation } from './identity.js';
import type { MobileSnapshot, MobileStore } from './offline.js';
import { MobileQuestion } from './MobileQuestion.js';
import { MobileHarness } from './MobileHarness.js';
import { syncTasks, type SyncUpdate } from './sync.js';
import type { TaskDrafts } from './task-drafts.js';

type Probe = { started: number; read(): PathReport | undefined; pipe?: () => { sent: number; received: number } };
type Props = { store: MobileStore; drafts: TaskDrafts; link?: Conversation; probe?: Probe; onDenied?: () => void; retry: () => void };
type List = MobileSnapshot['lists'][number];

function ListHeader({ lists, list, select }: { lists: List[]; list: List; select: (id: string) => void }) {
  const { t } = useTranslation('mobile');
  const name = (item: List) => item.id === 'inbox' ? t('shared.inbox') : item.name;
  const many = lists.length > 3;
  const index = lists.indexOf(list);
  return <>
    <h1 className={many ? 'sr-only' : undefined} aria-live="polite">{name(list)}</h1>
    {lists.length > 1 && <nav className={many ? 'mt-5 mb-2 flex gap-1' : 'my-2 flex gap-1'}>
      {many ? <>
        <NavIconButton label={t('shared.previous')} className="size-11" icon={<ChevronLeft className="size-5" />}
          disabled={index === 0} onClick={() => select(lists[index - 1].id)} />
        <NativeSelect className="h-11 flex-1 truncate text-base font-semibold" aria-label={t('shared.switchList')}
          value={list.id} onChange={event => select(event.target.value)}>
          {lists.map(item => <option key={item.id} value={item.id}>{name(item)}</option>)}
        </NativeSelect>
        <NavIconButton label={t('shared.next')} className="size-11" icon={<ChevronRight className="size-5" />}
          disabled={index === lists.length - 1} onClick={() => select(lists[index + 1].id)} />
      </> : lists.map(item => <Button key={item.id} className="min-h-11 min-w-0 flex-1 px-2" variant={list.id === item.id ? 'secondary' : 'ghost'}
        aria-pressed={list.id === item.id} onClick={() => select(item.id)}>
        <span className="truncate">{name(item)}</span>
      </Button>)}
    </nav>}
  </>;
}

function schedule(task: List['tasks'][number]) {
  if (!task.scheduledStart) return task.dueDate;
  const from = task.scheduledStart.replace('T', ' ');
  if (!task.scheduledEnd) return from;
  const to = task.scheduledEnd.replace('T', ' ');
  return from + ' – ' + (to.slice(0, 10) === from.slice(0, 10) ? to.slice(11) : to);
}

// Visible only for the read-only synthetic pilot. No address, room, credential,
// task or device identifier is included. These counters are local observations.
function TrialReport({ probe }: { probe: Probe }) {
  const { t } = useTranslation('mobile');
  const [elapsed] = useState(() => Math.round(performance.now() - probe.started));
  const [{ report, pipe }, sample] = useState(() => ({ report: probe.read(), pipe: probe.pipe?.() }));
  useEffect(() => {
    const timer = window.setInterval(() => sample({ report: probe.read(), pipe: probe.pipe?.() }), 1000);
    return () => window.clearInterval(timer);
  }, [probe]);
  const path = report?.segments[report.segments.length - 1]?.path ?? 'unknown';
  return <Disclosure className="mobile-help mt-4">
    <DisclosureTrigger className="min-h-11">{t('probe.trial')}</DisclosureTrigger>
    {pipe ? <p>{t('probe.pipe', { elapsed, ...pipe })}</p> :
      <p>{t('probe.result', { elapsed, path: t(`probe.${path}`), samples: report?.samples ?? 0 })}</p>}
    {!pipe && report && <p>{t('probe.counts', {
      sent: report.relay.sent, received: report.relay.received, switches: report.switches,
      unknown: report.unknown.sent + report.unknown.received, unreadable: report.unreadable,
    })}</p>}
  </Disclosure>;
}

export function SharedTasks({ store, drafts, link, retry, onDenied, probe }: Props) {
  const { t } = useTranslation('mobile');
  const [snapshot, setSnapshot] = useState<MobileSnapshot>();
  const [completedProbe, setCompletedProbe] = useState<Probe>();
  const view = probe && completedProbe !== probe ? undefined : snapshot;
  const [failure, setFailure] = useState<'failed' | 'unsaved'>();
  const { selected, titles, saving: adding, section } = useSyncExternalStore(drafts.subscribe, drafts.snapshot);
  const hasSessions = !!view?.grant.sessions.length && (!!link || view.status === 'ready');
  const sessions = hasSessions && section === 'sessions';
  const [date, filterDay] = useState('');
  const [query, search] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);
  const sync = useRef<ReturnType<typeof syncTasks> | undefined>(undefined);
  const repaint = useRef<() => void>(() => {});
  useEffect(() => {
    let disposed = false;
    function failed(error: unknown) {
      if (disposed) return;
      if (error instanceof Error && error.message === 'DISCONNECTED') { link?.end(); return; }
      if (error instanceof Error && error.message === 'LIST_DENIED') onDenied?.();
      setSnapshot(undefined);
      setFailure(error instanceof Error && error.message === 'STORAGE_UNAVAILABLE' ? 'unsaved' : 'failed');
    }
    function show(source?: SyncUpdate) {
      void store.snapshot().then(data => {
        if (disposed) return;
        setSnapshot(data);
        // Flushing an empty outbox also repaints the old snapshot. Only a
        // completed read from this connection can finish the trial timer.
        if (probe && source === 'read') setCompletedProbe(probe);
      }, failed);
    }
    repaint.current = show;
    setSnapshot(undefined);
    setFailure(undefined);
    if (link) sync.current = syncTasks(store, link, show, failed);
    else show();
    function resume() {
      if (document.hidden) return;
      if (link) sync.current?.resume();
      else retry();
    }
    // Expire old data even if the phone stays on this screen all week.
    const tick = window.setInterval(show, 30_000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      disposed = true;
      clearInterval(tick);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
      sync.current?.stop();
      sync.current = undefined;
    };
  }, [store, link, retry, onDenied, probe]);

  async function change(action: () => Promise<unknown>) {
    if (saving) return;
    setSaving(true);
    try {
      await action();
      setFailure(undefined);
      repaint.current();
      sync.current?.refresh();
    } catch { setFailure('unsaved'); }
    finally { setSaving(false); }
  }
  const list = view?.lists.find(item => item.id === selected) ?? view?.lists[0];
  const writable = list && view?.grant.writeLists.includes(list.id);
  const day = date === 'today' ? localDate() : date;
  const tasks = list?.tasks.filter(task => task.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) &&
    (!day || occursOn({ scheduledStart: task.scheduledStart ?? null, scheduledEnd: task.scheduledEnd ?? null,
      dueDate: task.dueDate ?? null }, day))) ?? [];
  const draft = list ? titles.get(list.id) ?? '' : '';
  return <main className="mobile-pairing mobile-tasks">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <BrandMark />
      {sessions && link ? <span className="mobile-meta min-h-11 inline-flex items-center">{t('shared.device', {
        id: view.grant.device.slice(0, 8),
      })}</span> : <Button variant="outline" className="min-h-11" onClick={() => {
        setFailure(undefined);
        if (sync.current) sync.current.refresh(); else retry();
      }}>{t(link ? 'shared.refresh' : 'shared.retry')}</Button>}
    </header>
    {!link && <section role="status">
      <p className="mobile-status">{t('headings.unavailable')}</p>
      {list && <p>{t('shared.offline')}</p>}
    </section>}
    {failure && <p role="alert">{t(`shared.${failure}`)}</p>}
    {!view && !failure && <p role="status">{t('shared.loading')}</p>}
    {view && !list && <p>{t(view.status === 'expired' ? 'shared.expired' : 'shared.notReady')}</p>}
    {!!view?.pending && <p className="mt-3" role="status">{t('shared.pending', { count: view.pending })}</p>}
    {link && view?.grant.writesPaused && <p role="status">{t('shared.writesPaused')}</p>}
    {link && view?.grant.executionPaused && <p role="status">{t('shared.executionPaused')}</p>}
    {hasSessions && <nav className="mt-4 flex gap-1 rounded-xl bg-muted p-1">
      <Button variant={sessions ? 'ghost' : 'outline'} className="min-h-11 flex-1 gap-2 px-1" aria-pressed={!sessions}
        onClick={() => sessions && drafts.navigate('tasks')}><ListChecks size={17} aria-hidden />{t('shared.tasks')}</Button>
      <Button variant={sessions ? 'outline' : 'ghost'} className="min-h-11 flex-1 gap-2 px-1" aria-pressed={sessions}
        onClick={() => drafts.navigate('sessions')}><SquareTerminal size={17} aria-hidden />{t('harness.label')}</Button>
    </nav>}
    {/* Wait until the first visit to fetch session details. Keep both editors
        mounted while switching so a pending receipt or draft isn't lost. */}
    {hasSessions && section && <div hidden={!sessions}>
      <MobileHarness view={view} link={view.grant.executionPaused ? undefined : link} />
    </div>}
    {view && list && <div hidden={sessions}>
      <ListHeader lists={view.lists} list={list} select={id => { drafts.select(id); search(''); setConfirm(''); }} />
      {probe && list.tasks.some(task => task.id === 'pilot-read') && <TrialReport probe={probe} />}
      {link && !view.grant.writesPaused && <p className="mobile-status">{t(writable ? 'shared.write' : 'shared.readOnly')}</p>}
      <p className="mobile-meta">{!probe && <>{t('shared.device', { id: view.grant.device.slice(0, 8) })} · </>}{t('shared.dated', {
        time: new Date(list.updatedAt).toLocaleString(document.documentElement.lang, { dateStyle: 'short', timeStyle: 'short' }),
      })}</p>
      {writable && <form className="mt-5 flex gap-2" onSubmit={event => {
        event.preventDefault();
        if (adding || !draft.trim()) return;
        void change(async () => {
          await drafts.add(list.id, title => store.create(list.id, title));
          filterDay('');
          search('');
        });
      }}>
        <Input aria-label={t('shared.input')} placeholder={t('shared.input')} className="min-h-11 flex-1" value={draft}
          maxLength={500} disabled={saving || adding} onChange={event => drafts.edit(list.id, event.target.value)} />
        <Button className="min-h-11" type="submit" disabled={saving || adding || !draft.trim()}>{t('shared.create')}</Button>
      </form>}
      {view.changes.filter(item => item.listId === list.id && item.problem).map(item => {
        const title = item.action === 'create' ? item.title : list.tasks.find(task => task.id === item.taskId)?.title;
        return <Surface key={item.requestId} as="section" role="alert" className="mt-4 rounded-xl p-3">
          <strong>{t('shared.attention')}{title && ' · ' + title}</strong>
          <p>{t(item.problem === 'REVISION_CONFLICT' ? 'shared.conflict' :
            item.problem === 'NOT_ALLOWED' || item.problem === 'NOT_FOUND' ? 'shared.denied' : 'shared.inspect')}</p>
          {confirm === item.requestId ? <>
            <p>{t('shared.warnDiscard')}</p>
            <Button variant="ghost" className="min-h-11" onClick={() => setConfirm('')}>{t('shared.cancel')}</Button>
            <Button variant="destructive" className="min-h-11" disabled={saving} onClick={() =>
              void change(() => store.discard(item.requestId))}>{t('shared.confirmDiscard')}</Button>
          </> : <Button variant="outline" className="mt-2 min-h-11"
            onClick={() => setConfirm(item.requestId)}>{t('shared.discard')}</Button>}
        </Surface>;
      })}
      <Input type="search" className="mt-4 min-h-11" aria-label={t('shared.search')} placeholder={t('shared.search')}
        value={query} onChange={event => search(event.target.value)} />
      <div className="my-2 flex flex-wrap items-center gap-1">
        {(['all', 'today'] as const).map(id => <Button key={id} variant={(date || 'all') === id ? 'secondary' : 'ghost'}
          className="min-h-11" aria-pressed={(date || 'all') === id} onClick={() => filterDay(id === 'today' ? id : '')}>
          {t(`shared.${id}`)}</Button>)}
        <Input className="min-h-11 w-auto max-w-full flex-1" type="date" aria-label={t('shared.date')}
          value={day} onChange={event => filterDay(event.target.value)} />
      </div>
      <p aria-live="polite">{t('shared.count', { count: tasks.length })}</p>
      {tasks.length ? <Surface as="ul" className="mobile-steps">
        {tasks.map(task => <li key={task.id}>
          {writable && !task.completed && task.state !== 'attention'
            ? <Button variant="ghost" size="bare" className="min-h-11 min-w-11" aria-label={t('shared.complete', { title: task.title })}
                disabled={saving} onClick={() => void change(() => store.complete(task.id))}><Circle size={22} /></Button>
            : task.completed ? <CircleCheck size={22} aria-label={t('shared.done')} /> : <Circle size={22} aria-label={t('shared.open')} />}
          <div className="min-w-0">
            <span className={task.completed ? 'line-through' : ''}>{task.title}</span>
            {schedule(task) && <p>{schedule(task)}</p>}
            <p className="mobile-delivery" data-state={task.state}>{t(`shared.${task.state}`)}</p>
            {view.grant.questionLists.includes(list.id) && task.state === 'confirmed' &&
              <MobileQuestion key={task.id} task={task} link={view.grant.executionPaused ? undefined : link} store={store} repaint={repaint.current}
                saved={view.questions.find(item => item.taskId === task.id)} />}
          </div>
        </li>)}
      </Surface> : <p className="mt-6">{t(query || date ? 'shared.noMatches' : 'shared.empty')}</p>}
      <Disclosure className="mobile-help mt-4">
        <DisclosureTrigger>{t('question.help')}</DisclosureTrigger>
        <p>{t('question.hint')}</p>
      </Disclosure>
    </div>}
  </main>;
}
