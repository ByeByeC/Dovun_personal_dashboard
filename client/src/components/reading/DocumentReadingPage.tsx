import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LearningFigureViewer } from '@/components/learning/LearningFigureViewer.js';
import { Button } from '@/components/ui/button.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { PageNavButton } from '@/components/layout/page-nav.js';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.js';
import { Skeleton } from '@/components/ui/skeleton.js';
import { Surface } from '@/components/ui/surface.js';
import { isFigureShortcut } from '@/components/chat/study-shortcuts.js';
import { askAssistant, contextLabel, usePageContext } from '@/lib/assistant-context.js';
import { api, ApiError } from '@/lib/api.js';
import { loadResource } from '@/lib/documents/api.js';
import type { ResourceDocument } from '@/lib/documents/types.js';
import type { RichBlock } from '../../../../server/src/domain/document-content.js';
import { learningHash } from '@/lib/learning-navigation.js';
import { appendMark, discussionText, loadReadingMarks, orderedMarks, paintableMarks, saveReadingMarks, type ReadingMark } from '@/lib/reading-marks.js';
import { captureReadingPosition, paintReadingMarks, placeReadingParagraph, readSelection, restoreReadingPosition, type ReadingPosition } from '@/lib/reading-dom.js';
import { readableFormat, resolveReadingTarget, resourcePins, sourcesForLive, type FigureSource } from '@/lib/reading-sources.js';
import { flattenTree, type LearningMapAggregate, type LearningMapSummary, type LearningNode } from '@/components/learning/learning-model.js';
import { ArticleBody } from './reading-article.js';
import './reading.css';

export type ReadingBridge = {
  continueReading: () => void;
  returnToMark: () => void;
  backToMarks: () => void;
};

type Props = {
  scope: string | undefined;
  mapId: string;
  resourceId: string;
  onQuery: (patch: Record<string, string | null>, mode?: 'push' | 'replace') => void;
  onAskAssistant: () => boolean;
  onDiscussingChange: (active: boolean) => void;
  onCloseChat: () => void;
  bridgeRef: { current: ReadingBridge | null };
};

/** Extra bottom room only on this page's inline figure. Chat peek and the old learning page stay on the shared insets. */
const READING_FIGURE_CLEARANCE = { bottom: 72 };
const LANDING_MS = 1200;

export function DocumentReadingPage(props: Props) {
  if (!props.scope) return <div className="reading-page p-5" data-testid="reading-page"><header className="reading-toolbar"><div className="reading-toolbar-title"><PageNavButton /></div></header><Skeleton className="h-12 w-full" /></div>;
  return <ReadingPageContent key={props.scope} {...props} scope={props.scope} />;
}

function blocksOf(document: ResourceDocument | undefined): RichBlock[] | undefined {
  if (!document || document.format !== 'richdoc-v1' || typeof document.content === 'string') return undefined;
  return document.content.blocks;
}

function availabilityOf(error: unknown): 'forbidden' | 'unavailable' | undefined {
  if (!error) return undefined;
  if (error instanceof ApiError && error.status === 403) return 'forbidden';
  return 'unavailable';
}

function ReadingPageContent({ scope, mapId, resourceId, onQuery, onAskAssistant, onDiscussingChange, onCloseChat, bridgeRef }: Props & { scope: string }) {
  const { t } = useTranslation('learning');
  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const figureButtonRef = useRef<HTMLButtonElement>(null);
  const mapHeadingRef = useRef<HTMLHeadingElement>(null);
  const openingMap = useRef(false);
  const peekPosition = useRef<ReadingPosition | null>(null);
  const mapPosition = useRef<ReadingPosition | null>(null);
  const discussionPosition = useRef<ReadingPosition | null>(null);
  const pendingLand = useRef<{ resourceId: string; blockId: string | null } | null>(null);
  const landingTimer = useRef<number | undefined>(undefined);
  const loadTicket = useRef(0);
  const actions = useRef({ backToMarks: () => {} });
  const [peekOpen, setPeekOpen] = useState(false);
  const [mapPage, setMapPage] = useState(false);
  const [picked, setPicked] = useState('');
  const [marksOpen, setMarksOpen] = useState(false);
  const [marks, setMarks] = useState<ReadingMark[]>([]);
  const [marksReady, setMarksReady] = useState(false);
  const [selection, setSelection] = useState<ReturnType<typeof readSelection>>(null);
  const [menu, setMenu] = useState<{ top: number; left: number } | null>(null);
  const [discussing, setDiscussing] = useState(false);
  const [activeMarkId, setActiveMarkId] = useState('');
  const [headings, setHeadings] = useState<Array<{ id: string; level: number; text: string }>>([]);
  const [landingNote, setLandingNote] = useState('');
  const [probe, setProbe] = useState({ key: '', mapId: '', done: false });

  const mapsQuery = useQuery({ queryKey: ['learning-maps', scope], queryFn: () => api<{ maps: LearningMapSummary[] }>('/api/v1/learning/maps') });
  const maps = mapsQuery.data?.maps ?? [];
  const mapIds = maps.map(map => map.id).join('\0');
  const explicitMissing = Boolean(mapId) && mapsQuery.isSuccess && !maps.some(map => map.id === mapId);
  const activeMapId = explicitMissing ? '' : mapId || (probe.done && probe.key === mapIds ? probe.mapId : '');
  const mapQuery = useQuery({
    queryKey: ['learning-map', activeMapId, scope],
    enabled: Boolean(activeMapId),
    queryFn: () => api<LearningMapAggregate>(`/api/v1/learning/maps/${encodeURIComponent(activeMapId)}`),
  });
  const nodes = useMemo(() => flattenTree(mapQuery.data?.tree ?? []), [mapQuery.data]);
  const liveIds = useMemo(() => new Set(nodes.filter(node => node.kind === 'item').map(node => node.id)), [nodes]);
  const sources = useMemo(() => sourcesForLive(mapQuery.data?.figure?.svg ?? '', liveIds), [mapQuery.data?.figure?.svg, liveIds]);
  const pins = useMemo(() => resourcePins(sources), [sources]);
  const resourceQueries = useQueries({
    queries: pins.map(pin => ({
      queryKey: ['reading-resource', scope, pin.resourceId, pin.revision ?? 'latest'] as const,
      enabled: Boolean(pin.resourceId),
      retry: false,
      queryFn: () => loadResource(pin.resourceId, pin.revision ?? undefined),
    })),
  });
  const requestedIndex = pins.findIndex(pin => pin.resourceId === resourceId);
  const settled = pins.length > 0 && resourceQueries.length === pins.length && resourceQueries.every(query => query.isSuccess || query.isError);
  const readableIndex = pins.findIndex((pin, index) => {
    const query = resourceQueries[index];
    return Boolean(query?.isSuccess && query.data && readableFormat(query.data.format, query.data.supported));
  });
  const activeIndex = requestedIndex >= 0 ? requestedIndex : settled ? (readableIndex >= 0 ? readableIndex : 0) : -1;
  const activeQuery = activeIndex >= 0 ? resourceQueries[activeIndex] : undefined;
  const document = activeQuery?.isSuccess ? activeQuery.data : undefined;
  const activeResourceId = activeIndex >= 0 ? pins[activeIndex]?.resourceId ?? '' : '';

  let phase: 'loading' | 'noMaps' | 'mapMissing' | 'noBinding' | 'forbidden' | 'unavailable' | 'unsupported' | 'ready' = 'loading';
  if (mapsQuery.isLoading || (mapsQuery.isSuccess && !mapId && !probe.done)) phase = 'loading';
  else if (mapsQuery.isSuccess && maps.length === 0) phase = 'noMaps';
  else if (explicitMissing || mapQuery.isError) phase = 'mapMissing';
  else if (!activeMapId || !mapQuery.isSuccess) phase = 'loading';
  else if (!pins.length) phase = 'noBinding';
  else if (activeIndex < 0 || !activeQuery || activeQuery.isLoading || activeQuery.isFetching && !activeQuery.data) phase = 'loading';
  else if (activeQuery.isError) phase = availabilityOf(activeQuery.error) === 'forbidden' ? 'forbidden' : 'unavailable';
  else if (!document || !readableFormat(document.format, document.supported)) phase = 'unsupported';
  else phase = 'ready';

  const statusText = phase === 'loading' ? t('reading.loading')
    : phase === 'noMaps' ? t('reading.noMaps')
    : phase === 'mapMissing' ? t('reading.mapMissing')
    : phase === 'noBinding' ? t('reading.noBinding')
    : phase === 'forbidden' ? t('reading.forbidden')
    : phase === 'unavailable' ? t('reading.unavailable')
    : phase === 'unsupported' ? t('reading.unsupported')
    : '';

  usePageContext('reading', {
    materialId: document?.id ?? null,
    materialRevision: document && document.revision > 0 ? document.revision : null,
    materialVersionMode: pins[activeIndex]?.revision ? 'historical' : 'latest',
    pageState: { selectedId: activeMapId || undefined },
  });

  useEffect(() => {
    if (mapId || !mapsQuery.isSuccess) return;
    const key = mapIds;
    let cancelled = false;
    setProbe({ key, mapId: '', done: false });
    void (async () => {
      for (const id of key ? key.split('\0') : []) {
        try {
          const aggregate = await queryClient.fetchQuery({
            queryKey: ['learning-map', id, scope],
            queryFn: () => api<LearningMapAggregate>(`/api/v1/learning/maps/${encodeURIComponent(id)}`),
          });
          const live = new Set(flattenTree(aggregate.tree).filter(node => node.kind === 'item').map(node => node.id));
          if (resourcePins(sourcesForLive(aggregate.figure?.svg ?? '', live)).length) {
            if (!cancelled) setProbe({ key, mapId: id, done: true });
            return;
          }
        } catch { /* The next map is still a legal explicit source. A failure is not a title guess. */ }
      }
      if (!cancelled) setProbe({ key, mapId: '', done: true });
    })();
    return () => { cancelled = true; };
  }, [mapId, mapsQuery.isSuccess, mapIds, scope, queryClient]);

  useEffect(() => {
    if (!activeMapId || !activeResourceId) return;
    if (mapId === activeMapId && resourceId === activeResourceId) return;
    onQuery({ map: activeMapId, resource: activeResourceId });
  }, [activeMapId, activeResourceId, mapId, resourceId, onQuery]);

  useEffect(() => {
    const ticket = ++loadTicket.current;
    if (!activeResourceId) { setMarks([]); setMarksReady(true); return; }
    setMarksReady(false);
    void loadReadingMarks(scope, activeResourceId).then(loaded => {
      if (ticket !== loadTicket.current) return;
      setMarks(orderedMarks(loaded));
      setMarksReady(true);
    }).catch(() => {
      if (ticket !== loadTicket.current) return;
      setMarks([]);
      setMarksReady(true);
    });
  }, [scope, activeResourceId]);

  useEffect(() => {
    if (!marksReady || !activeResourceId) return;
    void saveReadingMarks(scope, activeResourceId, marks);
  }, [marks, marksReady, scope, activeResourceId]);

  useLayoutEffect(() => {
    const root = articleRef.current;
    if (!root || !document || !marksReady) return;
    const lengths: Record<string, number> = {};
    root.querySelectorAll<HTMLElement>('[data-original-text]').forEach(node => { if (node.id) lengths[node.id] = node.textContent?.length ?? 0; });
    paintReadingMarks(root, paintableMarks(marks, document.revision, lengths));
  }, [marks, marksReady, document]);

  useLayoutEffect(() => {
    const root = articleRef.current;
    if (!root) { setHeadings([]); return; }
    setHeadings([...root.querySelectorAll<HTMLElement>('[data-article-heading]')].map(node => ({
      id: node.id, level: Number(node.getAttribute('data-level') ?? '1'), text: node.textContent?.trim() ?? '',
    })).filter(item => item.id));
  }, [document?.id, document?.revision, document?.contentHash]);

  function setDiscussion(active: boolean) {
    setDiscussing(active);
    onDiscussingChange(active);
  }
  function continueReading() {
    setDiscussion(false);
    setActiveMarkId('');
    if (scrollRef.current) restoreReadingPosition(scrollRef.current, discussionPosition.current);
  }
  function returnToMark() {
    setDiscussion(false);
    const mark = activeMarkId ? scrollRef.current?.querySelector<HTMLElement>(`mark[data-reading-mark="${CSS.escape(activeMarkId)}"]`) : null;
    if (mark) placeReadingParagraph(mark);
    else setMarksOpen(true);
  }
  function backToMarks() {
    setDiscussion(false);
    setMarksOpen(true);
    onCloseChat();
  }
  actions.current.backToMarks = backToMarks;
  bridgeRef.current = { continueReading, returnToMark, backToMarks };

  function clearLanding() {
    articleRef.current?.querySelectorAll('[data-landing]').forEach(node => {
      node.removeAttribute('data-landing');
      node.removeAttribute('data-hint');
    });
  }
  function land(blockId: string | null, current: ResourceDocument) {
    const scroller = scrollRef.current;
    if (!scroller) return;
    clearLanding();
    if (landingTimer.current) window.clearTimeout(landingTimer.current);
    const placement = resolveReadingTarget({
      blockId,
      format: current.format,
      supported: current.supported,
      blocks: blocksOf(current),
      availability: undefined,
    });
    if (placement.kind === 'unsupported') { setLandingNote('unsupported'); return; }
    if (placement.kind === 'unavailable') { setLandingNote(placement.reason); return; }
    if (placement.kind === 'paragraph') {
      const element = scroller.querySelector<HTMLElement>(`[data-paragraph-id="${CSS.escape(placement.blockId)}"]`);
      if (element) {
        setLandingNote('');
        placeReadingParagraph(element);
        element.tabIndex = -1;
        element.focus({ preventScroll: true });
        element.setAttribute('data-landing', '');
        element.setAttribute('data-hint', t('reading.hint'));
        landingTimer.current = window.setTimeout(() => {
          element.removeAttribute('data-landing');
          element.removeAttribute('data-hint');
        }, LANDING_MS);
        return;
      }
    }
    const expired = placement.kind === 'paragraph' || (placement.kind === 'start' && placement.expired);
    scroller.scrollTop = 0;
    setLandingNote(expired ? 'expired' : '');
    const heading = scroller.querySelector<HTMLElement>('[data-article-heading]');
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }

  useEffect(() => {
    const pending = pendingLand.current;
    const scroller = scrollRef.current;
    if (mapPage || !pending || !document || document.id !== pending.resourceId || phase !== 'ready' || !scroller || scroller.hidden) return;
    pendingLand.current = null;
    land(pending.blockId, document);
    // Landing runs once the map is closed and this document is on the visible reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document, phase, mapPage]);

  useEffect(() => () => { if (landingTimer.current) window.clearTimeout(landingTimer.current); }, []);

  useEffect(() => {
    if (phase !== 'ready') return;
    const onSelection = () => {
      const article = articleRef.current;
      const next = article ? readSelection(article, window.getSelection()) : null;
      setSelection(next);
      const host = scrollRef.current;
      const current = window.getSelection();
      if (!next || !host || !current?.rangeCount) { setMenu(null); return; }
      const rect = current.getRangeAt(0).getBoundingClientRect();
      const box = host.getBoundingClientRect();
      setMenu({ top: rect.bottom - box.top + host.scrollTop + 8, left: Math.max(8, rect.left - box.left) });
    };
    window.document.addEventListener('selectionchange', onSelection);
    return () => window.document.removeEventListener('selectionchange', onSelection);
  }, [phase, document?.id, document?.revision]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isFigureShortcut(event) || mapPage) return;
      event.preventDefault();
      setPeekOpen(open => {
        const next = !open;
        if (next && scrollRef.current) peekPosition.current = captureReadingPosition(scrollRef.current);
        else if (!openingMap.current && scrollRef.current) restoreReadingPosition(scrollRef.current, peekPosition.current);
        return next;
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mapPage]);

  useEffect(() => {
    if (!discussing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (window.document.querySelector('[role="menu"], [data-radix-popper-content-wrapper]')) return;
      event.preventDefault();
      event.stopPropagation();
      actions.current.backToMarks();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [discussing]);

  function onPeek(open: boolean) {
    if (open && scrollRef.current) peekPosition.current = captureReadingPosition(scrollRef.current);
    else if (!open && !openingMap.current && scrollRef.current) restoreReadingPosition(scrollRef.current, peekPosition.current);
    setPeekOpen(open);
  }
  function openMap() {
    openingMap.current = true;
    if (scrollRef.current) mapPosition.current = captureReadingPosition(scrollRef.current);
    setPeekOpen(false);
    setPicked('');
    setMapPage(true);
    requestAnimationFrame(() => { openingMap.current = false; mapHeadingRef.current?.focus(); });
  }
  function closeMap() {
    setMapPage(false);
    requestAnimationFrame(() => {
      if (scrollRef.current) restoreReadingPosition(scrollRef.current, mapPosition.current);
      figureButtonRef.current?.focus();
    });
  }
  function openDeclared(source: Extract<FigureSource, { state: 'bound' }>) {
    pendingLand.current = { resourceId: source.resourceId, blockId: source.blockId };
    setMapPage(false);
    setPeekOpen(false);
    if (document?.id !== source.resourceId) onQuery({ map: activeMapId, resource: source.resourceId });
  }
  function commitSelection() {
    if (!marksReady || !selection || !document) return;
    const mark: ReadingMark = {
      id: crypto.randomUUID(), resourceId: document.id, revision: document.revision, spans: selection.spans,
      heading: selection.heading || document.title, quote: selection.quote, whole: selection.whole, partial: selection.partial,
      previous: selection.previous, following: selection.following, createdAt: Date.now(),
    };
    setMarks(current => appendMark(current, mark));
    setSelection(null);
    setMenu(null);
    window.getSelection()?.removeAllRanges();
  }
  function discuss(mark: ReadingMark) {
    if (scrollRef.current) discussionPosition.current = captureReadingPosition(scrollRef.current);
    if (!onAskAssistant()) return;
    const text = discussionText(mark, { heading: t('reading.heading'), previous: t('reading.previous'), following: t('reading.following') });
    askAssistant({
      kind: 'selection', unsaved: false, materialId: mark.resourceId,
      title: contextLabel(mark.heading || document?.title || t('reading.body')), text,
      ...(activeMapId ? { learningMapId: activeMapId } : {}),
      ...(mapQuery.data?.map.revision ? { learningRevision: mapQuery.data.map.revision } : {}),
    });
    setActiveMarkId(mark.id);
    setMarksOpen(false);
    setDiscussion(true);
  }

  const figure = mapQuery.data?.figure;
  const pickedNode = nodes.find(node => node.id === picked && node.kind === 'item');
  function sourceDetail(node: LearningNode) {
    const source = sources.find(item => item.nodeId === node.id);
    return <div data-testid="reading-source-detail" className="mt-3 space-y-2">
      <h2 className="text-sm font-semibold">{node.title}</h2>
      {source?.state === 'bound'
        ? <Button onClick={() => openDeclared(source)}>{t('reading.openSource')}</Button>
        : <p className="text-sm text-muted-foreground">{source?.state === 'invalid' ? t(source.reason === 'conflict' ? 'reading.conflict' : 'reading.malformed') : t('reading.unbound')}</p>}
    </div>;
  }
  const figureLabel = t('figure.label', { title: mapQuery.data?.map.title ?? '' });

  return <div data-testid="reading-page" className="reading-page">
    {mapPage && figure && <section data-testid="reading-map-page" className="reading-map px-4 py-3" aria-label={t('reading.figure')}>
      <PanelHeader className="dovun-page-header" nav={{ back: { text: t('reading.backToReading'), label: t('reading.backToReading'), onClick: closeMap }, extra: <PageNavButton /> }}>
        <h1 ref={mapHeadingRef} tabIndex={-1} data-page-title className="truncate text-base font-semibold">{t('reading.figure')}</h1>
      </PanelHeader>
      <div className="mt-3">
        <LearningFigureViewer scope={scope} mapId={activeMapId} revision={figure.revision} clearance={READING_FIGURE_CLEARANCE} inlineMaxHeight={680}
          svg={figure.svg} nodes={nodes} selectedId={picked} onPick={setPicked} label={figureLabel} fullscreenDetail={pickedNode ? sourceDetail(pickedNode) : undefined} />
        {pickedNode ? sourceDetail(pickedNode) : null}
      </div>
    </section>}
    <header className={mapPage ? 'hidden' : 'reading-toolbar border-b px-4 py-3'}>
      <div className="reading-toolbar-title">
        <PageNavButton />
        <h1 tabIndex={-1} data-page-title className="min-w-0 flex-1 truncate text-lg font-semibold">{document?.title || t('reading.title')}</h1>
      </div>
      <Popover open={peekOpen && !mapPage} onOpenChange={onPeek}>
        <PopoverTrigger asChild>
          <Button ref={figureButtonRef} variant="outline" size="sm" className="pointer-coarse:min-h-11" aria-expanded={peekOpen} aria-haspopup="dialog" aria-keyshortcuts="M" aria-label={t('reading.figure')} disabled={!figure}>{t('reading.figureShort')}</Button>
        </PopoverTrigger>
        <PopoverContent className="w-[min(640px,calc(100vw-1.5rem))] max-h-[min(70dvh,560px)] overflow-y-auto p-3" aria-label={t('reading.figure')}
          onCloseAutoFocus={event => { event.preventDefault(); if (!openingMap.current) figureButtonRef.current?.focus(); }}>
          <PanelHeader as="div" nav={{ close: { label: t('reading.backToReading'), onClick: () => onPeek(false) } }}>
            <h2 className="truncate text-sm font-semibold">{t('reading.figure')}</h2>
          </PanelHeader>
          {figure && <div className="mt-2">
            <LearningFigureViewer scope={scope} mapId={activeMapId} revision={figure.revision}
              svg={figure.svg} nodes={nodes} selectedId={picked} onPick={setPicked} label={figureLabel} fullscreenDetail={pickedNode ? sourceDetail(pickedNode) : undefined} />
            <Button className="mt-2" size="sm" variant="outline" onClick={openMap}>{t('reading.openMapPage')}</Button>
            {pickedNode ? sourceDetail(pickedNode) : null}
          </div>}
        </PopoverContent>
      </Popover>
      <Button variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={() => setMarksOpen(true)}>{t('reading.marks')}</Button>
      {activeMapId && <Button variant="ghost" size="sm" className="pointer-coarse:min-h-11" onClick={() => { window.location.hash = learningHash({ mapId: activeMapId }); }}>{t('reading.openLearning')}</Button>}
    </header>
    <div ref={scrollRef} data-reading-scroll className={mapPage ? 'hidden' : 'reading-scroll px-4 py-4'} hidden={mapPage || undefined} inert={mapPage || undefined} aria-hidden={mapPage || undefined}>
      {pins.length > 1 && <div className="reading-switcher mb-3" role="group" aria-label={t('reading.switchArticle')}>
        {pins.map((pin, index) => {
          const query = resourceQueries[index];
          const label = query?.isSuccess ? query.data.title : t('reading.loading');
          return <Button key={pin.resourceId} size="sm" variant={pin.resourceId === activeResourceId ? 'secondary' : 'ghost'} onClick={() => onQuery({ map: activeMapId, resource: pin.resourceId })}>{label}</Button>;
        })}
      </div>}
      {phase !== 'ready' && <div data-testid="reading-status" role="status" className="reading-status">
        <p>{statusText}</p>
        {phase === 'noBinding' && <p className="text-sm text-muted-foreground">{t('reading.noBindingDetail')}</p>}
      </div>}
      {phase === 'ready' && document && <>
        {landingNote === 'expired' && <p data-testid="reading-status" role="status" className="reading-status">{t('reading.expired')}</p>}
        {document.format === 'text' && <p className="mb-3 text-sm text-muted-foreground">{t('reading.plain')}</p>}
        <div className="reading-layout">
          <article ref={articleRef} data-testid="reading-article" data-current-article className="reading-article" aria-label={t('reading.body')}>
            <ArticleBody document={document} />
          </article>
          <nav data-testid="reading-toc" aria-label={t('reading.toc')} className="reading-toc">
            <h2 className="text-sm font-semibold">{t('reading.toc')}</h2>
            {headings.length === 0 ? <p className="text-sm text-muted-foreground">{t('reading.tocEmpty')}</p> : headings.map(item => (
              <Button key={item.id} variant="ghost" className="h-auto justify-start whitespace-normal text-left" style={{ paddingLeft: `${Math.max(0, item.level - 1) * 12}px` }} onClick={() => {
                const node = articleRef.current?.querySelector<HTMLElement>(`#${CSS.escape(item.id)}`);
                if (!node) return;
                placeReadingParagraph(node);
                node.tabIndex = -1;
                node.focus({ preventScroll: true });
              }}>{item.text}</Button>
            ))}
          </nav>
        </div>
      </>}
      {menu && selection && <Surface tone="overlay" role="toolbar" aria-label={t('reading.selectionToolbar')} className="reading-selection px-2 py-1" style={{ top: menu.top, left: menu.left }}
        onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}>
        <Button size="sm" className="pointer-coarse:min-h-11" onClick={commitSelection}>{t('reading.highlight')}</Button>
      </Surface>}
      {marksOpen && <Surface tone="overlay" className="reading-marks" data-testid="reading-marks" aria-label={t('reading.marksTitle')}>
        <PanelHeader as="div" nav={{ close: { label: t('reading.closeMarks'), onClick: () => setMarksOpen(false) } }}>
          <h2 className="truncate text-sm font-semibold">{t('reading.marksTitle')}</h2>
        </PanelHeader>
        <p className="mb-2 text-xs text-muted-foreground">{t('reading.marksHint')}</p>
        {orderedMarks(marks).length === 0 ? <p className="text-sm text-muted-foreground">{t('reading.marksEmpty')}</p> : orderedMarks(marks).map(mark => (
          <div key={mark.id} className="border-t py-2">
            {document && mark.revision !== document.revision && <p className="text-xs text-muted-foreground">{t('reading.markStale')}</p>}
            <Button variant="ghost" className="h-auto w-full justify-start whitespace-normal text-left" onClick={() => discuss(mark)}>{mark.quote}</Button>
          </div>
        ))}
      </Surface>}
    </div>
  </div>;
}
