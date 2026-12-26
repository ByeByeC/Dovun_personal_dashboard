import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '@/i18n/index.js';
import type { ChatMessage } from '@/chat.js';
import { mergeGraphActivity, type GraphActivity } from '../../../../server/src/domain/graph-activity.js';
import { AssistantProcess } from './AssistantProcess.js';
import { MessageItem } from './MessageItem.js';

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });
const assistant = (id: string, identityId: 'work' | 'study', graphActivity?: GraphActivity): ChatMessage => ({ id, role: 'assistant', content: id, status: 'completed', identityId, runId: 'run', graphActivity });
const evidence = (attemptId: string, automatic: 'not_used' | 'contributed', active: 'not_called' | 'success' | 'miss' | 'failure', results = 0) => mergeGraphActivity(null, { schemaVersion: 1, attemptId, automatic, active, queries: active === 'not_called' ? 0 : 1, results, contributions: automatic === 'contributed' ? 1 : 0 });

describe('run-scoped graph activity presentation', () => {
  it('shows a later attempt before the final response and deduplicates full snapshots', () => {
    const first = evidence('a', 'not_used', 'not_called');
    const second = evidence('b', 'not_used', 'success', 1);
    const live = renderToStaticMarkup(<AssistantProcess messages={[assistant('first', 'work', first), assistant('second', 'work', second)]} renderTool={() => null} />);
    expect(live).toContain('主动查询：有结果（1 次，1 项）');
    expect(live).toContain('data-graph-attempt="2"');
    const both = mergeGraphActivity(second, { schemaVersion: 1, attemptId: 'a', automatic: 'not_used' });
    const replay = renderToStaticMarkup(<AssistantProcess messages={[assistant('first', 'work', both), assistant('second', 'work', both)]} renderTool={() => null} />);
    expect(replay).toContain('主动查询：有结果（1 次，1 项）');
    expect(replay).not.toContain('2 次，1 项');
  });

  it('keeps mixed success, miss and failure outcomes visible together', () => {
    let activity = evidence('a', 'not_used', 'success', 3);
    activity = mergeGraphActivity(activity, { schemaVersion: 1, attemptId: 'a', active: 'miss', queries: 1 });
    activity = mergeGraphActivity(activity, { schemaVersion: 1, attemptId: 'a', active: 'failure', queries: 1 });
    const html = renderToStaticMarkup(<AssistantProcess messages={[assistant('mixed', 'work', activity)]} renderTool={() => null} />);
    expect(html).toContain('有结果（1 次，3 项）');
    expect(html).toContain('未命中（1 次）');
    expect(html).toContain('失败（1 次）');
  });

  it('keeps the plain streaming placeholder until the first real activity', () => {
    const idle = mergeGraphActivity(null, { schemaVersion: 1, attemptId: 'attempt-idle', automatic: 'not_used', active: 'not_called' });
    const streaming: ChatMessage = { id: 'streaming', role: 'assistant', content: '', status: 'streaming', identityId: 'work', runId: 'run', graphActivity: idle };
    expect(renderToStaticMarkup(<AssistantProcess messages={[streaming]} runActive renderTool={() => null} />)).toBe('');
    const html = renderToStaticMarkup(<MessageItem message={streaming} />);
    expect(html).toContain('正在输出…');
    expect(html).not.toContain('data-testid="assistant-process"');
  });

  it('shows the process and graph status for real activity and completed or replayed runs', () => {
    const streaming: ChatMessage = { id: 'active', role: 'assistant', content: '', status: 'streaming', identityId: 'work', runId: 'run', graphActivity: evidence('a', 'contributed', 'success', 2) };
    const live = renderToStaticMarkup(<AssistantProcess messages={[streaming]} runActive renderTool={() => null} />);
    expect(live).toContain('data-testid="graph-activity"');
    expect(live).toContain('主动查询：有结果（1 次，2 项）');
    expect(live).toContain('自动召回：1 条记忆实际进入出站请求');
    const liveMessage = renderToStaticMarkup(<MessageItem message={streaming} />);
    expect(liveMessage).toContain('data-testid="graph-activity"');
    expect(liveMessage).not.toContain('正在输出…');
    const completed = renderToStaticMarkup(<MessageItem message={assistant('legacy', 'work')} />);
    expect(completed).toContain('主动查询：未记录');
    expect(completed).toContain('自动召回：未记录');
  });

  it('shows unrecorded for an old work text turn and no graph section for study', () => {
    const work = renderToStaticMarkup(<AssistantProcess messages={[assistant('legacy', 'work')]} renderTool={() => null} />);
    expect(work).toContain('主动查询：未记录');
    expect(work).toContain('自动召回：未记录');
    const study = renderToStaticMarkup(<AssistantProcess messages={[assistant('study', 'study', evidence('s', 'contributed', 'success', 2))]} renderTool={() => null} />);
    expect(study).not.toContain('data-testid="graph-activity"');
    expect(study).not.toContain('自动召回');
    const user = renderToStaticMarkup(<AssistantProcess messages={[{ id: 'user', role: 'user', content: '工作问题', identityId: 'work' }]} renderTool={() => null} />);
    expect(user).toBe('');
  });
});
