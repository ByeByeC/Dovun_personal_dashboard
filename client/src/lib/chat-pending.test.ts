import { describe, expect, it } from 'vitest';
import { buildChatContext } from './chat-context.js';
import { createChatDrafts, type ChatIdentity } from './chat-drafts.js';
import { createChatPending } from './chat-pending.js';
import { createChatStorage } from './chat-storage.js';

class MemoryStorage extends Map<string, string> implements Storage {
  get length() { return this.size; }
  getItem(key: string) { return this.get(key) ?? null; }
  setItem(key: string, value: string) { this.set(key, value); }
  removeItem(key: string) { this.delete(key); }
  key(index: number) { return [...this.keys()][index] ?? null; }
}
const body = (requestKey: string, conversationId?: string, identityId: ChatIdentity = 'work') =>
  JSON.stringify({ requestKey, conversationId, identityId, message: requestKey, context: buildChatContext({ page: 'today', taskId: '', topicId: '' }) });

function fixture() {
  const shared = new MemoryStorage();
  let seq = 0;
  const make = (tab = new MemoryStorage(), scope = 'owner/A') => {
    const old = createChatStorage(scope, shared);
    const drafts = createChatDrafts(scope, { tab, shared, newId: () => String(++seq), legacy: old.readComposer });
    return { ...createChatPending(scope, tab, shared, old), old, slot: drafts.keyFor };
  };
  return { make };
}

describe('pending chat request storage', () => {
  it('isolates same-conversation tabs, other conversations, identities and workspaces', () => {
    const { make } = fixture();
    const tab = new MemoryStorage();
    const a = make(tab);
    const value = { slot: a.slot('work', '1'), key: 'sent', body: body('sent', '1'), identity: 'work' as const, conversationId: '1' };
    a.write(value);
    const reload = make(tab);
    expect(reload.read(reload.slot('work', '1'), 'work', '1')).toEqual(value);
    const other = make();
    const otherScope = make(tab, 'owner/B');
    expect(other.read(other.slot('work', '1'), 'work', '1')).toBeNull();
    expect(a.read(a.slot('work', '2'), 'work', '2')).toBeNull();
    expect(a.read(a.slot('study', '1'), 'study', '1')).toBeNull();
    expect(otherScope.read(otherScope.slot('work', '1'), 'work', '1')).toBeNull();
  });

  it('moves the private pending record without rewriting the exact replay body', () => {
    const { make } = fixture();
    const a = make();
    const temporary = a.slot('work', '');
    const assigned = a.slot('work', 'assigned');
    const value = { slot: temporary, key: 'sent', body: body('sent'), identity: 'work' as const, conversationId: '' };
    a.write(value);
    const next = a.promote(value, assigned, 'assigned');
    expect(a.read(temporary, 'work', '')).toBeNull();
    expect(a.read(assigned, 'work', 'assigned')).toEqual({ ...next, body: value.body });
    expect(() => a.write({ ...next, key: 'newer', body: body('newer', 'assigned') })).toThrow();
    a.clear(next);
    a.write({ ...next, key: 'newer', body: body('newer', 'assigned') });
    a.clear(next);
    expect(a.read(assigned, 'work', 'assigned')?.key).toBe('newer');
  });

  it('matches legacy ownership explicitly and preserves a newer shared pair when retiring the old request', () => {
    const { make } = fixture();
    const a = make();
    a.old.set('pendingRequestKey', 'old');
    a.old.set('pendingRequestBody', body('old'));
    expect(a.legacyCandidate(a.slot('work', ''), 'work', '')).toBeNull();
    expect(a.legacyCandidate(a.slot('work', 'A'), 'work', 'A')).toBeNull();
    a.old.set('pendingRequestBody', body('torn', 'A'));
    expect(a.legacyCandidate(a.slot('work', 'A'), 'work', 'A')).toBeNull();
    a.old.set('pendingRequestBody', body('old', 'A'));
    expect(a.legacyCandidate(a.slot('study', 'A'), 'study', 'A')).toBeNull();
    expect(a.legacyCandidate(a.slot('work', 'B'), 'work', 'B')).toBeNull();
    const owned = a.legacyCandidate(a.slot('work', 'A'), 'work', 'A')!;
    expect(owned.key).toBe('old');
    a.write(owned);
    const b = make();
    b.old.set('pendingRequestKey', 'newer');
    b.old.set('pendingRequestBody', body('newer', 'B'));
    a.clear(owned);
    expect(a.read(owned.slot, 'work', 'A')).toBeNull();
    expect(b.legacyCandidate(b.slot('work', 'B'), 'work', 'B')?.key).toBe('newer');
    b.old.set('pendingRequestKey', 'old');
    b.old.set('pendingRequestBody', owned.body);
    expect(b.legacyCandidate(owned.slot, 'work', 'A')).toBeNull();
    expect(b.old.get('pendingRequestBody')).toBe(owned.body);
  });
});
