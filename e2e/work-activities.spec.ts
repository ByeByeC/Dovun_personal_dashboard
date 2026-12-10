import { randomUUID } from 'node:crypto';
import { expect, test } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';

const activityApi = '**/api/v1/work-activities';
const date = '2026-11-03T02:00:00.000Z';

test.beforeEach(resetE2eDatabase);
test.afterAll(() => db.$disconnect());

test('owner opens the real work activity list, then the original task and conversation', async ({ page }) => {
  const conversation = await db.conversation.create({ data: { createdAt: date, updatedAt: date } });
  const message = await db.message.create({
    data: { conversationId: conversation.id, role: 'user', content: '原聊天消息只在这条会话', createdAt: date },
  });
  const task = await db.task.create({ data: { title: '原活动任务标题' } });
  const taskSource = { kind: 'task', taskId: task.id, revision: task.revision, title: task.title } as const;
  const chatSource = { kind: 'conversation', conversationId: conversation.id, messageId: message.id, role: 'user', content: message.content, createdAt: date } as const;
  const sources = [taskSource, chatSource] as const;
  const fixture = sources.map((source, index) => {
    const id = randomUUID();
    return {
      id, requestId: id, groupId: id, ownerId: 'local-owner', requestHash: id, tracking: 'activity',
      sourceKind: source.kind, sourceSnapshotJson: JSON.stringify(source),
      sourceTaskId: source.kind === 'task' ? source.taskId : null,
      sourceConversationId: source.kind === 'conversation' ? source.conversationId : null,
      sourceMessageId: source.kind === 'conversation' ? source.messageId : null,
      briefJson: JSON.stringify({
        instruction: index ? '聊天的活动交代' : '任务的活动交代', scope: '', acceptance: '',
        attachments: [], truncated: false, capturedAt: date,
      }),
      briefHash: 'a'.repeat(64), targetNodeId: 'fixture-node', targetLocationId: 'fixture-location',
      targetHarness: 'codex', targetJson: '{}', createdAt: date,
    };
  });
  await db.workRequest.createMany({ data: fixture });
  try {
    await db.workAttempt.create({ data: {
      requestId: fixture[0].id, sequence: 1, commandId: 'fixture-command',
      nativeTurnId: 'unverified-legacy-turn', createdAt: date,
    } });
    // Exercise the production keyset endpoint with a small page for this scenario.
    await page.route(`${activityApi}*`, async (route) => {
      const url = new URL(route.request().url());
      if (!url.pathname.endsWith('/work-activities')) return route.continue();
      url.searchParams.set('limit', '1');
      await route.continue({ url: url.href });
    });

    await page.goto('/#/runs?tab=handoffs');
    const activityTab = page.getByRole('tab', { name: '工作活动', exact: true });
    await expect(activityTab).toBeVisible();
    await expect(page.getByRole('tab', { name: '接力', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: '接力', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(activityTab).toHaveAttribute('aria-selected', 'true');
    const panel = page.getByRole('tabpanel', { name: '工作活动' });
    await panel.getByRole('button', { name: '加载更多活动' }).click();

    const taskRow = panel.getByRole('button', { name: /任务的活动交代/ });
    await taskRow.click();
    await expect(page).toHaveURL(new RegExp(`activityId=${fixture[0].id}`));
    await expect(panel.getByText('结果待核实', { exact: true })).toBeVisible();
    await expect(panel.getByText('已关联命令 fixture-command', { exact: true })).toBeVisible();
    await expect(panel.getByText('unverified-legacy-turn')).toHaveCount(0);
    await panel.getByRole('button', { name: '打开原任务', exact: true }).click();
    const taskRail = page.getByRole('tabpanel', { name: '任务', exact: true });
    await expect(taskRail.getByRole('textbox', { name: '任务标题', exact: true })).toHaveValue(task.title);
    await expect(panel.getByRole('heading', { name: '活动详情', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();

    await panel.getByRole('button', { name: '返回工作活动列表', exact: true }).click();
    await expect(taskRow).toBeFocused();
    await panel.getByRole('button', { name: /聊天的活动交代/ }).click();
    await panel.getByRole('button', { name: '打开原会话', exact: true }).click();
    await expect(page).toHaveURL(/#\/chat$/);
    await expect(page.getByTestId('ai-assistant').getByText(message.content, { exact: true })).toBeVisible();
  } finally {
    const requestIds = fixture.map((item) => item.id);
    await db.workAttempt.deleteMany({ where: { requestId: { in: requestIds } } });
    await db.workRequest.deleteMany({ where: { id: { in: requestIds } } });
  }
});

test('a direct activity URL explains a denied or unavailable workspace while other tabs remain usable', async ({ page }) => {
  await page.route(activityApi, (route) => route.fulfill({ status: 403, json: { code: 'FORBIDDEN', error: 'Denied' } }));
  await page.goto('/#/runs?tab=activities');
  await expect(page.getByRole('alert').filter({ hasText: '没有权限读取工作活动' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '工作活动', exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: '接力', exact: true }).click();
  await expect(page).toHaveURL(/tab=handoffs/);

  await page.unroute(activityApi);
  await page.route(activityApi, (route) => route.fulfill({ status: 409, json: { code: 'WORK_ACTIVITY_LOCAL_ONLY', error: 'Unavailable' } }));
  await page.goto('/#/runs?tab=activities');
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: '当前工作区暂不提供工作活动' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '工作活动', exact: true })).toHaveCount(0);
});

test('an activity read failure can be retried from the ordinary runs route', async ({ page }) => {
  let ready = false;
  await page.route(activityApi, (route) => ready
    ? route.continue()
    : route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } }));
  await page.goto('/#/runs?tab=activities');
  const panel = page.getByRole('tabpanel', { name: '工作活动' });
  await expect(panel.getByRole('alert')).toHaveText('暂时无法读取工作活动，请重试。');
  ready = true;
  await panel.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByRole('tab', { name: '工作活动', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.getByText('还没有工作活动。', { exact: true })).toBeVisible();
});
