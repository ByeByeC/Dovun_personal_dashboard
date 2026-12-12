import { selectTaskView } from './task-view.js';
import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

test.beforeEach(async () => { await resetE2eDatabase(); });
test.afterAll(() => e2eDatabase.$disconnect());

test('page actions and form actions use the same touch height at narrow widths', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [route, name] of [['today', '新建任务'], ['skills', '新建'], ['settings/local', '添加电脑']]) {
    await page.goto('/#/' + route);
    const action = page.getByRole('button', { name, exact: true });
    await expect(action).toBeVisible();
    await expect.poll(async () => (await action.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  }
  await page.getByRole('button', { name: '添加电脑' }).click();
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: '生成连接命令' }) }).last();
  for (const name of ['取消', '生成连接命令']) {
    const action = dialog.getByRole('button', { name, exact: true });
    await expect(action).toBeVisible();
    await expect.poll(async () => (await action.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  }
});

test('reference material sort headers stay readable without horizontal scrolling', async ({ page }) => {
  await page.goto('/#/knowledge/materials');
  const table = page.locator('.ctx-table-wrap');
  await expect(table).toBeVisible();
  for (const width of [390, 320, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(table.getByRole('button', { name: /更新时间/ })).toBeVisible();
    expect.soft(await table.evaluate(el => el.scrollWidth - el.clientWidth), String(width)).toBeLessThanOrEqual(1);
  }
});

test('task submenu fits the available side on a narrow screen', async ({ page, request }) => {
  const seed = await request.post(process.env.E2E_API_URL + '/api/tasks', { data: { title: '核对导览' } });
  expect(seed.ok()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '任务操作：核对导览' }).press('Enter');
  await page.getByRole('menuitem', { name: '移动到', exact: true }).press('ArrowRight');
  const submenu = page.locator('[data-slot="dropdown-menu-sub-content"]');
  await expect(submenu.getByRole('menuitem', { name: '收集箱' })).toBeVisible();
  await expect.poll(() => submenu.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1;
  })).toBe(true);
});

test('full-screen material picker keeps its search and actions in the viewport', async ({ page, request }) => {
  const title = '确认展览资料';
  const created = await request.post(process.env.E2E_API_URL + '/api/tasks', { data: { title } });
  expect(created.ok()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/inbox');
  await page.getByTestId('task-row-' + (await created.json()).data.id).click();
  await page.getByRole('button', { name: '展开抽屉', exact: true }).click();
  await page.getByRole('button', { name: '引用已有资料', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '引用已有资料', exact: true });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(picker.getByRole('textbox')).toBeInViewport({ ratio: 1 });
    for (const name of ['仅关联', '插入引用', '取消']) {
      await expect(picker.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
    }
  }
  await picker.getByRole('button', { name: '取消' }).click();
  await expect(picker).toBeHidden();
});

test('long reference titles leave room for the list switcher, search and linked column', async ({ page, request }) => {
  const api = process.env.E2E_API_URL;
  const response = await request.post(api + '/api/topics', { data: { name: '冬季展览与工作坊' } });
  expect(response.ok()).toBe(true);
  const topicId = (await response.json()).data.id;
  const title = '新版导览手册的工作坊时刻表'.repeat(4);
  const material = await request.post(api + '/api/v1/commands', { data: {
    requestId: crypto.randomUUID(),
    commands: [{ kind: 'material.create', input: { topicId, kind: 'text', title, content: '周六闭馆前归还胸牌' } }],
  } });
  expect(material.ok()).toBe(true);

  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/#/knowledge/materials?topicId=' + topicId);
  const table = page.locator('.ctx-table-wrap');
  const link = table.getByRole('button', { name: title, exact: true });
  await expect(link).toBeVisible();
  const list = page.getByRole('button', { name: /^所属清单/ });
  const search = page.getByRole('button', { name: '搜索上下文', exact: true });
  await expect(search).toBeVisible();
  await expect.poll(async () => {
    const left = await list.boundingBox();
    const right = await search.boundingBox();
    return !!left && !!right && left.x + left.width <= right.x;
  }).toBe(true);
  expect(await table.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect((await table.getByRole('columnheader').last().boundingBox())!.width).toBeGreaterThanOrEqual(48);
  expect((await link.boundingBox())!.height).toBeLessThanOrEqual(72);
});

test('a phone board sheet opens its move choices inside the viewport', async ({ page, request }) => {
  const api = process.env.E2E_API_URL;
  const topic = await request.post(api + '/api/topics', { data: { name: '展览' } });
  expect(topic.ok()).toBe(true);
  const topicId = (await topic.json()).data.id;
  const task = await request.post(api + '/api/tasks', { data: { title: '核对文案', topicId } });
  expect(task.ok()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/board?topicId=' + topicId);
  await selectTaskView(page, '看板');
  await page.getByRole('button', { name: '任务操作：核对文案' }).click();
  await page.getByRole('menuitem', { name: '移动到', exact: true }).press('ArrowRight');
  const inbox = page.getByRole('menuitem', { name: '收集箱', exact: true });
  await expect(inbox).toBeInViewport({ ratio: 1 });
  expect((await inbox.boundingBox())!.width).toBeGreaterThanOrEqual(120);
  await inbox.click();
  await expect(page.getByRole('button', { name: '任务操作：核对文案' })).toBeHidden();
});

test('worktree details and confirmation contain long branch names at phone width', async ({ page }) => {
  const name = 'local-integration-workspace-collection-2026-release-candidate';
  const entry = { path: '/tmp/visual/' + name, name, branch: 'review/' + name, head: '2ae4743f862a', dirtyCount: 0,
    sizeBytes: 945123456, usage: { role: 'integration', status: 'accepted', pushed: false }, action: 'remove' };
  const other = { ...entry, path: '/tmp/visual/notes', name: '笔记校对', branch: 'review/notes', dirtyCount: 3,
    usage: null, action: 'blocked', reason: '有未提交修改' };
  const card = { id: 'preview', nodeId: 'fixture', nodeName: '校对机', status: 'pending', source: 'assistant',
    items: [entry, other], removableCount: 1, removableBytes: entry.sizeBytes, expiresAt: '2026-12-21T18:00:00Z' };
  await page.route('**/api/worktrees', route => route.fulfill({ json: { data: [{
    node: { id: 'fixture', name: card.nodeName, online: true }, inventoryAt: '2026-12-21T12:00:00Z',
    runs: { count: 16, sizeBytes: 7300000 }, freeBytes: 9553531311, worktrees: [entry, other], pendingCards: [card],
  }] } }));
  await page.route('**/api/worktree-cleanups', route => route.fulfill({ json: { data: card } }));
  await page.goto('/#/worktrees');
  const checkbox = page.getByRole('checkbox', { name: '选择 ' + name });
  await expect(checkbox).toBeEnabled();
  const table = page.getByRole('table');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const state = table.locator('tbody tr').last().locator('td').nth(4);
    // A six-column phone table can fit the viewport yet wrap the status one glyph per line.
    await expect.poll(async () => (await state.boundingBox())?.width).toBeGreaterThan(80);
    expect(await table.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await checkbox.check();
  const preview = page.getByRole('button', { name: /删除选中的/ });
  await expect(preview).toBeEnabled();
  await preview.click();
  const dialog = page.getByRole('dialog', { name: '确认删除 worktree' });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test('plugin history and receipt wrap long identifiers', async ({ page }) => {
  const id = '8f0132c171db448fa1e37ffcdf040fd78f0132c171db448fa1e37ffcdf040fd7';
  const title = '学习记录导出';
  const catalog = {
    definitions: [{ id: 'docs', label: '归档', endpoint: 'https://example.invalid', accounts: ['本机'] }],
    accounts: [{ id: 'demo', provider: 'docs', account: '本机', active: true }],
    grants: [{ id: 'one', title, subject: 'workbench', tool: 'list_archives', argsJson: '{"scope":"notes"}', active: true, connectionId: 'demo' }],
    calls: [{ id, status: 'completed', grantId: 'one' }],
  };
  const receipt = { id, status: 'completed', title, provider: 'docs', account: '本机', tool: 'list_archives', subject: 'workbench',
    messageId: id, canPreview: true, data: { title: '练习记录', reference: id }, artifacts: [{ id, name: '学习记录.pdf', mime: 'application/pdf', version: '1' }] };
  await page.route('**/api/plugins', route => route.fulfill({ json: { data: catalog } }));
  await page.route('**/api/plugins/calls/*', route => route.fulfill({ json: { data: receipt } }));
  await page.goto('/#/connections');
  const row = page.getByRole('button', { name: /8f0132c1/ });
  await row.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await row.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await row.click();
  const result = page.getByText(/学习记录.pdf/);
  await expect(result).toBeVisible();
  expect(await result.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});
