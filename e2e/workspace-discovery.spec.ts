import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';
const api = process.env.E2E_API_URL;
const now = new Date().toISOString();
test.beforeEach(async () => {
  await resetE2eDatabase();
});
test.afterAll(() => db.$disconnect());

async function search(page: Page, query: string) {
  await page.getByRole('button', { name: '全局搜索', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: '全局搜索' });
  const input = dialog.getByRole('searchbox');
  await expect(input).toBeFocused();
  await input.fill(query);
  return dialog;
}

test('输入一次找到全部来源，打开任务、清单和原对话', async ({ page, request }) => {
  const topic = await db.topic.create({ data: { name: '山海编辑部', createdAt: now, updatedAt: now } });
  await db.task.create({ data: { title: '山海校样确认', topicId: topic.id, createdAt: now, updatedAt: now } });
  await db.conversation.create({
    data: {
      id: 'chat-book',
      createdAt: now,
      updatedAt: now,
      messages: {
        create: [
          { content: '山海的装帧建议', role: 'user', createdAt: now },
          { content: '建议使用蓝色封面', role: 'assistant', createdAt: now },
        ],
      },
    },
  });
  const material = await request.post(api + '/api/v1/commands', {
    data: {
      requestId: crypto.randomUUID(),
      commands: [
        {
          kind: 'material.create',
          input: { topicId: null, kind: 'text', title: '山海校样文档', content: '印刷机色彩核对稿' },
        },
      ],
    },
  });
  expect(material.ok()).toBe(true);
  await page.goto('/#/today');
  const d = await search(page, '山海');
  for (const title of ['山海校样确认', '山海编辑部', '山海校样文档', '山海的装帧建议']) {
    await expect(d.getByRole('button', { name: title, exact: true })).toBeVisible();
  }
  await d.getByRole('button', { name: '山海校样确认', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '任务标题', exact: true })).toHaveValue('山海校样确认');
  await page.goto('/#/inbox');
  await page.goto('/#/today');
  await search(page, '山海');
  await d.getByRole('button', { name: '山海编辑部', exact: true }).click();
  await expect(page.getByRole('heading', { name: '山海编辑部', exact: true })).toBeVisible();
  await page.goto('/#/today');
  await search(page, '山海');
  await d.getByRole('button', { name: '山海校样文档', exact: true }).click();
  await expect(page).toHaveURL(/#\/library\?resource=/);
  await expect(page.getByText('印刷机色彩核对稿', { exact: true }).first()).toBeVisible();
  await page.goto('/#/today');
  await search(page, '装帧');
  await d.getByRole('button', { name: '山海的装帧建议', exact: true }).click();
  await expect(page.getByTestId('ai-assistant')).toContainText('建议使用蓝色封面');
  await expect.poll(() => db.message.count({ where: { conversationId: 'chat-book' } })).toBe(2);
});

test('等我处理按提议编号跳转，查看不会执行提议', async ({ page }) => {
  const item = await db.proposal.create({
    data: {
      actorId: 'owner',
      commands: JSON.stringify([{ kind: 'memory.create', input: { title: '山海打样要求', content: '两份纸样' } }]),
      preconditions: '{}',
      preview: '[]',
      createdAt: now,
      updatedAt: now,
    },
  });
  await page.goto('/#/today');
  const bell = page.getByRole('button', { name: '等我处理', exact: true });
  await expect(bell).toContainText('1');
  await bell.click();
  const d = page.getByRole('dialog', { name: '等我处理' });
  await d.getByText('山海打样要求', { exact: true }).click();
  await d.getByRole('button', { name: '打开记忆提议' }).click();
  await expect(page).toHaveURL(new RegExp('#/proposals\\?id=' + item.id));
  expect((await db.proposal.findUniqueOrThrow({ where: { id: item.id } })).status).toBe('pending');
  await db.proposal.update({ where: { id: item.id }, data: { status: 'rejected' } });
  await page.goto('/#/more');
  await bell.click();
  await expect(d.getByText('暂时没有需要你处理的事')).toBeVisible();
  await expect(bell.locator('small')).toHaveCount(0);
});

test('输入法和 Esc 不跳转，键盘可打开任务，原高级筛选仍可用', async ({ page }) => {
  await db.task.create({ data: { title: '海边收样', createdAt: now, updatedAt: now } });
  await page.goto('/#/today');
  await expect(page.getByRole('button', { name: '全局搜索' }).first()).toBeVisible();
  await page.keyboard.press('Control+k');
  const d = page.getByRole('dialog', { name: '全局搜索' });
  const input = d.getByRole('searchbox');
  await input.fill('海边');
  const hit = d.getByRole('button', { name: '海边收样' });
  await expect(hit).toBeVisible();
  await input.dispatchEvent('compositionstart');
  await input.press('Enter');
  await expect(input).toBeFocused();
  await input.dispatchEvent('compositionend');
  await expect(hit).toBeVisible();
  await input.press('Escape');
  await expect(d).toHaveCount(0);
  await expect(page).toHaveURL(/#\/today/);
  await page.keyboard.press('Meta+k');
  await d.getByRole('button', { name: '任务高级筛选' }).click();
  await expect(page).toHaveURL(/#\/search/);
  await page.keyboard.press('Control+k');
  await input.fill('海边');
  await expect(hit).toBeVisible();
  await input.press('ArrowDown');
  await expect(hit).toHaveAttribute('data-current', 'true');
  await input.press('Enter');
  await expect(page.getByRole('textbox', { name: '任务标题', exact: true })).toHaveValue('海边收样');
});

test('翻到第二页打开任务，资料搜索失败时其它结果仍可用', async ({ page }) => {
  await db.task.createMany({
    data: Array.from({ length: 17 }, (_, n) => ({
      id: 'sea' + String(n).padStart(2, '0'),
      title: '印厂校对 ' + n,
      createdAt: now,
      updatedAt: now,
    })),
  });
  let offline = true;
  await page.route('**/api/v1/library/search?*', (route) => (offline ? route.abort() : route.continue()));
  await page.goto('/#/today');
  const d = await search(page, '印厂校对');
  const more = d.getByRole('button', { name: '查看更多任务' });
  await expect(d.getByRole('button', { name: /印厂校对/ })).toHaveCount(5);
  const retry = d.getByRole('button', { name: /资料库加载失败/ });
  await expect(retry).toBeVisible();
  offline = false;
  await retry.click();
  await expect(retry).toHaveCount(0);
  await more.click();
  await expect(d.getByRole('button', { name: /印厂校对/ })).toHaveCount(16);
  await more.click();
  await expect(d.getByRole('button', { name: /印厂校对/ })).toHaveCount(17);
  await d.getByRole('button', { name: '印厂校对 16' }).click();
  await expect(page.getByRole('textbox', { name: '任务标题', exact: true })).toHaveValue('印厂校对 16');
});

test('部分待办不可用时不显示清空，重试后打开原交付', async ({ page }) => {
  let offline = true;
  const entry = {
    reason: 'question',
    title: '确认开本大小',
    since: now,
    context: 'Codex',
    target: { kind: 'delivery', id: 'queue-fixture' },
  };
  await page.route('**/api/v1/work-requests/inbox/attention*', (route) =>
    offline ? route.abort() : route.fulfill({ json: { data: { total: 1, items: [entry], next: null } } }),
  );
  await page.goto('/#/today');
  await page.getByRole('button', { name: '等我处理', exact: true }).click();
  const d = page.getByRole('dialog', { name: '等我处理' });
  await expect(d.getByText('暂时无法加载工作交付')).toBeVisible();
  await expect(d.getByText('暂时没有需要你处理的事')).toHaveCount(0);
  offline = false;
  await d.getByRole('button', { name: '重试' }).click();
  await d.getByText('确认开本大小', { exact: true }).click();
  await d.getByRole('button', { name: '回复问题' }).click();
  await expect(page).toHaveURL(/#\/runs\?tab=activities&delivery=queue-fixture/);
});

test('从全部搜索 Harness 并从待办打开同一个会话，不创建会话或发送指令', async ({ page }) => {
  const id = 'session-synthetic-' + crypto.randomUUID();
  const target = { kind: 'harness', id, harness: 'codex', project: 'loc-sample' };
  const title = '山海版式核定';
  await db.harnessSession.create({
    data: {
      id,
      title,
      harness: target.harness,
      projectName: '山海',
      locationId: target.project,
      nodeId: 'node-sample',
      startCommandId: id,
      createdAt: now,
      updatedAt: now,
    },
  });
  try {
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/v1/harness-sessions') && request.method() !== 'GET')
        writes.push(new URL(request.url()).pathname);
    });
    await page.route('**/api/v1/assistant/attention*', (route) =>
      route.fulfill({
        json: { data: { total: 1, items: [{ reason: 'permission', title, since: now, target }], next: null } },
      }),
    );
    await page.goto('/#/more');
    const d = await search(page, '山海');
    await d.getByRole('button', { name: title, exact: true }).click();
    const chat = page.getByRole('region', { name: '会话详情' });
    await expect(chat).toHaveAttribute('data-session-id', id);
    await page.goto('/#/today');
    await page.getByRole('button', { name: '等我处理', exact: true }).click();
    const waiting = page.getByRole('dialog', { name: '等我处理' });
    await waiting.getByText(title, { exact: true }).click();
    await waiting.getByRole('button', { name: '打开原会话' }).click();
    await expect(chat).toHaveAttribute('data-session-id', id);
    await expect(page).toHaveURL(new RegExp('sessionId=' + id + '&harness=codex&project=loc-sample'));
    expect(writes).toEqual([]);
  } finally {
    await db.harnessSession.delete({ where: { id } });
  }
});

test('旧请求后到不覆盖新结果，目录筛选文字在关闭后保留', async ({ page }) => {
  await db.task.create({ data: { title: '新关键词', createdAt: now, updatedAt: now } });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => (finish = resolve));
  await page.route('**/api/v1/assistant/workspace-search?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') !== '旧关键词') return route.continue();
    await gate;
    await route
      .fulfill({
        json: { data: { task: { items: [{ title: '旧关键词', target: { kind: 'task', id: 'old' } }], next: null } } },
      })
      .catch(() => {});
  });
  await page.goto('/#/more');
  const filter = page.getByRole('searchbox', { name: '查找功能' });
  await filter.fill('回收站');
  const pending = page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/workspace-search'));
  const d = await search(page, '旧关键词');
  await pending;
  await d.getByRole('searchbox').fill('新关键词');
  try {
    await expect(d.getByRole('button', { name: '新关键词' })).toBeVisible();
  } finally {
    finish();
  }
  await d.getByRole('searchbox').fill('真的没匹配');
  await expect(d.getByText('没有找到匹配内容')).toBeVisible();
  await expect(d.getByText('旧关键词')).toHaveCount(0);
  await d.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(filter).toHaveValue('回收站');
});

test('助手整组提议只计一次，打开原审批卡仍待本人决定', async ({ page, request }) => {
  const saved = await request.patch(api + '/api/settings', {
    data: {
      baseUrl: 'http://127.0.0.1:' + (process.env.E2E_MOCK_PORT ?? '4010') + '/v1',
      model: 'mock-model',
      apiKey: 'e2e-key',
    },
  });
  expect(saved.ok()).toBe(true);
  const post = async (path: string, data: unknown) => {
    const response = await request.post(api + '/api/' + path, { data });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  };
  const topic = await post('topics', { name: '编辑部文档' });
  const base = { topicId: topic.id, dueDate: '2026-10-12' };
  const task = await post('tasks', {
    ...base,
    title: '按大威的意见，修改k8s入门文档',
    priority: 'low',
    description: '保留已有说明',
  });
  await post('tasks', { ...base, parentId: task.id, title: '核对，第9节，我们怎么使用k8s' });
  await page.goto('/#/search');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const box = page.getByRole('textbox', { name: '向 AI 提问' });
  await box.fill('整组确认k8s文档：新建父任务用原标题，原任务改名为执行修改，两个任务作为并列子级');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const card = page.getByTestId('approval-card');
  await expect(card).toHaveAttribute('data-state', 'pending', { timeout: 12000 });
  const id = await card.getAttribute('data-approval-id');
  expect(id).toBeTruthy();
  await page.goto('/#/today');
  await page.reload();
  const bell = page.getByRole('button', { name: '等我处理', exact: true });
  await expect(bell).toContainText('1');
  await bell.click();
  const d = page.getByRole('dialog', { name: '等我处理' });
  await expect(d.locator('.attention-row')).toHaveCount(1);
  await d.locator('.attention-row').click();
  await d.getByRole('button', { name: /查看改动|打开原对话/ }).click();
  await expect(card).toHaveAttribute('data-approval-id', id!);
  await expect(card).toHaveAttribute('data-state', 'pending');
  expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).title).toBe(task.title);
});
