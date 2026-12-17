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
  successes: number;
  misses: number;
  failures: number;
};

export type GraphActivity = {
  schemaVersion: 1;
  automatic: GraphAutomaticStatus | 'unrecorded';
  active: GraphActiveStatus | 'unrecorded';
  queries: number;
  results: number;
  contributions: number;
  successes: number;
  misses: number;
  failures: number;
  attempts: GraphAttemptActivity[];
};

const automaticRank: GraphAutomaticStatus[] = ['not_used', 'checked_no_contribution', 'failure', 'contributed'];
const activeRank: GraphActiveStatus[] = ['not_called', 'miss', 'success', 'failure'];
const strongest = <T extends string>(values: T[], rank: T[], fallback: T): T => values.reduce((best, value) => rank.indexOf(value) > rank.indexOf(best) ? value : best, fallback);
const count = (value: number | undefined) => Math.max(0, value ?? 0);

function normalizeAttempt(attempt: GraphAttemptActivity): GraphAttemptActivity {
  const queries = count(attempt.queries);
  return {
    ...attempt,
    queries,
    results: count(attempt.results),
    contributions: count(attempt.contributions),
    successes: count(attempt.successes ?? (attempt.active === 'success' ? queries : 0)),
    misses: count(attempt.misses ?? (attempt.active === 'miss' ? queries : 0)),
    failures: count(attempt.failures ?? (attempt.active === 'failure' ? queries : 0)),
  };
}

function projection(attempts: GraphAttemptActivity[], automatic: GraphActivity['automatic'], active: GraphActivity['active']): GraphActivity {
  const normalized = attempts.map(normalizeAttempt);
  return {
    schemaVersion: 1,
    automatic: normalized.length ? strongest(normalized.map(item => item.automatic), automaticRank, 'not_used') : automatic,
    active: normalized.length ? strongest(normalized.map(item => item.active), activeRank, 'not_called') : active,
    queries: normalized.reduce((sum, item) => sum + item.queries, 0),
    results: normalized.reduce((sum, item) => sum + item.results, 0),
    contributions: normalized.reduce((sum, item) => sum + item.contributions, 0),
    successes: normalized.reduce((sum, item) => sum + item.successes, 0),
    misses: normalized.reduce((sum, item) => sum + item.misses, 0),
    failures: normalized.reduce((sum, item) => sum + item.failures, 0),
    attempts: normalized,
  };
}

/** Merge one immutable event delta. Existing run seq and tool cursor gates deduplicate real replays. */
export function mergeGraphActivity(current: GraphActivity | null | undefined, evidence: GraphActivityEvidence): GraphActivity {
  const attempts = (current?.attempts ?? []).map(normalizeAttempt);
  if (evidence.attemptId) {
    let attempt = attempts.find(item => item.attemptId === evidence.attemptId);
    if (!attempt) {
      attempt = { attemptId: evidence.attemptId, automatic: 'not_used', active: 'not_called', queries: 0, results: 0, contributions: 0, successes: 0, misses: 0, failures: 0 };
      attempts.push(attempt);
    }
    if (evidence.automatic) attempt.automatic = evidence.automatic;
    const queries = count(evidence.queries);
    if (evidence.active) {
      attempt.active = strongest([attempt.active, evidence.active], activeRank, 'not_called');
      if (evidence.active === 'success') attempt.successes += queries;
      if (evidence.active === 'miss') attempt.misses += queries;
      if (evidence.active === 'failure') attempt.failures += queries;
    }
    attempt.queries += queries;
    attempt.results += count(evidence.results);
    if (evidence.contributions !== undefined) attempt.contributions = count(evidence.contributions);
  }
  return projection(attempts, evidence.automatic ?? current?.automatic ?? 'unrecorded', evidence.active ?? current?.active ?? 'unrecorded');
}

/**
 * Merge per-message read models for one run. A snapshot repeats the full run on
 * each assistant message, so attemptId is the overlap key: counters take their
 * max, never their sum. Distinct attempts are summed in arrival order.
 */
export function combineGraphActivities(activities: ReadonlyArray<GraphActivity | null | undefined>): GraphActivity | undefined {
  const present = activities.filter((activity): activity is GraphActivity => Boolean(activity));
  if (!present.length) return undefined;
  const attempts: GraphAttemptActivity[] = [];
  for (const activity of present) for (const incoming of activity.attempts.map(normalizeAttempt)) {
    const existing = attempts.find(item => item.attemptId === incoming.attemptId);
    if (!existing) { attempts.push(incoming); continue; }
    existing.automatic = strongest([existing.automatic, incoming.automatic], automaticRank, 'not_used');
    existing.active = strongest([existing.active, incoming.active], activeRank, 'not_called');
    existing.queries = Math.max(existing.queries, incoming.queries);
    existing.results = Math.max(existing.results, incoming.results);
    existing.contributions = Math.max(existing.contributions, incoming.contributions);
    existing.successes = Math.max(existing.successes, incoming.successes);
    existing.misses = Math.max(existing.misses, incoming.misses);
    existing.failures = Math.max(existing.failures, incoming.failures);
  }
  const automatic = strongest(present.map(item => item.automatic).filter((status): status is GraphAutomaticStatus => status !== 'unrecorded'), automaticRank, 'not_used');
  const activeValues = present.map(item => item.active).filter((status): status is GraphActiveStatus => status !== 'unrecorded');
  return projection(attempts, present.some(item => item.automatic === 'unrecorded') && !attempts.length ? 'unrecorded' : automatic, activeValues.length ? strongest(activeValues, activeRank, 'not_called') : 'unrecorded');
}
