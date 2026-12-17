/** Minimal, public system evidence about graph reads. Never put query text, names or object IDs here. */
export type GraphAutomaticStatus = 'not_used' | 'checked_no_contribution' | 'contributed' | 'failure';
export type GraphActiveStatus = 'not_called' | 'success' | 'miss' | 'failure';

export type GraphActivityEvidence = {
  schemaVersion: 1;
  attemptId: string | null;
  automatic?: GraphAutomaticStatus;
  active?: GraphActiveStatus;
  queries?: number;
  results?: number;
  contributions?: number;
};

export type GraphAttemptActivity = {
  attemptId: string;
  automatic: GraphAutomaticStatus;
  active: GraphActiveStatus;
  queries: number;
  results: number;
  contributions: number;
};

export type GraphActivity = {
  schemaVersion: 1;
  automatic: GraphAutomaticStatus | 'unrecorded';
  active: GraphActiveStatus | 'unrecorded';
  queries: number;
  results: number;
  contributions: number;
  attempts: GraphAttemptActivity[];
};

const automaticRank: GraphAutomaticStatus[] = ['not_used', 'checked_no_contribution', 'failure', 'contributed'];
const activeRank: GraphActiveStatus[] = ['not_called', 'miss', 'success', 'failure'];
const strongest = <T extends string>(values: T[], rank: T[], fallback: T): T => values.reduce((best, value) => rank.indexOf(value) > rank.indexOf(best) ? value : best, fallback);

/** Merge immutable event deltas. Replayed events are de-duplicated by the existing run seq gate. */
export function mergeGraphActivity(current: GraphActivity | null | undefined, evidence: GraphActivityEvidence): GraphActivity {
  const attempts = (current?.attempts ?? []).map(attempt => ({ ...attempt }));
  if (evidence.attemptId) {
    let attempt = attempts.find(item => item.attemptId === evidence.attemptId);
    if (!attempt) {
      attempt = { attemptId: evidence.attemptId, automatic: 'not_used', active: 'not_called', queries: 0, results: 0, contributions: 0 };
      attempts.push(attempt);
    }
    if (evidence.automatic) attempt.automatic = evidence.automatic;
    if (evidence.active) attempt.active = activeRank.includes(evidence.active) ? strongest([attempt.active, evidence.active], activeRank, 'not_called') : evidence.active;
    attempt.queries += Math.max(0, evidence.queries ?? 0);
    attempt.results += Math.max(0, evidence.results ?? 0);
    if (evidence.contributions !== undefined) attempt.contributions = Math.max(0, evidence.contributions);
  }
  const recordedAutomatic = attempts.length ? strongest(attempts.map(item => item.automatic), automaticRank, 'not_used') : evidence.automatic ?? current?.automatic ?? 'unrecorded';
  const recordedActive = attempts.length ? strongest(attempts.map(item => item.active), activeRank, 'not_called') : evidence.active ?? current?.active ?? 'unrecorded';
  return {
    schemaVersion: 1,
    automatic: recordedAutomatic,
    active: recordedActive,
    queries: attempts.reduce((sum, item) => sum + item.queries, 0),
    results: attempts.reduce((sum, item) => sum + item.results, 0),
    contributions: attempts.reduce((sum, item) => sum + item.contributions, 0),
    attempts,
  };
}
