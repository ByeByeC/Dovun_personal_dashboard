import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { StatsInsightResponse } from '@/lib/api.js';
import { excludesStatsInsight, insightRefetchInterval, statsInsightQueryKey, STATS_INSIGHT_QUERY_KEY } from './stats-insight-query.js';

const state = (data: StatsInsightResponse | undefined, status: 'pending' | 'error' | 'success' = 'success') => ({ state: { data, status } });

describe('stats insight polling', () => {
  it('asks again every four seconds while a refresh is running', () => {
    expect(insightRefetchInterval(state({ insight: null, refreshing: true }))).toBe(4000);
  });

  it('stops once the refresh is published or a request fails', () => {
    expect(insightRefetchInterval(state({ insight: { headline: '新结论', notes: [] }, generatedAt: 'now' }))).toBe(false);
    expect(insightRefetchInterval(state({ insight: null, refreshing: true }, 'error'))).toBe(false);
    expect(insightRefetchInterval(state(undefined))).toBe(false);
  });
});

describe('stats insight queries and the global refresh', () => {
  it('keys the query by range', () => {
    expect(statsInsightQueryKey('2099-03-02', '2099-03-08', 'UTC')).toEqual(['stats-insight', '2099-03-02', '2099-03-08', 'UTC']);
  });

  it('is left alone by a global refresh while other queries are marked stale', async () => {
    const client = new QueryClient();
    const insightKey = statsInsightQueryKey('2099-03-02', '2099-03-08', 'UTC');
    client.setQueryData(insightKey, { insight: { headline: '保存过的结论', notes: [] }, generatedAt: 'now' });
    client.setQueryData(['tasks'], []);
    await client.invalidateQueries({ predicate: excludesStatsInsight });
    expect(client.getQueryState(insightKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(['tasks'])?.isInvalidated).toBe(true);
  });

  it('is dropped by range when the bound workspace changes', () => {
    const client = new QueryClient();
    client.setQueryData(statsInsightQueryKey('2099-03-02', '2099-03-08', 'UTC'), { insight: null });
    client.setQueryData(statsInsightQueryKey('2099-02-01', '2099-02-28', 'UTC'), { insight: null });
    client.removeQueries({ queryKey: [STATS_INSIGHT_QUERY_KEY] });
    expect(client.getQueryCache().getAll()).toEqual([]);
  });
});
