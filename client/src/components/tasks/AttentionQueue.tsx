import { useId, useState, type ReactNode } from 'react';
import { Bot, CalendarClock, ChevronRight, ClipboardCheck, GraduationCap, MessageCircleQuestion, Terminal, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Textarea } from '@/components/ui/textarea.js';
import { cn } from '@/lib/utils.js';
import './attention-queue.css';

/** Where an item comes from. The icons match the navigation entries of those places. */
export type AttentionKind = 'proposal' | 'harness' | 'run' | 'question' | 'reminder' | 'review';

const kindIcons: Record<AttentionKind, LucideIcon> = {
  proposal: ClipboardCheck, harness: Terminal, run: Bot, question: MessageCircleQuestion, reminder: CalendarClock, review: GraduationCap,
};

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

/** Elapsed waiting time in the largest unit that is at least one; one minute is the floor. */
export function waitingUnits(iso: string, now = Date.now()): { unit: 'minute' | 'hour' | 'day'; value: number } {
  const elapsed = Math.max(0, now - (Date.parse(iso) || now));
  if (elapsed < hour) return { unit: 'minute', value: Math.max(1, Math.round(elapsed / minute)) };
  if (elapsed < day) return { unit: 'hour', value: Math.round(elapsed / hour) };
  return { unit: 'day', value: Math.round(elapsed / day) };
}

/** How an item can be settled right here. Items without a decision only offer the way back to where they came from. */
export type AttentionDecision =
  | { kind: 'confirm' }
  | { kind: 'acceptance' }
  | { kind: 'choice'; options: { id: string; label: string }[] };

export type AttentionAction =
  | { type: 'confirm' | 'reject' | 'accept' }
  | { type: 'return'; reason: string }
  | { type: 'choose'; optionId: string };

/** Plain data: it can come straight from the pending sources. Actions are wired by the page, see AttentionQueue. */
export type AttentionItem = {
  id: string;
  kind: AttentionKind;
  /** One sentence: what is waiting and for what. */
  title: string;
  /** Who raised it: an assistant, a Harness, a schedule. */
  origin: string;
  /** Where it belongs: the list, project or topic it came from. */
  scope?: string;
  /** ISO time since when it has been waiting; the longest wait leads. */
  waitingSince: string;
  /** What the user needs in order to decide: an excerpt, a result summary, the question's context. */
  detail?: ReactNode;
  /** Something cannot continue until the user acts: a Harness waiting for approval, an assistant waiting for a choice. */
  blocking?: boolean;
  decision?: AttentionDecision;
  /** Items settled in their original place: the label of the way back. */
  back?: { label: string };
};

export type AttentionLabels = {
  group: string;
  kind: Record<AttentionKind, string>;
  waited: (unit: 'minute' | 'hour' | 'day', value: number) => string;
  confirm: string;
  reject: string;
  accept: string;
  sendBack: string;
  sendBackPlaceholder: string;
  sendBackConfirm: string;
  cancel: string;
  failed: (error: unknown) => string;
};

const rank = (item: AttentionItem) => item.blocking ? 0 : item.decision ? 1 : 2;

/** Whatever is held up by the user leads, then what only asks for a decision; within each part the longest wait leads. */
export function orderAttention(items: AttentionItem[]): AttentionItem[] {
  return [...items].sort((left, right) => rank(left) - rank(right) || Date.parse(left.waitingSince) - Date.parse(right.waitingSince));
}

/** The one place on a page where everything waiting for the user is listed. Nothing is rendered when nothing waits. */
export function AttentionQueue({ items, labels, onAction, onBack, className }: {
  items: AttentionItem[];
  labels: AttentionLabels;
  /** Settles an item in place. A rejected promise keeps the row open and shows the reason. */
  onAction: (item: AttentionItem, action: AttentionAction) => void | Promise<unknown>;
  /** Leaves for the item's original place. */
  onBack: (item: AttentionItem) => void;
  className?: string;
}) {
  const headingId = useId();
  const ordered = orderAttention(items);
  if (!ordered.length) return null;
  return <section className={cn('attention-group', className)} aria-labelledby={headingId}>
    <h2 id={headingId} className="attention-heading">{labels.group} · {ordered.length}</h2>
    <div className="task-rows attention-rows" data-testid="attention-list">
      {ordered.map(item => <AttentionRow key={item.id} item={item} labels={labels} onAction={onAction} onBack={onBack} />)}
    </div>
  </section>;
}

function AttentionRow({ item, labels, onAction, onBack }: { item: AttentionItem; labels: AttentionLabels; onAction: (item: AttentionItem, action: AttentionAction) => void | Promise<unknown>; onBack: (item: AttentionItem) => void }) {
  const Icon = kindIcons[item.kind];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState('');
  // 失败保留现场：行不收起，原因显示在操作区。
  const run = async (action: AttentionAction) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await onAction(item, action); }
    catch (caught) { setError(labels.failed(caught)); }
    finally { setBusy(false); }
  };
  const decision = item.decision;
  const waited = waitingUnits(item.waitingSince);
  // The way back sits at the end of the button row, or on its own row when there are no buttons to join.
  const backLink = item.back && <Button variant="link" size="sm" className="attention-back" onClick={() => onBack(item)}>{item.back.label}</Button>;
  const backRow = backLink && <div className="attention-actions attention-actions-end">{backLink}</div>;
  return <Disclosure className="attention-item">
    <DisclosureTrigger className="task-row attention-row" title={item.title}>
      <span className="attention-kind" data-kind={item.kind}><Icon aria-hidden="true" /><span className="sr-only">{labels.kind[item.kind]}</span></span>
      <span className="task-inline-title attention-title">{item.title}</span>
      <span className="task-inline-info attention-meta"><span className="task-place-chip">{item.scope ?? item.origin}</span></span>
      <time className="task-inline-schedule attention-waiting" dateTime={item.waitingSince}>{labels.waited(waited.unit, waited.value)}</time>
      <ChevronRight className="attention-chevron" aria-hidden="true" />
    </DisclosureTrigger>
    <div className="attention-panel">
      <p className="attention-panel-meta">
        <span>{labels.kind[item.kind]}</span>
        <span aria-hidden="true">·</span>
        <span>{item.origin}</span>
        {item.scope && <><span aria-hidden="true">·</span><span>{item.scope}</span></>}
      </p>
      {item.detail && <div className="attention-detail">{item.detail}</div>}
      {decision?.kind === 'confirm' && <div className="attention-actions">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => run({ type: 'reject' })}>{labels.reject}</Button>
        <Button size="sm" disabled={busy} onClick={() => run({ type: 'confirm' })}>{labels.confirm}</Button>
        {backLink}
      </div>}
      {decision?.kind === 'acceptance' && (returning
        ? <div className="attention-return">
          <Textarea aria-label={labels.sendBack} placeholder={labels.sendBackPlaceholder} value={reason} onChange={event => setReason(event.target.value)} />
          <div className="attention-actions">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setReturning(false); setReason(''); }}>{labels.cancel}</Button>
            <Button variant="outline" size="sm" disabled={busy || !reason.trim()} onClick={() => run({ type: 'return', reason: reason.trim() })}>{labels.sendBackConfirm}</Button>
          </div>
          {backRow}
        </div>
        : <div className="attention-actions">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setReturning(true)}>{labels.sendBack}</Button>
          <Button size="sm" disabled={busy} onClick={() => run({ type: 'accept' })}>{labels.accept}</Button>
          {backLink}
        </div>)}
      {decision?.kind === 'choice' && <div className="attention-options">
        {decision.options.map(option => <Button key={option.id} variant="outline" size="sm" className="attention-option" disabled={busy} onClick={() => run({ type: 'choose', optionId: option.id })}>{option.label}</Button>)}
      </div>}
      {(!decision || decision.kind === 'choice') && backRow}
      {error && <p role="alert" className="attention-error">{error}</p>}
    </div>
  </Disclosure>;
}
