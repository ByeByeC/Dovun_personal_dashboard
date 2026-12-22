import { useDeferredValue, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, ChevronDown, CircleAlert, FileDiff, Layers, ListChecks, Quote, Terminal, Workflow } from 'lucide-react';
import { ConversationSheet } from '@/components/chat/ConversationParts.js';
import { Button } from '@/components/ui/button.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Input } from '@/components/ui/input.js';
import { Surface } from '@/components/ui/surface.js';
import { HARNESS_TEXT_LIMIT, type HarnessView } from '../../../../server/src/node-agent/harness-protocol.js';
import { harnessSessionStatus, type RecentHarnessMenuSession } from './HarnessSessionMenu.js';
import { harnessReplyText, type Turn } from './HarnessTimeline.js';
import { filterReview, quoteEvidence, reviewTurn, watchedTurn, type ReviewTab } from './harness-review.js';
import './harness-review.css';

export type ReviewTarget = { tab: ReviewTab; turnId?: string };
type Props = {
  id: string; view: HarnessView; turns: Turn[]; sessions: RecentHarnessMenuSession[];
  selection: ReviewTarget | null; select: (selection: ReviewTarget | null) => void;
  offline: boolean; listError: boolean; draft: string; onQuote: (text: string) => void;
  onSwitch: (session: RecentHarnessMenuSession) => void; onJump: (id: string) => void;
  onApproval: () => void; steer?: ReactNode; more?: ReactNode; identity: string; capability: string;
};
const priority = (s: RecentHarnessMenuSession) => !s.online ? 4 : s.activity === 'approval' ? 0
  : s.status === 'failed' || s.progress?.status === 'failed' ? 1 : s.activity === 'running' ? 2 : 3;

export function HarnessReview(props: Props) {
  const { t } = useTranslation('workspace');
  const { id, view, turns, sessions, offline, selection, select, steer } = props;
  const current = watchedTurn(turns, view.turn?.id, view.turn?.status === 'inProgress');
  const review = useMemo(() => current && reviewTurn(current), [current]);
  const active = view.turn?.status === 'inProgress';
  const command = review?.tools.filter(tool => tool.status === 'running').slice(-1)[0];
  const step = view.plan?.turnId === current?.id && view.plan?.steps.find(item => item.status === 'inProgress');
  const pending = sessions.filter(s => s.id !== id && s.online && s.activity === 'approval').length;
  const running = sessions.filter(s => s.id !== id && s.online && s.activity === 'running').length;
  const tools = review?.tools.length ?? 0;
  const files = review?.files.length ?? 0;
  const waiting = view.approvals.length;
  const failed = review?.failures.length ?? 0;
  const summary = offline ? t('harness.review.cached') : waiting ? t('harness.review.waiting', { count: waiting })
    : active ? command?.title || command?.files?.[0] || (step && step.text) || t('harness.review.working')
    : current?.status && current.status.status !== 'completed' ? t('harness.turn.' + current.status.status)
    : t('harness.review.review', { count: turns.length });
  return <>
    <Surface tone="subtle" className="harness-watch" data-harness-watch="">
      <Button type="button" variant="row" size="bare" aria-label={t('harness.review.open')} title={summary}
        className="min-w-0 flex-1" onClick={() => select({ tab: 'turns' })}>
        {failed || waiting ? <CircleAlert className="text-warning" /> : <ListChecks />}
        <span className="truncate">{summary}</span>
        {!!failed && <span className="harness-watch-issues shrink-0 text-warning">{t('harness.review.issues', { count: failed })}</span>}
        {!!tools && !steer && <span className="shrink-0 text-muted-foreground"> · {t('harness.review.actions', { count: tools })}</span>}
        <ChevronDown />
      </Button>
      {!!files && !steer && <Button variant="row" size="bare" type="button" aria-label={t('harness.review.files')} onClick={() => select({ tab: 'files' })}>
        <FileDiff />{files}
      </Button>}
      {steer}
      <Button variant="row" size="bare" type="button" aria-label={t('harness.review.sessions')} data-attention={pending > 0 || undefined}
        onClick={() => select({ tab: 'sessions' })}>
        <Layers />{pending ? t('harness.review.waiting', { count: pending }) : running ? t('harness.review.parallel', { count: running }) : t('harness.review.sessions')}
      </Button>
    </Surface>
    {selection && <ReviewSheet {...props} selection={selection} />}
  </>;
}

function Evidence({ title, badge, value, patch, notice, quote }: {
  title: string; badge: ReactNode; value: string; patch?: boolean; notice?: string; quote: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return <Disclosure className="harness-proof" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <DisclosureTrigger className="flex items-center gap-2">
      {patch ? <FileDiff /> : title.startsWith('agent/') ? <Workflow /> : <Terminal />}
      <code className="flex-1">{title}</code>{badge}<ChevronDown />
    </DisclosureTrigger>
    {open && <>
      {value && <pre tabIndex={0}>{patch ? value.split('\n').map((line, i) =>
        <span key={i} data-sign={line[0]}>{line}{'\n'}</span>) : value}</pre>}
      {notice && <p className="text-xs text-muted-foreground">{notice}</p>}
      {quote}
    </>}
  </Disclosure>;
}

function ReviewSheet({ view, turns, sessions, selection, select, onSwitch, onJump, onApproval, draft, onQuote,
  identity, id, offline, listError, more, capability }: Props & { selection: ReviewTarget }) {
  const { t } = useTranslation('workspace');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(16);
  const query = useDeferredValue(search.trim().toLowerCase());
  const { tab, turnId } = selection;
  const sessionTab = tab === 'sessions';
  const entries = useMemo(() => sessionTab ? [] : turns.slice().reverse().flatMap(turn => {
    if (turnId && turn.id !== turnId) return [];
    const result = filterReview(reviewTurn(turn), query, tab);
    return result ? [result] : [];
  }), [sessionTab, turns, turnId, query, tab]);
  const others = sessions.filter(s => s.id !== id && [s.title, s.nodeName, s.harnessName, s.projectName]
    .some(value => value?.toLowerCase().includes(query))).sort((a, b) => priority(a) - priority(b));
  const count = sessionTab ? others.length : entries.length;
  const close = () => select(null);
  function quote(source: string, value: string) {
    const next = (draft ? draft + '\n\n' : '') + quoteEvidence(source, value);
    const full = next.length > HARNESS_TEXT_LIMIT;
    return <Button type="button" size="sm" variant="ghost" className="min-h-11" disabled={full} onClick={() => { close(); onQuote(next); }}>
      <Quote />{t(full ? 'harness.review.full' : 'harness.review.quote')}
    </Button>;
  }
  const tabs = ['turns', 'files', 'tools', 'sessions'] as const;
  return <ConversationSheet title={t('harness.review.title')} className="assistant-tools-sheet harness-review" onClose={close}>
    <div className="harness-review-head">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="truncate" title={identity}>{identity}</span>
        {turnId && <Button type="button" size="sm" variant="ghost" className="min-h-11 shrink-0" onClick={() => select({ tab })}>{t('harness.review.all')}</Button>}
      </div>
      <div className="grid grid-cols-4 gap-1">{tabs.map(key =>
        <Button type="button" key={key} variant="tab" size="bare" aria-pressed={tab === key}
          onClick={() => { setSearch(''); setLimit(16); select({ tab: key, turnId: key === 'sessions' ? undefined : turnId }); }}>
          {t('harness.review.' + key)}
        </Button>)}</div>
      <Input type="search" className="min-h-11" value={search} onChange={e => { setSearch(e.target.value); setLimit(16); }}
        aria-label={t('harness.review.find')} placeholder={t(sessionTab ? 'harness.review.findSession' : 'harness.review.find')} />
    </div>
    <div key={tab + query + turnId} className="harness-review-body glass-scrollbar">
      {!sessionTab && <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
        <span>{offline ? t('harness.review.cached') : tab === 'turns' && view.turn?.status === 'inProgress' ? capability : ''}</span>
        {!!view.approvals.length && <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => { close(); onApproval(); }}>
          {t('harness.review.waiting', { count: view.approvals.length })}<ArrowUpRight />
        </Button>}
      </div>}
      {sessionTab && <p className="text-xs text-muted-foreground">{t(listError ? 'harness.review.listError' : 'harness.review.scope')}</p>}
      {sessionTab && others.slice(0, limit).map(s => {
        const state = harnessSessionStatus(s, t);
        const progress = s.online && s.progress;
        return <Button key={s.id} variant="row" size="bare" type="button" className="harness-review-session"
          disabled={listError} onClick={() => { close(); onSwitch(s); }}>
          <span className="flex items-center gap-2">
            {s.unread && <span className="size-2 shrink-0 rounded-full bg-brand-link" role="img" aria-label={t('harness.unread')} />}
            <span className="min-w-0 flex-1 truncate font-medium">{s.title || s.projectName}</span>
            <span className="text-xs" data-priority={priority(s)}>{state?.text || (progress && progress.status !== 'idle' && t('harness.turn.' + progress.status))}</span>
            <ArrowUpRight />
          </span>
          <span className="block truncate text-xs text-muted-foreground">{[s.harnessName, s.projectName, s.nodeName,
            progress && progress.files && t('harness.summary.files', { count: progress.files }),
            progress && progress.queued && t('harness.queue.title', { count: progress.queued })].filter(Boolean).join(' · ')}</span>
        </Button>;
      })}
      {tab === 'files' && <p className="text-xs text-muted-foreground">{t('harness.review.diffHint')}</p>}
      {entries.slice(0, limit).map(({ turn, prompts, answer, hits, files, tools, failures }) => {
        const title = prompts[0]?.text || t('harness.review.noPrompt');
        const source = title.slice(0, 64).replace(/\s+/g, ' ');
        const text = answer && harnessReplyText(answer.text);
        return <section key={turn.id} className="harness-review-turn">
          <Button type="button" variant="row" size="bare" className="harness-review-jump" onClick={() => { close(); onJump(turn.id); }}>
            <span className="line-clamp-2 flex-1 font-medium">{title}</span><ArrowUpRight />
          </Button>
          <p className="flex flex-wrap gap-2 text-xs text-muted-foreground">
            {turn.status && <span>{t('harness.turn.' + turn.status.status)}</span>}
            {!!failures.length && <span className="text-warning">{t('harness.review.issues', { count: failures.length })}</span>}
            {turn.status?.error}
          </p>
          {tab === 'turns' && <>
            {prompts.slice(1).map(item => <p key={item.id} className="line-clamp-2 text-xs text-muted-foreground">↳ {item.text.replace(/^> .*$/gm, '').trim() || item.text}</p>)}
            {query && hits.map(({ kind, item }) => {
              const raw = kind === 'message' ? [harnessReplyText(item.text), ...item.attachmentNames ?? []].join('\n')
                : [item.title, item.output, ...item.files ?? [], ...item.diffs?.flatMap(d => [d.path, d.patch]) ?? []].join('\n');
              const pos = raw.toLowerCase().indexOf(query);
              return pos < 0 ? null : <p key={kind + item.id} className="text-xs">{raw.slice(Math.max(0, pos - 35), pos)}<mark>{raw.slice(pos, pos + query.length)}</mark>{raw.slice(pos + query.length, pos + query.length + 75)}</p>;
            })}
            {text && <p className="line-clamp-4 whitespace-pre-wrap text-sm">{text}</p>}
            {turn.status?.status === 'inProgress' && turn.id === view.plan?.turnId && view.plan.steps.map((step, index) =>
              <p key={index} className="text-xs">{step.status === 'completed' ? '✓' : step.status === 'inProgress' ? '→' : '○'} {step.text}</p>)}
            <div className="flex flex-wrap gap-1">
              {!!tools.length && <Button className="min-h-11" type="button" variant="ghost" size="sm" onClick={() => { setSearch(''); select({ tab: 'tools', turnId: turn.id }); }}>
                <Terminal />{t('harness.review.actions', { count: tools.length })}
              </Button>}
              {!!files.length && <Button className="min-h-11" type="button" variant="ghost" size="sm" onClick={() => { setSearch(''); select({ tab: 'files', turnId: turn.id }); }}>
                <FileDiff />{t('harness.summary.files', { count: files.length })}
              </Button>}
              {text && quote(source, text)}
            </div>
          </>}
          {tab === 'files' && files.map(file => <Evidence key={file.path} title={file.path} value={file.patch ?? ''} patch
            notice={file.truncated ? t('harness.files.diffTruncated') : !file.patch ? t('harness.review.pathOnly') : undefined}
            badge={file.patch && <span className="tabular-nums">+{file.added} −{file.removed}</span>}
            quote={quote(source, [file.path, file.patch].filter(Boolean).join('\n'))} />)}
          {tab === 'tools' && tools.map(tool => {
            const label = tool.title.startsWith('agent/') ? t('harness.review.child') + ' · ' + tool.title.slice(6)
              : tool.title || tool.files?.join(', ') || t('harness.tool.' + tool.kind);
            return <Evidence key={tool.id} title={label} value={tool.output ?? ''}
              notice={tool.truncated ? t('harness.tool.tail') : !tool.output ? t('harness.tool.noOutput') : undefined}
              badge={<span data-tool-status={tool.status}>{t('harness.toolStatus.' + tool.status)}{tool.exitCode !== undefined && ' · ' + t('harness.tool.exitCode', { code: tool.exitCode })}</span>}
              quote={quote(source, [label, t('harness.toolStatus.' + tool.status), tool.output].filter(Boolean).join('\n'))} />;
          })}
        </section>;
      })}
      {!count && <p className="py-8 text-center text-sm text-muted-foreground">{t('harness.review.none')}</p>}
      {count > limit ? <Button type="button" variant="ghost" className="min-h-11" onClick={() => setLimit(limit + 16)}>{t('harness.review.more')}</Button>
        : !sessionTab && !turnId && more}
    </div>
  </ConversationSheet>;
}
