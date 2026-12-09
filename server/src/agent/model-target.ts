import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { accountProof, SettingsService, type ModelConfig } from '../application/settings.js';

/** Durable run identity. No URL, key, query, or header. `accountProof` only matches inside Settings. */
export const runModelPinSchema = z.object({
  identityId: z.enum(['work', 'study']),
  source: z.enum(['api', 'kimi-code']),
  profileId: z.string().min(1).nullable(),
  model: z.string().min(1),
  contextWindow: z.number().int().nullable(),
  accountProof: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type RunModelPin = z.infer<typeof runModelPinSchema>;

/** What this HTTP turn will actually call. `pin` is safe to store; `config` stays in memory for the adapter. */
export type LiveSendTarget =
  | { kind: 'kimi'; profileId: string; contextWindow: number | null; pin: RunModelPin }
  | { kind: 'generic'; config: ModelConfig; contextWindow: number | null; pin: RunModelPin }
  | { kind: 'passthrough' };

function pinFor(identityId: 'work' | 'study', source: 'api' | 'kimi-code', profileId: string | null, config: ModelConfig, contextWindow: number | null): RunModelPin {
  return { identityId, source, profileId, model: config.model, contextWindow, accountProof: accountProof(config.baseUrl, config.apiKey) };
}

const unavailable = () => new DomainError('MODEL_TARGET_UNAVAILABLE', '所选模型配置不可用，请重新选择', 409);
const conflict = () => new DomainError('MODEL_SELECTION_CONFLICT', '这次请求的模型选择和已保存的不一致，没有改用其它账号', 409);

/**
 * Saved choice wins, including an explicit `{ source: 'api' }` inherit.
 * A client subscription id is consulted only when this identity has never saved a choice.
 * A missing or deleted explicit choice does not fall back to another account.
 */
export async function resolveLiveSendTarget(settings: SettingsService, identityId: 'work' | 'study', claimedProfileId?: string): Promise<LiveSendTarget> {
  const resolved = await settings.resolveAssistantTarget(identityId);
  if (resolved.savedSelection) {
    if (!resolved.description.available || !resolved.config) throw unavailable();
    if (resolved.savedSelection.source === 'kimi-code') {
      if (claimedProfileId && claimedProfileId !== resolved.savedSelection.profileId) throw conflict();
      const contextWindow = resolved.description.contextWindow;
      return { kind: 'kimi', profileId: resolved.savedSelection.profileId, contextWindow, pin: pinFor(identityId, 'kimi-code', resolved.savedSelection.profileId, resolved.config, contextWindow) };
    }
    if (claimedProfileId) throw conflict();
    const contextWindow = resolved.description.contextWindow;
    return { kind: 'generic', config: resolved.config, contextWindow, pin: pinFor(identityId, 'api', resolved.description.profileId, resolved.config, contextWindow) };
  }
  if (claimedProfileId) {
    const profile = await settings.subscriptionProfile(claimedProfileId);
    return { kind: 'kimi', profileId: profile.id, contextWindow: profile.contextWindow, pin: pinFor(identityId, 'kimi-code', profile.id, profile, profile.contextWindow) };
  }
  if (!resolved.config || !resolved.description.available) return { kind: 'passthrough' };
  const contextWindow = resolved.description.contextWindow;
  return { kind: 'generic', config: resolved.config, contextWindow, pin: pinFor(identityId, 'api', resolved.description.profileId, resolved.config, contextWindow) };
}
