import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Download, MessageSquarePlus, Save, Trash2, Pencil, BookOpen } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.js';
import type { MarkdownSourceHandle } from '@/components/documents/MarkdownSource.js';
import { EntryMarkdownSource } from '@/components/documents/EntryMarkdownSource.js';
import { isInternalEntryMarkdownEnabled } from '@/components/documents/markdown-live-loader.js';
import { downloadMarkdown, markdownBuffer } from '@/lib/markdown-source.js';
import { registerLocalEditorFlush } from '@/lib/editor-flush.js';
import { MarkdownView } from '@/components/shared/MarkdownView.js';
import { ConfirmDialog } from '@/components/dialogs/ConfirmDialog.js';
import { askAssistant, contextLabel } from '@/lib/assistant-context.js';
import { ApiError } from '@/lib/api.js';
import { submitCommands } from '@/lib/platform.js';
import { learningKey, learningWrite } from '@/lib/learning-api.js';
import { EditorRuntime } from '@/lib/task-editor-runtime.js';
import type { LearningNode, LearningMap } from './learning-model.js';
import { masteryStates } from './learning-model.js';
import { draftDirty, freshDraft, NOTE_DETAIL_LIMIT, noteFields, openNoteDraft, persistNoteBranch, rebaseDraft, registerNoteFlush, type NoteDraft, type NoteFields } from './note-draft.js';

export function LearningNote({ node, map, scope, onBack, onDelete, onAskAssistant, onPractice, path }: {
  node: LearningNode; map: LearningMap; scope: string; onBack: () => void; onDelete: () => void; onAskAssistant?: () => boolean | void;
  onPractice?: () => void; path?: string[];
}) {
  const { t } = useTranslation('learning');
  const client = useQueryClient();
  const [recovery] = useState(() => openNoteDraft(scope, node));
  const selectionEditor = useRef<MarkdownSourceHandle | null>(null);
  const [branches, setBranches] = useState(recovery.branches);
  const [draft, setDraft] = useState(recovery.draft);
  const [editing, setEditing] = useState(() => draftDirty(recovery.draft) || !node.detail.trim());
  const [enteredEditor, setEnteredEditor] = useState(editing);
  const draftRef = useRef(draft);
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const [composing, setComposing] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);
  const compositionActive = useRef(false);
  const opened = useRef(false);
  const adopted = useRef(recovery.adopted);
  const persist = (next: NoteDraft) => {
    const saved = persistNoteBranch(recovery.key, next, recovery.legacy, adopted.current);
    if (saved) adopted.current = undefined;
    setStorageFailed(!saved);
    return saved;
  };
  const applyDraft = (next: NoteDraft) => {
    draftRef.current = next;
    setDraft(next);
    return persist(next);
  };
  const flush = useRef<() => boolean>(() => false);
  flush.current = () => !compositionActive.current && persist(draftRef.current);
  useLayoutEffect(() => {
    const releaseDesktop = registerLocalEditorFlush(() => flush.current());
    const releaseNote = registerNoteFlush(scope, () => flush.current());
    return () => { releaseDesktop(); releaseNote(); };
  }, [scope]);
  const dirty = draftDirty(draft);
  const conflict = dirty && node.revision !== draft.revision;
  const pending = Boolean(draft.pending);
  const changed = (values: Partial<NoteFields>) => applyDraft({ ...draftRef.current, ...values });
  useLayoutEffect(() => {
    if (!opened.current) { opened.current = true; persist(draftRef.current); }
  }, []);
  useEffect(() => {
    const current = draftRef.current;
    if (!draftDirty(current) && !current.pending && current.revision !== node.revision) applyDraft(freshDraft(node));
  }, [node]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!flush.current()) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, []);
  async function save() {
    if (saveLock.current || EditorRuntime.current()?.scopeKey!==scope || composing || conflict && !draft.pending || !draft.title.trim() || draft.detail.length > NOTE_DETAIL_LIMIT) return;
    saveLock.current = true; setSaving(true);
    const operation = draft.pending ?? { requestId: crypto.randomUUID(), command: { kind: 'learning.node.update', targetId: node.id, expectedRevision: draft.revision, input: noteFields(draft) } };
    const next: NoteDraft = { ...draft, pending: operation };
    if (!applyDraft(next)) { saveLock.current = false; setSaving(false); return; }
    try {
      const result = await submitCommands([operation.command], operation.requestId);
      if (result.status !== 'applied') throw new Error(t('savePending'));
      const saved = result.results?.[0] as LearningNode | undefined;
      const clean = saved ? freshDraft(saved) : { ...freshDraft(node), ...noteFields(draft), base: noteFields(draft), revision: draft.revision + 1 };
      applyDraft(clean);
      await client.invalidateQueries({ queryKey: ['learning-map', map.id] });
      await client.invalidateQueries({ queryKey: ['learning-maps'] });
      toast.success(t('saved'));
      if(EditorRuntime.current()?.scopeKey===scope)void learningWrite('/resume', { requestId: crypto.randomUUID(), nodeId: node.id, reason: 'note_saved' }).then(()=>client.invalidateQueries({queryKey:learningKey(scope,'overview')})).catch(() => {});
    } catch (error) {
      // A definitive server rejection can be edited; uncertain network outcomes retry the same request ID.
      if (error instanceof ApiError && ![401, 408, 425, 429].includes(error.status ?? 0) && (error.status ?? 0) >= 400 && (error.status ?? 0) < 500) applyDraft({ ...draftRef.current, pending: undefined });
      toast.error(error instanceof Error ? error.message : t('saveFailed'));
      void client.invalidateQueries({ queryKey: ['learning-map', map.id] });
    } finally { setSaving(false); saveLock.current = false; }
  }
  function attach(text?: string, intent?: 'explain' | 'example' | 'summarize') {
    if (onAskAssistant?.() === false) return;
    askAssistant({ kind: text === undefined ? 'draft' : 'selection', title: contextLabel(draft.title), text: text ?? draft.detail,
      learningMapId: map.id, learningNodeId: node.id, learningRevision: draft.revision, unsaved: dirty || pending,
      ...(intent ? { learningIntent: intent } : {}) }, intent ? { prompt: t(`workflow.prompts.${intent}`) } : undefined);
  }
  return <section className="mx-auto w-full max-w-4xl space-y-4" aria-label={t('note')}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" className="min-h-11" onClick={() => { const bookmark = editing ? selectionEditor.current?.bookmark() : undefined; const text = bookmark?.text.slice(bookmark.from, bookmark.to); attach(text || undefined); }} disabled={draft.detail.length > NOTE_DETAIL_LIMIT}><MessageSquarePlus />{t('addContext')}</Button>
        <Button variant="outline" className="min-h-11" disabled={composing} onClick={() => { if (flush.current()) { if (!editing) setEnteredEditor(true); setEditing(!editing); } }}>{editing ? <BookOpen /> : <Pencil />}{t(editing ? 'workflow.readNote' : 'workflow.editNote')}</Button>
        <Button variant="outline" className="min-h-11" onClick={() => downloadMarkdown(draft.detail, 'note.md')}><Download />{t('editor:exportSource')}</Button>
        {(editing || dirty || pending) && <Button className="min-h-11" disabled={saving || composing || !dirty && !pending || conflict && !pending || !draft.title.trim() || draft.detail.length > NOTE_DETAIL_LIMIT} onClick={() => void save()}><Save />{saving ? t('saving') : pending ? t('retrySave') : t('save')}</Button>}
      </div>
    </header>
    <p className="break-words text-xs text-muted-foreground">{[map.title, ...(path ?? [])].join(' / ')} · {t('revision', { revision: node.revision })}</p>
    {conflict && <div role="alert" className="space-y-3 rounded-lg border border-amber-400/40 bg-amber-500/5 p-3 text-sm"><p>{t('conflict')}</p><div className="flex flex-wrap gap-2"><Button variant="outline" className="min-h-11" disabled={saving} onClick={() => setDiscard(true)}>{t('loadLatest')}</Button><Button variant="outline" className="min-h-11" disabled={saving} onClick={() => applyDraft(rebaseDraft(draft,node))}>{t('rebase')}</Button></div></div>}
    {pending && <p role="status" className="text-sm text-muted-foreground">{t('uncertain')}</p>}
    {storageFailed && <p role="alert" className="text-sm text-destructive">{t('storageFailed')}</p>}
    {editing ? <Input aria-label={t('noteTitle')} value={draft.title} maxLength={300} disabled={saving || pending} className="h-12 text-xl font-semibold md:text-xl" onChange={event => changed({ title: event.target.value })} /> : <h2 className="break-words text-xl font-semibold">{draft.title}</h2>}
    <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
      <div className="flex items-center gap-3"><label htmlFor="learning-note-status">{t('mastery')}</label><Select value={draft.status} onValueChange={status => changed({ status })} disabled={saving || pending}><SelectTrigger id="learning-note-status" className="min-h-11 w-36" aria-label={t('mastery')}><SelectValue /></SelectTrigger><SelectContent>{masteryStates.map(state => <SelectItem key={state.id} value={state.id}>{state.symbol} {t(`status.${state.id}`)}</SelectItem>)}</SelectContent></Select></div>
      <span role="status">{dirty ? t(storageFailed ? 'unsaved' : 'editor:noteDraftOnDevice') : t('saved')} · {t('characters', { count: draft.detail.length })}</span>
    </div>
    <div className="flex flex-wrap gap-2">{(['explain','example','summarize'] as const).map(intent => <Button key={intent} variant="outline" className="min-h-11" onClick={() => attach(undefined, intent)}>{t(`workflow.actions.${intent}`)}</Button>)}{onPractice && <Button className="min-h-11" onClick={onPractice}>{t('workflow.actions.practice')}</Button>}</div>
    {(editing || isInternalEntryMarkdownEnabled && enteredEditor) && <div className="workspace-sheet learning-note-editor min-h-80 p-4" data-testid="learning-note-editor" hidden={!editing}>
      {markdownBuffer(draft.detail).readOnly && <p role="status">{t('editor:mixedLineEndings')}</p>}
      <EntryMarkdownSource viewKey={`note:${scope}:${node.id}`} ref={selectionEditor} label={t('tasks:descriptionEditor.detailsLabel')} className="min-h-64 resize-y" value={draft.detail} readOnly={saving || pending || !editing}
        initialParseLimit={NOTE_DETAIL_LIMIT}
        onChange={detail => changed({ detail })} onCompositionChange={(active) => { compositionActive.current = active; setComposing(active); }}
        onPasteFiles={() => toast.info(t('imagesUnsupported'))} />
    </div>}
    {!editing && <div className="workspace-sheet learning-note-reading min-h-48 p-4 sm:p-6" data-testid="learning-note-reading"><MarkdownView editorReading content={draft.detail || t('workflow.emptyNote')} diagrams className="text-sm leading-7" /></div>}
    {draft.detail.length > NOTE_DETAIL_LIMIT && <p role="alert" className="text-sm text-destructive">{t('tooLong')}</p>}
    <footer className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
      <Button variant="ghost" className="min-h-11" disabled={saving || !dirty && !pending} onClick={() => setDiscard(true)}>{t('discard')}</Button>
      <Button variant="ghost" className="min-h-11 text-destructive" disabled={saving} onClick={onDelete}><Trash2 />{t('deleteNode')}</Button>
    </footer>
    {discard && <ConfirmDialog title={t('discard')} itemName={draft.title} description={t('discardHint')} onCancel={() => setDiscard(false)} onConfirm={() => { if (applyDraft(freshDraft(node))) setDiscard(false); }} />}
  </section>;
}
