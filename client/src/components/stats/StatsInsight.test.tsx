import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { StatsInsightResponse } from '@/lib/api.js';
import { StatsInsight } from './StatsInsight.js';
import { statsInsightQueryKey } from './stats-insight-query.js';

const range = { from: '2099-03-02', to: '2099-03-08', tz: 'Asia/Shanghai', rangeDays: 7 };
const conclusion: StatsInsightResponse = { insight: { headline: '近 7 天完成 18 项', notes: [] }, generatedAt: '2099-03-08T06:32:00.000Z' };

/** Renders the banner with its query already in the given state, the way a live client would have it. */
function banner(data: StatsInsightResponse | undefined, state: Record<string, unknown> = {}, recordedDays = 5) {
  const client = new QueryClient();
  const query = client.getQueryCache().build(client, { queryKey: statsInsightQueryKey(range.from, range.to, range.tz) });
  query.setState({ ...query.state, data, dataUpdatedAt: Date.now(), status: 'success', fetchStatus: 'idle', ...state });
  return renderToStaticMarkup(<QueryClientProvider client={client}><StatsInsight {...range} recordedDays={recordedDays} /></QueryClientProvider>);
}

describe('stats insight banner', () => {
  it('shows a saved conclusion without the analysing placeholder', () => {
    const html = banner(conclusion);
    expect(html).toContain('data-testid="stats-insight-summary"');
    expect(html).toContain('近 7 天完成 18 项');
    expect(html).not.toContain('正在分析');
  });

  it('keeps the conclusion while a request is in flight', () => {
    const html = banner(conclusion, { fetchStatus: 'fetching' });
    expect(html).toContain('data-testid="stats-insight-summary"');
    expect(html).not.toContain('正在分析');
  });

  it('keeps the conclusion when the request fails', () => {
    const html = banner(conclusion, { status: 'error', error: new Error('offline'), fetchStatus: 'idle' });
    expect(html).toContain('近 7 天完成 18 项');
    expect(html).not.toContain('这次分析没有完成');
  });

  it('shows analysing only before the range has a conclusion', () => {
    const html = banner(undefined, { status: 'pending', fetchStatus: 'fetching', dataUpdatedAt: 0 });
    expect(html).toContain('正在分析近 7 天数据');
    expect(html).not.toContain('stats-insight-summary');
  });

  it('offers a retry when an analysis fails without a saved conclusion', () => {
    const html = banner({ insight: null, reason: 'failed' });
    expect(html).toContain('这次分析没有完成');
    expect(html).toContain('重试');
  });

  it('hides without a model, below three recorded days, or with nothing to show', () => {
    expect(banner({ insight: null, reason: 'no-model' })).toBe('');
    expect(banner(conclusion, {}, 2)).toBe('');
    expect(banner({ insight: null, reason: 'sparse' })).toBe('');
  });
});
