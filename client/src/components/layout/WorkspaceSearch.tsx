import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle2,
  Circle,
  FileText,
  Folder,
  Search,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  ArrowUpRight,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { Surface } from '@/components/ui/surface.js';
import { Highlighted } from '../library/highlight.js';
import { useSearch, useGroup, type Family, type DiscoveryHit, type DiscoveryResults } from './discovery-data.js';
import type { ReceiptScope } from '@/lib/harness-dispatch-receipt.js';

type Props = { read: ReceiptScope; choose: (hit: DiscoveryHit) => void; advanced: () => void };
const icons = { task: Circle, material: FileText, topic: Folder, conversation: Sparkles, harness: Terminal };
const kinds: Family[] = ['task', 'material', 'topic', 'conversation', 'harness'];
function Match({ text, q }: { text: string; q: string }) {
  const offset = text.toLowerCase().indexOf(q.toLowerCase());
  if (offset < 0) return <>{text}</>;
  const start = Array.from(text.slice(0, offset)).length;
  return <Highlighted text={text} start={start} end={start + Array.from(q).length} />;
}

function Group({
  read,
  choose,
  kind,
  first,
  q,
  active,
}: Pick<Props, 'read' | 'choose'> & {
  active: string;
  kind: Family;
  first?: DiscoveryResults['task'];
  q: string;
}) {
  const { t } = useTranslation('app');
  const group = useGroup(read, q, kind, first);
  const [expanded, setExpanded] = useState(false);
  const label = t('discovery.' + kind);
  const prefix = useId();
  if (!group.items.length && !group.failed && !group.busy) return null;
  const shown = expanded ? group.items : group.items.slice(0, 5);
  const remaining = shown.length < group.items.length;
  return (
    <section className="por-results-group" aria-label={label}>
      <h3>{label}</h3>
      {shown.map(({ title, target, note, done }) => {
        const rowId = prefix + '-' + target.id;
        const Icon = done ? CheckCircle2 : icons[kind];
        const rowTitle = title || label;
        const meta =
          target.kind === 'conversation'
            ? t(target.identity === 'study' ? 'discovery.study' : 'discovery.work')
            : target.kind === 'harness'
              ? target.harness
              : target.kind === 'task'
                ? note || t('discovery.noDate')
                : null;
        return (
          <Button
            type="button"
            variant="row"
            size="bare"
            className="por-finding"
            id={rowId}
            data-current={active === rowId || undefined}
            data-hit=""
            key={target.id}
            aria-label={rowTitle}
            onClick={() => choose({ target, title })}
          >
            <Icon aria-hidden size={17} />
            <span className="por-finding-name">
              <span>
                <Match text={rowTitle} q={q} />
              </span>
              {!!note && (kind === 'material' || kind === 'harness') && (
                <small>
                  <Match text={note} q={q} />
                </small>
              )}
            </span>
            {meta && <span className="por-finding-context">{meta}</span>}
          </Button>
        );
      })}
      {group.failed ? (
        <Button size="sm" variant="ghost" className="por-fetch" onClick={() => void group.retry()}>
          {t('discovery.retryGroup', { group: label })}
        </Button>
      ) : group.busy ? (
        <p role="status">{t('discovery.searching')}</p>
      ) : (
        (remaining || group.more) && (
          <Button
            className="por-fetch"
            variant="ghost"
            size="sm"
            onClick={() => {
              setExpanded(true);
              if (!remaining) void group.load();
            }}
          >
            {t('discovery.more', { group: label })}
          </Button>
        )
      )}
    </section>
  );
}

export function WorkspaceSearch({ read, choose, advanced }: Props) {
  const { t } = useTranslation('app');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [composing, compose] = useState(false);
  const [active, select] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const resultsId = useId();
  const keyword = text.trim();
  useEffect(() => {
    select('');
    if (composing) return;
    if (!keyword) {
      setQ('');
      return;
    }
    const timer = setTimeout(() => setQ(keyword), 180);
    return () => clearTimeout(timer);
  }, [keyword, composing]);
  const current = keyword === q && !composing;
  const search = useSearch(read, current ? q : '');
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (composing || event.nativeEvent.isComposing || event.keyCode === 229 || !current) return;
    if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const hits = Array.from(results.current?.querySelectorAll<HTMLButtonElement>('[data-hit]') ?? []);
    if (!hits.length) return;
    event.preventDefault();
    const index = hits.findIndex((button) => button.id === active);
    if (event.key === 'Enter') {
      hits[Math.max(index, 0)].click();
      return;
    }
    const next = event.key === 'ArrowDown' ? (index + 1) % hits.length : index <= 0 ? hits.length - 1 : index - 1;
    select(hits[next].id);
    hits[next].scrollIntoView({ block: 'nearest' });
  };

  const loading = !!keyword && (!current || search.isLoading);
  return (
    <>
      <Surface tone="input" className="por-finder">
        <Search aria-hidden size={18} />
        <Input
          type="search"
          variant="inline"
          ref={input}
          data-global-input=""
          maxLength={200}
          autoComplete="off"
          aria-label={t('discovery.search')}
          placeholder={t('discovery.placeholder')}
          aria-controls={resultsId}
          aria-activedescendant={active || undefined}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onCompositionStart={() => compose(true)}
          onCompositionEnd={() => compose(false)}
          onKeyDown={keys}
        />
        {!!text && (
          <NavIconButton
            label={t('discovery.clear')}
            icon={<X />}
            onClick={() => {
              setText('');
              input.current?.focus();
            }}
          />
        )}
      </Surface>
      <div
        className="por-finder-body glass-scrollbar"
        id={resultsId}
        ref={results}
        key={keyword}
        onPointerMove={() => {
          if (active) select('');
        }}
      >
        {!keyword ? (
          <p className="por-find-state">{t('discovery.guide')}</p>
        ) : (
          <>
            {loading && (
              <p className="por-find-state" role="status">
                {t('discovery.searching')}
              </p>
            )}
            {current &&
              kinds.map((kind) => (
                <Group
                  active={active}
                  key={kind}
                  kind={kind}
                  first={kind === 'material' ? undefined : search.data?.[kind]}
                  read={read}
                  choose={choose}
                  q={q}
                />
              ))}
            {search.isError && (
              <Button variant="ghost" className="por-fetch" onClick={() => void search.refetch()}>
                {t('discovery.failed')}
              </Button>
            )}
            {!loading && !search.isError && (
              <p className="por-find-state if-empty" role="status">
                {t('discovery.none')}
              </p>
            )}
          </>
        )}
      </div>
      <footer className="por-find-footer">
        <Button variant="plain" size="bare" onClick={advanced}>
          <SlidersHorizontal size={15} />
          {t('discovery.advanced')}
          <ArrowUpRight size={14} />
        </Button>
        <small>{t('discovery.keys')}</small>
      </footer>
    </>
  );
}
