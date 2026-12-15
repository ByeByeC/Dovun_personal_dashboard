import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { Textarea } from '@/components/ui/textarea.js';
import { BodyText } from '@/components/shared/BodyText.js';
import { HighlightedCode, languageForFile } from '@/components/shared/HighlightedCode.js';
import { DocumentMarkdown } from './DocumentMarkdown.js';
import type { RelativeReference } from '@/lib/documents/markdown-assets.js';
import { textPageOffsets } from './text-budget.js';
import { editBudgets, formatBudgetBytes } from './edit-budget.js';
import { markEditorComposition } from '@/lib/editor-flush.js';
import { markdownBuffer, markdownHardBreak } from '@/lib/markdown-source.js';
import type { DocumentSession } from '@/lib/documents/session.js';
import { changedRange, revealTextareaCaret } from './caret.js';

export const isInternalMarkdownLiveEnabled = import.meta.env.VITE_DOVUN_INTERNAL_MARKDOWN_LIVE === '1';
type LiveModule = typeof import('./MarkdownLiveEditor.js');
let loadedLiveEditor: LiveModule | undefined;
let loadingLiveEditor: Promise<LiveModule> | undefined;

export function preloadMarkdownLiveEditor() {
  if (!isInternalMarkdownLiveEnabled) return;
  loadingLiveEditor ??= import('./MarkdownLiveEditor.js').then(module => {
    loadedLiveEditor = module;
    return module;
  }, error => {
    loadingLiveEditor = undefined;
    throw error;
  });
  return loadingLiveEditor;
}

export type TextViewMode = 'edit' | 'read' | 'split';
const carets = new Map<string, { start: number; end: number }>();
export function TextDocumentEditor({ liveSession, value, onChange, format, mode, readOnly, onCompositionChange, viewKey, onUndo, onRedo, fileName, references, onResolveMissing, paginate = false, onEditAnyway, overHardLimit = false }: {
  liveSession?: DocumentSession;
  value: string; onChange: (value: string, history?: { history: 'separate' }) => void; format: string; mode: TextViewMode; readOnly: boolean; onCompositionChange: (value: boolean) => void;
  viewKey: string; onUndo: () => boolean | void; onRedo: () => boolean | void;
  fileName?: string;
  references?: RelativeReference[]; onResolveMissing?: (path: string) => void;
  /** Show paginated reading instead of the source (the text was opened above the editing budget). */
  paginate?: boolean;
  /** Offered while paginated when the text is within the hard budget. */
  onEditAnyway?: () => void;
  /** Paginated because the text is above the hard budget (decides the notice when "edit anyway" is not offered). */
  overHardLimit?: boolean;
}) {
  const { t } = useTranslation('library');
  const editor = useRef<HTMLTextAreaElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [find, setFind] = useState('');
  const [replacement, setReplacement] = useState('');
  const [match, setMatch] = useState<number | null>(null);
  const composingRef = useRef(false);
  const pendingPaste = useRef('');
  const [compositionDraft, setCompositionDraft] = useState<string | null>(null);
  const compositionCallback = useRef(onCompositionChange); compositionCallback.current = onCompositionChange;
  const [page, setPage] = useState(0);
  const wantsLiveEditor = isInternalMarkdownLiveEnabled && format === 'markdown' && Boolean(liveSession) && !paginate;
  const [liveModule, setLiveModule] = useState(() => loadedLiveEditor);
  const [liveLoadFailed, setLiveLoadFailed] = useState(false);
  const mountedLive = useRef(false);
  useEffect(() => {
    if (!wantsLiveEditor || mode === 'read' || liveModule) return;
    let active = true;
    let frame = 0;
    preloadMarkdownLiveEditor()?.then(
      module => {
        if (active) frame = requestAnimationFrame(() => setLiveModule(module));
      },
      () => { if (active) setLiveLoadFailed(true); },
    );
    return () => {
      active = false;
      cancelAnimationFrame(frame);
    };
  }, [wantsLiveEditor, mode, liveModule]);
  useLayoutEffect(() => {
    if (wantsLiveEditor && liveModule && mode !== 'read') mountedLive.current = true;
  }, [wantsLiveEditor, liveModule, mode]);
  const LiveEditor = wantsLiveEditor && (mode !== 'read' || mountedLive.current) ? liveModule?.default : undefined;
  const loadingLive = wantsLiveEditor && mode !== 'read' && !LiveEditor && !liveLoadFailed;
  const offsets = useMemo(() => paginate ? textPageOffsets(value) : [0], [value, paginate]);
  const pageCount = Math.max(1, offsets.length - 1);
  const currentPage = Math.min(page, pageCount - 1);
  const buffer = useMemo(() => format === 'markdown' && !LiveEditor && !loadingLive
    ? markdownBuffer(value) : { text: value, readOnly: false, restore: (text: string) => text }, [format, value, LiveEditor, loadingLive]);
  const locked = readOnly || buffer.readOnly;
  const language = format === 'markdown' ? 'markdown' : languageForFile(fileName);
  // The split preview re-renders the whole document, so it refreshes after a typing pause and never during composition.
  // The pause grows with the measured cost of the last refresh, so a long text does not stall after every short pause.
  const previewSource = useRef(value);
  const previewCost = useRef(0); const previewStarted = useRef(0);
  const [previewTick, refreshPreview] = useState(0);
  const [compositionEnded, setCompositionEnded] = useState(0);
  useEffect(() => {
    if (mode !== 'split') { previewSource.current = value; return; }
    if (composingRef.current || previewSource.current === value) return;
    const delay = Math.min(3_000, Math.max(180, previewCost.current * 4));
    const timer = window.setTimeout(() => { previewStarted.current = performance.now(); previewSource.current = value; refreshPreview((count) => count + 1); }, delay);
    return () => window.clearTimeout(timer);
  }, [value, mode, compositionEnded]);
  useLayoutEffect(() => {
    if (!previewStarted.current) return;
    previewCost.current = performance.now() - previewStarted.current; previewStarted.current = 0;
  }, [previewTick]);
  const shown = mode === 'split' ? previewSource.current : value;
  const markdownWithinBudget = shown.length <= 1_000_000;
  // Rendering the preview parses the whole text, so it is rebuilt only when the shown text changes,
  // not on every keystroke in the source. References are compared by value.
  const resolveMissing = useRef(onResolveMissing); resolveMissing.current = onResolveMissing;
  const canResolve = Boolean(onResolveMissing) && !readOnly;
  const referenceKey = JSON.stringify(references ?? []);
  const preview = useMemo(() => {
    if (mode === 'edit' || paginate) return null;
    if (format === 'markdown') return markdownWithinBudget ? <DocumentMarkdown content={shown} references={references} onResolveMissing={canResolve ? (path) => resolveMissing.current?.(path) : undefined} /> : <p role="status">{t('docsReader.budget')}</p>;
    return language ? <pre className="overflow-auto whitespace-pre font-mono text-sm"><HighlightedCode code={shown} language={language} /></pre> : <BodyText text={shown} />;
  }, [mode, paginate, format, markdownWithinBudget, shown, referenceKey, canResolve, language, t]);
  useEffect(() => {
    const caret = carets.get(viewKey);
    if (caret) editor.current?.setSelectionRange(Math.min(caret.start, buffer.text.length), Math.min(caret.end, buffer.text.length));
  }, [viewKey, mode]);
  useEffect(() => { setPage(0); setCompositionDraft(null); pendingPaste.current = ''; previewCost.current = 0; }, [viewKey]);
  useEffect(() => () => { if (composingRef.current) { composingRef.current = false; markEditorComposition(composingRef, false); compositionCallback.current(false); } }, [viewKey]);
  // Undo and redo replace the whole value. Put the caret where the text changed, not at the end of the field.
  const historyBefore = useRef<string | null>(null);
  useLayoutEffect(() => {
    const before = historyBefore.current; const field = editor.current;
    if (before === null || !field) return;
    historyBefore.current = null;
    if (before === value) return;
    const { to } = changedRange(before, buffer.text);
    revealTextareaCaret(field, to);
    carets.set(viewKey, { start: to, end: to });
  }, [value, viewKey]);
  if (paginate) {
    const budgets = editBudgets();
    return <div className="document-large-reading" data-testid="document-large-text-reading">
      <div className="document-notice" role="status">
        <p>{onEditAnyway ? t('document.largeTextReadOnly', { size: formatBudgetBytes(budgets.text) }) : overHardLimit ? t('document.largeTextHardReadOnly', { size: formatBudgetBytes(budgets.textHard) }) : t('document.largeTextReading', { size: formatBudgetBytes(budgets.text) })}</p>
        {onEditAnyway && <Button size="sm" variant="outline" onClick={onEditAnyway}>{t('document.editAnyway')}</Button>}
      </div>
      <div className="flex flex-wrap items-center gap-2 py-2" aria-label={t('document.largePageNavigation')}>
        <Button size="sm" variant="outline" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t('shared.previousPage')}</Button>
        <span className="library-meta">{t('document.largePage', { page: currentPage + 1, total: pageCount })}</span>
        <Button size="sm" variant="outline" disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}>{t('shared.nextPage')}</Button>
      </div>
      <pre className="whitespace-pre-wrap break-words text-sm">{value.slice(offsets[currentPage], offsets[currentPage + 1])}</pre>
    </div>;
  }
  const findNext = () => {
    if (!find) return;
    const from = editor.current?.selectionEnd ?? 0;
    const index = buffer.text.indexOf(find, from);
    const next = index < 0 ? buffer.text.indexOf(find) : index;
    setMatch(next);
    if (next < 0) return;
    editor.current?.focus();
    editor.current?.setSelectionRange(next, next + find.length);
  };
  const replace = () => {
    const field = editor.current;
    if (!field || !find || locked || field.value.slice(field.selectionStart, field.selectionEnd) !== find) { findNext(); return; }
    const index = field.selectionStart;
    onChange(buffer.restore(buffer.text.slice(0, index) + replacement + buffer.text.slice(field.selectionEnd)));
    requestAnimationFrame(() => { field.focus(); field.setSelectionRange(index, index + replacement.length); });
  };
  const text = !LiveEditor && !loadingLive && <Textarea ref={editor} variant="inline" className="document-source" aria-label={t('document.body')} spellCheck={!language} value={compositionDraft ?? buffer.text} readOnly={locked}
    onChange={(event) => {
      if (composingRef.current) setCompositionDraft(event.target.value);
      else onChange(buffer.restore(event.target.value));
    }}
    onSelect={(event) => carets.set(viewKey, { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd })}
    onCompositionStart={(event) => {
      composingRef.current = true;
      pendingPaste.current = '';
      setCompositionDraft(event.currentTarget.value);
      markEditorComposition(composingRef, true);
      onCompositionChange(true);
    }}
    onCompositionEnd={(event) => {
      const field = event.currentTarget;
      const text = buffer.restore(field.value);
      if (text !== value) onChange(text);
      const pasted = pendingPaste.current;
      pendingPaste.current = '';
      if (pasted && !field.readOnly && document.activeElement === field) {
        field.setRangeText(pasted, field.selectionStart, field.selectionEnd, 'end');
        onChange(buffer.restore(field.value), { history: 'separate' });
      }
      composingRef.current = false;
      setCompositionDraft(null);
      markEditorComposition(composingRef, false);
      onCompositionChange(false);
      setCompositionEnded(count => count + 1);
    }}
    onPaste={(event) => {
      if (!composingRef.current) return;
      event.preventDefault();
      const text = event.clipboardData.getData('text/plain');
      if (text && !locked) pendingPaste.current = text;
    }}
    onBlur={(event) => { if (event.relatedTarget) pendingPaste.current = ''; }}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || composingRef.current) return;
      if (!locked && format === 'markdown' && event.shiftKey && event.key === 'Enter') {
        event.preventDefault();
        const field = event.currentTarget;
        const start = field.selectionStart;
        const end = field.selectionEnd;
        field.setRangeText(markdownHardBreak(field.value, start, end), start, end, 'end');
        onChange(buffer.restore(field.value));
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'f') { event.preventDefault(); setFindOpen(true); }
      const key = event.key.toLowerCase();
      const redo = (event.metaKey || event.ctrlKey) && key === 'z' && event.shiftKey || event.ctrlKey && !event.metaKey && key === 'y';
      const undo = (event.metaKey || event.ctrlKey) && key === 'z' && !event.shiftKey;
      if (!locked && (undo || redo)) {
        event.preventDefault(); historyBefore.current = event.currentTarget.value;
        if ((redo ? onRedo() : onUndo()) === false) historyBefore.current = null;
      }
    }} />;
  return <div className="document-text-editor">
    {!LiveEditor && buffer.readOnly && <p role="status">{t('editor:mixedLineEndings')}</p>}
    {!LiveEditor && !loadingLive && mode !== 'read' && <div className="document-text-actions">
      <Button size="sm" variant="ghost" onClick={() => setFindOpen(!findOpen)} aria-expanded={findOpen}>{t('document.findReplace')}</Button>
      <Button size="sm" variant="ghost" onClick={() => { void navigator.clipboard.writeText(value); }}>{t('document.copy')}</Button>
      <span className="library-meta">{language || t('document.plainText')}</span>
    </div>}
    {findOpen && mode !== 'read' && <div className="document-find" role="search">
      <Input autoFocus value={find} aria-label={t('document.find')} placeholder={t('document.find')} onChange={(event) => { setFind(event.target.value); setMatch(null); }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); findNext(); } }} />
      <Button size="sm" variant="outline" onClick={findNext} disabled={!find}>{t('document.findNext')}</Button>
      {!locked && <><Input value={replacement} aria-label={t('document.replaceWith')} placeholder={t('document.replaceWith')} onChange={(event) => setReplacement(event.target.value)} /><Button size="sm" variant="outline" onClick={replace} disabled={!find}>{t('document.replace')}</Button></>}
      {match === -1 && <span role="status" className="library-meta">{t('document.noMatch')}</span>}
      <Button size="sm" variant="ghost" onClick={() => { setFindOpen(false); editor.current?.focus(); }}>{t('shared.close')}</Button>
    </div>}
    <div className={`document-text-body ${mode === 'split' ? 'document-text-split' : ''}`}>
      {LiveEditor && liveSession
        ? <div className="document-live-editor-column" hidden={mode === 'read'}>
          <LiveEditor key={viewKey} session={liveSession} viewKey={viewKey} label={t('document.body')} readOnly={readOnly} onCompositionChange={active => { composingRef.current = active; onCompositionChange(active); if (!active) setCompositionEnded(count => count + 1); }} />
        </div>
        : loadingLive ? <p role="status">{t('document.loading')}</p> : mode !== 'read' && text}
      {mode !== 'edit' && <div className="document-reading">{preview}</div>}
    </div>
  </div>;
}
