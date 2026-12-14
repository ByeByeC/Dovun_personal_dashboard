import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LearningNode } from './learning-model.js';
import { noteDraftBranches, openNoteDraft, persistNoteBranch, type NoteDraft } from './note-draft.js';

const node = { id: 'n1', title: 'Note', detail: 'base', status: 'learning', revision: 2 } as LearningNode;
const draft: NoteDraft = {
  title: node.title, detail: 'text\n\n\n', status: node.status,
  base: { title: node.title, detail: node.detail, status: node.status }, revision: 2,
  pending: { requestId: 'pending-1', command: { kind: 'learning.node.update', targetId: node.id, expectedRevision: 2, input: { detail: 'text\n\n\n' } } },
};

function storage() {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe('note draft recovery', () => {
  beforeEach(() => { vi.stubGlobal('sessionStorage', storage()); vi.stubGlobal('localStorage', storage()); });
  afterEach(() => vi.unstubAllGlobals());

  it('writes the complete pending draft before clearing its unchanged legacy record', () => {
    const key = 'dovun-learning-note-v1:owner:n1';
    sessionStorage.setItem(key, JSON.stringify(draft));
    const recovery = openNoteDraft('owner', node);
    expect(recovery.draft).toEqual(draft);
    expect(persistNoteBranch(recovery.key, recovery.draft, recovery.legacy)).toBe(true);
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(openNoteDraft('owner', node).draft).toEqual(draft);
    expect(openNoteDraft('other-owner', node).draft.detail).toBe('base');
  });

  it('preserves the legacy record when writing fails or its snapshot changed', () => {
    const key = 'dovun-learning-note-v1:owner:n1';
    sessionStorage.setItem(key, JSON.stringify(draft));
    const recovery = openNoteDraft('owner', node);
    const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
    expect(persistNoteBranch(recovery.key, recovery.draft, recovery.legacy)).toBe(false);
    expect(JSON.parse(sessionStorage.getItem(key) ?? 'null')).toEqual(draft);
    write.mockRestore();
    sessionStorage.setItem(key, JSON.stringify({ ...draft, detail: 'newer' }));
    expect(persistNoteBranch(recovery.key, recovery.draft, recovery.legacy)).toBe(true);
    expect(JSON.parse(sessionStorage.getItem(key) ?? 'null').detail).toBe('newer');
  });

  it('keeps distinct branch content when another branch returns to the base', () => {
    const first = openNoteDraft('owner', node);
    const second = openNoteDraft('owner', node);
    expect(first.key).not.toBe(second.key);
    expect(persistNoteBranch(first.key, draft)).toBe(true);
    expect(persistNoteBranch(second.key, { ...draft, detail: 'other branch', pending: undefined })).toBe(true);
    expect(openNoteDraft('owner', node).branches).toHaveLength(2);
    expect(persistNoteBranch(first.key, { ...draft, detail: 'base', pending: undefined })).toBe(true);
    expect(noteDraftBranches('owner', node).map(branch => branch.draft.detail)).toEqual(['other branch']);
  });
});
