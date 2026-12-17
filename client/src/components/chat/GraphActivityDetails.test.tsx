import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '@/i18n/index.js';
import { GraphActivityDetails } from './AssistantProcess.js';
import type { GraphActivity } from '../../../../server/src/domain/graph-activity.js';

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });

describe('graph activity execution detail', () => {
  it('marks legacy or missing evidence as unrecorded', () => {
    const html = renderToStaticMarkup(<GraphActivityDetails />);
    expect(html).toContain('主动查询：未记录');
    expect(html).toContain('自动召回：未记录');
  });

  it('renders per-attempt contribution and active results without private evidence', () => {
    const activity: GraphActivity = {
      schemaVersion: 1, automatic: 'contributed', active: 'success', queries: 1, results: 3, contributions: 2, successes: 1, misses: 0, failures: 0,
      attempts: [{ attemptId: 'attempt-internal', automatic: 'contributed', active: 'success', queries: 1, results: 3, contributions: 2, successes: 1, misses: 0, failures: 0 }],
    };
    const html = renderToStaticMarkup(<GraphActivityDetails activity={activity} />);
    expect(html).toContain('主动查询：有结果（1 次，3 项）');
    expect(html).toContain('自动召回：2 条记忆实际进入出站请求');
    expect(html).toContain('第 1 次模型请求');
    expect(html).toContain('不代表模型采纳');
    expect(html).not.toContain('attempt-internal');
  });
});
