import { expect, it } from 'vitest';
import { withoutHarnessSyncZCodeSessionModel, zcodeSessionModelSchema, type HarnessSync } from './harness-protocol.js';
import {
  buildZCodeSessionSettings, deriveZCodeSessionModelStatus, parseZCodeModelCatalogue, zcodeSettingsRevision,
} from './harness-zcode-session-model.js';

const secret = 'fixture-secret-do-not-render';
const blocker = {
  route: 'stock-native' as const,
  desktopAccountCatalog: 'unavailable' as const,
  blocker: 'missing-desktop-host-provider-registry' as const,
};

function catalogueEntry(providerId: string, modelId: string, levels: string[], defaultLevel: string, label = modelId) {
  return {
    ref: { providerId, modelId, options: { reasoningLevel: defaultLevel } },
    label,
    reasoning: { defaultLevel, levels: levels.map((value) => ({ value })) },
  };
}

it('projects two different stock catalogues as partial personal lists, not a signed-in Desktop catalogue', () => {
  const glm = parseZCodeModelCatalogue({ model: { available: [
    catalogueEntry('glm', 'GLM-4.6', ['low', 'high'], 'high', 'GLM 4.6'),
    catalogueEntry('glm', 'GLM-4.5', ['medium'], 'medium', 'GLM 4.5'),
  ] } });
  expect(glm).toMatchObject({ supported: true, partial: false });
  const glmConfig = { provider: 'glm', model: 'GLM-4.6', thought: 'high', mode: 'guarded', planEnabled: false };
  const glmSettings = buildZCodeSessionSettings({
    sessionId: 'sess-glm-a', config: glmConfig, models: glm.models, catalogAvailable: true, nativePermissions: true,
    status: 'confirmed', offerModes: true,
  });
  expect(glmSettings).toEqual({
    model: 'glm/GLM-4.6',
    revision: zcodeSettingsRevision('glm/GLM-4.6', glmConfig.thought, 'guarded', 'default'),
    effort: 'high',
    mode: 'default',
    permission: 'workspace',
    models: [
      { id: 'glm/GLM-4.6', label: 'GLM 4.6', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'glm/GLM-4.5', label: 'GLM 4.5', efforts: ['medium'], defaultEffort: 'medium' },
    ],
    planAvailable: true,
    catalogAvailable: true,
    permissionMode: 'guarded',
    permissionModes: ['build', 'guarded', 'yolo'],
    zcodeSession: { sessionId: 'sess-glm-a', catalog: 'personal-provider', status: 'partial', ...blocker },
  });

  const openai = parseZCodeModelCatalogue({ model: { available: [
    catalogueEntry('openai', 'gpt-4.1', ['low', 'medium'], 'low', 'GPT-4.1'),
    catalogueEntry('openai', 'gpt-4.1-mini', ['high'], 'high', 'GPT-4.1 mini'),
  ] } });
  const openaiConfig = { provider: 'openai', model: 'gpt-4.1', thought: 'low', mode: 'build', planEnabled: true };
  const openaiSettings = buildZCodeSessionSettings({
    sessionId: 'sess-openai-b', config: openaiConfig, models: openai.models, catalogAvailable: true, nativePermissions: true,
    status: 'partial', offerModes: true,
  });
  expect(openaiSettings).toEqual({
    model: 'openai/gpt-4.1',
    revision: zcodeSettingsRevision('openai/gpt-4.1', openaiConfig.thought, 'build', 'plan'),
    effort: 'low',
    mode: 'plan',
    permission: 'workspace',
    models: [
      { id: 'openai/gpt-4.1', label: 'GPT-4.1', efforts: ['low', 'medium'], defaultEffort: 'low' },
      { id: 'openai/gpt-4.1-mini', label: 'GPT-4.1 mini', efforts: ['high'], defaultEffort: 'high' },
    ],
    planAvailable: true,
    catalogAvailable: true,
    permissionMode: 'build',
    permissionModes: ['build', 'guarded', 'yolo'],
    zcodeSession: { sessionId: 'sess-openai-b', catalog: 'personal-provider', status: 'partial', ...blocker },
  });
  expect(glmSettings).not.toEqual(openaiSettings);
  expect(zcodeSessionModelSchema.parse(glmSettings.zcodeSession)).toEqual(glmSettings.zcodeSession);
  expect(zcodeSessionModelSchema.parse(openaiSettings.zcodeSession)).toEqual(openaiSettings.zcodeSession);
  expect(glmSettings.zcodeSession?.status).not.toBe('confirmed');
});

it('drops secrets and does not turn an unsupported, offline, empty, or unknown mode into another work-mode list', () => {
  const parsed = parseZCodeModelCatalogue({
    capabilities: { desktopAccount: true, token: secret },
    desktopCatalog: [{ ref: { providerId: 'desktop', modelId: secret } }],
    model: { available: [
      {
        ref: { providerId: 'glm', modelId: 'GLM-4.6', apiKey: secret, options: { reasoningLevel: 'high' } },
        label: 'GLM 4.6',
        credentials: secret,
        reasoning: { defaultLevel: 'high', levels: [{ value: 'low' }, { value: 'high', token: secret }], headers: { Authorization: secret } },
      },
      { ref: { providerId: '', modelId: secret }, label: secret },
      { ref: { providerId: 'glm', modelId: 'GLM-4.6', apiKey: secret }, label: 'duplicate' },
    ] },
  });
  expect(parsed.partial).toBe(true);
  expect(parsed.models.map((model) => model.id)).toEqual(['glm/GLM-4.6']);
  const sanitized = buildZCodeSessionSettings({
    sessionId: 'sess-sanitized',
    config: { provider: 'glm', model: 'GLM-4.6', thought: 'high', mode: 'guarded', planEnabled: false, apiKey: secret },
    models: parsed.models, catalogAvailable: true, nativePermissions: true, status: 'partial', offerModes: true,
  });
  expect(JSON.stringify(sanitized)).not.toContain(secret);
  expect(JSON.stringify(sanitized)).not.toContain('desktopCatalog');
  expect(sanitized.models).toEqual([{ id: 'glm/GLM-4.6', label: 'GLM 4.6', efforts: ['low', 'high'], defaultEffort: 'high' }]);
  expect(sanitized.zcodeSession).toMatchObject({ catalog: 'personal-provider', status: 'partial', ...blocker });

  const unsupported = parseZCodeModelCatalogue({
    capabilities: { desktopAccount: true, token: secret },
    model: { desktopCatalog: [{ ref: { providerId: 'desktop', modelId: 'desktop-only-model', apiKey: secret } }] },
  });
  expect(unsupported).toEqual({ supported: false, partial: false, models: [] });
  const unsupportedSettings = buildZCodeSessionSettings({
    sessionId: 'sess-unsupported',
    config: { provider: 'glm', model: 'GLM-4.6', thought: 'high', mode: 'build', planEnabled: false, apiKey: secret },
    models: [], catalogAvailable: false, nativePermissions: true, status: 'not-supported', offerModes: true,
  });
  expect(unsupportedSettings.permissionModes).toBeUndefined();
  expect(unsupportedSettings.permissionMode).toBe('build');
  expect(unsupportedSettings.models).toEqual([]);
  expect(unsupportedSettings.model).toBe('glm/GLM-4.6');
  expect(unsupportedSettings.zcodeSession).toMatchObject({ catalog: 'unavailable', status: 'not-supported', ...blocker });
  expect(JSON.stringify(unsupportedSettings)).not.toContain(secret);
  expect(JSON.stringify(unsupportedSettings)).not.toContain('desktop-only-model');

  const offline = buildZCodeSessionSettings({
    sessionId: 'sess-offline',
    config: { provider: 'glm', model: 'GLM-4.6', thought: 'high', mode: 'guarded', planEnabled: false },
    models: [], catalogAvailable: false, nativePermissions: true, status: 'offline', offerModes: true,
  });
  expect(offline).toMatchObject({
    model: 'glm/GLM-4.6', models: [], catalogAvailable: false, permissionMode: 'guarded', effort: 'high',
    zcodeSession: { catalog: 'unavailable', status: 'offline', ...blocker },
  });
  expect(offline.permissionModes).toBeUndefined();

  const auto = buildZCodeSessionSettings({
    sessionId: 'sess-auto',
    config: { provider: 'glm', model: 'GLM-4.6', thought: 'high', mode: 'auto', planEnabled: true },
    models: parsed.models, catalogAvailable: true, nativePermissions: true, status: 'partial', offerModes: true,
  });
  expect(auto.permissionMode).toBeUndefined();
  expect(auto.permissionModes).toBeUndefined();
  expect(auto.mode).toBe('default');

  const empty = parseZCodeModelCatalogue({ model: { available: [] } });
  expect(empty).toEqual({ supported: true, partial: false, models: [] });
  const emptySettings = buildZCodeSessionSettings({
    sessionId: 'sess-empty', config: { mode: 'build', planEnabled: false }, models: [], catalogAvailable: true,
    nativePermissions: true, status: 'confirmed', offerModes: true,
  });
  expect(emptySettings).toMatchObject({
    model: null, models: [], catalogAvailable: true, permissionMode: 'build', permissionModes: ['build', 'guarded', 'yolo'],
    zcodeSession: { catalog: 'personal-provider', status: 'partial', ...blocker },
  });
  expect(emptySettings.permissionModes).not.toEqual(expect.arrayContaining(['acceptEdits', 'bypassPermissions']));

  const edit = buildZCodeSessionSettings({
    sessionId: 'sess-edit', config: { mode: 'edit', planEnabled: false }, models: [], catalogAvailable: true,
    nativePermissions: true, status: 'partial', offerModes: true,
  });
  expect(edit.permissionModes).toEqual(['build', 'edit', 'guarded', 'yolo']);

  expect(deriveZCodeSessionModelStatus({ probe: 'not-supported', oldSnapshot: true, unconfirmed: true })).toBe('not-supported');
  expect(deriveZCodeSessionModelStatus({ probe: 'read', oldSnapshot: true, unconfirmed: true })).toBe('old-snapshot');
  expect(deriveZCodeSessionModelStatus({ probe: 'offline', oldSnapshot: false, unconfirmed: true })).toBe('not-confirmed');
  expect(deriveZCodeSessionModelStatus({ probe: 'not-confirmed', oldSnapshot: false, unconfirmed: false })).toBe('not-confirmed');
  expect(deriveZCodeSessionModelStatus({ probe: 'offline', oldSnapshot: false, unconfirmed: false })).toBe('offline');
  expect(deriveZCodeSessionModelStatus({ probe: 'read', oldSnapshot: false, unconfirmed: false })).toBe('partial');
});

it('drops only ZCode session metadata for a strict older relay', () => {
  const settings = buildZCodeSessionSettings({
    sessionId: 'sess-original', config: { provider: 'fixture', model: 'model-a', thought: 'high', mode: 'guarded' },
    models: [], catalogAvailable: true, nativePermissions: true, status: 'partial', offerModes: true,
  });
  const message = { id: 'message-a', turnId: 'turn-a', role: 'user' as const, text: 'Continue original chat' };
  const { zcodeSession, ...legacySettings } = settings;
  expect(zcodeSession).toMatchObject({ sessionId: 'sess-original', status: 'partial' });
  const batch = {
    type: 'events', epoch: 1, events: [
      { seq: 1, event: { kind: 'message', message } },
      { seq: 2, event: { kind: 'settings', settings } },
    ],
  } satisfies HarnessSync;
  expect(withoutHarnessSyncZCodeSessionModel(batch)).toEqual({
    ...batch, events: [batch.events[0], { seq: 2, event: { kind: 'settings', settings: legacySettings } }],
  });
  expect(batch.events[1].event).toHaveProperty('settings.zcodeSession', zcodeSession);
  const snapshot = {
    type: 'snapshot', epoch: 1, seq: 2, threadId: 'sess-original',
    view: { messages: [message], approvals: [], turn: null, error: null, settings },
  } satisfies HarnessSync;
  expect(withoutHarnessSyncZCodeSessionModel(snapshot)).toEqual({
    ...snapshot, view: { ...snapshot.view, settings: legacySettings },
  });
});
