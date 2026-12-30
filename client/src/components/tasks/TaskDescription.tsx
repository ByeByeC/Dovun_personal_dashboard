import { WorkspaceLink } from '@/components/shared/WorkspaceLink.js';
import { Input } from '@/components/ui/input.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpen, Download, ImagePlus, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import type { MarkdownSourceHandle } from '@/components/documents/MarkdownSource.js';
import { EntryMarkdownSource } from '@/components/documents/EntryMarkdownSource.js';
import { isInternalEntryMarkdownEnabled } from '@/components/documents/markdown-live-loader.js';
import { MarkdownView } from '@/components/shared/MarkdownView.js';
import { MaterialReference } from '@/components/library/MaterialReference.js';
import { TaskReadingTable } from './TaskReadingTable.js';
import { ImageZoomDialog } from './ImageZoomDialog.js';
import { Button } from '@/components/ui/button.js';
import { enqueueTaskUpload, markUpload, runTaskUpload } from '@/lib/task-editor-runtime.js';
import { imageEmbedProps } from '@/lib/image-embed.js';
import { ImageEmbed } from '@/components/shared/ImageEmbed.js';
import { isTaskImageSrc } from '@/lib/task-description.js';
import { isRasterImage } from '@/lib/task-image.js';
import { cn } from '@/lib/utils.js';
import { materialCitation, materialIdFromHref } from '@/lib/material-citation.js';
import { canInsertMarkdownReference, downloadMarkdown, markdownBuffer } from '@/lib/markdown-source.js';

type Bookmark = NonNullable<ReturnType<MarkdownSourceHandle['bookmark']>>;
const editors = new Map<string, MarkdownSourceHandle>();

export const readTaskBookmark = (taskId: string) => editors.get(taskId)?.bookmark() ?? null;

function remapBookmark(before: Bookmark, after: Bookmark) {
  if (before.text === after.text) return { from: before.from, to: before.to };
  let start = 0;
  const common = Math.min(before.text.length, after.text.length);
  while (start < common && before.text[start] === after.text[start]) start += 1;
  let tail = 0;
  while (tail < common - start && before.text[before.text.length - 1 - tail] === after.text[after.text.length - 1 - tail]) tail += 1;
  if (before.to < start) return { from: before.from, to: before.to };
  if (before.from > before.text.length - tail) {
    const shift = after.text.length - before.text.length;
    return { from: before.from + shift, to: before.to + shift };
  }
  return null;
}

export function planTaskMaterialReferences(taskId: string, references: { materialId: string; label: string }[], bookmark: Bookmark, source: string) {
  const editor = editors.get(taskId);
  const current = editor?.bookmark();
  const buffer = markdownBuffer(source);
  if (!editor || !current || !references.length || buffer.readOnly || buffer.text !== current.text) return null;
  const range = remapBookmark(bookmark, current);
  if (!range || !canInsertMarkdownReference(current.text, range.from, range.to)) return null;
  const links = references.map(({ materialId, label }) => materialCitation(materialId, label)).join(' ');
  const description = buffer.restore(current.text.slice(0, range.from) + links + current.text.slice(range.to));
  return {
    description, original: buffer.restore(current.text),
    apply: () => editors.get(taskId) === editor && editor.bookmark()?.text === current.text
      && editor.replace(range, links, false) === description,
  };
}

export function readDescriptionCaret(node: HTMLElement | null) {
  const liveTaskId = node?.dataset.taskLiveDescription;
  if (liveTaskId) {
    const selection = editors.get(liveTaskId)?.bookmark();
    return selection ? { start: selection.from, end: selection.to } : null;
  }
  return node instanceof HTMLTextAreaElement && node.matches('[data-task-source]')
    ? { start: node.selectionStart, end: node.selectionEnd } : null;
}

export function placeDescriptionCaret(node: HTMLElement | null, start: number, end: number) {
  const liveTaskId = node?.dataset.taskLiveDescription;
  if (liveTaskId) return editors.get(liveTaskId)?.select({ from: start, to: end }) ?? false;
  if (!(node instanceof HTMLTextAreaElement) || node.readOnly || !node.matches('[data-task-source]')) return false;
  node.focus();
  node.setSelectionRange(start, end);
  return document.activeElement === node;
}

export function TaskDescription({ taskId, value, readonly, fill, openDescription, onEdit, onComposeStart, onComposeEnd }: {
  taskId: string; value: string; readonly: boolean; fill: boolean;
  openDescription: MutableRefObject<() => void>;
  onEdit: (description: string) => void; onComposeStart: () => void; onComposeEnd: () => void;
  onOpenLinkedTask?: (taskId: string) => void;
}) {
  const { t } = useTranslation('tasks');
  const [reading, setReading] = useState(false);
  const [sourceVisible, setSourceVisible] = useState(false);
  const [previewBlocked, setPreviewBlocked] = useState(false);
  const [entryLive, setEntryLive] = useState(true);
  const restoreFocus = useRef(false);
  const [composing, setComposing] = useState(false);
  const [zoomed, setZoomed] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const readonlySource = readonly || markdownBuffer(value).readOnly;

  useEffect(() => {
    openDescription.current = () => {
      setReading(false);
      requestAnimationFrame(() => editors.get(taskId)?.focus());
    };
    return () => { openDescription.current = () => {}; };
  }, [taskId, openDescription]);

  const addImages = async (files: File[]) => {
    const editor = editors.get(taskId);
    const initial = editor?.bookmark();
    if (!editor || !initial || readonlySource || uploading) return;
    const accepted = files.filter(isRasterImage);
    if (!accepted.length) { toast.error(t('taskDescription.imagesOnly')); return; }
    let bookmark = initial;
    setUploading(true);
    try {
      for (const file of accepted) {
        const uploadId = enqueueTaskUpload(taskId, file);
        try {
          const src = await runTaskUpload(taskId, uploadId, file);
          if (editors.get(taskId) !== editor || !isTaskImageSrc(taskId, src)) { toast.error(t('taskDescription.insertFailed')); break; }
          const current = editor.bookmark();
          const range = current && remapBookmark(bookmark, current);
          if (!range || editor.replace(range, `\n\n![](${src})\n\n`) == null) {
            toast.error(t('taskDescription.insertFailed'));
            break;
          }
          bookmark = editor.bookmark() ?? bookmark;
        } catch (error) {
          markUpload(uploadId, { state: 'failed', error: String(error) });
          toast.error(t('taskDescription.insertFailed'));
        }
      }
    } finally { setUploading(false); }
  };

  const attachEditor = useCallback((handle: MarkdownSourceHandle | null) => {
    if (handle) editors.set(taskId, handle);
    else editors.delete(taskId);
  }, [taskId]);
  const live = isInternalEntryMarkdownEnabled && entryLive;
  const mode = reading ? 'read' : (sourceVisible || previewBlocked) ? 'source' : 'live';
  const chooseMode = (next: 'live' | 'source' | 'read') => {
    if (composing || (next === 'live' && previewBlocked)) return;
    if (next === 'read') {
      setReading(true);
      return;
    }
    const applied = editors.get(taskId)?.setSourceMode?.(next === 'source');
    if (applied === false) return;
    setSourceVisible(next === 'source');
    if (reading) restoreFocus.current = true;
    setReading(false);
  };
  useLayoutEffect(() => {
    if (!restoreFocus.current || reading) return;
    restoreFocus.current = false;
    editors.get(taskId)?.focus();
  }, [reading, sourceVisible, taskId]);
  const reportLiveFallback = useCallback(() => setEntryLive(false), []);
  return <div data-task-editor className={cn(fill && 'task-description-fill')} onDragOver={(event) => {
    if (!readonlySource && !reading && [...event.dataTransfer.items].some((item) => item.kind === 'file')) event.preventDefault();
  }} onDrop={(event) => {
    if (readonlySource || reading || !event.dataTransfer.files.length) return;
    event.preventDefault();
    event.stopPropagation();
    void addImages([...event.dataTransfer.files]);
  }}>
    <div data-description-tools data-task-editor className="mt-1 flex flex-wrap items-center gap-1">
      {live ? <div role="group" aria-label={t('editor:descriptionModes')} className="inline-flex flex-wrap gap-1">
        {(['live', 'source', 'read'] as const).map((item) => <Button key={item} type="button" variant={mode === item ? 'secondary' : 'ghost'} size="sm" aria-pressed={mode === item} disabled={composing || (item === 'live' && previewBlocked)} onClick={() => chooseMode(item)}>{t(`editor:descriptionMode.${item}`)}</Button>)}
      </div> : <Button variant="ghost" size="sm" disabled={composing} onClick={() => setReading(!reading)}>{reading ? <Pencil /> : <BookOpen />}{t(reading ? 'editor:source' : 'editor:reading')}</Button>}
      <Button variant="ghost" size="sm" title={t('editor:exportSource')} onClick={() => downloadMarkdown(value, 'task.md')}><Download /><span className="por-export-label">{t('editor:exportSource')}</span></Button>
      {!readonlySource && !reading && <>
        <Button type="button" variant="ghost" size="sm" disabled={uploading || composing} onMouseDown={(event) => event.preventDefault()} onClick={() => fileRef.current?.click()}><ImagePlus />{t('taskDescription.image')}</Button>
        <Input variant="inline" ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="sr-only" aria-label={t('taskDescription.chooseImage')} onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ''; void addImages(files); }} />
      </>}
    </div>
    {markdownBuffer(value).readOnly && <p role="status">{t('editor:mixedLineEndings')}</p>}
    <div hidden={reading} className={fill && !reading ? 'task-description-source-fill' : undefined}>
      <EntryMarkdownSource viewKey={`task:${taskId}`} ref={attachEditor} fieldRef={markTaskSource} className="task-description-source" label={t('descriptionEditor.detailsLabel')} placeholder={readonlySource ? undefined : t('descriptionEditor.addDetails')} readOnly={readonlySource || reading}
        sourceToggle={!live} onSourceModeChange={setSourceVisible} onPreviewSuppressed={setPreviewBlocked} onLiveFallback={reportLiveFallback}
        contentAttributes={{ 'data-task-source': '', 'data-task-editor-prose': '', 'data-task-live-description': taskId }}
        imageSource={path => isTaskImageSrc(taskId, path) ? path : undefined}
        value={value} onChange={onEdit} onPasteFiles={(files) => void addImages(files)}
        onCompositionChange={(active) => { setComposing(active); if (active) onComposeStart(); else onComposeEnd(); }} />
    </div>
    {reading && <MarkdownView content={value} editorReading allowMaterialLinks components={{
      a: ({ href, children }) => {
        const id = materialIdFromHref(href ?? '');
        return id ? <MaterialReference materialId={id} fallback={String(children)} /> : <WorkspaceLink href={href} target="_blank" rel="noreferrer">{children}</WorkspaceLink>;
      },
      img: ({ src, alt, node }) => {
        const embed = imageEmbedProps(node?.properties as Record<string, unknown> | undefined);
        const allowed = isTaskImageSrc(taskId, src ?? '');
        return <ImageEmbed src={src ?? ''} alt={alt} width={embed.width} block={embed.block} onZoom={allowed && src ? () => setZoomed(src) : undefined} />;
      },
      table: ({ children }) => <TaskReadingTable>{children}</TaskReadingTable>,
    }} />}
    <ImageZoomDialog src={zoomed} onClose={() => setZoomed(null)} />
  </div>;
}

function markTaskSource(field: HTMLTextAreaElement | null) {
  if (field) { field.dataset.taskSource = ''; field.dataset.taskEditorProse = ''; }
}
