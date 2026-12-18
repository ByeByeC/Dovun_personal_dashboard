import { describe, expect, it } from 'vitest';
import { combineGraphActivities, mergeGraphActivity } from './graph-activity.js';

describe('graph activity evidence projection', () => {
  it('starts a new run with explicit no-use evidence', () => {
    const activity = mergeGraphActivity(null, { schemaVersion: 1, attemptId: null, automatic: 'not_used', active: 'not_called' });
    expect(activity).toMatchObject({ automatic: 'not_used', active: 'not_called', queries: 0, results: 0, contributions: 0, attempts: [] });
  });

  it('keeps attempts separate and aggregates only minimal statuses and counts', () => {
    let activity = mergeGraphActivity(null, { schemaVersion: 1, attemptId: 'a1', automatic: 'contributed', contributions: 2 });
    activity = mergeGraphActivity(activity, { schemaVersion: 1, attemptId: 'a1', active: 'success', queries: 1, results: 4 });
    activity = mergeGraphActivity(activity, { schemaVersion: 1, attemptId: 'a2', automatic: 'checked_no_contribution', active: 'miss', queries: 1, results: 0 });
    expect(activity).toMatchObject({ automatic: 'contributed', active: 'success', queries: 2, results: 4, contributions: 2 });
    expect(activity.attempts.map(attempt => ({ id: attempt.attemptId, automatic: attempt.automatic, active: attempt.active }))).toEqual([
      { id: 'a1', automatic: 'contributed', active: 'success' },
      { id: 'a2', automatic: 'checked_no_contribution', active: 'miss' },
    ]);
    expect(JSON.stringify(activity)).not.toContain('query');
  });

  it('does not hide an active failure behind a later success', () => {
    let activity = mergeGraphActivity(null, { schemaVersion: 1, attemptId: 'a1', active: 'failure', queries: 1 });
    activity = mergeGraphActivity(activity, { schemaVersion: 1, attemptId: 'a1', active: 'success', queries: 1, results: 1 });
    expect(activity.active).toBe('failure');
    expect(activity.queries).toBe(2);
  });
});

describe('graph activity run read models', () => {
  it('keeps success, miss and failure counts instead of letting failure hide results', () => {
    let activity = mergeGraphActivity(null, { schemaVersion: 1, attemptId: 'a', active: 'success', queries: 1, results: 3 });
    activity = mergeGraphActivity(activity, { schemaVersion: 1, attemptId: 'a', active: 'miss', queries: 1 });
    activity = mergeGraphActivity(activity, { schemaVersion: 1, attemptId: 'a', active: 'failure', queries: 1 });
    expect(activity).toMatchObject({ active: 'failure', queries: 3, results: 3, successes: 1, misses: 1, failures: 1 });
  });

  it('combines distinct attempts and deduplicates repeated full snapshots by attempt', () => {
    const a = mergeGraphActivity(null, { schemaVersion: 1, attemptId: 'a', automatic: 'not_used', active: 'not_called' });
    const b = mergeGraphActivity(null, { schemaVersion: 1, attemptId: 'b', automatic: 'not_used', active: 'success', queries: 1, results: 1 });
    const live = combineGraphActivities([a, b])!;
    expect(live).toMatchObject({ active: 'success', queries: 1, results: 1, successes: 1 });
    expect(live.attempts.map(attempt => attempt.attemptId)).toEqual(['a', 'b']);
    const replay = combineGraphActivities([live, live])!;
    expect(replay).toMatchObject({ queries: 1, results: 1, successes: 1 });
    expect(replay.attempts).toHaveLength(2);
  });
});
