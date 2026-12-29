import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import type { Text } from '@codemirror/state';
import { drawSelection, EditorView, keymap, placeholder as editorPlaceholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { ensureSyntaxTree, HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { tags } from '@lezer/highlight';
import { Button } from '@/components/ui/button.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { loadResource } from '@/lib/documents/api.js';
import type { DocumentSession } from '@/lib/documents/session.js';
import type { DocumentSnapshot } from '@/lib/documents/types.js';
import type { MarkdownSourceHandle } from './MarkdownSource.js';
import { markEditorComposition } from '@/lib/editor-flush.js';
import { markdownBuffer, markdownHardBreak } from '@/lib/markdown-source.js';
import { codeLanguages, fenceLanguages, normalizeCodeLanguage } from './markdown-live-languages.js';
import {
  fenceFor,
  freezePreview,
  imageZoomEvent,
  previewExtensions,
  previewLimit,
  resolveMarkdownImage,
  setBindings,
  setSourceMode,
  sourceMode,
  switchLanguage,
} from './markdown-live-decorations.js';
import { readResourceBytes } from './readers/bytes.js';
import { ImageZoomDialog } from '../tasks/ImageZoomDialog.js';
import './markdown-live.css';

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword], class: 'document-code-keyword' },
  { tag: [tags.string, tags.special(tags.string)], class: 'document-code-string' },
  { tag: [tags.number, tags.bool, tags.null], class: 'document-code-number' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], class: 'document-code-comment' },
]);

export type MarkdownLiveSession = Pick<DocumentSession,
  'subscribe' | 'isComposing' | 'hasUnpersistedChanges' | 'registerEditor' | 'setEditorPending'> & {
  getSnapshot(): Pick<DocumentSnapshot, 'content' | 'relativeReferences' | 'readOnly' | 'status' | 'conflict' | 'staleBranches'>;
  edit(content: string, options?: { history: 'markdown-editor' }): void;
};

export default function MarkdownLiveEditor({
  session,
  viewKey,
  label,
  placeholder,
  readOnly,
  onCompositionChange,
  editorRef,
  contentAttributes,
  onPasteFiles,
  imageSource,
  initialParseLimit,
  sourceToggle = true,
  onSourceModeChange,
  onPreviewSuppressed,
}: {
  session: MarkdownLiveSession;
  viewKey: string;
  label: string;
  placeholder?: string;
  readOnly: boolean;
  onCompositionChange: (value: boolean) => void;
  editorRef?: Ref<MarkdownSourceHandle>;
  contentAttributes?: Record<string, string>;
  onPasteFiles?: (files: File[]) => void;
  imageSource?: (path: string) => string | undefined;
  initialParseLimit?: number;
  /** Notes and library keep the in-editor source button. Tasks own the mode control. */
  sourceToggle?: boolean;
  onSourceModeChange?: (source: boolean) => void;
  /** True while the document is too large for same-surface preview. */
  onPreviewSuppressed?: (suppressed: boolean) => void;
}) {
  const { t } = useTranslation('library');
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<EditorView | null>(null);
  const skipPublish = useRef(false);
  const attributesRef = useRef(contentAttributes);
  attributesRef.current = contentAttributes;
  const filesRef = useRef(onPasteFiles);
  filesRef.current = onPasteFiles;
  const imageRef = useRef(imageSource);
  imageRef.current = imageSource;
  const picker = useRef<HTMLSelectElement>(null);
  const compositionCallback = useRef(onCompositionChange);
  compositionCallback.current = onCompositionChange;
  const sourceModeCallback = useRef(onSourceModeChange);
  sourceModeCallback.current = onSourceModeChange;
  const previewBlockedCallback = useRef(onPreviewSuppressed);
  previewBlockedCallback.current = onPreviewSuppressed;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const applyReadOnly = useRef<((value: boolean) => void) | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  const [language, setLanguage] = useState('');
  const [syntaxVisible, setSyntaxVisible] = useState(false);
  const [large, setLarge] = useState(false);
  const [mixed, setMixed] = useState(false);

  useImperativeHandle(editorRef, () => ({
    focus: () => instance.current?.focus(),
    blur: () => instance.current?.contentDOM.blur(),
    select({ from, to }) {
      const view = instance.current;
      if (!view || view.state.readOnly || view.composing || session.isComposing()) return false;
      const length = view.state.doc.length;
      view.dispatch({ selection: { anchor: Math.min(from, length), head: Math.min(to, length) }, scrollIntoView: true });
      view.focus();
      return view.hasFocus;
    },
    bookmark() {
      const view = instance.current;
      if (!view || view.composing || session.isComposing()) return null;
      const { from, to } = view.state.selection.main;
      return { from, to, text: view.state.doc.toString() };
    },
    setSourceMode(next: boolean) {
      const view = instance.current;
      if (!view || view.composing || session.isComposing()) return false;
      if (view.state.field(sourceMode) !== next) {
        view.dispatch({ effects: setSourceMode.of(next), annotations: Transaction.addToHistory.of(false) });
      }
      setSyntaxVisible(next);
      sourceModeCallback.current?.(next);
      view.focus();
      return true;
    },
    replace({ from, to }, input, notify = true) {
      const view = instance.current;
      if (!view || view.state.readOnly || view.composing || session.isComposing()
          || from < 0 || to < from || to > view.state.doc.length) return null;
      const buffer = markdownBuffer(String(session.getSnapshot().content));
      if (buffer.readOnly) return null;
      const insert = view.state.toText(input);
      skipPublish.current = !notify;
      try {
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
          annotations: isolateHistory.of('full'),
          userEvent: 'input.reference',
        });
        return buffer.restore(view.state.doc.toString());
      } finally {
        skipPublish.current = false;
      }
    },
  }), [session]);

  useLayoutEffect(() => {
    const snapshot = session.getSnapshot;
    const parser = new Compartment();
    const permissions = new Compartment();
    const makeParser = () =>
      markdown({ base: markdownLanguage, codeLanguages: fenceLanguages, completeHTMLTags: false });
    let lastViewBody = String(snapshot().content);
    let lastViewDoc: Text | undefined;
    let format = markdownBuffer(lastViewBody);
    let composing = false;
    let pendingPaste = '';
    let transferring = false;
    let disposed = false;
    let completion: ReturnType<typeof setTimeout> | undefined;
    let media: AbortController | undefined;
    let objectUrls: string[] = [];
    let bindingsKey = '';
    let locked = false;
    let shownLanguage = '';
    const viewAccess = () => [EditorState.readOnly.of(locked), EditorView.editable.of(!locked)];

    function transfer(view: EditorView) {
      if (lastViewDoc !== view.state.doc) {
        lastViewDoc = view.state.doc;
        lastViewBody = format.restore(lastViewDoc.toString());
      }
      const raw = lastViewBody;
      // The task coordinator persists the text and its reference command as
      // one operation after the view accepts the checked selection.
      if (skipPublish.current) return true;
      if (snapshot().content === raw) return true;
      transferring = true;
      try {
        session.edit(raw, { history: 'markdown-editor' });
        return snapshot().content === raw;
      } finally {
        transferring = false;
      }
    }
    function endComposition() {
      if (disposed) return;
      const view = instance.current;
      if (!view) return;
      if (view.composing) {
        completion = setTimeout(endComposition, 20);
        return;
      }
      const pasted = pendingPaste;
      pendingPaste = '';
      // Apply to the settled selection. The input method still owns the marked
      // range, so the browser's default paste must never replace it.
      if (pasted && !view.state.readOnly) {
        view.dispatch({
          ...view.state.replaceSelection(pasted),
          annotations: isolateHistory.of('full'),
          userEvent: 'input.paste',
        });
      }
      const captured = transfer(view);
      composing = false;
      if (captured) session.setEditorPending(viewKey, false);
      markEditorComposition(view, false);
      view.dispatch({ effects: freezePreview.of(false) });
      compositionCallback.current(false);
    }
    function createState(raw: string) {
      lastViewBody = raw;
      format = markdownBuffer(raw);
      const oversized = format.text.length > previewLimit;
      setLarge(oversized);
      previewBlockedCallback.current?.(oversized);
      setMixed(format.readOnly);
      setSyntaxVisible(false);
      sourceModeCallback.current?.(false);
      shownLanguage = '';
      setLanguage(shownLanguage);
      locked = readOnlyRef.current || snapshot().readOnly || Boolean(snapshot().staleBranches.length) || format.readOnly;
      const state = EditorState.create({
        doc: format.text,
        extensions: [
          permissions.of(viewAccess()),
          parser.of(oversized ? [] : makeParser()),
          resolveMarkdownImage.of(path => imageRef.current?.(path)),
          ...previewExtensions,
          syntaxHighlighting(highlight),
          history(),
          drawSelection(),
          placeholder ? editorPlaceholder(placeholder) : [],
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ ...attributesRef.current, 'aria-label': label, spellcheck: 'false' }),
          Prec.high(
            keymap.of([
              {
                key: 'Shift-Enter',
                run: (view) => {
                  if (view.composing || view.state.readOnly) return false;
                  const { from, to } = view.state.selection.main;
                  const breakText = markdownHardBreak(view.state.doc.toString(), from, to);
                  view.dispatch({
                    changes: { from, to, insert: breakText },
                    selection: { anchor: from + breakText.length },
                    userEvent: 'input',
                  });
                  return true;
                },
              },
            ]),
          ),
          keymap.of([...historyKeymap, ...defaultKeymap]),
          EditorView.domEventHandlers({
            compositionstart(_event, view) {
              clearTimeout(completion);
              pendingPaste = '';
              composing = true;
              markEditorComposition(view, true);
              session.setEditorPending(viewKey, true);
              compositionCallback.current(true);
              queueMicrotask(() => {
                if (!disposed && composing) view.dispatch({ effects: freezePreview.of(true) });
              });
              return false;
            },
            compositionend() {
              completion = setTimeout(endComposition, 0);
              return false;
            },
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const oversized = update.state.doc.length > previewLimit;
              if (oversized !== update.startState.doc.length > previewLimit) {
                setLarge(oversized);
                previewBlockedCallback.current?.(oversized);
                queueMicrotask(() => {
                  if (!disposed && oversized === update.view.state.doc.length > previewLimit) {
                    update.view.dispatch({ effects: parser.reconfigure(oversized ? [] : makeParser()) });
                    void refreshMedia();
                  }
                });
              }
              if (!composing && !update.view.composing && !transfer(update.view))
                session.setEditorPending(viewKey, true);
            }
            if (
              update.docChanged ||
              update.selectionSet ||
              update.transactions.some((transaction) => transaction.effects.length)
            ) {
              const activeFence = fenceFor(update.state);
              const nextLanguage = activeFence ? normalizeCodeLanguage(activeFence.token) || 'plain' : '';
              if (nextLanguage !== shownLanguage) {
                shownLanguage = nextLanguage;
                setLanguage(nextLanguage);
              }
            }
          }),
        ],
      });
      lastViewDoc = state.doc;
      if (initialParseLimit !== undefined && raw.length <= initialParseLimit && !format.readOnly) {
        // Complete a short note's tree before its first edit can combine
        // parsing new blocks, rebuilding decorations, and updating the DOM.
        const tree = ensureSyntaxTree(state, state.doc.length, 16);
        if (tree && tree !== syntaxTree(state)) return state.update({}).state;
      }
      return state;
    }
    const view = new EditorView({ state: createState(String(snapshot().content)), parent: host.current! });
    instance.current = view;
    applyReadOnly.current = (propReadOnly: boolean) => {
      if (disposed) return;
      const latest = snapshot();
      const nextLocked = propReadOnly || latest.readOnly || Boolean(latest.staleBranches.length) || format.readOnly;
      if (locked === nextLocked) return;
      locked = nextLocked;
      view.dispatch({ effects: permissions.reconfigure(viewAccess()) });
    };
    const deferPaste = (event: ClipboardEvent) => {
      if (!composing && !view.composing) {
        const files = [...(event.clipboardData?.files ?? [])];
        if (files.length && filesRef.current && !view.state.readOnly) {
          event.preventDefault();
          event.stopPropagation();
          filesRef.current(files);
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const text = event.clipboardData?.getData('text/plain');
      if (text && !view.state.readOnly) pendingPaste = text;
    };
    const abandonPaste = (event: FocusEvent) => {
      // WKWebView can temporarily lose focus to its own clipboard prompt.
      // Cancel only when focus actually moves to another workspace control.
      if (event.relatedTarget instanceof Node && !view.dom.contains(event.relatedTarget)) pendingPaste = '';
    };
    view.dom.addEventListener('paste', deferPaste, true);
    view.contentDOM.addEventListener('focusout', abandonPaste);

    async function refreshMedia() {
      const entries = snapshot().relativeReferences ?? [];
      const oversized = view.state.doc.length > previewLimit;
      const key = JSON.stringify([oversized, entries]);
      if (key === bindingsKey) return;
      bindingsKey = key;
      if (!media && (oversized || !entries.length)) return;
      media?.abort();
      const controller = new AbortController();
      media = controller;
      const current: Record<string, string> = Object.create(null);
      view.dispatch({ effects: setBindings.of(current) });
      objectUrls.forEach(URL.revokeObjectURL);
      objectUrls = [];
      if (oversized) return;
      for (let offset = 0; offset < entries.length && !controller.signal.aborted; offset += 4) {
        await Promise.all(
          entries.slice(offset, offset + 4).map(async (ref) => {
            try {
              if ('accessible' in ref && ref.accessible === false) return;
              const document = await loadResource(ref.resourceId, ref.revision);
              const mime = document.attachment?.mimeType ?? '';
              if (controller.signal.aborted) return;
              if (!/^image\/(png|jpeg|gif|webp|avif|bmp)(;|$)/i.test(mime)) {
                current[ref.path] = '';
                view.dispatch({ effects: setBindings.of({ ...current }) });
                return;
              }
              const bytes = await readResourceBytes(
                `/api/v1/library/resources/${encodeURIComponent(ref.resourceId)}/versions/${ref.revision}/original`,
                controller.signal,
              );
              if (controller.signal.aborted) return;
              const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
              objectUrls.push(url);
              current[ref.path] = url;
              view.dispatch({ effects: setBindings.of({ ...current }) });
            } catch {
              /* The resource stays unavailable if authorization or retrieval fails. */
            }
          }),
        );
      }
    }
    const unsubscribe = session.subscribe(() => {
      if (disposed || transferring || composing || view.composing) return;
      const latest = snapshot();
      if (
        typeof latest.content === 'string' &&
        latest.content !== lastViewBody
      ) {
        if (
          !view.state.readOnly &&
          session.hasUnpersistedChanges() &&
          !latest.conflict &&
          latest.status === 'storage-error'
        )
          return;
        view.setState(createState(latest.content));
        bindingsKey = '';
      }
      const nextLocked =
        readOnlyRef.current || latest.readOnly || Boolean(latest.staleBranches.length) || format.readOnly;
      if (locked !== nextLocked) {
        locked = nextLocked;
        view.dispatch({ effects: permissions.reconfigure(viewAccess()) });
      }
      void refreshMedia();
    });
    const unregister = session.registerEditor(viewKey, () => !composing && !view.composing && transfer(view));
    const focusLanguage = () => queueMicrotask(() => picker.current?.focus());
    view.dom.addEventListener('dovun-markdown-language', focusLanguage);
    void refreshMedia();
    return () => {
      disposed = true;
      applyReadOnly.current = null;
      clearTimeout(completion);
      media?.abort();
      objectUrls.forEach(URL.revokeObjectURL);
      unsubscribe();
      unregister();
      view.dom.removeEventListener('paste', deferPaste, true);
      view.contentDOM.removeEventListener('focusout', abandonPaste);
      markEditorComposition(view, false);
      if (composing) compositionCallback.current(false);
      view.destroy();
      instance.current = null;
    };
  }, [session, viewKey, label, placeholder, initialParseLimit]);

  useEffect(() => {
    const node = host.current;
    if (!node) return;
    const onZoom = (event: Event) => {
      const src = (event as CustomEvent<string>).detail;
      if (typeof src === 'string' && src) setZoom(src);
    };
    node.addEventListener(imageZoomEvent, onZoom);
    return () => node.removeEventListener(imageZoomEvent, onZoom);
  }, []);

  // Reading hides the same editor. A read-only change must not rebuild it,
  // or the source mode chosen while it was hidden is cleared and focus is lost.
  useLayoutEffect(() => {
    applyReadOnly.current?.(readOnly);
  }, [readOnly]);

  const toggleSource = () => {
    const view = instance.current;
    if (!view || view.composing || session.isComposing()) return;
    const next = !view.state.field(sourceMode);
    view.dispatch({ effects: setSourceMode.of(next), annotations: Transaction.addToHistory.of(false) });
    setSyntaxVisible(next);
    sourceModeCallback.current?.(next);
    view.focus();
  };
  const showSourceButton = sourceToggle && !large;
  return (
    <div className="document-live-editor" data-testid="document-live-editor">
      {(showSourceButton || language) && <div className="document-text-actions">
        {showSourceButton && (
          <Button size="sm" variant="ghost" onClick={toggleSource}>
            {t(syntaxVisible ? 'document.livePreview' : 'document.source')}
          </Button>
        )}
        {language && (
          <NativeSelect
            ref={picker}
            aria-label={t('document.liveLanguage')}
            value={codeLanguages.some(([key]) => key === language) ? language : 'unknown'}
            onChange={(event) => {
              const view = instance.current;
              if (view) {
                switchLanguage(view, event.target.value);
                view.focus();
              }
            }}
          >
            <option disabled value="unknown">
              {t('document.liveUnknownLanguage')}
            </option>
            {codeLanguages.map(([key, name]) => (
              <option key={key} value={key}>
                {key === 'plain' ? t('document.plainText') : name}
              </option>
            ))}
          </NativeSelect>
        )}
      </div>}
      {large && (
        <p role="status" className="document-notice">
          {t('document.liveLargeSource')}
        </p>
      )}
      {mixed && <p role="status">{t('editor:mixedLineEndings')}</p>}
      <div ref={host} />
      <ImageZoomDialog src={zoom} onClose={() => setZoom(null)} />
    </div>
  );
}
