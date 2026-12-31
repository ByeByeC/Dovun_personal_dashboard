import { expect, test, type Page } from './fixtures.js';
import { assistantHeaderAction } from './assistant-toolbar.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const stamp = '2026-12-10T06:00:00.000Z';
const runs = '/runs?tab=activities';
const sourceId = 'source-a';
const messageId = 'original-older-message';
const draft = '保留原会话里这段未发送输入';
const activity = {
  id: 'activity-1', sourceAvailable: true, sourceKind: 'conversation', sourceTaskId: null,
  sourceConversationId: sourceId, sourceMessageId: messageId, instructionPreview: '活动的原始交代', createdAt: stamp,
  requests: [{
    id: 'activity-request', createdAt: stamp, briefHash: 'a'.repeat(64), source: { kind: 'conversation', messageId },
    brief: { instruction: '活动的原始交代', scope: '', acceptance: '', attachments: [], truncated: false }, attempts: [],
  }],
};
const snapshot = { identityId: 'work', watermarks: {}, activeRun: null, approvals: [] };
const row = (id: string, content: string, role = 'user') => ({ id, content, role, createdAt: stamp, status: 'completed' });
const pathIs = (path: string) => (url: URL) => url.pathname === path;
const assistant = (page: Page) => page.getByTestId('ai-assistant');
const input = (page: Page) => assistant(page).getByRole('textbox', { name: '向 AI 提问' });
const panel = (page: Page) => page.getByRole('tabpanel', { name: '工作活动' });

test.beforeEach(resetE2eDatabase);
test.afterAll(() => e2eDatabase.$disconnect());

async function baseChat(page: Page, partsJson?: string) {
  await page.addInitScript(() => {
    localStorage.setItem('dovun.conversationId', 'draft-chat');
    (window as Window & { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true;
  });
  await page.route(pathIs('/api/conversations'), route => route.fulfill({ json: { data: { items: [
    { id: 'draft-chat', title: '先前会话', createdAt: stamp }, { id: sourceId, title: '活动会话', createdAt: stamp },
  ], nextCursor: null } } }));
  await page.route(pathIs('/api/conversations/draft-chat/snapshot'), route => route.fulfill({ json: { data: {
    ...snapshot, messages: [{ ...row('draft-row', '先前会话正文', 'assistant'), partsJson }],
  } } }));
}

async function configureActivity(page: Page, reads: string[]) {
  await page.route(pathIs('/api/v1/work-activities'), route => route.fulfill({ json: { data: { items: [activity], nextCursor: null } } }));
  await page.route(pathIs('/api/v1/work-activities/activity-1'), route => {
    reads.push('activity detail');
    return route.fulfill({ json: { data: activity } });
  });
}
async function openActivity(page: Page) {
  await page.evaluate(hash => { window.location.hash = hash; }, runs);
  await panel(page).getByRole('button', { name: /活动的原始交代/ }).click();
  await expect(panel(page).getByRole('heading', { name: '活动详情' })).toBeVisible();
}
function dispatchWrites(page: Page, taskId?: string) {
  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && (path === '/api/chat' || path.startsWith('/api/v1/work-requests')
      || /^\/api\/v1\/harness-sessions(?:\/[^/]+\/commands|\/native\/open)?$/.test(path)
      || path === `/api/tasks/${taskId}`)) writes.push(path);
  });
  return writes;
}

test('activity detail loads the authorized cursor window before focusing the exact original message', async ({ page }) => {
  const reads: string[] = [];
  const writes = dispatchWrites(page);
  await baseChat(page);
  await configureActivity(page, reads);
  await page.route(pathIs(`/api/conversations/${sourceId}/snapshot`), route => {
    reads.push('snapshot');
    return route.fulfill({ json: { data: { ...snapshot, history: { startCursor: 'recent', hasOlder: true }, messages: [row('different-message', '较晚的消息')] } } });
  });
  let release!: () => void;
  const older = new Promise<void>(resolve => { release = resolve; });
  await page.route(pathIs(`/api/conversations/${sourceId}/history`), async route => {
    reads.push('older:' + new URL(route.request().url()).searchParams.get('before'));
    await older;
    await route.fulfill({ json: { data: { startCursor: 'older', hasOlder: false, approvals: [], messages: [row(messageId, '工作活动引用的那一条')] } } });
  });
  await page.goto('/#/chat');
  await input(page).fill(draft);
  await openActivity(page);
  const button = panel(page).getByRole('button', { name: '打开原会话', exact: true });
  await expect(button).toBeVisible();
  const start = reads.length;
  try {
    await button.click();
    await expect.poll(() => reads.slice(start)).toEqual(['activity detail', 'snapshot', 'older:recent']);
    await expect(button).toBeDisabled();
    await expect(assistant(page).locator(`[data-chat-message="${messageId}"]`)).toHaveCount(0);
    await expect(page).toHaveURL(/activityId=activity-1/);
  } finally { release(); }
  const original = assistant(page).locator(`[data-chat-message="${messageId}"]`);
  await expect(original).toBeInViewport();
  await expect(original).toBeFocused();
  await expect(page).toHaveURL(/activityId=activity-1/);
  await expect(input(page)).toHaveValue('');
  await (await assistantHeaderAction(page, '历史对话')).click();
  await page.getByRole('button', { name: /^先前会话/ }).click();
  await expect(input(page)).toHaveValue(draft);
  expect(writes).toEqual([]);
});

test('a deleted or offline activity source and cancelled navigation preserve the activity and draft', async ({ page }) => {
  const reads: string[] = [];
  const writes = dispatchWrites(page);
  await baseChat(page);
  await configureActivity(page, reads);
  let attempt = 0;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await page.route(pathIs(`/api/conversations/${sourceId}/snapshot`), async route => {
    attempt++;
    if (attempt === 1) return route.fulfill({ status: 404, json: { error: 'Deleted' } });
    if (attempt === 2) return route.abort('internetdisconnected');
    await waiting;
    await route.fulfill({ json: { data: { ...snapshot, messages: [row(messageId, '取消后不能定位的消息')] } } }).catch(() => {});
  });
  await page.goto('/#/chat');
  await input(page).fill(draft);
  await openActivity(page);
  const find = panel(page).getByRole('button', { name: '打开原会话', exact: true });
  for (let number = 1; number <= 2; number++) {
    await find.click();
    await expect(panel(page).getByRole('alert')).toHaveText('暂时无法打开原消息。');
    expect(attempt).toBe(number);
    await expect(page).toHaveURL(/activityId=activity-1/);
  }
  try {
    await find.click();
    await expect.poll(() => attempt).toBe(3);
    await panel(page).getByRole('button', { name: '返回工作活动列表' }).click();
    await expect(panel(page).getByRole('button', { name: /活动的原始交代/ })).toBeVisible();
  } finally { release(); }
  await page.evaluate(() => { window.location.hash = '/chat'; });
  await expect(input(page)).toHaveValue(draft);
  await expect(assistant(page).locator(`[data-chat-message="${messageId}"]`)).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('the original receipt checks the same attempt and session, then Back restores the task and draft', async ({ page }) => {
  const task = await e2eDatabase.task.create({ data: { title: '原任务现场' } });
  const writes = dispatchWrites(page, task.id);
  const part = { schemaVersion: 1, type: 'harness_dispatch', id: 'part-1', workRequestId: 'work-1', requestId: 'request-1',
    targetLabel: '验收电脑', instruction: '同次派发的冻结交代', status: 'started' };
  await baseChat(page, JSON.stringify([part]));
  const response = {
    status: 'unknown', source: 'harness_command', attemptId: 'attempt-1', commandId: 'old-command',
    sessionId: 'original-harness', epoch: 1, updatedAt: stamp,
  };
  const reads: string[] = [];
  let authorized = false;
  await page.route(pathIs('/api/v1/work-requests/work-1/receipt'), route => {
    reads.push('receipt');
    return route.fulfill({ json: { data: { id: 'work-1', requestId: 'request-1', tracking: 'direct', receipt: response,
      attempts: [{ id: 'attempt-1', commandId: 'old-command', sessionId: 'original-harness', receipt: response }],
    } } });
  });
  await page.route(pathIs('/api/v1/harness-sessions/original-harness'), route => {
    reads.push(new URL(route.request().url()).searchParams.has('timeline') ? 'normal view' : 'owner read');
    if (!authorized) return route.fulfill({ status: 403, json: { error: 'Denied' } });
    return route.fulfill({ json: { data: {
      id: 'original-harness', epoch: 1, threadId: 'native-1', status: 'ready', harness: 'codex', online: true,
      nodeId: 'node-fixture', projectName: '验收工程', title: '原 Harness 正常面板', locationId: 'location-fixture', current: true,
      snapshot: { type: 'snapshot', threadId: 'native-1', epoch: 1, seq: 0, view: {
        messages: [{ id: 'original-native-message', role: 'assistant', text: '同一 Harness 会话的虚构历史', order: 1 }],
        turn: null, approvals: [], error: null,
      } },
    } } });
  });
  await page.route(pathIs('/api/v1/harness-sessions'), route => route.fulfill({ json: { data: { nodes: [], sessions: [], directories: [], nextCursor: null } } }));
  await page.route(pathIs('/api/v1/harness-sessions/original-harness/events'), route => route.abort());
  await page.goto('/#/chat');
  await input(page).fill(draft);
  const card = assistant(page).getByTestId('harness-dispatch-card');
  await expect(card).toContainText('结果未知，请核对原命令');
  await page.evaluate(taskId => window.dispatchEvent(new CustomEvent('dovun-open-task', { detail: { taskId, fromChat: true } })), task.id);
  const title = page.getByRole('textbox', { name: '任务标题', exact: true });
  await expect(title).toHaveValue('原任务现场');
  // 任务来源会关闭助手外围面板；任务底部的「问 AI」显式打开助手且保留任务时才出现局部页签。
  await page.getByRole('button', { name: '问 AI', exact: true }).click();
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  const openSession = card.getByRole('button', { name: '打开 Harness 会话' });
  await openSession.click();
  await expect(card.getByRole('alert')).toHaveText('暂时无法打开原 Harness 会话。');
  expect(reads.slice(-2)).toEqual(['receipt', 'owner read']);
  await expect(page).toHaveURL(/#\/inbox$/);

  authorized = true;
  const start = reads.length;
  await openSession.click();
  await expect(page).toHaveURL(/sessionId=original-harness/);
  await expect(page.getByText('同一 Harness 会话的虚构历史', { exact: true })).toBeVisible();
  expect(reads.slice(start, start + 3)).toEqual(['receipt', 'owner read', 'normal view']);
  await page.goBack();
  await expect(title).toHaveValue('原任务现场');
  await page.getByRole('button', { name: '返回原对话', exact: true }).click();
  await expect(input(page)).toHaveValue(draft);
  await page.reload();
  await expect(input(page)).toHaveValue(draft);
  expect(writes).toEqual([]);
});
