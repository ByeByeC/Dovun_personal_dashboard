import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { MarkdownSource } from './MarkdownSource.js';
import type { MarkdownLiveSession } from './MarkdownLiveEditor.js';
import { isInternalEntryMarkdownEnabled, loadedMarkdownLiveEditor, preloadMarkdownLiveEditor } from './markdown-live-loader.js';

type Props = ComponentProps<typeof MarkdownSource> & {
  viewKey: string;
  contentAttributes?: Record<string, string>;
  imageSource?: (path: string) => string | undefined;
  initialParseLimit?: number;
  /** False when the host draws the live/source/reading control itself. */
  sourceToggle?: boolean;
  onSourceModeChange?: (source: boolean) => void;
  onPreviewSuppressed?: (suppressed: boolean) => void;
  onLiveFallback?: () => void;
};

function plainSourceProps(props: Props) {
  const { sourceToggle: _sourceToggle, onSourceModeChange: _onSourceModeChange, onPreviewSuppressed: _onPreviewSuppressed, onLiveFallback: _onLiveFallback, viewKey: _viewKey, contentAttributes: _contentAttributes, imageSource: _imageSource, initialParseLimit: _initialParseLimit, ...sourceProps } = props;
  return sourceProps;
}

/** Keeps a task or note's existing draft and save owner behind the live editor. */
export function EntryMarkdownSource(props: Props) {
  return isInternalEntryMarkdownEnabled ? <LiveEntry {...props} /> : <MarkdownSource {...plainSourceProps(props)} />;
}

function LiveEntry(props: Props) {
  const { t } = useTranslation('library');
  const [module, setModule] = useState(loadedMarkdownLiveEditor);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    if (module) return;
    let current = true;
    const loading = preloadMarkdownLiveEditor();
    void loading?.then(
      loaded => { if (current) setModule(loaded); },
      () => { if (current) setLoadFailed(true); },
    );
    return () => { current = false; };
  }, [module]);
  useEffect(() => {
    if (loadFailed) props.onLiveFallback?.();
  }, [loadFailed, props.onLiveFallback]);
  if (loadFailed) return <MarkdownSource {...plainSourceProps(props)} />;
  if (!module) return <p role="status">{t('document.loading')}</p>;
  return <MountedLiveEntry {...props} module={module} />;
}

function MountedLiveEntry({
  module, value, readOnly = false, label, placeholder, onChange, onCompositionChange, onPasteFiles,
  contentAttributes, imageSource, initialParseLimit, viewKey, ref, sourceToggle = true, onSourceModeChange, onPreviewSuppressed,
}: Props & { module: typeof import('./MarkdownLiveEditor.js') }) {
  const onEdit = useRef(onChange);
  onEdit.current = onChange;
  const data = useRef({ content: value, readOnly, staleBranches: [], conflict: null, status: 'saved' as const });
  const composing = useRef(false);
  const listeners = useRef(new Set<() => void>());
  const adapter = useRef<MarkdownLiveSession>({
    getSnapshot: () => data.current,
    subscribe(listener) {
      listeners.current.add(listener);
      return () => { listeners.current.delete(listener); };
    },
    edit(content) {
      data.current = { ...data.current, content };
      onEdit.current(content);
    },
    isComposing: () => composing.current,
    // Task and note receive completed transactions synchronously and retain
    // their own persistence, pending requests and native exit hooks.
    hasUnpersistedChanges: () => false,
    registerEditor: () => () => {},
    setEditorPending: () => {},
  });
  useLayoutEffect(() => {
    if (value === data.current.content && readOnly === data.current.readOnly) return;
    data.current = { ...data.current, content: value, readOnly };
    listeners.current.forEach(listener => listener());
  }, [value, readOnly]);

  const Editor = module.default;
  return <div data-entry-markdown-live className={sourceToggle ? 'min-w-0 flex-1' : 'min-w-0'}>
    <Editor session={adapter.current} viewKey={viewKey} label={label} placeholder={placeholder} readOnly={false}
      editorRef={ref} contentAttributes={contentAttributes} imageSource={imageSource} initialParseLimit={initialParseLimit}
      sourceToggle={sourceToggle} onSourceModeChange={onSourceModeChange} onPreviewSuppressed={onPreviewSuppressed}
      onCompositionChange={active => { composing.current = active; onCompositionChange?.(active); }}
      onPasteFiles={onPasteFiles} />
  </div>;
}
