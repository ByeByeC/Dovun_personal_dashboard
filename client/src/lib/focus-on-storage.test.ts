import { describe, expect, it } from 'vitest';
import { focusOnStorageKey, loadFocusOnState, saveFocusOnState, type FocusOnState } from './focus-on-storage.js';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

const customState: FocusOnState = {
  items: [
    { id: 'one', text: '第一条', detail: '详细说明', font: 'serif' },
    { id: 'two', text: '第二条', font: 'sans' },
  ],
  activeId: 'two',
};

describe('FocusOn browser storage', () => {
  it('uses the three initial reminders only when no saved value exists', () => {
    const storage = memoryStorage();
    const state = loadFocusOnState(storage);
    expect(state.items.map(item => item.id)).toEqual(['result', 'perfect', 'perspective']);
    expect(state.activeId).toBe('perfect');
    expect(storage.values.size).toBe(0);
    state.items[0]!.text = '修改返回值';
    expect(loadFocusOnState(storage).items[0]?.text).toBe('面向结果编程');
  });

  it('round-trips the complete list, per-item fonts and active selection', () => {
    const storage = memoryStorage();
    expect(saveFocusOnState(customState, storage)).toEqual(customState);
    expect(loadFocusOnState(storage)).toEqual(customState);
    expect(JSON.parse(storage.values.get(focusOnStorageKey)!)).toMatchObject({ version: 1 });
  });

  it('preserves a deliberately empty list instead of seeding it again', () => {
    const storage = memoryStorage();
    saveFocusOnState({ items: [], activeId: '' }, storage);
    expect(loadFocusOnState(storage)).toEqual({ items: [], activeId: '' });
  });

  it('falls back safely for malformed or incompatible data', () => {
    expect(loadFocusOnState(memoryStorage({ [focusOnStorageKey]: '{broken' }))).toMatchObject({ activeId: 'perfect' });
    expect(loadFocusOnState(memoryStorage({ [focusOnStorageKey]: JSON.stringify({ version: 2, items: [], activeId: '' }) }))).toMatchObject({ activeId: 'perfect' });
    expect(loadFocusOnState(memoryStorage({ [focusOnStorageKey]: JSON.stringify({ version: 1, items: null, activeId: '' }) }))).toMatchObject({ activeId: 'perfect' });
    expect(loadFocusOnState(undefined)).toMatchObject({ activeId: 'perfect' });
  });

  it('sanitizes invalid entries and repairs a stale active selection', () => {
    const storage = memoryStorage({ [focusOnStorageKey]: JSON.stringify({ version: 1, activeId: 'missing', items: [
      { id: 'valid', text: '有效条目', font: 'serif' },
      { id: 'valid', text: '重复 ID' },
      { id: 'blank', text: '   ' },
      { id: 'bad-font', text: '错误字体', font: 'monospace' },
      null,
    ] }) });
    expect(loadFocusOnState(storage)).toEqual({ items: [{ id: 'valid', text: '有效条目', font: 'serif' }], activeId: 'valid' });
  });

  it('keeps session operations working when storage reads or writes fail', () => {
    const unreadable = { getItem: () => { throw new Error('denied'); }, setItem: () => undefined };
    expect(loadFocusOnState(unreadable)).toMatchObject({ activeId: 'perfect' });
    const full = { getItem: () => null, setItem: () => { throw new Error('full'); } };
    expect(() => saveFocusOnState(customState, full)).not.toThrow();
    expect(saveFocusOnState({ ...customState, activeId: 'missing' }, full)).toEqual({ ...customState, activeId: 'one' });
  });
});
