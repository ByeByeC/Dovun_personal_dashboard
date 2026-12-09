import { crc32 } from 'node:zlib';
import { asObject } from './harness-codex.js';
import { codexItems as items, codexText as text } from './harness-history.js';
import {
  HARNESS_MODELS, zcodePermissionMode, zcodeSessionModelSchema, type HarnessSettingsView, type ZCodeSessionModelView,
} from './harness-protocol.js';

/**
 * Read boundary for one Mac ZCode session.
 * The stock app-server worker returns its personal-provider catalogue through session/resume.
 * That catalogue is not the signed-in Desktop account catalogue: this process does not receive
 * the hosted Desktop Host's revisioned provider registry or authorization feed.
 * runtime/capabilities is not read here; those bits do not prove account auth or that catalogue.
 * The patched 4.0.0 account host is not a source for this view.
 */
export type ZCodeNativeModel = {
  id: string;
  provider: string;
  model: string;
  label: string;
  thought: string;
  levels: string[];
  defaultLevel: string;
};
export type ZCodeModelProbe = 'not-confirmed' | 'offline' | 'not-supported' | 'read';

export const zcodeModelOptionId = (provider: string, model: string) => [provider, model].map(encodeURIComponent).join('/');

export function zcodeSettingsRevision(modelId: string | null, thought: unknown, permissionMode: string | undefined, mode: 'default' | 'plan') {
  return crc32(Buffer.from(JSON.stringify(permissionMode ? [modelId, thought, permissionMode, mode] : [modelId, thought])));
}

/** Keep identifiers, labels and reasoning levels. Drop every other field from the native payload. */
export function parseZCodeModelCatalogue(settings: unknown): { supported: boolean; partial: boolean; models: ZCodeNativeModel[] } {
  const modelSettings = asObject(asObject(settings).model);
  if (!Array.isArray(modelSettings.available)) return { supported: false, partial: false, models: [] };
  const models: ZCodeNativeModel[] = [];
  const seen = new Set<string>();
  let partial = false;
  for (const entry of modelSettings.available) {
    const record = asObject(entry);
    const ref = asObject(record.ref);
    const provider = text(ref.providerId);
    const model = text(ref.modelId);
    const id = zcodeModelOptionId(provider, model);
    if (!provider || !model || id.length > 200 || seen.has(id)) {
      partial = true;
      continue;
    }
    seen.add(id);
    const label = (text(record.label).trim() || model).slice(0, 200);
    const reasoning = asObject(record.reasoning);
    const levels = [...new Set(items(reasoning.levels).map((level) => text(level.value)).filter(Boolean))].slice(0, 32);
    const preferred = text(asObject(ref.options).reasoningLevel) || text(reasoning.defaultLevel);
    const thought = levels.includes(preferred) ? preferred : levels[0] ?? '';
    const declared = text(reasoning.defaultLevel);
    const defaultLevel = levels.includes(declared) ? declared : thought;
    models.push({ id, provider, model, label, thought, levels, defaultLevel });
  }
  return { supported: true, partial, models };
}

/**
 * A successful stock read is partial: this route has no trusted Desktop host catalogue.
 * Unsupported is decided before old, unconfirmed, or offline, and before any work-mode list.
 */
export function deriveZCodeSessionModelStatus(input: {
  oldSnapshot: boolean;
  unconfirmed: boolean;
  probe: ZCodeModelProbe;
}): ZCodeSessionModelView['status'] {
  if (input.probe === 'not-supported') return 'not-supported';
  if (input.oldSnapshot) return 'old-snapshot';
  if (input.unconfirmed || input.probe === 'not-confirmed') return 'not-confirmed';
  if (input.probe === 'offline') return 'offline';
  return 'partial';
}

export function buildZCodeSessionSettings(input: {
  sessionId: string;
  config: Record<string, unknown>;
  models: readonly ZCodeNativeModel[];
  catalogAvailable: boolean;
  nativePermissions: boolean;
  status: ZCodeSessionModelView['status'];
  /** Work modes are offered only for a fresh partial read. Other statuses must not gain a default list. */
  offerModes: boolean;
}): HarnessSettingsView {
  const provider = text(input.config.provider);
  const model = text(input.config.model);
  const rawId = provider && model ? zcodeModelOptionId(provider, model) : '';
  const modelId = rawId && rawId.length <= 200 ? rawId : null;
  const thought = text(input.config.thought);
  const visible = [...input.models.slice(0, HARNESS_MODELS)];
  const selected = modelId ? input.models.find((item) => item.id === modelId) : undefined;
  if (selected && !visible.some((item) => item.id === selected.id)) {
    if (visible.length) visible[visible.length - 1] = selected;
    else visible.push(selected);
  }
  const permissionMode = input.nativePermissions ? zcodePermissionMode.safeParse(input.config.mode).data : undefined;
  const mode = permissionMode && input.config.planEnabled === true ? 'plan' as const : 'default' as const;
  const status = input.status === 'confirmed' ? 'partial' : input.status;
  const listModes = Boolean(permissionMode) && input.offerModes && status === 'partial';
  const parsedSession = zcodeSessionModelSchema.safeParse({
    sessionId: input.sessionId,
    route: 'stock-native',
    catalog: input.catalogAvailable ? 'personal-provider' : 'unavailable',
    desktopAccountCatalog: 'unavailable',
    blocker: 'missing-desktop-host-provider-registry',
    status,
  });
  return {
    model: modelId,
    revision: zcodeSettingsRevision(modelId, input.config.thought, permissionMode, mode),
    effort: modelId ? thought || null : null,
    mode,
    permission: 'workspace',
    models: visible.map(({ id, label, levels, defaultLevel }) => ({ id, label, efforts: levels, defaultEffort: defaultLevel || null })),
    planAvailable: Boolean(permissionMode),
    catalogAvailable: input.catalogAvailable,
    ...(permissionMode ? { permissionMode } : {}),
    ...(listModes ? { permissionModes: zcodePermissionMode.options.filter((value) => value !== 'edit' || permissionMode === 'edit') } : {}),
    ...(parsedSession.success ? { zcodeSession: parsedSession.data } : {}),
  };
}
