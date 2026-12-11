import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { handoffRunsHash } from '@/lib/handoff-navigation.js';
import { ApiError } from '@/lib/api.js';
import { ActivityHistory } from './WorkActivities.js';
import { activitiesPath, activityDetailPath, activityProblem, type WorkActivityDetail } from './work-activity-api.js';

const createdAt = '2026-12-10T01:00:00.000Z';
const attempt = {
  id: 'attempt-1', sequence: 1, commandId: 'command-1', createdAt,
  // A legacy/session field cannot turn a stored link into a verified result.
  receipt: { status: 'completed' }, nativeTurnId: 'different-turn', review: null,
  finalResult: null,
};
const taskActivity: WorkActivityDetail = {
  id: 'request-1',
  createdAt,
  sourceKind: 'task',
  sourceAvailable: true,
  sourceTaskId: 'task-1',
  sourceConversationId: null, sourceMessageId: null,
  requests: [{
    id: 'request-1',
    createdAt,
    briefHash: 'abc123',
    source: { kind: 'task', title: '原任务标题', revision: 2 },
    brief: { instruction: '第一版交代', scope: '范围甲', acceptance: '验收条件甲', attachments: [], truncated: false },
    attempts: [attempt],
  }, {
    id: 'request-2',
    createdAt,
    briefHash: 'def456',
    source: { kind: 'task', title: '新任务标题', revision: 3 },
    brief: { instruction: '第二版交代', scope: '', acceptance: '', attachments: [], truncated: false },
    attempts: [],
  }],
};

describe('work activity UI contract', () => {
  const open = { onOpenTask: vi.fn() };

  it('renders all frozen requests and only the evidence stored for an attempt', () => {
    const html = renderToStaticMarkup(<ActivityHistory activity={taskActivity} {...open} />);
    for (const text of ['打开原任务', '原任务标题 · 修订 2', '第一版交代', '第二版交代', '请求已记录（request-1）',
      'abc123', '结果待核实', 'attempt-1', 'command-1']) {
      expect(html).toContain(text);
    }
    for (const text of ['different-turn', '执行完成', '已验收', '查看产物']) expect(html).not.toContain(text);
  });

  it('shows the frozen final result and marks the attempt reviewable without exposing live session state', () => {
    const finalResult = {
      resultId: 'f'.repeat(64), commandId: 'command-1', sessionId: 'session-1', epoch: 2,
      nativeThreadId: 'thread-1', nativeTurnId: 'turn-1', nativeMessageId: 'assistant-final',
      phase: 'final_answer', turnStatus: 'completed' as const, text: '最终交付内容', contentHash: 'a'.repeat(64),
      source: 'snapshot', observedAt: createdAt,
      refs: [{ kind: 'native_message' as const, id: 'assistant-final', contentHash: 'a'.repeat(64) }],
      availability: { stored: true as const, ownerOnly: true as const, nodeOnline: false, sessionStatus: 'ready', sessionEpoch: 2, harness: 'codex' },
    };
    const html = renderToStaticMarkup(<ActivityHistory activity={{
      ...taskActivity,
      requests: [{ ...taskActivity.requests[0], attempts: [{ ...attempt, finalResult }] }],
    }} {...open} />);
    for (const text of ['最终交付内容', '可验收', '结果 ' + 'f'.repeat(64), 'a'.repeat(64), '结果已保存在服务器；原设备当前离线。']) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('结果待核实');
  });

  it('retains frozen history after source deletion and only opens the exact source type', () => {
    const gone = renderToStaticMarkup(<ActivityHistory activity={{ ...taskActivity, sourceAvailable: false }} {...open} />);
    expect(gone).toContain('来源已不可用');
    expect(gone).toContain('第一版交代');
    expect(gone).not.toContain('打开原任务');

    const chat = renderToStaticMarkup(<ActivityHistory activity={{
      ...taskActivity, sourceKind: 'conversation', sourceTaskId: null, sourceConversationId: 'original-chat', sourceMessageId: 'original-message',
      requests: [{ ...taskActivity.requests[0], source: { kind: 'conversation', messageId: 'original-message' } }],
    }} {...open} />);
    expect(chat).toContain('聊天来源');
    expect(chat).toContain('来源消息 original-message');
    expect(chat).toContain('暂时无法打开原消息。');
    expect(chat).not.toContain('打开原会话');
    expect(chat).not.toContain('打开原任务');
  });

  it('uses the owner collection and exact group endpoints with encoded IDs and cursors', () => {
    expect(activitiesPath(null)).toBe('/api/v1/work-activities');
    expect(new URL(activitiesPath('cursor +/?'), 'http://test').searchParams.get('cursor')).toBe('cursor +/?');
    expect(activityDetailPath('a/b?c')).toBe('/api/v1/work-activities/a%2Fb%3Fc');
    expect(handoffRunsHash('handoff/a', 'run&b')).toBe('#/runs?tab=handoffs&handoffId=handoff%2Fa&runId=run%26b');
  });

  it('distinguishes missing capability, a missing activity, access denial, and retryable failures', () => {
    expect(activityProblem(new ApiError('local', 'WORK_ACTIVITY_LOCAL_ONLY', 409), true)).toBe('unavailable');
    expect(activityProblem(new ApiError('legacy', undefined, 404), true)).toBe('unavailable');
    expect(activityProblem(new ApiError('missing', undefined, 404))).toBe('missing');
    expect(activityProblem(new ApiError('source', 'WORK_ACTIVITY_SOURCE_UNAVAILABLE', 409))).toBe('sourceUnavailable');
    expect(activityProblem(new ApiError('access', undefined, 403))).toBe('permission');
    expect(activityProblem(new TypeError('network'))).toBe('failed');
  });
});
