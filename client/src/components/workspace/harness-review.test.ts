import { expect, it } from 'vitest';
import { changedFiles, filterReview, quoteEvidence, reviewTurn, watchedTurn } from './harness-review.js';
import { groupTurns, mergeTurns, type Turn } from './HarnessTimeline.js';
import type { HarnessTool } from '../../../../server/src/node-agent/harness-protocol.js';

const path = 'orders/empty.tsx';
const edit: HarnessTool = { id: 'edit', turnId: 'one', kind: 'fileChange', title: '', status: 'completed',
  files: [path], diffs: [{ path, added: 1, removed: 1, patch: '-hidden\n+visible', truncated: true }] };

it('describes the newest settled turn when the live pointer is still on an older one', () => {
  const older = { id: 'turn-1' };
  const newer = { id: 'turn-2' };
  expect(watchedTurn([older, newer], 'turn-1', false)).toBe(newer);
  expect(watchedTurn([older, newer], 'turn-2', true)).toBe(newer);
  expect(watchedTurn([older, newer], 'turn-1', true)).toBe(older);
  expect(watchedTurn([], 'turn-1', false)).toBeUndefined();
});

it('counts only completed edits and carries truncation across multiple operations', () => {
  expect(changedFiles([edit, { ...edit, id: 'again' }, { ...edit, status: 'failed' }, { ...edit, status: 'running' }]))
    .toEqual([{ path, added: 2, removed: 2, patch: '-hidden\n+visible\n-hidden\n+visible', truncated: true }]);
});

it('searches loaded outputs and patches without treating failed commands as successful edits', () => {
  const review = reviewTurn({ id: 'one', artifacts: [], rows: [
    { kind: 'tool', item: edit },
    { kind: 'tool', item: { id: 'check', turnId: 'one', kind: 'command', title: 'check', status: 'failed', output: 'MISSING label' } },
  ] });
  expect(review.failures.map(item => item.id)).toEqual(['check']);
  expect(filterReview(review, 'missing', 'tools')?.tools).toEqual(review.failures);
  expect(filterReview(review, 'missing', 'files')).toBeNull();
  expect(filterReview(review, 'missing', 'turns')?.files[0].path).toBe(path);
  expect(filterReview(review, 'visible', 'files')?.files[0].path).toBe(path);
  expect(quoteEvidence(path, 'a\nb')).toBe('> orders/empty.tsx\n> a\n> b\n');
  expect(quoteEvidence(path, 'x'.repeat(1201))).toContain('> …');
});

it('merges a thousand turns with overlapping pages and distinct message and tool namespaces', () => {
  const input = Array.from({ length: 1000 }, (_, i) => ({ id: 'edit', turnId: String(i), role: 'user' as const, text: 'same' }));
  const page = (begin: number, end: number) => groupTurns({ messages: input.slice(begin, end), approvals: [], turn: null, error: null,
    tools: [{ ...edit, turnId: String(end - 1) }] });
  const start = performance.now();
  let turns: Turn[] = [];
  for (let i = 0; i < 1000; i += 12) turns = mergeTurns(turns, page(Math.max(0, i - 1), Math.min(1000, i + 12)));
  turns = mergeTurns(turns, page(980, 1000));
  expect(turns).toHaveLength(1000);
  expect(turns[999].rows).toHaveLength(2);
  expect(turns.map(reviewTurn).filter(item => filterReview(item, 'same', 'turns'))).toHaveLength(1000);
  console.info('1000-turn merge + review search (ms)', Math.round(performance.now() - start));
});
