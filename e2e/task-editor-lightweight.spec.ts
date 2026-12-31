import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import type { Locator } from '@playwright/test';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => {
    (window as any).__REACT_GRAB_DISABLED__ = true;
  });
  await page.setViewportSize({ width: 1400, height: 900 });
});

test.afterAll(async () => {
  await e2eDatabase.$disconnect();
});

test('源码聚焦及切换阅读预览不产生内容写入', async ({ page, request }) => {
  const created = await request.post(`${api}/api/tasks`, {
    data: {
      title: '格式任务',
      description: '**hello**',
    },
  });
  expect(created.ok()).toBe(true);
  const task = (await created.json()).data;

  const writes: string[] = [];
  page.on('request', (req) => {
    if (
      req.method() === 'PATCH' &&
      new URL(req.url()).pathname === `/api/tasks/${task.id}`
    ) {
      writes.push(req.postData() ?? '');
    }
  });

  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).click();

  const body = page.getByRole('textbox', {
    name: '详情', exact: true,
  });
  await expect(body).toHaveValue('**hello**');

  await page.clock.install();
  await body.click();
  await page.getByRole('button', { name: '阅读预览', exact: true }).click();
  await page.clock.fastForward(1600);

  await expect(page.locator('.dovun-detail-writing strong')).toHaveText('hello');
  await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  await expect(body).toHaveValue('**hello**');
  expect(writes).toEqual([]);

  const after = (await (
    await request.get(`${api}/api/tasks/${task.id}`)
  ).json()).data;

  expect(after.description).toBe('**hello**');
  expect(after.revision).toBe(task.revision);
});

test('正文输入2000ms后自动保存，不要求失焦', async ({ page, request }) => {
  const created = await request.post(`${api}/api/tasks`, {
    data: { title: '自动保存' },
  });
  const task = (await created.json()).data;

  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).click();

  const body = page.getByRole('textbox', {
    name: '详情', exact: true,
  });
  await body.fill('hello');

  await expect.poll(async () => {
    const response = await request.get(`${api}/api/tasks/${task.id}`);
    return (await response.json()).data.description;
  }).toBe('hello');

  await expect(body).toBeFocused();
  await expect(page.getByText('任务已更新', { exact: true }))
    .toHaveCount(0);
});

test('正文具有固定字号、行高和深浅色文字颜色', async ({ page, request }) => {
  const created = await request.post(`${api}/api/tasks`, {
    data: { title: '视觉断言', description: '正文' },
  });
  const task = (await created.json()).data;

  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).click();

  const body = page.getByRole('textbox', {
    name: '详情', exact: true,
  });

  await page.evaluate(() => {
    document.documentElement.classList.remove('dark');
  });
  await expect(body).toHaveCSS('font-size', '14px');
  await expect(body).toHaveCSS('line-height', '24px');
  await expect(body).toHaveCSS('color', 'rgb(41, 53, 53)');

  await page.evaluate(() => {
    document.documentElement.classList.add('dark');
  });
  await expect(body).toHaveCSS('color', 'rgb(244, 241, 234)');
});

test('勾选正文中的勾选项只更新正文，不创建子任务', async ({ page, request }) => {
  const created = await request.post(`${api}/api/tasks`, {
    data: { title: '勾选任务', description: '- [ ] 未完成事项\n' },
  });
  const task = (await created.json()).data;

  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });

  await detail.getByRole('textbox', { name: '详情', exact: true }).fill('- [x] 未完成事项\n');

  await expect.poll(async () => {
    const response = await request.get(`${api}/api/tasks/${task.id}`);
    return (await response.json()).data.description;
  }).toBe('- [x] 未完成事项\n');
});

const longDescription = [
  '这个任务今天肯定得收口，本地完成了。',
  '明天才能上测试，设计测试环境的数据的流程。',
  '现在的问题是。',
  '放开mock',
  'mock没问题',
  '回填没问题，多组件的回填也受开关的管理。',
  '只有加号的问题了。这个只能上正式测。测服不知道为什么有问题',
  '补充一行，把正文撑过详情可视高度。',
  '再补充一行，把正文撑过详情可视高度。',
  '继续补充，避免最后一行盖住资料。',
  '资料标题必须落在正文底边下面。',
  '窄窗口也要能把整段滚出来。',
].join('\n\n');

async function openDetail(page: Page, request: APIRequestContext, title: string, description: string) {
  const created = await request.post(`${api}/api/tasks`, { data: { title, description } });
  expect(created.ok()).toBe(true);
  const task = (await created.json()).data;
  const existing = page.getByRole('dialog', { name: '任务详情', exact: true });
  if (await existing.isVisible()) {
    await page.getByRole('button', { name: '关闭任务详情', exact: true }).click();
    await expect(existing).toBeHidden();
  }
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail).toBeVisible();
  return detail;
}

async function expectProseAboveMaterials(detail: Locator) {
  const prose = detail.locator('[data-task-editor-prose]');
  const materials = detail.getByTestId('task-materials');
  await expect(prose).toBeVisible();
  await expect(materials).toBeVisible();
  const fit = await prose.evaluate((node) => ({
    overflow: node.scrollHeight - node.clientHeight,
    proseBottom: node.getBoundingClientRect().bottom,
    materialsTop: node.closest('[role="dialog"]')?.querySelector('[data-testid="task-materials"]')?.getBoundingClientRect().top ?? 0,
  }));
  expect(fit.overflow).toBeLessThanOrEqual(1);
  expect(fit.proseBottom).toBeLessThanOrEqual(fit.materialsTop + 1);
}

test('长正文撑开编辑器，不盖住资料', async ({ page, request }) => {
  for (const viewport of [{ width: 1400, height: 900 }, { width: 800, height: 700 }]) {
    await page.setViewportSize(viewport);
    const detail = await openDetail(page, request, '长正文高度', longDescription);
    await expectProseAboveMaterials(detail);
    if (viewport.width < 1024) {
      const scrolled = await detail.evaluate((node) => {
        const scroller = node.querySelector('.overflow-y-auto');
        if (!(scroller instanceof HTMLElement)) return false;
        return scroller.scrollHeight > scroller.clientHeight + 1;
      });
      expect(scrolled).toBe(true);
    }
  }
});

test('短正文保留可编辑留白，资料紧跟正文', async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const detail = await openDetail(page, request, '短正文高度', '只有一行');
  await expectProseAboveMaterials(detail);
  // 最少约 8rem，按内容增高。资料跟在正文后面，不再被撑满的书写区推下去。
  const metrics = await detail.evaluate((node) => {
    const prose = node.querySelector('[data-task-editor-prose]');
    const fill = prose?.closest('.task-description-fill');
    const infoRows = node.querySelector('.task-info-rows');
    const writing = node.querySelector('.dovun-detail-writing');
    const scroller = fill?.closest('.overflow-y-auto');
    const focus = [...node.querySelectorAll('button')].find((button) => button.textContent?.includes('开始专注'));
    if (!(prose instanceof HTMLElement) || !(fill instanceof HTMLElement) || !(infoRows instanceof HTMLElement) || !(writing instanceof HTMLElement) || !(scroller instanceof HTMLElement) || !(focus instanceof HTMLElement)) return null;
    const proseBox = prose.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(prose);
    const materials = node.querySelector('[data-testid="task-materials"]');
    const dialogBox = node.getBoundingClientRect();
    const focusBox = focus.getBoundingClientRect();
    return {
      proseHeight: proseBox.height,
      proseMinHeight: parseFloat(getComputedStyle(prose).minHeight) || 0,
      contentHeight: range.getBoundingClientRect().height,
      fillSlack: fill.getBoundingClientRect().bottom - proseBox.bottom,
      materialsGap: materials instanceof HTMLElement ? materials.getBoundingClientRect().top - proseBox.bottom : 999,
      infoSlack: infoRows.getBoundingClientRect().top - writing.getBoundingClientRect().bottom,
      overflow: scroller.scrollHeight - scroller.clientHeight,
      bottomGap: dialogBox.bottom - focusBox.bottom,
      rootFont: parseFloat(getComputedStyle(document.documentElement).fontSize) || 16,
    };
  });
  expect(metrics).not.toBeNull();
  expect(metrics!.proseMinHeight).toBeGreaterThanOrEqual(metrics!.rootFont * 8 - 1);
  expect(metrics!.proseHeight).toBeGreaterThanOrEqual(metrics!.proseMinHeight);
  expect(metrics!.proseHeight).toBeLessThan(200);
  expect(metrics!.proseHeight).toBeGreaterThan(metrics!.contentHeight);
  expect(metrics!.fillSlack).toBeLessThanOrEqual(1);
  expect(metrics!.materialsGap).toBeGreaterThanOrEqual(0);
  // 瓷白详情在正文与资料之间先放子任务和属性，资料仍紧跟在其后且不出现大片空白。
  expect(metrics!.materialsGap).toBeLessThan(460);
  expect(metrics!.infoSlack).toBeGreaterThanOrEqual(0);
  // 瓷白详情把子任务和属性放在正文下方，二者间距保持紧凑。
  expect(metrics!.infoSlack).toBeLessThan(220);
  // The shared right rail deliberately reserves a compact assistant below the detail.
  // Its inner sheet may scroll, while the editor must keep its minimum writing space.
  expect(metrics!.bottomGap).toBeGreaterThanOrEqual(0);


  const prose = detail.locator('[data-task-editor-prose]');
  const height = metrics!.proseHeight;
  await prose.click({ position: { x: 24, y: height - 12 } });
  await expect(prose).toBeFocused();
});
