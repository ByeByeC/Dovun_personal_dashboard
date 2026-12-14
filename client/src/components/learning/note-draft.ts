import type { LearningNode } from './learning-model.js';
import type { Command } from '@/lib/platform.js';
export type NoteFields = Pick<LearningNode, 'title' | 'detail' | 'status'>;
export type NoteDraft = NoteFields & { base: NoteFields; revision: number; pending?: { requestId: string; command: Command } };
export const noteFields = (node: NoteFields): NoteFields => ({ title: node.title, detail: node.detail, status: node.status });
export const freshDraft = (node: LearningNode): NoteDraft => ({ ...noteFields(node), base: noteFields(node), revision: node.revision });
export const draftDirty = (draft: NoteDraft) => (['title','detail','status'] as const).some(key => draft[key] !== draft.base[key]);
export function rebaseDraft(draft: NoteDraft, node: LearningNode): NoteDraft {
  const next = freshDraft(node);
  for (const key of ['title','detail','status'] as const) if (draft[key] !== draft.base[key]) next[key] = draft[key];
  return next;
}
const keyFor = (scope: string, id: string) => `dovun-learning-note-v1:${scope}:${id}`;
function parseNoteDraft(raw: string, id: string): NoteDraft | null {
  try {
    const value = JSON.parse(raw) as NoteDraft | null;
    if (value && Number.isInteger(value.revision) && value.revision > 0 && value.base && ['title','detail','status'].every(key => typeof value[key as keyof NoteFields] === 'string' && typeof value.base[key as keyof NoteFields] === 'string')) {
      const pending = value.pending;
      return { ...value, pending: pending?.command?.targetId === id && pending.command.kind === 'learning.node.update' && typeof pending.requestId === 'string' ? pending : undefined };
    }
  } catch { /* Invalid saved data must not prevent an editor from opening. */ }
  return null;
}
export function readNoteDraft(scope: string, node: LearningNode): NoteDraft {
  try { return parseNoteDraft(sessionStorage.getItem(keyFor(scope, node.id)) ?? 'null', node.id) ?? freshDraft(node); }
  catch { return freshDraft(node); }
}
export function storeNoteDraft(scope: string, id: string, draft: NoteDraft): boolean {
  try { if (draftDirty(draft) || draft.pending) sessionStorage.setItem(keyFor(scope,id), JSON.stringify(draft)); else sessionStorage.removeItem(keyFor(scope,id)); return true; } catch { return false; }
}

export const NOTE_DETAIL_LIMIT = 20_000;
const durablePrefix = (scope: string, id: string) => 'dovun-note-draft:' + JSON.stringify([scope, id]) + ':';
type StoredBranch = { key: string; raw: string; draft: NoteDraft };

export function noteDraftBranches(scope: string, node: LearningNode): StoredBranch[] {
  const prefix = durablePrefix(scope, node.id);
  const result: StoredBranch[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const draft = parseNoteDraft(raw, node.id);
      if (draft && (draftDirty(draft) || draft.pending)) result.push({ key, raw, draft });
    }
  } catch { /* Unavailable storage is reported by the first attempt to write. */ }
  return result;
}

export function openNoteDraft(scope: string, node: LearningNode) {
  const key = keyFor(scope, node.id);
  let legacy: { key: string; raw: string } | null = null;
  let legacyDraft: NoteDraft | null = null;
  try {
    const raw = sessionStorage.getItem(key);
    if (raw) {
      legacyDraft = parseNoteDraft(raw, node.id);
      if (legacyDraft) legacy = { key, raw };
    }
  } catch { /* Unavailable legacy storage must not prevent draft recovery. */ }

  const branches = noteDraftBranches(scope, node).filter((branch, index, all) => all.findIndex(other => other.raw === branch.raw) === index);
  // Recover one unambiguous branch automatically. Multiple competing branches remain selectable.
  const selected = branches.length === 1 ? branches[0] : undefined;
  return {
    draft: legacyDraft ?? selected?.draft ?? freshDraft(node),
    legacy,
    adopted: legacyDraft ? undefined : selected,
    key: durablePrefix(scope, node.id) + crypto.randomUUID(),
    branches: branches.filter(branch => legacyDraft || branch !== selected),
  };
}

export function persistNoteBranch(key: string, draft: NoteDraft, legacy?: { key: string; raw: string } | null, adopted?: StoredBranch) {
  try {
    if (draftDirty(draft) || draft.pending) localStorage.setItem(key, JSON.stringify(draft));
    else localStorage.removeItem(key);
  } catch { return false; }
  // Clearing the tab's original copy is safe only after the new copy has landed.
  if (legacy) {
    try { if (sessionStorage.getItem(legacy.key) === legacy.raw) sessionStorage.removeItem(legacy.key); }
    catch { /* The durable copy is authoritative; a stale legacy copy can be retried. */ }
  }
  // A reopened note takes over an unchanged recovery snapshot only after saving
  // its own copy. An intervening edit from another window remains a real branch.
  if (adopted && adopted.key !== key) {
    try { if (localStorage.getItem(adopted.key) === adopted.raw) localStorage.removeItem(adopted.key); }
    catch { /* Keeping the additional recovery copy is safe. */ }
  }
  return true;
}

const activeNoteFlush = new Map<string, () => boolean>();

export function registerNoteFlush(scope: string, flush: () => boolean) {
  activeNoteFlush.set(scope, flush);
  return () => { if (activeNoteFlush.get(scope) === flush) activeNoteFlush.delete(scope); };
}

export function flushNoteBeforeNavigation(scope: string) {
  return activeNoteFlush.get(scope)?.() ?? true;
}
