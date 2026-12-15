import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => { (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

test('详情里显示子任务进度、勾选并回车新增', async ({ page, request }) => {
  const parent = (await (await request.post(`${apiUrl}/api/tasks`, { data: { title: '父任务' } })).json()).data;
  const mk = (title: string) => request.post(`${apiUrl}/api/tasks`, { data: { title, topicId: null, parentId: parent.id } });
  await mk('子一'); await mk('子二');
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${parent.id}`).getByRole('button', { name: '父任务', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail.getByLabel('子任务', { exact: true })).toBeVisible();
  await expect(detail.getByText('0/2', { exact: true })).toBeVisible();
  await detail.getByRole('checkbox', { name: '完成任务：子一', exact: true }).click();
  await page.getByRole('button', { name: '确认影响并执行', exact: true }).click();
  await expect(detail.getByRole('checkbox', { name: '重开任务：子一', exact: true })).toBeChecked();
  await expect(detail.getByText('1/2', { exact: true })).toBeVisible();
  await detail.getByLabel('子任务名称', { exact: true }).fill('子三');
  await detail.getByLabel('子任务名称', { exact: true }).press('Enter');
  await page.getByRole('button', { name: '确认影响并执行', exact: true }).click();
  await expect(detail.getByRole('button', { name: '子三', exact: true })).toBeVisible();
  await expect(detail.getByLabel('子任务名称', { exact: true })).toHaveValue('');
});

test('标题旁的勾选框完成任务并划线，取消子任务确认会回滚', async ({ page, request }) => {
  const parent = (await (await request.post(`${apiUrl}/api/tasks`, { data: { title: '父任务' } })).json()).data;
  await request.post(`${apiUrl}/api/tasks`, { data: { title: '子一', topicId: null, parentId: parent.id } });
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${parent.id}`).getByRole('button', { name: '父任务', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await detail.getByRole('checkbox', { name: '完成任务：父任务', exact: true }).click();
  const confirmDialog = page.getByRole('dialog', { name: '一并完成子任务？', exact: true });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(detail.getByRole('checkbox', { name: '完成任务：父任务', exact: true })).not.toBeChecked();
  await detail.getByRole('checkbox', { name: '完成任务：父任务', exact: true }).click();
  await confirmDialog.getByRole('button', { name: '一并完成', exact: true }).click();
  await page.getByRole('button', { name: '确认影响并执行', exact: true }).click();
  await expect(detail.getByRole('checkbox', { name: '重开任务：父任务', exact: true })).toBeChecked();
  await expect(detail.getByLabel('任务标题', { exact: true })).toHaveCSS('text-decoration-line', 'line-through');
});

test('信息行显示当前值', async ({ page, request }) => {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: '有日期', dueDate: '2031-01-02' } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()).data as { id: string };
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '有日期', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail.getByRole('button', { name: '安排时间', exact: true })).toContainText('2031-01-02');
  await expect(detail.getByRole('button', { name: '预计时长', exact: true })).toContainText('设置');
});

test('详情显示所属清单，无清单时显示收集箱', async ({ page, request }) => {
  const topic = (await (await request.post(`${apiUrl}/api/topics`, { data: { name: '发布准备' } })).json()).data as { id: string };
  const inTopic = (await (await request.post(`${apiUrl}/api/tasks`, { data: { title: '清单内任务', topicId: topic.id } })).json()).data as { id: string };
  const loose = (await (await request.post(`${apiUrl}/api/tasks`, { data: { title: '无清单任务' } })).json()).data as { id: string };
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/board');
  await page.reload();
  await page.getByTestId(`task-row-${inTopic.id}`).getByRole('button', { name: '清单内任务', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail.getByTestId('task-topic-row')).toContainText('所属清单');
  await expect(detail.getByTestId('task-topic-row').locator('.task-place-chip')).toHaveText('发布准备');
  await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${loose.id}`).getByRole('button', { name: '无清单任务', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '任务详情', exact: true }).getByTestId('task-topic-row').locator('.task-place-chip')).toHaveText('收集箱');
});

test('详情里修改所属清单，子任务一同移动', async ({ page, request }) => {
  const listA = (await (await request.post(`${apiUrl}/api/topics`, { data: { name: '清单甲' } })).json()).data as { id: string };
  const listB = (await (await request.post(`${apiUrl}/api/topics`, { data: { name: '清单乙' } })).json()).data as { id: string };
  const task = (await (await request.post(`${apiUrl}/api/tasks`, { data: { title: '搬家的任务' } })).json()).data as { id: string };
  const sub = (await (await request.post(`${apiUrl}/api/tasks`, { data: { title: '跟随的子任务', parentId: task.id } })).json()).data as { id: string };
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '搬家的任务', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await detail.getByTestId('task-topic-row').click();
  const picker = page.getByRole('listbox', { name: '移动到清单', exact: true });
  await expect(picker.getByRole('option', { name: '收集箱', exact: true })).toBeDisabled();
  await picker.getByRole('option', { name: '清单乙', exact: true }).click();
  await page.getByRole('button', { name: '确认影响并执行', exact: true }).click();
  await expect(detail.getByTestId('task-topic-row').locator('.task-place-chip')).toHaveText('清单乙');
  await expect.poll(async () => ((await (await request.get(`${apiUrl}/api/tasks/${task.id}`)).json()).data as { topicId: string | null }).topicId).toBe(listB.id);
  await expect.poll(async () => ((await (await request.get(`${apiUrl}/api/tasks/${sub.id}`)).json()).data as { topicId: string | null }).topicId).toBe(listB.id);
  await detail.getByTestId('task-topic-row').click();
  await picker.getByRole('option', { name: '清单甲', exact: true }).click();
  await page.getByRole('button', { name: '确认影响并执行', exact: true }).click();
  await expect(detail.getByTestId('task-topic-row').locator('.task-place-chip')).toHaveText('清单甲');
  await expect.poll(async () => ((await (await request.get(`${apiUrl}/api/tasks/${task.id}`)).json()).data as { topicId: string | null }).topicId).toBe(listA.id);
  await detail.getByTestId('task-topic-row').click();
  await picker.getByRole('option', { name: '收集箱', exact: true }).click();
  await page.getByRole('button', { name: '确认影响并执行', exact: true }).click();
  await expect(detail.getByTestId('task-topic-row').locator('.task-place-chip')).toHaveText('收集箱');
  await expect.poll(async () => ((await (await request.get(`${apiUrl}/api/tasks/${task.id}`)).json()).data as { topicId: string | null }).topicId).toBeNull();
});

test('窄屏多清单选择器保持在视口内，末尾清单可滚动选择', async ({ page, request }) => {
  let lastTopicId = '';
  const lastTopicName = '[PRD]视频类型文件自动提醒-' + 'LongUnbrokenListName'.repeat(8);
  for (let index = 1; index <= 30; index += 1) {
    const response = await request.post(`${apiUrl}/api/topics`, { data: { name: index === 30 ? lastTopicName : `目录清单${index}` } });
    expect(response.ok(), await response.text()).toBe(true);
    lastTopicId = ((await response.json()).data as { id: string }).id;
  }
  const task = (await (await request.post(`${apiUrl}/api/tasks`, { data: { title: '选择末尾清单' } })).json()).data as { id: string };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '选择末尾清单', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await detail.getByTestId('task-topic-row').click();
  const picker = page.getByRole('listbox', { name: '移动到清单', exact: true });
  await expect(picker).toBeVisible();
  await expect.poll(async () => picker.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= window.innerHeight && rect.left >= 0 && rect.right <= window.innerWidth;
  })).toBe(true);
  const last = picker.getByRole('option', { name: lastTopicName, exact: true });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeVisible();
  for (const surface of [picker, picker.locator('[data-radix-select-viewport]'), last]) {
    expect(await surface.evaluate((element) => element.scrollWidth - element.clientWidth), await surface.getAttribute('data-slot') ?? 'select viewport').toBeLessThanOrEqual(1);
  }
  await last.click();
  await expect(detail.getByTestId('task-topic-row').locator('.task-place-chip')).toHaveText(lastTopicName);
  await expect.poll(async () => ((await (await request.get(`${apiUrl}/api/tasks/${task.id}`)).json()).data as { topicId: string | null }).topicId).toBe(lastTopicId);
  expect(await detail.getByTestId('task-topic-row').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});

test('Markdown 加粗在阅读预览显示且保留源码', async ({ page, request }) => {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: '写一句' } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()).data as { id: string };
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '写一句', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  const body = detail.getByLabel('详情', { exact: true });
  await body.fill('**hello world**');
  await expect(body).toBeFocused();
  await detail.getByRole('button', { name: '阅读预览', exact: true }).click();
  await expect(detail.locator('strong')).toHaveText('hello world');
  await detail.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  await expect(body).toHaveValue('**hello world**');
});

test('Markdown 阅读预览渲染标题与安全链接并保留原文', async ({ page, request }, info) => {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: '写一句' } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()).data as { id: string };
  if (!info.project.name.includes('mobile')) await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '写一句', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  const body = detail.getByLabel('详情', { exact: true });
  const markdown = '## [hello world](https://example.com)\n\n[unsafe](javascript:confirm%281%29)';
  await body.fill(markdown);
  await detail.getByRole('button', { name: '阅读预览', exact: true }).click();
  await expect(detail.getByRole('heading', { name: 'hello world', exact: true })).toBeVisible();
  await expect(detail.getByRole('link', { name: 'hello world', exact: true })).toHaveAttribute('href', 'https://example.com');
  await expect(detail.locator('a[href^="javascript:"]')).toHaveCount(0);
  await detail.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  await expect(body).toHaveValue(markdown);
});

test('连续输入逐字回显，停顿后才提交一次', async ({ page, request }) => {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: 'T' } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()).data as { id: string };
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: 'T', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  const patches: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && req.url().includes(`/api/tasks/${task.id}`)) patches.push(req.postData() ?? '');
  });
  const title = detail.getByLabel('任务标题', { exact: true });
  await title.click();
  await title.press('End');
  await title.pressSequentially('ABCD', { delay: 150 });
  // 防抖期内零请求，且每个字符必须立即回显（不等待保存状态变化）。
  expect(patches).toHaveLength(0);
  await expect(title).toHaveValue('TABCD', { timeout: 1000 });
  const body = detail.getByLabel('详情', { exact: true });
  await body.click();
  await body.pressSequentially('EFGH', { delay: 150 });
  expect(patches).toHaveLength(0);
  await expect(body).toHaveValue('EFGH', { timeout: 1000 });
  await expect.poll(() => patches.length, { timeout: 8000 }).toBe(1);
  const payload = JSON.parse(patches[0]) as { title?: string; description?: string };
  expect(payload.title).toBe('TABCD');
  expect(payload.description).toContain('EFGH');
});

const nextFrames = (page: import('@playwright/test').Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

test('组词刚开始、还没写入草稿时收到远端正文：组词期间不替换编辑器，结束后显示最新远端且不回写旧文', async ({ page, request }) => {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: '组词同步', description: '旧正文' } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()).data as { id: string };
  const patches: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && new URL(req.url()).pathname === `/api/tasks/${task.id}`) patches.push(req.postData() ?? '');
  });
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: '组词同步', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  const body = detail.getByLabel('详情', { exact: true });
  await expect(body).toBeEditable();
  await expect(body).toHaveValue('旧正文');

  // 只发 compositionstart，不改 DOM：编辑器还没有任何草稿更新。
  await body.dispatchEvent('compositionstart', { data: '' });
  const refetched = page.waitForResponse(async (call) => {
    if (call.request().method() !== 'GET' || new URL(call.url()).pathname !== `/api/tasks/${task.id}`) return false;
    return ((await call.json()) as { data?: { description?: string } }).data?.description === '远端正文';
  });
  const remote = await request.patch(`${apiUrl}/api/tasks/${task.id}`, { data: { description: '远端正文' } });
  expect(remote.ok(), await remote.text()).toBe(true);
  await refetched;
  await nextFrames(page);
  // 修复前：协调器立刻把草稿换成远端，DescriptionEditor 在组词中 setContent，输入法正在用的 DOM 被替换。
  await expect(body).toHaveValue('旧正文');

  await body.dispatchEvent('compositionend', { data: '' });
  await expect(body).toHaveValue('远端正文');
  await expect(detail.getByRole('alert')).toHaveCount(0);
  await page.waitForTimeout(2_500);
  expect(patches).toEqual([]);
  expect(((await (await request.get(`${apiUrl}/api/tasks/${task.id}`)).json()).data as { description: string }).description).toBe('远端正文');
});

test('A 有草稿且保存在途时切到 B 再回到 A：各自显示自己的正文，保存不串任务', async ({ page, request }) => {
  const make = async (title: string, description: string) => {
    const response = await request.post(`${apiUrl}/api/tasks`, { data: { title, description } });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).data as { id: string };
  };
  const a = await make('任务甲', '甲原文');
  const b = await make('任务乙', '乙原文');
  let releaseA = () => {};
  const heldA = new Promise<void>((resolve) => { releaseA = resolve; });
  let startedA = () => {};
  const startedAPromise = new Promise<void>((resolve) => { startedA = resolve; });
  const patchBodies = new Map<string, string[]>([[a.id, []], [b.id, []]]);
  page.on('request', (req) => {
    if (req.method() !== 'PATCH') return;
    const id = new URL(req.url()).pathname.split('/').pop() ?? '';
    patchBodies.get(id)?.push(req.postData() ?? '');
  });
  await page.route((url) => url.pathname === `/api/tasks/${a.id}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    startedA();
    await heldA;
    await route.continue();
  });
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  const body = detail.getByLabel('详情', { exact: true });
  const open = async (id: string, title: string) => {
    if (await detail.isVisible()) {
      await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
      await expect(detail).toBeHidden();
    }
    await page.getByTestId(`task-row-${id}`).getByRole('button', { name: title, exact: true }).click();
    await expect(detail).toBeVisible();
    await expect(body).toBeEditable();
  };
  const serverDescription = async (id: string) => ((await (await request.get(`${apiUrl}/api/tasks/${id}`)).json()).data as { description: string }).description;

  try {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto('/#/inbox');
    await open(a.id, '任务甲');
    await body.click();
    await page.keyboard.press('End');
    await page.keyboard.type('甲草稿');
    await startedAPromise;

    await open(b.id, '任务乙');
    await expect(body).toHaveValue('乙原文');
    await body.click();
    await page.keyboard.press('End');
    await page.keyboard.type('乙草稿');
    await expect(body).toHaveValue('乙原文乙草稿');

    await open(a.id, '任务甲');
    await expect(body).toHaveValue('甲原文甲草稿');
    releaseA();
    await expect.poll(() => serverDescription(a.id), { timeout: 10_000 }).toBe('甲原文甲草稿');
    await expect.poll(() => serverDescription(b.id), { timeout: 10_000 }).toBe('乙原文乙草稿');
    await expect(body).toHaveValue('甲原文甲草稿');
    for (const payload of patchBodies.get(a.id) ?? []) expect(payload).not.toContain('乙');
    for (const payload of patchBodies.get(b.id) ?? []) expect(payload).not.toContain('甲');
  } finally {
    releaseA();
  }
});

test('保存并预览 Markdown 的列表、表格和代码块时保留完整原文', async ({ page, request }) => {
  const created = await request.post(`${apiUrl}/api/tasks`, { data: { title: 'Markdown 说明' } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()).data as { id: string };
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: 'Markdown 说明', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  const body = detail.getByLabel('详情', { exact: true });
  const list = '- 第一项\n- 第二项';
  const markdown = list + '\n\n> 引用的话\n\n| 列A | 列B |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst answer = 42\n```';
  await body.fill(list);
  await expect(body).toHaveValue(list);
  await body.fill(markdown);
  await detail.getByRole('button', { name: '阅读预览', exact: true }).click();
  await expect(detail.locator('ul > li').filter({ hasText: /第一项|第二项/ })).toHaveCount(2);
  await expect(detail.locator('blockquote')).toHaveText('引用的话');
  await expect(detail.locator('table td')).toHaveCount(2);
  await expect(detail.locator('pre')).toContainText('const answer = 42');
  await expect.poll(async () => ((await (await request.get(`${apiUrl}/api/tasks/${task.id}`)).json()).data as { description: string }).description).toBe(markdown);
});
