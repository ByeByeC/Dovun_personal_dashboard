import { workspaceKey } from './paired-workspace.js';
import { t } from '../i18n/index.js';
import type { FocusOnItem } from '../components/ui/focus-on.js';

export const focusOnStorageKey = workspaceKey('dovun.focusOn.v1');

export type FocusOnState = {
  items: FocusOnItem[];
  activeId: string;
};

type FocusOnStorage = Pick<Storage, 'getItem' | 'setItem'>;
type StoredFocusOnState = FocusOnState & { version: 1 };

function initialState(): FocusOnState {
  const items: FocusOnItem[] = [
    { id: 'result', text: t('app:focusOn.initialResult'), font: 'sans' },
    { id: 'perfect', text: t('app:focusOn.initialPerfect'), detail: t('app:focusOn.initialPerfectDetail'), font: 'serif' },
    { id: 'perspective', text: t('app:focusOn.initialPerspective'), font: 'sans' },
  ];
  return { items, activeId: 'perfect' };
}

function defaultStorage(): FocusOnStorage | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

function normalizeItems(value: unknown): FocusOnItem[] | null {
  if (!Array.isArray(value)) return null;
  const items: FocusOnItem[] = [];
  const ids = new Set<string>();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const item = candidate as Partial<FocusOnItem>;
    if (typeof item.id !== 'string' || !item.id || ids.has(item.id)
      || typeof item.text !== 'string' || !item.text.trim()
      || (item.detail !== undefined && typeof item.detail !== 'string')
      || (item.font !== undefined && item.font !== 'sans' && item.font !== 'serif')) continue;
    ids.add(item.id);
    items.push({ id: item.id, text: item.text, ...(item.detail !== undefined ? { detail: item.detail } : {}), font: item.font ?? 'sans' });
  }
  return items;
}

function normalizeState(state: FocusOnState): FocusOnState {
  const items = normalizeItems(state.items) ?? [];
  return { items, activeId: items.some(item => item.id === state.activeId) ? state.activeId : items[0]?.id ?? '' };
}

export function loadFocusOnState(storage: FocusOnStorage | undefined = defaultStorage()): FocusOnState {
  if (!storage) return initialState();
  try {
    const raw = storage.getItem(focusOnStorageKey);
    if (raw === null) return initialState();
    const parsed = JSON.parse(raw) as Partial<StoredFocusOnState> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== 1) return initialState();
    const items = normalizeItems(parsed.items);
    if (!items) return initialState();
    const activeId = typeof parsed.activeId === 'string' ? parsed.activeId : '';
    return { items, activeId: items.some(item => item.id === activeId) ? activeId : items[0]?.id ?? '' };
  } catch {
    return initialState();
  }
}

/** Returns the normalized session state even when browser storage is unavailable or full. */
export function saveFocusOnState(state: FocusOnState, storage: FocusOnStorage | undefined = defaultStorage()): FocusOnState {
  const next = normalizeState(state);
  try { storage?.setItem(focusOnStorageKey, JSON.stringify({ ...next, version: 1 } satisfies StoredFocusOnState)); } catch { /* Keep the returned session-only state. */ }
  return next;
}
