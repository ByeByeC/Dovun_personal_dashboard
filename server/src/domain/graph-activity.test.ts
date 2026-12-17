import { describe, expect, it } from 'vitest';
import { mergeGraphActivity } from './graph-activity.js';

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
