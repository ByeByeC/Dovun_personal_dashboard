import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
import { assistantHeaderAction } from './assistant-toolbar.js';

const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const day = '2026-10-28';
const stamp = `${day}T12:00:00Z`;
const taskTitle = '对话与规划共用的任务';
const chat = (page: Page) => page.getByTestId('ai-assistant');
const input = (page: Page) => chat(page).getByRole('textbox', { name: '向 AI 提问' });
const back = (page: Page) => page.getByRole('button', { name: '返回原对话', exact: true });
const draft = '这段调整说明还没发送';
const approvalTitle = '保留这份待调整的方案';

test.beforeEach(resetE2eDatabase);
test.afterAll(() => e2eDatabase.$disconnect());

async function seed(page: Page, request: APIRequestContext) {
  const created = await request.post(`${api}/api/tasks`, {
    data: { title: taskTitle, scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T15:00` },
  });
  expect(created.ok()).toBe(true);
  const task = (await created.json()).data;
  const readTask = async () => (await (await request.get(`${api}/api/tasks/${task.id}`)).json()).data;
  await page.clock.setFixedTime(new Date(`${day}T12:00:00`));
  await page.addInitScript(() => { localStorage.setItem('dovun.conversationId', 'conversation-a'); });

  const review = {
    schemaVersion: 1, title: approvalTitle, intent: approvalTitle, previewHash: 'preview-a',
    requestedOperationCount: 1, commandCount: 1, affectedEntityCount: 1, relatedEntityCount: 0,
    atomic: true, reversibility: 'unsupported', reversibilityReason: null, consequences: [], entities: [{
      entityType: 'task', entityId: task.id, operation: 'update', origin: 'explicit',
      titleBefore: taskTitle, titleAfter: taskTitle, revisionBefore: 1, revisionAfter: 2, fields: [],
    }],
  };
  const approvals = [
    { id: 'executed-a', toolName: 'apply_app_changes', conversationId: 'conversation-a', status: 'executed', result: {
      schemaVersion: 2, kind: 'app_changes', assistantMessageId: 'a-turn-13', review,
      outcome: { status: 'executed', appliedOperationCount: 1, changeId: null, completedAt: stamp },
    } },
    { id: 'approval-a', toolName: 'apply_app_changes', conversationId: 'conversation-a', status: 'pending', result: { schemaVersion: 2, kind: 'app_changes', review } },
  ];
  const messages = Array.from({ length: 26 }, (_, index) => ({
    id: `a-turn-${index}`, role: index % 2 ? 'assistant' : 'user', status: 'completed', createdAt: stamp,
    content: `甲会话第 ${index + 1} 条。${'这是用于验证阅读位置的上下文。'.repeat(8)}`,
  }));
  await page.route(url => url.pathname === '/api/conversations', route => route.fulfill({ json: { data: { nextCursor: null, items: [
    { id: 'conversation-a', title: '甲会话', createdAt: stamp }, { id: 'conversation-b', title: '乙会话', createdAt: stamp },
  ] } } }));
  const snapshot = { identityId: 'work', watermarks: {}, activeRun: null, history: { startCursor: null, hasOlder: false } };
  await page.route(url => url.pathname === '/api/conversations/conversation-a/snapshot', route => route.fulfill({ json: { data: { ...snapshot, messages, approvals } } }));
  await page.route(url => url.pathname === '/api/conversations/conversation-b/snapshot', route => route.fulfill({ json: { data: {
    ...snapshot, messages: [{ id: 'b-turn-1', role: 'user', status: 'completed', content: '这是乙会话的消息。', createdAt: stamp }], approvals: [],
  } } }));
  const unintendedWrites: string[] = [];
  await page.route(url => url.pathname === '/api/chat' || /^\/api\/agent\/approvals\/[^/]+\/(approve|reject)$/.test(url.pathname), route => {
    unintendedWrites.push(new URL(route.request().url()).pathname);
    return route.abort();
  });
  return { readTask, unintendedWrites };
}

async function selectDraft(page: Page) {
  const proposed = chat(page).locator('[data-approval-id="approval-a"]');
  await proposed.getByRole('button', { name: '更多提议操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '调整方案', exact: true }).click();
  await input(page).fill(draft);
  await expect(chat(page).getByText(`正在调整：${approvalTitle}`, { exact: true })).toBeVisible();
}

async function readingPosition(page: Page) {
  return chat(page).locator('[data-chat-scroll]').evaluate(scroll => {
    const top = scroll.getBoundingClientRect().top;
    const turn = [...scroll.querySelectorAll<HTMLElement>('[data-assistant-turn]')].find(item => item.getBoundingClientRect().bottom > top);
    return { id: turn?.dataset.assistantTurn, offset: (turn?.getBoundingClientRect().top ?? top) - top, top: scroll.scrollTop };
  });
}

async function expectDraftAndPosition(page: Page, before: Awaited<ReturnType<typeof readingPosition>>) {
  await expect(chat(page)).toBeVisible();
  await expect(input(page)).toHaveValue(draft);
  await expect(chat(page).getByText(`正在调整：${approvalTitle}`, { exact: true })).toBeVisible();
  await expect(chat(page).locator('[data-approval-id="approval-a"]')).toHaveAttribute('data-state', 'pending');
  await expect.poll(async () => (await readingPosition(page)).id).toBe(before.id);
  await expect.poll(async () => Math.abs((await readingPosition(page)).offset - before.offset)).toBeLessThan(5);
}

test('从聊天打开原任务，取消未保存编辑后回到展开的原对话', async ({ page, request }) => {
  const { readTask, unintendedWrites } = await seed(page, request);
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  await (await assistantHeaderAction(page, '放大到独立页')).click();
  await expect(chat(page)).toHaveAttribute('data-presentation', 'expanded');
  await selectDraft(page);

  const openTask = chat(page).locator('[data-approval-id="executed-a"]').getByRole('button', { name: '查看任务', exact: true });
  await openTask.scrollIntoViewIfNeeded();
  await expect(chat(page).getByRole('button', { name: '回到底部' })).toBeVisible();
  const before = await readingPosition(page);
  expect(before.top).toBeGreaterThan(0);
  await openTask.click();
  await expect(page).toHaveURL(/#\/inbox$/);
  await expect(page.getByRole('textbox', { name: '任务标题', exact: true })).toHaveValue(taskTitle);
  await expect(chat(page)).toBeHidden();
  await page.getByRole('button', { name: '安排时间', exact: true }).click();
  await page.getByRole('button', { name: '2小时', exact: true }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await back(page).click();

  await expect(page).toHaveURL(/#\/chat$/);
  await expect(chat(page)).toHaveAttribute('data-presentation', 'expanded');
  await expectDraftAndPosition(page, before);
  expect((await readTask()).scheduledEnd).toBe(`${day}T15:00`);
  expect(unintendedWrites).toEqual([]);
});

test('聊天经现有规划入口保存同一任务并返回，历史会话各自保留自己的草稿', async ({ page, request, isMobile }) => {
  const { readTask, unintendedWrites } = await seed(page, request);
  await page.goto('/#/chat');
  await selectDraft(page);
  await chat(page).locator('[data-assistant-turn="a-turn-8"]').scrollIntoViewIfNeeded();
  await expect(chat(page).getByRole('button', { name: '回到底部' })).toBeVisible();
  const before = await readingPosition(page);
  expect(before.top).toBeGreaterThan(0);
  if (isMobile) await (await assistantHeaderAction(page, '主导航')).click();
  await page.getByRole('button', { name: '规划', exact: true }).click();
  await expect(page).toHaveURL(/#\/plan$/);
  await expect(chat(page)).toBeHidden();
  await page.getByRole('button', { name: '日', exact: true }).click();
  await page.getByRole('button', { name: `打开任务：${taskTitle}`, exact: true }).click();
  await page.getByRole('button', { name: '安排时间', exact: true }).click();
  await page.getByRole('button', { name: '2小时', exact: true }).click();
  await page.getByRole('button', { name: '保存安排', exact: true }).click();
  await expect.poll(async () => (await readTask()).scheduledEnd).toBe(`${day}T16:00`);
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await back(page).click();

  await expect(page).toHaveURL(/#\/chat$/);
  await expectDraftAndPosition(page, before);
  await (await assistantHeaderAction(page, '历史对话')).click();
  await page.getByRole('button', { name: /^乙会话/ }).click();
  await expect(chat(page).getByText('这是乙会话的消息。')).toBeVisible();
  await expect(input(page)).toHaveValue('');
  await expect(chat(page).getByText(/正在调整：/)).toHaveCount(0);
  await input(page).fill('乙会话自己的新草稿');
  await (await assistantHeaderAction(page, '历史对话')).click();
  await page.getByRole('button', { name: /^甲会话/ }).click();
  await expect(input(page)).toHaveValue(draft);
  await page.reload();
  await expect(input(page)).toHaveValue(draft);
  await expect(chat(page).getByText(`正在调整：${approvalTitle}`, { exact: true })).toBeVisible();
  expect(unintendedWrites).toEqual([]);
});
