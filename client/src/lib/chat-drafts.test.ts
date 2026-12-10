import { describe, expect, it } from 'vitest';
import { createChatDrafts } from './chat-drafts.js';
import { createChatStorage, type ChatComposerSnapshot } from './chat-storage.js';

class MemoryStorage extends Map<string, string> implements Storage {
  get length() { return this.size; }
  getItem(key: string) { return this.get(key) ?? null; }
  setItem(key: string, value: string) { this.set(key, value); }
  removeItem(key: string) { this.delete(key); }
  key(index: number) { return [...this.keys()][index] ?? null; }
}

const draft = (conversationId: string, input: string): ChatComposerSnapshot => ({
  schemaVersion: 1, conversationId, input, pinnedContext: null, referencedApproval: null,
  attachments: [], refusedRequest: null, webSearchEnabled: false, webSearchPending: false,
});

function fixture() {
  const shared = new MemoryStorage();
  let id = 0;
  const make = (tab = new MemoryStorage(), scope = 'account/workspace', withLock = true) => createChatDrafts(scope, {
    shared, tab, legacy: createChatStorage(scope, shared).readComposer,
    newId: () => String(++id), lock: withLock ? async (_name, write) => { write(); } : undefined,
  });
  return { shared, make };
}

describe('conversation draft slots', () => {
  it('reopens inactive A and B after a reload and keeps their identity and workspace separate', async () => {
    const { make } = fixture();
    const tab = new MemoryStorage();
    const drafts = make(tab);
    await drafts.write('work', draft('A', 'A text'));
    await drafts.write('work', draft('B', 'B text'));
    await drafts.write('study', draft('A', 'Study text'));
    drafts.writeTab('active:work', 'B');

    const reloaded = make(tab);
    expect(reloaded.readTab('active:work')).toBe('B');
    expect(reloaded.read('work', 'A').snapshot?.input).toBe('A text');
    expect(reloaded.read('work', 'B').snapshot?.input).toBe('B text');
    expect(reloaded.read('study', 'A').snapshot?.input).toBe('Study text');
    expect(make(tab, 'another-account/workspace').read('work', 'A').snapshot).toBeNull();
    expect(make(tab, 'account/another-workspace').read('work', 'A').snapshot).toBeNull();
  });

  it('stages an unassigned draft, then promotes the live text into its assigned conversation', async () => {
    const { make } = fixture();
    const tab = new MemoryStorage();
    await make(tab).write('work', draft('', 'first'));
    const reloaded = make(tab);
    expect(reloaded.read('work', '').snapshot?.input).toBe('first');
    await reloaded.promote('work', 'new-conversation', draft('', 'typed while waiting'));
    const next = make(tab);
    expect(next.read('work', '').snapshot).toBeNull();
    expect(next.read('work', 'new-conversation').snapshot?.input).toBe('typed while waiting');
  });

  it('retains a conflicting edit in its own tab without replacing the newer shared draft', async () => {
    const { make } = fixture();
    await make().write('work', draft('A', 'baseline'));
    const tab = new MemoryStorage();
    const older = make(tab), newer = make();
    older.read('work', 'A');
    newer.read('work', 'A');
    await newer.write('work', draft('A', 'newer edit'));
    expect(await older.write('work', draft('A', 'older tab edit'))).toBe('tab-only');
    expect(make(tab).read('work', 'A').snapshot?.input).toBe('older tab edit');
    expect(make().read('work', 'A').snapshot?.input).toBe('newer edit');

    const isolated = new MemoryStorage();
    expect(await make(isolated, 'account/workspace', false).write('work', draft('A', 'no lock'))).toBe('tab-only');
    expect(make(isolated).read('work', 'A').snapshot?.input).toBe('no lock');
    expect(make().read('work', 'A').snapshot?.input).toBe('newer edit');
  });

  it('migrates the only matching legacy slot and omits attachment bodies and approval details from the new records', async () => {
    const { shared, make } = fixture();
    const original: ChatComposerSnapshot = {
      ...draft('A', 'legacy body'), referencedApproval: { id: 'approval-a', title: 'server title' },
      attachments: [{ id: 'file', kind: 'draft', title: 'Old attachment', text: 'legacy attachment bytes', unsaved: true }],
    };
    const old = createChatStorage('account/workspace', shared);
    old.writeComposer('work', original);
    const store = make();
    expect(store.read('work', 'B').snapshot).toBeNull();
    const migrated = store.read('work', 'A').snapshot;
    expect(migrated).toMatchObject({ input: 'legacy body', attachments: [], referencedApproval: { id: 'approval-a', title: '' } });
    if (!migrated) throw new Error('Expected to migrate legacy draft');
    await store.write('work', migrated);
    expect(old.readComposer('work').snapshot).toEqual(original);
    expect([...shared.entries()].filter(([key]) => key.includes('draft:')).map(([, value]) => value).join('')).not.toMatch(/legacy attachment bytes|server title/);
  });
});
