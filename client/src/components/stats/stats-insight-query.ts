import type { Query } from '@tanstack/react-query';
import type { StatsInsightResponse } from '@/lib/api.js';

/** First segment of every stats insight query key. */
export const STATS_INSIGHT_QUERY_KEY = 'stats-insight';
export const statsInsightQueryKey = (from: string, to: string, tz: string) => [STATS_INSIGHT_QUERY_KEY, from, to, tz] as const;

/**
 * Global refreshes skip stats insight queries: whether a conclusion is still good is the server's
 * call, and a saved conclusion is shown as is.
 */
export const excludesStatsInsight = (query: Query) => query.queryKey[0] !== STATS_INSIGHT_QUERY_KEY;

const REFETCH_MS = 4000;

/**
 * A saved conclusion past its freshness arrives with `refreshing: true`: ask again until the new one
 * is published. The server caps the model call at 60 seconds, so this cannot poll forever. A failed
 * request stops asking; the conclusion already on screen stays.
 */
export function insightRefetchInterval(query: { state: { data?: StatsInsightResponse; status: 'pending' | 'error' | 'success' } }) {
  return query.state.data?.refreshing === true && query.state.status !== 'error' ? REFETCH_MS : false;
}
