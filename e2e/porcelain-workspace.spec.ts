import { test, expect } from './fixtures.js';

import type { View } from '../client/src/lib/api.js';
import { resetE2eDatabase } from './database.js';
test.beforeEach(async () => {
  await resetE2eDatabase();
});

test('porcelain navigation preserves the active page and every task action', async ({ page, isMobile, request }) => {
  const title = '校对印刷样张 ' + Date.now();
  const day = await page.evaluate(() => {
    const d = new Date();
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  });
  const result = await request.post(process.env.E2E_API_URL + '/api/tasks', {
    data: { title, topicId: null, dueDate: day },
  });
  expect(result.ok()).toBeTruthy();
  const { data } = await result.json();
  await page.goto('/#/today');
  if (isMobile) await page.getByRole('button', { name: '主导航', exact: true }).click();
  const nav = isMobile ? page.getByRole('dialog', { name: '主导航', exact: true }).locator('.app-sidebar') : page.locator('.app-sidebar');
  await expect(nav).toBeVisible();
  await expect(page.locator('.dovun-workspace > .app-sidebar')).toHaveCount(isMobile ? 0 : 1);
  await expect(page.getByTestId('task-row-' + data.id)).toBeVisible();
  await expect(page.getByTestId('today-priority')).toBeVisible();
  await nav.getByRole('button', { name: '规划', exact: true }).click();
  await expect(page.locator('main')).toHaveAttribute('data-page', 'plan');
  if (isMobile) await page.getByRole('button', { name: '主导航', exact: true }).click();
  await expect(nav.getByTestId('sidebar-harness-sessions')).toBeVisible();
  await nav.getByRole('button', { name: '回收站', exact: true }).click();
  await expect(page).toHaveURL(/#\/trash/);
});

test('今日重点、任务草稿、专注表盘共用实际任务', async ({ page, request, isMobile }) => {
  const day = await page.evaluate(() => {
    const d = new Date();
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  });
  const add = async (title: string, more: Record<string, string> = {}) => {
    const response = await request.post(process.env.E2E_API_URL + '/api/tasks', {
      data: { title, topicId: null, ...more },
    });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).data;
  };
  await add('第一件事', { dueDate: day, priority: 'high' });
  const parent = await add('看印刷稿', { dueDate: day });
  const step = await add('核对页码', { parentId: parent.id });
  await page.goto('/#/today');
  const focus = page.getByTestId('today-priority');
  await expect(focus).toContainText('第一件事');
  await page.getByRole('button', { name: '设为重点 · 看印刷稿', exact: true }).click();
  await expect(focus).toContainText('看印刷稿');
  await page.reload();
  await expect(focus).toContainText('核对页码');
  await focus.getByRole('button', { name: '子任务进度' }).click();
  const checked = page.waitForResponse(
    (r) => r.ok() && r.request().method() === 'PATCH' && r.url().endsWith('/api/tasks/' + step.id),
  );
  await focus.getByRole('checkbox', { name: /核对页码/ }).click();
  await page.getByRole('button', { name: '确认影响并执行', exact: true }).click();
  expect((await checked).ok()).toBe(true);
  await expect(focus.getByRole('button', { name: '子任务进度' })).toContainText('1 / 1');
  await focus.getByRole('button', { name: '看印刷稿', exact: true }).click();
  const body = page.getByRole('textbox', { name: '详情', exact: true });
  await expect(body).toBeInViewport();
  const save = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith('/api/tasks/' + parent.id),
  );
  await body.fill('保留封面留白');
  expect((await save).ok()).toBe(true);
  await page.reload();
  await focus.getByRole('button', { name: '看印刷稿', exact: true }).click();
  await expect(body).toHaveValue('保留封面留白');
  await page.goto('/#/inbox');
  if (isMobile) await page.getByRole('button', { name: '主导航', exact: true }).click();
  await (isMobile ? page.getByRole('dialog', { name: '主导航', exact: true }).locator('.app-sidebar') : page.locator('.app-sidebar'))
    .getByRole('button', { name: '今天', exact: true })
    .click();
  const dial = focus.getByRole('slider');
  await dial.press('End');
  await expect(dial).toHaveAttribute('aria-valuenow', '120');
  await dial.press('Home');
  await dial.press('ArrowRight');
  await expect(dial).toHaveAttribute('aria-valuenow', '10');
  await focus.getByRole('button', { name: '开始专注' }).click();
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('dovun.focusTimer') ?? '{}').taskId))
    .toBe(parent.id);
  await page.goto('/#/today');
  await expect(focus.getByRole('timer')).toBeVisible();
  await expect(focus.getByRole('button', { name: '回到专注' })).toBeVisible();
});

test('日程切月再返回，进入同一周并按天浏览', async ({ page, isMobile, request }) => {
  const day = await page.evaluate(() => {
    const d = new Date();
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  });
  const response = await request.post(process.env.E2E_API_URL + '/api/tasks', {
    data: {
      title: '印刷排期',
      topicId: null,
      dueDate: day,
      scheduledStart: day + 'T14:00',
      scheduledEnd: day + 'T14:30',
    },
  });
  expect(response.ok()).toBe(true);
  await page.goto('/#/today');
  if (isMobile) await page.getByRole('button', { name: '打开日程', exact: true }).click();
  const agenda = page.getByTestId('today-agenda');
  await expect(agenda).toContainText('印刷排期');
  await agenda.getByRole('button', { name: '下个月', exact: true }).click();
  await expect(agenda).not.toContainText('印刷排期');
  await agenda.getByRole('button', { name: '回到今天', exact: true }).click();
  await expect(agenda).toContainText('印刷排期');
  await agenda.getByRole('button', { name: '查看一周规划' }).click();
  await expect(page.locator('[data-plan-mode="week"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-plan-mode="list"]').click();
  await expect(page.getByTestId('plan-agenda')).toHaveCount(7);
  await page
    .locator('.por-plan-list')
    .getByRole('button', { name: /印刷排期/ })
    .click();
  await expect(page.getByRole('textbox', { name: '任务标题', exact: true })).toHaveValue('印刷排期');
});

test('从父任务调整子任务顺序，刷新后由服务端恢复', async ({ page, request }) => {
  const api = process.env.E2E_API_URL + '/api/tasks';
  async function create(title: string, parentId?: string) {
    const result = await request.post(api, { data: { title, topicId: null, parentId } });
    expect(result.ok()).toBe(true);
    return (await result.json()).data;
  }
  const parent = await create('审样');
  const first = await create('看颜色', parent.id);
  const last = await create('看装订', parent.id);
  await page.goto('/#/inbox');
  const open = async () => {
    await page
      .getByTestId('task-row-' + parent.id)
      .getByRole('button', { name: parent.title, exact: true })
      .click();
    return page.locator('.por-subtasks');
  };
  const steps = await open();
  await expect(steps.locator('button[aria-haspopup="menu"]')).toHaveCount(2);
  const names = await steps
    .locator('button[aria-haspopup="menu"]')
    .evaluateAll((items) => items.map((el) => el.getAttribute('aria-label')));
  expect(names).toHaveLength(2);
  const next = names[0]?.includes(first.title) ? last : first;
  await steps.getByRole('button', { name: '任务操作：' + next.title, exact: true }).click();
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/tasks/reorder') && r.request().method() === 'POST');
  await page.getByRole('menuitem', { name: '上移任务：' + next.title, exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  const reopened = await open();
  await expect(reopened.locator('button[aria-haspopup="menu"]').first()).toHaveAttribute(
    'aria-label',
    '任务操作：' + next.title,
  );
});

test('桌面和手机宽度切换后，任务与助手草稿仍属于原任务', async ({ page, request }) => {
  const { data: task } = await (
    await request.post(process.env.E2E_API_URL + '/api/tasks', { data: { title: '保留写到一半的内容', topicId: null } })
  ).json();
  await page.setViewportSize({ width: 1330, height: 850 });
  await page.goto('/#/inbox');
  await page
    .getByTestId('task-row-' + task.id)
    .getByRole('button', { name: task.title, exact: true })
    .click();
  const title = page.getByRole('textbox', { name: '任务标题', exact: true });
  await title.fill('在电脑上写下的标题');
  await page.getByRole('button', { name: '问 AI', exact: true }).click();
  const input = page.getByTestId('ai-assistant').getByRole('textbox', { name: '向 AI 提问', exact: true });
  await input.fill('还没有发送的问题');
  for (const width of [390, 1330]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator('.app-sidebar')).toHaveCount(width > 1023 ? 1 : 0);
    await expect(input).toHaveValue('还没有发送的问题');
    const tabs = page.getByRole('tablist', { name: '工作侧栏' });
    await tabs.getByRole('tab', { name: '任务', exact: true }).click();
    await expect(title).toHaveValue('在电脑上写下的标题');
    await expect(page.getByTestId('task-row-' + task.id)).toHaveCount(1);
    await tabs.getByRole('tab', { name: 'AI 助手', exact: true }).click();
    await expect(input).toHaveValue('还没有发送的问题');
  }
});

// An independent inventory. Reading this from navigationGroups would also erase
// the assertion when an item disappears from the product.
const destinations = {
  today: '今天',
  inbox: '收集箱',
  plan: '规划',
  focus: '专注',
  stats: '统计',
  quadrant: '四象限',
  topics: '清单',
  tags: '标签',
  archived: '已归档',
  search: '搜索',
  knowledge: '工作上下文',
  library: '资料库',
  learning: '学习地图',
  reading: '原文阅读',
  reviews: '定期回顾',
  chat: 'AI 助手',
  personal: '个人助手',
  proposals: '待确认',
  skills: '技能',
  connections: 'AI 连接',
  runs: 'AI 执行',
  worktrees: 'Worktree 管理',
  settings: '设置',
  changes: '变更历史',
  trash: '回收站',
} satisfies Record<Exclude<View, 'board' | 'more'>, string>;

test('从全部逐一打开原有功能，保留独立助手、清单和 Harness 分支', async ({ page, isMobile, request }) => {
  test.setTimeout(90000);
  const response = await request.post(process.env.E2E_API_URL + '/api/topics', { data: { name: '清单入口回归' } });
  expect(response.ok()).toBe(true);
  const { data: topic } = await response.json();
  const groupFor: Record<string, string> = {
    knowledge: '积累', library: '积累', learning: '积累', reading: '积累', reviews: '积累',
    proposals: 'AI 协作', skills: 'AI 协作', connections: 'AI 协作', runs: 'AI 协作', worktrees: '高级工具',
  };
  const openNav = async () => {
    if (isMobile) {
      if (await page.getByRole('dialog', { name: '主导航', exact: true }).count() === 0) {
        await page.getByRole('button', { name: '主导航', exact: true }).click();
      }
      return page.getByRole('dialog', { name: '主导航', exact: true }).locator('.app-sidebar');
    }
    return page.locator('.app-sidebar');
  };
  await page.goto('/#/today');
  for (const [view, label] of Object.entries(destinations)) {
    await test.step(label, async () => {
      const nav = await openNav();
      await expect(nav).toBeVisible();
      const group = groupFor[view];
      const target = nav.getByRole('button', { name: label, exact: true });
      if (group && !(await target.isVisible().catch(() => false))) await nav.getByText(group, { exact: true }).click();
      if (view === 'chat') await nav.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
      else await nav.getByRole('button', { name: label, exact: true }).click();
      if (view === 'chat') {
        await expect(page.getByTestId('ai-assistant')).toBeVisible();
        await expect(page).toHaveURL(/#\/today/);
        await page.getByRole('button', { name: '关闭聊天', exact: true }).click();
        await expect(page.getByTestId('ai-assistant')).toBeHidden();
      } else {
        await expect(page).toHaveURL(new RegExp('#/' + view + '(?:[/?]|$)'));
        if (['settings', 'changes', 'trash'].includes(view)) await expect(page.getByRole('dialog')).toBeVisible();
        else await expect(page.locator('main')).toHaveAttribute('data-page', view);
      }
      if (view === 'topics') {
        await page.locator('main').getByText(topic.name, { exact: true }).first().click();
        await expect(page.locator('main')).toHaveAttribute('data-page', 'board');
        await expect(page).toHaveURL(/#\/board$/);
        await expect(page.getByRole('heading', { name: topic.name, exact: true })).toBeVisible();
        await expect.poll(() => page.evaluate(() => localStorage.getItem('dovun.selectedTopic'))).toBe(topic.id);
      }
      await page.goto('/#/today');
    });
  }
  const nav = await openNav();
  await nav.getByTestId('sidebar-harness-sessions').click();
  await expect(page).toHaveURL(/#\/runs\?.*tab=sessions/);
  await expect(page.locator('main')).toHaveAttribute('data-page', 'runs');
});
