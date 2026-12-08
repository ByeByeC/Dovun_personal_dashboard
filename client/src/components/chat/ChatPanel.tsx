import { Surface } from '@/components/ui/surface.js';
import mark from '@/assets/dovun-mark.svg';
import { settingsHash } from '@/components/settings/settings-categories.js';
import { suggestions, studySuggestions } from '@/lib/assistant-context.js';
import { Ellipsis, History, PanelLeft, RotateCcw, SquarePen } from 'lucide-react';
import { conversationTopic, pendingDecisions } from '@/lib/assistant-focus.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { useTranslation } from 'react-i18next';
import { useChat } from '@/hooks/useChat.js';
import { api, type Settings } from '@/lib/api.js';
import { useQuery } from '@tanstack/react-query';
import { json, usePlatformAction } from '@/lib/platform.js';
import { intlLocale } from '../../i18n/index.js';
import { cn } from '@/lib/utils.js';
import { Popover, PopoverTrigger } from '@/components/ui/popover.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.js';
import { ChatHistoryList, useConversationHistory } from './ChatPickers.js';
import { DecisionLayoutProvider } from './decision-layout.js';
import { Button } from '@/components/ui/button.js';
import { MessageList } from './MessageList.js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { openSkillEditor } from '@/components/skills/skill-format.js';
import { ContextUsageDetails } from './ContextUsageDetails.js';
import { compactTokens, shownContextUsage, windowPercent } from '@/lib/context-usage.js';
import { ChatComposer } from './ChatComposer.js';
import { chatNextModelStatus } from './ChatModelPicker.js';
import { ChatInputTools } from './ChatInputTools.js';
import { AssistantInputProvider } from './assistant-input.js';
import { StudyTopicBar } from './StudyTopicBar.js';
import { GuidedLauncher } from '../learning/GuidedLauncher.js';
import { StudyBriefing } from './StudyBriefing.js';
import { useCurrentTopic } from '@/lib/learning-topic.js';
import { focusedLearningNode } from './learning-focus.js';
import { LEARNING_NAVIGATE_EVENT } from './learning-events.js';
import { ConversationShell } from './ConversationShell.js';
import './assistant-v2.css';
import './work-conversation.css';
import { ComposerAttachments, ComposerToolsButton, ContextUsageButton, ConversationSheet } from './ConversationParts.js';

type ChatPanelProps = {
  chat: ReturnType<typeof useChat>;
  identityId: 'work' | 'study';
  /** The App owns the visible slot, including when the retained portal is hidden. */
  visibleHost: HTMLElement | null;
  onSwitchIdentity?: (identityId: string) => void;
  onClose: () => void;
  mobile?: boolean;
  presentation?: 'side' | 'expanded' | 'direct';
  onExpand?: () => void;
  onShrink?: () => void;
  showClose?: boolean;
  onReturnToLearning?: () => void;
  /** Present only while a saved source mark is open in this assistant. */
  readingDiscussion?: { onContinue: () => void; onReturnToMark: () => void; onBackToMarks: () => void };
  onOpenNavigation?: () => void;
  /** Inside a mobile bottom sheet: the header joins the grip as a drag region. */
  sheetDrag?: boolean;
};

export function ChatPanel({ chat, identityId, visibleHost, onSwitchIdentity, onClose, mobile, presentation = 'side', onExpand, onShrink, showClose = true, onReturnToLearning, readingDiscussion, onOpenNavigation, sheetDrag }: ChatPanelProps) {
  const { t } = useTranslation('chat');
  const { t: tReading } = useTranslation('learning');
  const action = usePlatformAction();
  const settings = useQuery<Settings>({ queryKey: ['settings'], queryFn: () => api('/api/settings') });
  const modelIdentity = identityId === 'study' ? 'study' : 'work';
  const selectedSubscription = settings.data?.profiles?.find(p => p.id === chat.subscriptionProfileId && p.source === 'kimi-code');
  const nextModelStatus = chatNextModelStatus(settings.data, modelIdentity, chat.subscriptionProfileId, t, {
    loading: chat.settingsLoading && !settings.data,
    loadFailed: chat.settingsLoadFailed,
    selectionError: chat.modelSelectionError,
  });
  const configured = chat.modelSelectionBlocked ? false : chat.subscriptionProfileId === null ? false : chat.subscriptionProfileId ? Boolean(selectedSubscription) : Boolean(nextModelStatus.resolved);
  const [drafting, setDrafting] = useState(false);
  const workV7 = chat.identityReady && identityId === 'work';
  const anchoredTools = workV7 && !mobile;
  // The same composer stays mounted as the App moves it. Its transient layers
  // belong to the visible host, viewport and conversation that opened them.
  const owner = useMemo(() => ({}), [visibleHost, mobile, presentation, identityId, chat.identityReady, chat.conversationId]);
  type Layer = 'tools' | 'history' | 'usage' | 'more';
  const [layer, setLayer] = useState<{ owner: object; kind: Layer } | null>(null);
  const ownerRef = useRef(owner);
  useLayoutEffect(() => { ownerRef.current = owner; }, [owner]);
  const activeLayer = visibleHost && layer?.owner === owner ? layer.kind : null;
  const openLayer = (kind: Layer) => setLayer({ owner, kind });
  const closeLayer = () => setLayer(current => current?.owner === owner ? null : current);
  const canRestoreFocus = () => Boolean(visibleHost?.isConnected && ownerRef.current === owner);
  const moreOwner = layer?.kind === 'more' ? layer.owner : owner;
  const guardMoreFocus = (event: Event) => {
    if (!visibleHost?.isConnected || ownerRef.current !== moreOwner) event.preventDefault();
  };
  const inputToolsOpen = activeLayer === 'tools';
  const [guidedOpen,setGuidedOpen]=useState(false);
  const [briefingOpen, setBriefingOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const studyMoreTrigger = useRef<HTMLButtonElement>(null);
  const usageTrigger = useRef<HTMLButtonElement>(null);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const closeDetails = () => { setLayer(null); setBriefingOpen(false); };
    window.addEventListener('hashchange', closeDetails);
    return () => window.removeEventListener('hashchange', closeDetails);
  }, []);
  const saveAsSkill = async () => {
    if (!chat.conversationId || drafting) return;
    setDrafting(true);
    const pending = toast.loading(t('chatPanel.draftingSkill'));
    try {
      const draft = await api<{ name: string; description: string; instructions: string }>('/api/skills/draft', { method: 'POST', body: json({ conversationId: chat.conversationId }) });
      toast.dismiss(pending);
      openSkillEditor({ draft: { ...draft, enabled: true } });
    } catch (error) {
      toast.dismiss(pending);
      toast.error(error instanceof Error ? error.message : t('chatPanel.draftSkillFailed'));
    } finally { setDrafting(false); }
  };
  const { messages, approvals, busy, interrupted, input, setInput, sendSeq, send, retry, startNew, resume, refreshApprovals, approve, reject, executingApprovalId, decisionPhase, unknownApprovalIds, unresolvedApprovalIds, pausedRun, referencedApproval, clearReference, showRepreview } = chat;
  const usageShown = shownContextUsage(chat.contextStats, chat.contextPreview, busy);
  const usagePercent = usageShown ? windowPercent(usageShown) : null;
  const usageValue = usageShown ? usagePercent === null ? t('usage.tokenValue', { tokens: compactTokens(usageShown.estimatedInputTokens) }) : t('usage.percentValue', { percent: Math.round(usagePercent) }) : busy ? t('usage.estimating') : '—';
  const materialCount = chat.context?.selectedMaterialIds.length ?? 0;
  const latestLearningTurn = [...messages].reverse().find(message => message.role === 'user' && message.context?.schemaVersion === 3 && message.context.attachments.some(item => item.learningMapId || item.learningSessionId));
  const learningReferences = chat.attachments.filter(item => item.learningMapId || item.learningSessionId);
  const savedReferences = latestLearningTurn?.context?.schemaVersion === 3 ? latestLearningTurn.context.attachments.filter(item => item.learningMapId || item.learningSessionId) : [];
  const learningReference = learningReferences[learningReferences.length - 1] ?? savedReferences[savedReferences.length - 1];
  const [topicId, setTopicId] = useCurrentTopic();
  const focusNodeId = focusedLearningNode(messages, chat.attachments);
  useEffect(() => {
    const go = (event: Event) => { const hash = (event as CustomEvent<{ hash?: string }>).detail?.hash; if (!hash) return; window.location.hash = hash; if (mobile) onClose(); };
    window.addEventListener(LEARNING_NAVIGATE_EVENT, go);
    return () => window.removeEventListener(LEARNING_NAVIGATE_EVENT, go);
  }, [mobile, onClose]);
  // Page hierarchy v2 (work assistant only; the study assistant and Harness keep their headers).
  // Title: the current conversation's real title from the conversation list, else the identity title.
  // Meta: the real page context the assistant follows. History moves out of "…" on desktop only.
  const historyTrigger = useRef<HTMLButtonElement>(null);
  const historyInHeader = workV7;
  const listEnabled = workV7 && Boolean(chat.conversationId) && messages.length > 0;
  const conversationList = useConversationHistory('work', listEnabled);
  const refetchConversations = conversationList.refetch;
  // A conversation's title is set by the server after a turn; re-read the list when a run ends.
  useEffect(() => { if (listEnabled && !busy) void refetchConversations(); }, [busy, listEnabled, refetchConversations]);
  const topic = workV7 && messages.length > 0 ? conversationTopic(conversationList.data?.pages, chat.conversationId) : null;
  const workMeta = !workV7 ? '' : chat.contextCleared ? t('chatPanel.noReference') : chat.context?.label ? (chat.pinned ? chat.context.label : t('chatPanel.followContext', { label: chat.context.label })) : '';
  const pending = workV7 ? pendingDecisions(approvals) : [];
  const newTopic = () => { if (chat.switchingBlocked) return; startNew(); setTopicId(''); setInput(t('studyTopic.newPrompt')); };
  const conversationNotice = <>
      {chat.subscriptionProfileId === null && <p className="shrink-0 px-4 py-2 text-xs text-muted-foreground">{t('settings:modelSettings.reselectModel')}</p>}
      {chat.modelSelectionProblem === 'missing-profile' && <p role="alert" className="mx-3 shrink-0 rounded-lg border border-destructive/30 p-3 text-xs text-destructive">{t('settings:modelSettings.selectionMissingHint')}</p>}
      {chat.modelSelectionProblem === 'load-failed' && <p role="alert" className="mx-3 shrink-0 rounded-lg border border-destructive/30 p-3 text-xs text-destructive">{t('settings:modelSettings.selectionLoadFailed')}</p>}
      {chat.modelSelectionError && <p role="alert" className="mx-3 shrink-0 rounded-lg border border-destructive/30 p-3 text-xs text-destructive">{chat.modelSelectionError}</p>}
      {chat.subscriptionProfileId !== null && !chat.modelSelectionBlocked && !settings.isLoading && !settings.error && !configured && <p className="shrink-0 px-4 py-2 text-xs text-muted-foreground">{settings.data?.profiles?.some(p => p.source === 'kimi-code') ? t('settings:modelSettings.selectHint') : t('chatPanel.configureModel')} <a className="font-medium text-brand-link underline-offset-4 hover:underline" href={`#${settingsHash('model')}`}>{t('chatPanel.configureModelAction')}</a></p>}
      {chat.draftStorageFailed&&<p role="alert" className="mx-3 shrink-0 rounded-lg border border-destructive/30 p-3 text-xs text-destructive">{t('errors.draftStorageFailed')}</p>}
      {chat.hasLegacyPending&&<p role="status" className="mx-3 shrink-0 rounded-lg border p-3 text-xs text-muted-foreground">{t('chatPanel.legacyPendingHint')}</p>}
      {pausedRun && ['new_user_message', 'interrupted', 'round_limit'].includes(pausedRun.reason) && (
        <div className="mx-3 mb-2 flex items-center justify-between gap-3 rounded-xl border px-3 py-2 text-xs">
          <span>{pausedRun.reason === 'new_user_message' ? t('system.pausedFollowUp') : t('chatPanel.requestPaused')}</span>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void resume()}>{t('chatPanel.continueRequest')}</Button>
        </div>
      )}

      {interrupted && (
        <Surface as="div" tone="subtle" className={cn('glass-subtle mx-3 mb-2 flex items-center justify-between gap-3 rounded-xl border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive')}>
          <span>{t('chatPanel.connectionDropped')}</span>
          <Button size="sm" variant="outline" className="h-7 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={retry}>
            <RotateCcw />{t('actions.retry')}
          </Button>
        </Surface>
      )}
  </>;
  // The approval being adjusted and the pending attachments travel with the next message; both sit right above the input.
  const pendingItems = [
    ...(referencedApproval ? [{ key: 'reference:' + referencedApproval.id, label: t('composer.adjusting', { title: referencedApproval.title }), removeLabel: t('composer.removeReference'), onRemove: clearReference }] : []),
    ...chat.attachments.map(item => ({ key: item.id, label: t(item.unsaved ? 'chatPanel.unsavedAttachment' : 'chatPanel.selectedAttachment', { title: item.title }), removeLabel: t('chatPanel.removeAttachment', { title: item.title }), onRemove: () => chat.removeAttachment(item.id) })),
  ];
  const toolsButton = <ComposerToolsButton ref={toolsTrigger} testId="assistant-input-tools" open={inputToolsOpen} indicator={materialCount > 0}
    title={chat.contextCleared ? t('chatPanel.noReference') : chat.context?.label}
    onClick={anchoredTools ? undefined : () => openLayer('tools')} />;
  return (
    <Popover open={anchoredTools && inputToolsOpen} onOpenChange={open => open ? openLayer('tools') : closeLayer()}>
    <ConversationShell data-work-conversation={workV7 ? '' : undefined} data-assistant-v2={workV7 ? '' : undefined} data-mobile-composer={mobile ? '' : undefined} data-testid="ai-assistant" presentation={presentation} scrolled={scrolled}
      header={{
        sheetDrag,
        groupControls: workV7,
        nav: {
          back: readingDiscussion ? { onClick: readingDiscussion.onBackToMarks, label: tReading('reading.backToMarks') } : onReturnToLearning ? { onClick: onReturnToLearning, label: t('chatPanel.backToLearning') } : undefined,
          close: presentation === 'side' && showClose && !onReturnToLearning ? { onClick: onClose, label: t('chatPanel.closeChat') } : undefined,
          expand: presentation === 'side' && onExpand ? { onClick: onExpand, label: t('chatPanel.expand') } : undefined,
          shrink: presentation === 'expanded' && onShrink && !onReturnToLearning ? { onClick: onShrink, label: t('chatPanel.shrink') } : undefined,
          extra: mobile && onOpenNavigation && presentation !== 'side' ? <NavIconButton label={t('app:shell.mainNav')} icon={<PanelLeft />} onClick={onOpenNavigation} /> : undefined,
        },
        title: <>
          {!chat.identityReady ? <h2 className="truncate">{t(chat.identityLoadFailed ? 'errors.loadConversationFailed' : 'chatPanel.resolvingConversation')}</h2> : workV7 ? <div className="min-w-0">
            <h2 className="assistant-v2-title truncate" title={topic ?? t('chatPanel.identityWork')}>{topic ?? t('chatPanel.identityWork')}</h2>
            {workMeta && <p className="assistant-v2-meta truncate" title={workMeta} data-testid="assistant-context-meta">{workMeta}</p>}
          </div> : <h2 className="truncate">{t(identityId === 'study' ? 'chatPanel.identityStudy' : 'chatPanel.identityWork')}</h2>}
          <span className="sr-only" role="status">{busy ? t('status.working') : interrupted ? t('status.interrupted') : settings.isLoading ? t('status.checking') : settings.error ? t('status.unknown') : configured ? t('status.available') : t('status.noModel')}</span>
        </>,
        actions: <>
          {historyInHeader && <Button ref={historyTrigger} variant="ghost" size="icon-sm" onClick={() => openLayer('history')} aria-label={t('chatPickers.history')} title={t('chatPickers.history')}><History /></Button>}
          <Button variant="ghost" size="icon-sm" disabled={chat.switchingBlocked} onClick={startNew} aria-label={t('chatPanel.newConversation')} title={t('chatPanel.newConversation')}><SquarePen /></Button>
          <DropdownMenu modal={!workV7} open={activeLayer === 'more'}
            onOpenChange={open => open ? openLayer('more') : setLayer(current => current?.kind === 'more' ? null : current)}>
            <DropdownMenuTrigger asChild><Button ref={moreTrigger} data-testid="assistant-more-actions" variant="ghost" size="icon-sm" aria-label={t('chatPanel.moreActions')} title={t('chatPanel.moreActions')}><Ellipsis /></Button></DropdownMenuTrigger>
            <DropdownMenuContent data-assistant-floating onCloseAutoFocus={guardMoreFocus} align="end" className="w-64 max-w-[calc(100vw-2rem)]">
              {chat.identityReady && !historyInHeader && <>
                <DropdownMenuItem onSelect={() => openLayer('history')}>{t('chatPickers.history')}</DropdownMenuItem>
                <DropdownMenuSeparator />
              </>}
              {onSwitchIdentity && <DropdownMenuGroup>
                <DropdownMenuLabel>{t('chatPanel.switchIdentity')}</DropdownMenuLabel>
                <DropdownMenuItem disabled={chat.switchingBlocked || (chat.identityReady && identityId === 'work')} onSelect={() => onSwitchIdentity('work')}>{t('chatPanel.identityWork')}</DropdownMenuItem>
                <DropdownMenuItem disabled={chat.switchingBlocked || (chat.identityReady && identityId === 'study')} onSelect={() => onSwitchIdentity('study')}>{t('chatPanel.identityStudy')}</DropdownMenuItem>
              </DropdownMenuGroup>}
              {identityId === 'study' && learningReference && <p className="truncate px-2 py-1 text-xs text-muted-foreground" title={learningReference.title}>{t('chatPanel.learningReference', { title: learningReference.title })}</p>}
              {onSwitchIdentity || (identityId === 'study' && learningReference) ? <DropdownMenuSeparator /> : null}
              {chat.identityReady && <DropdownMenuGroup>
                <DropdownMenuLabel>{t('chatPanel.saveGroup')}</DropdownMenuLabel>
                <DropdownMenuItem disabled={busy || action.busy || !chat.conversationId || !messages.length} onSelect={() => void action.run(() => api('/api/v1/knowledge/materials/from-conversation', { method: 'POST', body: json({ conversationId: chat.conversationId, topicId: chat.selectedTopicId || null, title: t('chatPanel.sessionMaterialTitle', { time: new Date().toLocaleString(intlLocale()) }) }) }), t('chatPanel.sessionSaved'))}>{t('chatPanel.saveSession')}</DropdownMenuItem>
                <DropdownMenuItem disabled={busy || drafting || !chat.conversationId || !messages.length} onSelect={() => void saveAsSkill()}>{t('chatPanel.saveAsSkill')}</DropdownMenuItem>
              </DropdownMenuGroup>}
            </DropdownMenuContent>
          </DropdownMenu>
        </>,
      }}
      dockLead={chat.identityReady && identityId === 'study' && <StudyTopicBar topicId={topicId} focusNodeId={focusNodeId} disabled={chat.switchingBlocked} onSelectTopic={(id) => void chat.selectTopic(id)} onNewTopic={newTopic} moreTrigger={studyMoreTrigger} onBriefing={() => setBriefingOpen(true)} onGuided={()=>setGuidedOpen(true)}
        onOpenNode={(hash) => { window.location.hash = hash; if (mobile) onClose(); }} onAsk={(prompt) => setInput(input.trim() ? `${input}\n\n${prompt}` : prompt)} />}
      composerAreaProps={{ 'data-testid': 'assistant-context' }}
      composerLead={chat.identityReady && <>
        <span className="sr-only">{chat.contextCleared ? t('chatPanel.noReference') : chat.context?.label}</span>
        {workV7 ? <span role="status" className="sr-only">{chat.modelSelectionBlocked ? nextModelStatus.label : ''}</span>
          : <span data-testid="assistant-next-model" role="status" className="block min-w-0 px-3 pb-1 text-[11px] leading-relaxed break-words text-muted-foreground">{nextModelStatus.label}</span>}
        {workV7 && pending.length > 0 && <p className="assistant-v2-pending" data-testid="assistant-pending-decisions">{t('chatPanel.pendingDecisions', { count: pending.length })}<Button type="button" variant="link" size="bare" onClick={() => window.dispatchEvent(new CustomEvent('dovun-locate-approval', { detail: { approvalId: pending[0].approvalId } }))}>{t('chatPanel.viewPending')}</Button></p>}
        {readingDiscussion && <div className="flex flex-wrap gap-2 px-3 pb-2">
          <Button type="button" size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={() => { readingDiscussion.onContinue(); onClose(); }}>{tReading('reading.continue')}</Button>
          <Button type="button" size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={() => { readingDiscussion.onReturnToMark(); onClose(); }}>{tReading('reading.returnToMark')}</Button>
        </div>}
        <ComposerAttachments items={pendingItems} />
      </>}
      composer={chat.identityReady && <ChatComposer input={input} busy={busy} reference={referencedApproval} onChange={setInput} onSend={send} sendDisabled={chat.modelSelectionBlocked} placeholder={messages.length ? t('composer.continuePlaceholder') : t('composer.placeholder')} onStop={() => void chat.stop()} stopping={chat.stopping}
        tools={anchoredTools ? <PopoverTrigger asChild>{toolsButton}</PopoverTrigger> : toolsButton}
        contextUsage={<ContextUsageButton ref={usageTrigger} testId="context-usage-trigger" stats={usageShown} pending={busy} label={`${t('usage.open')} · ${usageValue}`} onClick={() => openLayer('usage')} />}
        editingModelName={workV7 && !chat.modelSelectionBlocked ? nextModelStatus.modelName : undefined}
        arrangement={workV7 && !mobile ? 'reflow' : mobile ? 'mobile' : 'inline'} />}
      overlays={<>
        {identityId==='study'&&topicId&&guidedOpen&&<GuidedLauncher key={topicId} mapId={topicId} onClose={()=>setGuidedOpen(false)}/>}
        {identityId === 'study' && topicId && briefingOpen && <ConversationSheet title={t('briefing.title')} onClose={() => setBriefingOpen(false)} returnFocus={studyMoreTrigger}>
          <StudyBriefing key={topicId} topicId={topicId} />
        </ConversationSheet>}
        {inputToolsOpen && <ChatInputTools chat={chat} settings={settings.data} identity={modelIdentity}
          surface={anchoredTools ? 'anchored' : workV7 ? 'bottom' : 'standard'}
          trigger={toolsTrigger} onClose={closeLayer} canRestoreFocus={canRestoreFocus} />}
        {activeLayer === 'history' && <ConversationSheet title={t('chatPickers.history')} onClose={closeLayer} returnFocus={historyInHeader ? historyTrigger : moreTrigger} canRestoreFocus={canRestoreFocus}>
          <ChatHistoryList busy={chat.switchingBlocked || action.busy} currentId={chat.conversationId} identityId={identityId} onSelect={(id) => { chat.selectConversation(id); closeLayer(); }} />
        </ConversationSheet>}
        {activeLayer === 'usage' && <ConversationSheet title={t('usage.title')} showTitle={false} className="assistant-usage-dialog" onClose={closeLayer} returnFocus={usageTrigger} canRestoreFocus={canRestoreFocus}>
          <ContextUsageDetails stats={chat.contextStats} preview={chat.contextPreview} busy={busy} onNavigate={closeLayer} />
        </ConversationSheet>}
      </>}>
      {chat.identityReady && <AssistantInputProvider setInput={setInput}><DecisionLayoutProvider value={workV7}><MessageList emptyState={<>
      <div className="dovun-assistant-welcome">
        <img src={mark} alt="" />
        <h3>{t(identityId === 'study' ? 'chatPanel.studyWelcomeTitle' : 'chatPanel.title')}</h3>
        <p>{t(identityId === 'study' ? 'chatPanel.studyGreeting' : 'chatPanel.greeting')}</p>
        {identityId === 'study' && topicId && <div className="mt-4"><Button onClick={() => setGuidedOpen(true)}>{t('guided:title')}</Button></div>}
      </div>
      <Surface tone="sheet" className="dovun-assistant-suggestions workspace-chat-prompts workspace-rows">{(identityId === 'study' ? studySuggestions() : suggestions(chat.context?.page ?? '')).map((item) => <Button key={item} size="sm" variant="row" className="workspace-row h-auto whitespace-normal text-left" onClick={() => setInput(input.trim() ? `${input}\n\n${item}` : item)}>{item}</Button>)}</Surface>
      </>} messages={messages} activeRunId={chat.activeRunId} approvals={approvals} approvalPending={approve.isPending || reject.isPending} executingApprovalId={executingApprovalId} unknownApprovalIds={unknownApprovalIds} unresolvedApprovalIds={unresolvedApprovalIds} phase={decisionPhase} onApprove={(id) => approve.mutate(id)} onReject={(id) => reject.mutate(id)} onChanged={refreshApprovals} onRepreviewed={showRepreview} sendSeq={sendSeq} notice={conversationNotice} onScrolledChange={setScrolled} history={chat.history} onLoadOlder={chat.loadOlder} historyKey={chat.conversationId} /></DecisionLayoutProvider></AssistantInputProvider>}
    </ConversationShell>
    </Popover>
  );
}
