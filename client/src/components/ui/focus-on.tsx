import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronRight, Pencil, Plus, Trash2 } from 'lucide-react';
import { cn } from 'cn';
import { Button } from './button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './dialog.js';
import { Disclosure, DisclosureTrigger } from './disclosure.js';
import { Input } from './input.js';
import { Textarea } from './textarea.js';
import './focus-on.css';

const PAGE_SIZE = 20;

export type FocusOnFont = 'sans' | 'serif';

export type FocusOnItem = {
  id: string;
  text: string;
  detail?: string;
  font?: FocusOnFont;
};

export type FocusOnLabels = {
  expand: string;
  collapse: string;
  choose: string;
  add: string;
  edit: string;
  delete: string;
  deleteTitle: string;
  deleteDescription: string;
  save: string;
  cancel: string;
  shortText: string;
  detail: string;
  detailPlaceholder: string;
  font: string;
  fontSans: string;
  fontSerif: string;
  loadMore: string;
  empty: string;
  keyboardHint: string;
};

export function FocusOn({ title, items, activeId, onActiveChange, onItemsChange, labels, className }: {
  title: string;
  items: FocusOnItem[];
  activeId: string;
  onActiveChange: (id: string) => void;
  onItemsChange: (items: FocusOnItem[]) => void;
  labels: FocusOnLabels;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<FocusOnItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FocusOnItem | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const optionsRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const active = items.find(item => item.id === activeId) ?? items[0];
  const visibleItems = items.slice(0, visibleCount);
  const hasMore = visibleItems.length < items.length;

  useEffect(() => {
    const root = optionsRef.current;
    const target = loadMoreRef.current;
    if (!root || !target || draft || !hasMore) return;
    const observer = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting) {
        setVisibleCount(count => Math.min(count + PAGE_SIZE, items.length));
      }
    }, { root, rootMargin: '80px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [draft, hasMore, items.length, visibleCount]);

  function updateDraft(update: Partial<FocusOnItem>) {
    setDraft(previous => previous ? { ...previous, ...update } : previous);
  }

  function save() {
    if (!draft?.text.trim()) return;
    const saved = { ...draft, text: draft.text.trim(), detail: draft.detail?.trim() };
    const exists = items.some(item => item.id === draft.id);
    onItemsChange(exists
      ? items.map(item => item.id === draft.id ? saved : item)
      : [saved, ...items]);
    if (!exists) onActiveChange(saved.id);
    setDraft(null);
  }

  function remove(itemId: string) {
    const index = items.findIndex(item => item.id === itemId);
    if (index < 0) return;
    const next = items.filter(item => item.id !== itemId);
    onItemsChange(next);
    if (active?.id === itemId) {
      onActiveChange(next[Math.min(index, next.length - 1)]?.id ?? '');
    }
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setDraft(null);
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      save();
    }
  }

  return <>
    <Disclosure tone="subtle" className={cn('focus-on', className)} open={open} onToggle={event => {
      setOpen(event.currentTarget.open);
      if (!event.currentTarget.open) setDraft(null);
    }}>
      <DisclosureTrigger className="focus-on-trigger" aria-label={`${active?.text ?? title} · ${open ? labels.collapse : labels.expand}`}>
        <span className="focus-on-brand">{title}</span>
        <span className={cn('focus-on-active', active?.font === 'serif' && 'focus-on-font-serif')}>{active?.text}</span>
        <span className="focus-on-expand-label">{open ? labels.collapse : labels.expand}</span>
        <ChevronRight className={cn('focus-on-chevron', open && 'expanded')} />
      </DisclosureTrigger>
      <div className="focus-on-body">
        {draft ? <div className="focus-on-editor" onKeyDown={handleEditorKeyDown}>
          <div className="focus-on-edit-fields">
            <Input variant="inline" className={cn('focus-on-edit-text', draft.font === 'serif' && 'focus-on-font-serif')} aria-label={labels.shortText} placeholder={labels.shortText} value={draft.text} autoFocus onChange={event => updateDraft({ text: event.target.value })} />
            <Textarea variant="inline" className={cn('focus-on-edit-detail', draft.font === 'serif' && 'focus-on-font-serif')} aria-label={labels.detail} value={draft.detail ?? ''} placeholder={labels.detailPlaceholder} rows={2} onChange={event => updateDraft({ detail: event.target.value })} />
            <div className="focus-on-font-setting">
              <span>{labels.font}</span>
              <div className="focus-on-font-options" role="group" aria-label={labels.font}>
                {(['sans', 'serif'] as const).map(value => <Button key={value} variant="plain" size="sm" className="pointer-coarse:min-h-11" aria-pressed={(draft.font ?? 'sans') === value} onClick={() => updateDraft({ font: value })}>{value === 'sans' ? labels.fontSans : labels.fontSerif}</Button>)}
              </div>
            </div>
          </div>
          <div className="focus-on-footer">
            <span className="focus-on-keyboard-hint">{labels.keyboardHint}</span>
            <div className="focus-on-edit-actions">
              <Button variant="ghost" size="sm" className="pointer-coarse:min-h-11" onClick={() => setDraft(null)}>{labels.cancel}</Button>
              <Button variant="plain" size="sm" className="focus-on-save pointer-coarse:min-h-11" onClick={save} disabled={!draft.text.trim()}>{labels.save}</Button>
            </div>
          </div>
        </div> : <>
          <div className="focus-on-options" ref={optionsRef}>
            {visibleItems.map((item, index) => {
              const selected = item.id === active?.id;
              return <div className="focus-on-option-row" key={item.id}>
                <Button variant="plain" size="bare" className="focus-on-option" aria-pressed={selected} onClick={() => onActiveChange(item.id)}>
                  <span className="focus-on-index">{String(index + 1).padStart(2, '0')}</span>
                  <span className="focus-on-option-copy">
                    <span className={cn('focus-on-option-text', item.font === 'serif' && 'focus-on-font-serif')}>{item.text}</span>
                    {selected && item.detail && <span className={cn('focus-on-option-detail', item.font === 'serif' && 'focus-on-font-serif')}>{item.detail}</span>}
                  </span>
                </Button>
                <Button variant="ghost" size="sm" className="focus-on-delete" aria-label={`${labels.delete} ${item.text}`} title={labels.delete} onClick={() => setDeleteTarget(item)}><Trash2 /></Button>
              </div>;
            })}
            {!items.length && <p className="focus-on-empty">{labels.empty}</p>}
            {hasMore && <div className="focus-on-load-more" ref={loadMoreRef} role="status">{labels.loadMore}</div>}
          </div>
          <div className="focus-on-footer">
            <span>{items.length ? labels.choose : ''}</span>
            <div className="focus-on-edit-actions">
              {active && <Button variant="ghost" size="sm" className="pointer-coarse:min-h-11" onClick={() => setDraft({ ...active })}><Pencil />{labels.edit}</Button>}
              <Button variant="plain" size="sm" className="pointer-coarse:min-h-11" onClick={() => setDraft({ id: globalThis.crypto.randomUUID(), text: '', detail: '', font: 'sans' })}><Plus />{labels.add}</Button>
            </div>
          </div>
        </>}
      </div>
    </Disclosure>
    {deleteTarget && <Dialog open onOpenChange={nextOpen => { if (!nextOpen) setDeleteTarget(null); }}>
      <DialogContent showCloseButton={false} surface="glass">
        <DialogHeader>
          <DialogTitle>{labels.deleteTitle}</DialogTitle>
          <DialogDescription>{labels.deleteDescription}</DialogDescription>
        </DialogHeader>
        <p className="focus-on-delete-item">{deleteTarget.text}</p>
        <DialogFooter>
          <Button variant="outline" autoFocus onClick={() => setDeleteTarget(null)}>{labels.cancel}</Button>
          <Button variant="destructive" onClick={() => { remove(deleteTarget.id); setDeleteTarget(null); }}>{labels.delete}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
  </>;
}
