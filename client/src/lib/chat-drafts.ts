import type { ChatContextV2, ChatContextV3 } from '../../../server/src/domain/chat-context.js';
import { validateChatComposer, type ChatComposerSnapshot, type ComposerRestore } from './chat-storage.js';

export type ChatIdentity = 'work' | 'study';
type StoredDraft = { revision: string; snapshot: ChatComposerSnapshot };
type StagedDraft = StoredDraft & { base: string | null };
type DraftLock = (name: string, write: () => void) => Promise<void>;
const tabKey = (scope: string, field: string) => `dovun.chat:${JSON.stringify([scope, field])}`;

export function readChatTab(scope: string | undefined, field: string, tab?: Storage) {
  try { return scope ? (tab ?? sessionStorage).getItem(tabKey(scope, field)) : null; } catch { return null; }
}

function safeContext<T extends ChatContextV2 | ChatContextV3>(context: T): T {
  return { ...context, referencedApprovalId: null, ...(context.schemaVersion === 3 ? { attachments: [] } : {}) };
}

function safeSnapshot(snapshot: ChatComposerSnapshot): ChatComposerSnapshot {
  const reference = (value: ChatComposerSnapshot['referencedApproval']) => value ? { id: value.id, title: '' } : null;
  return {
    ...snapshot, attachments: [], pinnedContext: snapshot.pinnedContext && safeContext(snapshot.pinnedContext),
    referencedApproval: reference(snapshot.referencedApproval),
    refusedRequest: snapshot.refusedRequest && {
      ...snapshot.refusedRequest, context: safeContext(snapshot.refusedRequest.context), reference: reference(snapshot.refusedRequest.reference),
    },
  };
}

export function sameStoredChatDraft(first: ChatComposerSnapshot, second: ChatComposerSnapshot) {
  return JSON.stringify(safeSnapshot(first)) === JSON.stringify(safeSnapshot(second));
}

/** Shared drafts advance with a compare-and-write under a browser lock. Each tab
 * stages its own edits first, so reload and conflicting tabs retain their input. */
export function createChatDrafts(scope: string | undefined, options: {
  shared: Storage;
  tab: Storage;
  legacy: (identity: ChatIdentity) => ComposerRestore;
  lock?: DraftLock;
  newId?: () => string;
}) {
  const { shared, tab, legacy, lock, newId = () => crypto.randomUUID() } = options;
  const scoped = (field: string) => tabKey(scope ?? '', field);
  const readTab = (field: string) => readChatTab(scope, field, tab);
  const writeTab = (field: string, value: string) => { try { if (scope) tab.setItem(scoped(field), value); } catch { /* Storage can be unavailable. */ } };
  const temporary = new Map<ChatIdentity, string>();
  const keyFor = (identity: ChatIdentity, conversationId: string) => {
    if (conversationId) return scoped(`draft:${JSON.stringify([identity, 'conversation', conversationId])}`);
    let id = temporary.get(identity) ?? readTab(`temporary:${identity}`);
    if (!id) { id = newId(); writeTab(`temporary:${identity}`, id); }
    temporary.set(identity, id);
    return scoped(`draft:${JSON.stringify([identity, 'temporary', id])}`);
  };
  const stagedKey = (key: string) => `${key}:staged`;
  const readRecord = (from: Storage, key: string, conversationId: string): StagedDraft | null => {
    const raw = from.getItem(key);
    if (!raw) return null;
    const value = JSON.parse(raw);
    const { snapshot } = validateChatComposer(value.snapshot);
    if (typeof value.revision !== 'string' || !snapshot || snapshot.conversationId !== conversationId) throw new Error('Unrecognized chat draft');
    return { revision: value.revision, base: typeof value.base === 'string' ? value.base : null, snapshot: safeSnapshot(snapshot) };
  };
  const expected = new Map<string, string | null>();
  const queued = new Map<string, Promise<unknown>>();
  const known = new Map<string, string>();

  const read = (identity: ChatIdentity, conversationId: string, options: { legacy?: boolean } = {}): ComposerRestore => {
    if (!scope) return { snapshot: null, unavailable: true, incomplete: false };
    try {
      const key = keyFor(identity, conversationId);
      const currentKey = stagedKey(key);
      const staged = readRecord(tab, currentKey, conversationId);
      // A staged edit is usable even when shared storage is unavailable.
      if (staged) {
        if (!queued.has(key)) expected.set(key, staged.base);
        return { snapshot: staged.snapshot, unavailable: false, incomplete: false };
      }
      // Older clients published temporary drafts under the private tab pointer.
      const common = readRecord(shared, key, conversationId);
      // A tab may reopen a draft while its previous writer is waiting for the lock.
      if (!queued.has(key)) expected.set(key, common?.revision ?? null);
      if (common) {
        known.set(key, JSON.stringify(common.snapshot));
        return { snapshot: common.snapshot, unavailable: false, incomplete: false };
      }
      // A legacy empty ID has neither conversation nor tab ownership; the composer's
      // initial restore may still read the last legacy snapshot explicitly.
      if (!conversationId) return { snapshot: null, unavailable: false, incomplete: false };
      if (options.legacy === false) return { snapshot: null, unavailable: false, incomplete: false };
      const old = legacy(identity);
      if (old.snapshot?.conversationId !== conversationId) return { ...old, snapshot: null };
      return { ...old, snapshot: old.snapshot && safeSnapshot(old.snapshot) };
    } catch { return { snapshot: null, unavailable: true, incomplete: false }; }
  };

  const stage = (identity: ChatIdentity, value: ChatComposerSnapshot): Promise<'saved' | 'tab-only'> => {
    if (!scope) throw new Error('Authenticated chat scope unavailable');
    const key = keyFor(identity, value.conversationId);
    const snapshot = safeSnapshot(value);
    const serialized = JSON.stringify(snapshot);
    const revision = newId();
    const last = queued.get(key);
    const staged: StagedDraft = { revision, snapshot, base: expected.get(key) ?? null };
    if (known.get(key) === serialized && !last && !tab.getItem(stagedKey(key))) return Promise.resolve('saved');
    tab.setItem(stagedKey(key), JSON.stringify(staged));
    if (!value.conversationId) return Promise.resolve('saved');
    const save = async (): Promise<'saved' | 'tab-only'> => {
      if (!lock) return 'tab-only';
      let outcome: 'saved' | 'tab-only' = 'tab-only';
      await lock(key, () => {
        const common = readRecord(shared, key, value.conversationId);
        const latestStaged = readRecord(tab, stagedKey(key), value.conversationId);
        const same = JSON.stringify(common?.snapshot) === serialized;
        if (!same && (common?.revision ?? null) !== (expected.get(key) ?? null)) return;
        if (!same) shared.setItem(key, JSON.stringify({ revision, snapshot } satisfies StoredDraft));
        const committed = same ? common?.revision ?? null : revision;
        expected.set(key, committed);
        known.set(key, serialized);
        if (latestStaged?.revision === revision) tab.removeItem(stagedKey(key));
        else if (latestStaged) tab.setItem(stagedKey(key), JSON.stringify({ ...latestStaged, base: committed }));
        outcome = 'saved';
      });
      return outcome;
    };
    const result = (last ?? Promise.resolve()).then(save, save);
    queued.set(key, result);
    const retire = () => { if (queued.get(key) === result) queued.delete(key); };
    void result.then(retire, retire);
    return result;
  };
  const write = (identity: ChatIdentity, value: ChatComposerSnapshot) => {
    try { return stage(identity, value); } catch (error) { return Promise.reject(error); }
  };

  return {
    read, write, readTab, writeTab, keyFor,
    promote(identity: ChatIdentity, conversationId: string, snapshot: ChatComposerSnapshot, assign?: () => void) {
      const key = keyFor(identity, conversationId);
      expected.set(key, null);
      const result = stage(identity, { ...snapshot, conversationId });
      // Commit the pending record and pointer only after the composer is safe.
      // A failed handoff leaves both the original draft and pending key reachable.
      try { assign?.(); }
      catch (error) { void result.catch(() => {}); throw error; }
      const next = newId();
      temporary.set(identity, next);
      writeTab(`temporary:${identity}`, next);
      return result;
    },
  };
}
