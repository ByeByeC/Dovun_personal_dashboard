import { useId, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.js';
import type { useChat } from '@/hooks/useChat.js';
import type { Settings } from '@/lib/api.js';
import { ChatModelPicker } from './ChatModelPicker.js';
import { ChatReferencePicker } from './ChatPickers.js';
import { ContextSummary } from './ContextSummary.js';
import { ConversationSheet, ConversationSheetSection } from './ConversationParts.js';
import { WebSearchToggle } from './WebSearchToggle.js';

type ChatInputToolsProps = {
  chat: ReturnType<typeof useChat>;
  settings?: Settings;
  identity: 'work' | 'study';
  surface: 'anchored' | 'bottom' | 'standard';
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  canRestoreFocus?: () => boolean;
};

export function ChatInputTools({ chat, settings, identity, surface, trigger, onClose, canRestoreFocus }: ChatInputToolsProps) {
  const { t } = useTranslation('chat');
  const titleId = useId();
  const title = t('chatPanel.inputTools');
  const compact = surface !== 'standard';
  const materialIds = chat.context?.selectedMaterialIds ?? [];
  const referenceLabel = t(chat.pinned ? 'chatPanel.referencePinned' : 'chatPanel.reference');
  const referenceValue = t(chat.contextCleared ? 'chatPanel.noReference' : chat.pinned ? 'chatPanel.referencePinned' : 'chatPanel.referenceFollowing');
  const count = materialIds.length > 0 ? ` · ${materialIds.length}` : '';
  const sections = <>
    <ConversationSheetSection first label={t(compact ? 'chatPanel.referenceMaterials' : 'chatPanel.referenceGroup')}>
      <div className={compact ? 'assistant-tool-rows' : 'flex flex-wrap items-center gap-1'}>
        <ChatReferencePicker compact={compact} selectedIds={materialIds} onSelect={chat.addMaterial} />
        {chat.context && <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size={compact ? 'bare' : 'sm'} type="button" data-testid="assistant-context-trigger"
              className={compact ? 'assistant-tool-row assistant-tool-indented' : undefined}
              title={chat.contextCleared ? t('chatPanel.noReference') : chat.context.label}>
              {compact ? <>
                <span className="assistant-tool-label">{t('chatPanel.referenceScope')}</span>
                <span className="assistant-tool-value">{referenceValue}{count}</span>
                <ChevronRight className="assistant-tool-chevron" aria-hidden="true" />
              </> : <span>{referenceLabel}{count}</span>}
            </Button>
          </PopoverTrigger>
          <PopoverContent data-assistant-floating side="top" aria-label={compact ? t('chatPanel.referenceScope') : undefined}
            onEscapeKeyDown={compact ? undefined : event => event.stopPropagation()}
            className="w-80 max-w-[calc(100vw-2rem)] p-3">
            <h3 className="mb-2 text-sm font-semibold">{t('chatPanel.referenceScope')}</h3>
            {chat.contextCleared ? <p className="py-1 text-xs text-muted-foreground">{t('chatPanel.noReference')}</p> : <ContextSummary context={chat.context} />}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" onClick={chat.pinContext}>{t('chatPanel.pinContext')}</Button>
              <Button size="sm" variant="ghost" disabled={chat.contextCleared && chat.attachments.length === 0} onClick={chat.clearContext}>{t('chatPanel.clearContext')}</Button>
            </div>
          </PopoverContent>
        </Popover>}
      </div>
    </ConversationSheetSection>
    <ConversationSheetSection label={t('chatPanel.generationGroup')}>
      <div className={compact ? 'assistant-tool-rows' : 'flex min-w-0 flex-wrap items-center gap-2'}>
        <ChatModelPicker compact={compact} settings={settings} identityId={identity} disabled={chat.busy || chat.modelSelectionSaving}
          subscriptionProfileId={chat.subscriptionProfileId} onSubscriptionPick={chat.setSubscriptionProfileId} onGenericPick={chat.setGenericModel}
          loading={chat.settingsLoading && !settings} loadFailed={chat.settingsLoadFailed} selectionError={chat.modelSelectionError} />
        <WebSearchToggle compact={compact} enabled={chat.webSearchEnabled} busy={chat.busy} onToggle={chat.setWebSearch} />
      </div>
    </ConversationSheetSection>
  </>;

  if (surface === 'anchored') {
    const boundary = trigger.current?.closest<HTMLElement>('[data-work-conversation]');
    return <PopoverContent data-assistant-floating className="assistant-input-tools assistant-input-tools-popover"
      side="top" align="start" sideOffset={9} collisionPadding={8} collisionBoundary={boundary ?? undefined} aria-labelledby={titleId}
      onCloseAutoFocus={event => { if (!canRestoreFocus?.()) event.preventDefault(); }}>
      <PanelHeader as="div" className="assistant-input-tools-heading"><h3 id={titleId}>{title}</h3></PanelHeader>
      {sections}
    </PopoverContent>;
  }
  return <ConversationSheet title={title} onClose={onClose} returnFocus={trigger} canRestoreFocus={canRestoreFocus}
    className={compact ? 'assistant-input-tools assistant-input-tools-bottom' : undefined}
    overlayClassName={compact ? 'assistant-input-tools-backdrop' : undefined}>
    {sections}
  </ConversationSheet>;
}
