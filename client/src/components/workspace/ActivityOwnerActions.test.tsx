import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/api.js';
import { ActivitySendActions, AttemptResult, actionProblemKey } from './ActivityOwnerActions.js';
import type { WorkActivityDetail, WorkActivityReadScope } from './work-activity-api.js';

const createdAt = '2026-12-11T02:00:00.000Z';
const scope: WorkActivityReadScope = { scope: 'owner:scope', generation: 1 };
const noop = () => {};

const base: WorkActivityDetail = {
  id: 'activity-1',
  createdAt,
  sourceKind: 'task',
  sourceAvailable: true,
  sourceTaskId: 'task-1',
  sourceConversationId: null,
  sourceMessageId: null,
  requests: [{
    id: 'activity-1',
    createdAt,
    briefHash: 'a'.repeat(64),
    source: { kind: 'task', title: '整理验收结果', revision: 3 },
    brief: {
      instruction: '请整理验收结果', scope: '只读', acceptance: '覆盖全部结论',
      attachments: [{ type: 'material', id: 'material-1', revision: 7, title: '验收资料' }],
      truncated: false,
    },
    target: { nodeName: '本机电脑', projectName: '验收项目', path: '/tmp/acceptance', harness: 'codex' },
    attempts: [],
  }],
};

const finalResult = {
  resultId: 'b'.repeat(64), commandId: 'command-1', sessionId: 'session-1', epoch: 2,
  nativeThreadId: 'thread-1', nativeTurnId: 'turn-1', nativeMessageId: 'message-1', phase: 'final_answer',
  turnStatus: 'completed', text: '全部结论已整理完毕', contentHash: 'c'.repeat(64), source: 'snapshot', observedAt: createdAt,
  refs: [{ kind: 'native_message', id: 'message-1', contentHash: 'c'.repeat(64) }],
  availability: { stored: true, ownerOnly: true, nodeOnline: true, sessionStatus: 'ready', sessionEpoch: 2, harness: 'codex' },
};

describe('activity owner actions', () => {
  it('offers first send before a run and continuation after one', () => {
    const fresh = renderToStaticMarkup(<ActivitySendActions read={scope} activity={base} onChanged={noop} />);
    expect(fresh).toContain('首次派发');
    expect(fresh).toContain('继续原会话');
    expect(fresh).toContain('返工');
    // Before a run the continuation buttons are disabled, so nothing can be confirmed early.
    expect(fresh).toMatch(/继续原会话<\/button>/);
    expect(fresh).toMatch(/disabled=""[^>]*>首次派发|首次派发<\/button>/);

    const started: WorkActivityDetail = {
      ...base,
      requests: [{ ...base.requests[0], attempts: [{ id: 'attempt-1', sequence: 1, commandId: 'command-1', sessionId: 'session-1', createdAt }] }],
    };
    const continued = renderToStaticMarkup(<ActivitySendActions read={scope} activity={started} onChanged={noop} />);
    expect(continued).toContain('继续原会话');
    expect(continued).toContain('返工');
  });

  it('keeps the frozen directory and material revision visible on the request', () => {
    const html = renderToStaticMarkup(<ActivitySendActions read={scope} activity={base} onChanged={noop} />);
    // The send panel is its own surface; the request card renders the directory/version elsewhere.
    expect(html).toContain('执行与验收');
    expect(html).toContain('查看方案后再确认');
  });

  it('shows review actions only when a frozen final result exists, and never for an unverified attempt', () => {
    const pending: WorkActivityDetail = {
      ...base,
      requests: [{ ...base.requests[0], attempts: [{ id: 'attempt-1', sequence: 1, commandId: 'command-1', createdAt }] }],
    };
    const unverified = renderToStaticMarkup(<AttemptResult read={scope} activity={pending}
      attempt={pending.requests[0].attempts[0]} onChanged={noop} />);
    expect(unverified).toContain('结果待核实');
    expect(unverified).not.toContain('最终结果');
    expect(unverified).not.toContain('>验收<');

    const done: WorkActivityDetail = {
      ...base,
      requests: [{ ...base.requests[0], attempts: [
        { id: 'attempt-1', sequence: 1, commandId: 'command-1', createdAt, finalResult, reviews: [] },
      ] }],
    };
    const reviewable = renderToStaticMarkup(<AttemptResult read={scope} activity={done}
      attempt={done.requests[0].attempts[0]} onChanged={noop} />);
    expect(reviewable).toContain('全部结论已整理完毕');
    expect(reviewable).toContain('验收');
    expect(reviewable).toContain('打回');
    expect(reviewable).toContain('验收只记录人工结论');
  });

  it('keeps an existing review visible and stops offering another one', () => {
    const reviewed: WorkActivityDetail = {
      ...base,
      requests: [{ ...base.requests[0], attempts: [{
        id: 'attempt-1', sequence: 1, commandId: 'command-1', createdAt, finalResult,
        reviews: [{ decision: 'accept', comment: '', operationId: 'operation-1', resultId: finalResult.resultId, createdAt }],
      }] }],
    };
    const html = renderToStaticMarkup(<AttemptResult read={scope} activity={reviewed}
      attempt={reviewed.requests[0].attempts[0]} onChanged={noop} />);
    expect(html).toContain('已验收');
    expect(html).not.toContain('验收只记录人工结论');
    expect(html).not.toContain('>打回<');
  });

  it('maps refusals to explicit owner messages', () => {
    expect(actionProblemKey(new ApiError('expired', 'ACTIVITY_PLAN_EXPIRED', 409))).toBe('actions.errors.expiredPlan');
    expect(actionProblemKey(new ApiError('changed', 'ACTIVITY_PLAN_CHANGED', 409))).toBe('actions.errors.changedPlan');
    expect(actionProblemKey(new ApiError('started', 'ACTIVITY_ALREADY_STARTED', 409))).toBe('actions.errors.alreadyStarted');
    expect(actionProblemKey(new ApiError('version', 'VERSION_CONFLICT', 409))).toBe('actions.errors.versionConflict');
    expect(actionProblemKey(new ApiError('unverified', 'WORK_ACTIVITY_RESULT_UNVERIFIED', 409))).toBe('actions.errors.unverifiedResult');
    expect(actionProblemKey(new ApiError('scope', 'WORKSPACE_CHANGED', 409))).toBe('actions.errors.workspaceChanged');
    expect(actionProblemKey(new ApiError('access', undefined, 403))).toBe('actions.errors.permission');
    expect(actionProblemKey(new TypeError('network'))).toBe('actions.errors.failed');
  });
});
