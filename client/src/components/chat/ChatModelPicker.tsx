import { useState } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ModelPicker } from '@/components/settings/ModelPicker.js';
import { Button } from '@/components/ui/button.js';
import type { Settings } from '@/lib/api.js';
import { legacyGenericModel, modelSelectionProblem } from '@/lib/model-selection.js';
import { cn } from 'cn';

type ChatModelPickerProps = {
  settings?: Settings;
  identityId: 'work' | 'study';
  disabled?: boolean;
  subscriptionProfileId?: string | null;
  onSubscriptionPick: (id: string) => void;
  /** Same per-identity save as inherit and Kimi. The picker does not write settings itself. */
  onGenericPick: (profileId: string, model: string) => Promise<boolean> | void;
  compact?: boolean;
  loading?: boolean;
  loadFailed?: boolean;
  selectionError?: string;
};

type ModelStatusState = {
  /** The server settings (and therefore the saved selection) are still loading. */
  loading?: boolean;
  /** The last settings read failed and nothing cached can resolve the saved selection. */
  loadFailed?: boolean;
  /** The explicit choice could not be saved, so sending stays blocked. */
  selectionError?: string;
};

export function chatNextModelStatus(settings: Settings | undefined, identityId: 'work' | 'study', subscriptionProfileId: string | null | undefined, t: TFunction, state: ModelStatusState = {}) {
  const serverTarget = settings?.assistantTargets?.[identityId];
  const selected = settings?.profiles?.find(profile => profile.source === 'kimi-code' && profile.id === subscriptionProfileId);
  const needsChoice = subscriptionProfileId === null;
  const resolved = legacyGenericModel(settings, identityId);
  const genericTarget = resolved ? `${t('settings:modelSettings.generic')} · ${resolved.model}` : t('settings:modelSettings.noUsableModel');
  if (state.loadFailed) return { label: t('settings:modelSettings.selectionLoadFailed'), resolved, genericTarget, modelName: undefined };
  if (state.loading) return { label: t('settings:modelSettings.selectionLoading'), resolved, genericTarget, modelName: undefined };
  if (state.selectionError) return { label: t('settings:modelSettings.selectionSaveFailed'), resolved, genericTarget, modelName: undefined };
  if (needsChoice) return { label: t('settings:modelSettings.nextModel', { target: t('settings:modelSettings.chooseProfile') }), resolved, genericTarget, modelName: undefined };
  if (serverTarget) {
    const target = serverTarget.available && serverTarget.model
      ? serverTarget.source === 'kimi-code'
        ? `${t('settings:modelSettings.subscription')} · ${serverTarget.profileName ?? selected?.name ?? ''} · ${serverTarget.model}`
        : serverTarget.profileName && !serverTarget.inherited
          ? `${t('settings:modelSettings.generic')} · ${serverTarget.profileName} · ${serverTarget.model}`
          : `${t('settings:modelSettings.generic')} · ${serverTarget.model}`
      : t(modelSelectionProblem(settings, identityId, subscriptionProfileId ?? '') === 'not-configured'
        ? 'settings:modelSettings.noUsableModel' : 'settings:modelSettings.selectionMissing');
    return { label: t('settings:modelSettings.nextModel', { target }), resolved, genericTarget, modelName: serverTarget.available ? serverTarget.model ?? undefined : undefined };
  }
  const target = needsChoice ? t('settings:modelSettings.chooseProfile') : subscriptionProfileId
    ? selected ? `${t('settings:modelSettings.subscription')} · ${selected.name} · ${selected.model}` : t('settings:modelSettings.selectionMissing')
    : genericTarget;
  const modelName = needsChoice ? undefined : subscriptionProfileId ? selected?.model : resolved?.model;
  return { label: t('settings:modelSettings.nextModel', { target }), resolved, genericTarget, modelName };
}

export function ChatModelPicker({ settings, identityId, disabled, subscriptionProfileId, onSubscriptionPick, onGenericPick, compact, loading, loadFailed, selectionError }: ChatModelPickerProps) {
  const { t } = useTranslation('chat');
  const profiles = settings?.profiles ?? [];
  const genericProfiles = profiles.filter(profile => !profile.source || profile.source === 'api');
  const subscriptions = profiles.filter(profile => profile.source === 'kimi-code');
  const serverTarget = settings?.assistantTargets?.[identityId];
  const { label, resolved, genericTarget, modelName } = chatNextModelStatus(settings, identityId, subscriptionProfileId, t, { loading, loadFailed, selectionError });
  const needsChoice = subscriptionProfileId === null;
  const genericSelected = needsChoice ? false : serverTarget
    ? Boolean(serverTarget.available && serverTarget.source === 'api' && serverTarget.inherited)
    : Boolean(resolved && subscriptionProfileId !== null && !subscriptionProfileId);
  const [manualBrowseId, setManualBrowseId] = useState<string | null>(null);
  const [browseIdentity, setBrowseIdentity] = useState(identityId);
  if (browseIdentity !== identityId) {
    setBrowseIdentity(identityId);
    setManualBrowseId(null);
  }
  const identityProfileId = serverTarget?.source === 'api' && serverTarget.profileId && genericProfiles.some(profile => profile.id === serverTarget.profileId)
    ? serverTarget.profileId
    : null;
  const activeProfileId = genericProfiles.some(profile => profile.id === settings?.activeProfileId) ? settings?.activeProfileId ?? null : null;
  const browseProfileId = browseIdentity === identityId ? manualBrowseId ?? identityProfileId ?? activeProfileId : identityProfileId ?? activeProfileId;
  const browsed = genericProfiles.find(profile => profile.id === browseProfileId);
  const optionClass = 'h-auto min-h-9 w-full min-w-0 justify-start whitespace-normal text-left';
  const compactLabel = <>
    <span className="assistant-tool-label">{t('chatPanel.model')}</span>
    <span className="assistant-tool-value">{modelName ?? '—'}</span>
    <ChevronRight className="assistant-tool-chevron" aria-hidden="true" />
  </>;
  if (!genericProfiles.length && !subscriptions.length && !subscriptionProfileId) {
    return compact ? <div className="assistant-tool-row assistant-tool-indented" title={label}>{compactLabel}</div>
      : <span className="min-w-0 break-words px-2">{label}</span>;
  }
  const catalogValue = !needsChoice && serverTarget?.available && serverTarget.source === 'api' && serverTarget.profileId === browsed?.id ? serverTarget.model ?? '' : '';
  return <ModelPicker side="top" layerLabel={compact ? t('chatPanel.switchModel') : undefined} baseUrl={browsed?.baseUrl} profileId={browsed?.id} value={catalogValue}
    allowCustom={false} configuredModel={browsed?.model} showCatalog={Boolean(browsed)}
    profileOptions={close => (
      <div className="space-y-1 p-2" role="group" aria-label={t('settings:modelSettings.source')}>
        <Button type="button" variant="row" className={optionClass} aria-pressed={genericSelected} disabled={!resolved && !serverTarget?.available} onClick={() => { onSubscriptionPick(''); close(); }}>
          <Check className={cn('size-3.5 shrink-0', genericSelected ? 'text-primary' : 'invisible')} aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{genericTarget}</span>
        </Button>
        {genericProfiles.map(profile => {
          const browsing = profile.id === browseProfileId;
          return <Button key={profile.id} type="button" variant="row" className={optionClass} aria-pressed={browsing} onClick={() => setManualBrowseId(profile.id)}>
            <Check className={cn('size-3.5 shrink-0', browsing ? 'text-primary' : 'invisible')} aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{t('settings:modelSettings.generic')} · {profile.name} · {profile.model}</span>
          </Button>;
        })}
        {subscriptions.map(profile => {
          const current = needsChoice ? false : serverTarget ? Boolean(serverTarget.available && serverTarget.source === 'kimi-code' && serverTarget.profileId === profile.id) : profile.id === subscriptionProfileId;
          return <Button key={profile.id} type="button" variant="row" className={optionClass} aria-pressed={current} onClick={() => { onSubscriptionPick(profile.id); close(); }}>
            <Check className={cn('size-3.5 shrink-0', current ? 'text-primary' : 'invisible')} aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{t('settings:modelSettings.subscription')} · {profile.name} · {profile.model}</span>
          </Button>;
        })}
      </div>
    )} onPick={(model) => { if (browsed) void onGenericPick(browsed.id, model); }}>
    <Button type="button" variant={compact ? 'ghost' : 'plain'} size="bare" className={compact ? 'assistant-tool-row assistant-tool-indented' : 'assistant-context-trigger min-w-0 max-w-full'}
      data-testid="assistant-model-trigger" disabled={disabled} title={compact ? modelName ?? label : label} aria-label={t('chatPanel.switchModel')}>
      {compact ? compactLabel : <><span className="min-w-0 whitespace-normal break-words text-left">{label}</span><ChevronDown className="size-3 shrink-0" /></>}
    </Button>
  </ModelPicker>;
}
