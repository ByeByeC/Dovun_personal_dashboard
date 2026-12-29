import { expect, it, vi } from 'vitest';
import { pageDrafts } from './task-drafts.js';

it('keeps titles by list on the current page, never across a grant change or another page', () => {
  const page = pageDrafts();
  const drafts = page('A');
  drafts.edit('inbox', 'first');
  drafts.edit('other', 'second');
  expect(page('A').snapshot().selected).toBe('other');
  expect(page('A').snapshot().titles.get('inbox')).toBe('first');
  expect(pageDrafts()('A').snapshot().titles.size).toBe(0);
  expect(page('B').snapshot().titles.size).toBe(0);
  expect(page('A').snapshot().titles.size).toBe(0);
});

it('finishes a single local save across remounts without clearing another list', async () => {
  const page = pageDrafts();
  const drafts = page('A');
  drafts.edit('other', 'keep');
  drafts.edit('inbox', '  send once  ');
  let resolve!: () => void;
  const save = vi.fn(() => new Promise<void>(done => { resolve = done; }));
  const started = drafts.add('inbox', save);
  const remounted = page('A');
  expect(remounted.snapshot().saving).toBe(true);
  const refresh = vi.fn();
  const unsubscribe = remounted.subscribe(refresh);
  await remounted.add('inbox', save);
  expect(save).toHaveBeenCalledExactlyOnceWith('send once');
  remounted.select('other');
  resolve();
  await started;
  expect(remounted.snapshot().saving).toBe(false);
  expect(remounted.snapshot().selected).toBe('other');
  expect([...remounted.snapshot().titles]).toEqual([['other', 'keep']]);
  expect(refresh).toHaveBeenCalledTimes(2);
  unsubscribe();
  remounted.edit('other', '');
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(remounted.snapshot().titles.size).toBe(0);
});

it('retains the exact input on failure and ignores late saves from a different grant', async () => {
  const page = pageDrafts();
  const drafts = page('A');
  drafts.edit('inbox', '  retry  ');
  await expect(drafts.add('inbox', async () => { throw Error('FULL'); })).rejects.toThrow('FULL');
  expect(drafts.snapshot().titles.get('inbox')).toBe('  retry  ');
  expect(drafts.snapshot().saving).toBe(false);
  const pending = drafts.add('inbox', async () => {});
  page('B').edit('inbox', 'new');
  await pending;
  expect(page('B').snapshot().titles.get('inbox')).toBe('new');
});
