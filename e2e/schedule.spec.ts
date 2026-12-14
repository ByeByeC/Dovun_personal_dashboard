import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
import type { Locator } from '@playwright/test';

const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const today = () => { const date = new Date(); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };
const dayShift = (day: string, count: number) => new Date(Date.parse(`${day}T12:00:00Z`) + count * 86400000).toISOString().slice(0, 10);
const showDate = (day: string) => day.replace(/-/g, '/');
const rgbSum = (color: string) => color.match(/\d+/g)!.slice(0, 3).map(Number).reduce((sum, part) => sum + part, 0);
const gearDegrees = (transform: string) => {
  const match = /rotate\(([-\d.]+)deg\)/.exec(transform);
  if (!match) throw new Error(transform);
  return Number(match[1]);
};
async function drag(page: Page, from: Locator, to: Locator) {
  await to.scrollIntoViewIfNeeded();
  await from.scrollIntoViewIfNeeded();
  const source = await from.boundingBox(); const target = await to.boundingBox();
  if (!source || !target) throw new Error('No drag layout');
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(source.x + source.width / 2 + 8, source.y + source.height / 2, { steps: 3 });
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 20 });
  await page.mouse.up();
}
async function openDetails(page: Page, title: string) {
  await page.getByRole('button', { name: `打开任务：${title}`, exact: true }).click();
  await page.getByRole('button', { name: '安排时间', exact: true }).click();
}
/** 手机排期页：在时间格创建一条任务并完成，得到两条可撤销横幅。 */
async function createAndComplete(page: Page, title: string) {
  const day = today();
  await page.getByRole('button', { name: `在${day} 15:00添加任务`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '创建任务', exact: true });
  await dialog.getByLabel('任务标题').fill(title);
  await dialog.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.locator('[data-task-id]').filter({ hasText: title })
    .getByLabel(`完成任务：${title}`, { exact: true }).click();
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(2);
}
/** 通过真实的待安排托盘把任务放进暂存栏，返回暂存栏可见的拖行。 */
async function stageTasks(page: Page, titles: string[]) {
  await page.getByTestId('compact-tray-entry').click();
  const tray = page.getByRole('dialog', { name: '待安排', exact: true });
  await expect(tray).toBeVisible();
  for (const title of titles) await tray.getByRole('button', { name: `安排：${title}`, exact: true }).click();
  await tray.getByRole('button', { name: '关闭面板', exact: true }).click();
  await expect(page.getByTestId('staging-dock')).toBeVisible();
}
/** 横幅与目标区域（暂存栏 / 抽屉）在几何上完全分开。 */
function bannersClearOf(page: Page, selector: string) {
  return page.evaluate((query) => {
    const target = document.querySelector(query);
    if (!target) return false;
    const rect = target.getBoundingClientRect();
    return [...document.querySelectorAll('[data-sonner-toast]')].every((node) => {
      const toast = node.getBoundingClientRect();
      return toast.bottom <= rect.top + 0.5 || toast.top >= rect.bottom - 0.5;
    });
  }, selector);
}
async function centerHitsBanner(page: Page, locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Missing control geometry');
  return page.evaluate(([x, y]) => Boolean(document.elementFromPoint(x, y)?.closest('[data-sonner-toast]')), [box.x + box.width / 2, box.y + box.height / 2] as const);
}
/** 用 Chromium 原生触摸事件从暂存行拖到时间格，验证横幅在场时仍能起手拖动。 */
async function touchDragStagedRow(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', point?: { x: number; y: number }) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [{ ...point, id: 1 }] : [] });
  try {
    await send('touchStart', from);
    await expect(page.getByTestId('plan-drag-overlay')).toBeVisible();
    await send('touchMove', to);
    await expect(page.locator('[data-drop-id][data-over]')).toHaveCount(1);
  } finally {
    await send('touchCancel').catch(() => undefined);
    await cdp.detach();
  }
  await expect(page.getByTestId('plan-drag-overlay')).toBeHidden();
}

// Selected dates now use a solid brand fill in both themes; verify readability,
// rather than the previous light/dark inversion of black and white.
function contrastRatio(a: string, b: string) {
  const luminance = (value: string) => {
    const channels = (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number).map(v => v / 255);
    return channels.reduce((sum, v, i) => sum + (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4) * [.2126, .7152, .0722][i], 0);
  };
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date(`${today()}T12:00:00`));
  await page.addInitScript(() => { if (localStorage.getItem('dovun.plan.showCompleted') === null) localStorage.setItem('dovun.plan.showCompleted', 'true'); });
  await page.addInitScript(() => { (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

test('全天和跨午夜任务在日周月都可找到，时间点不占用时长', async ({ page, request }) => {
  const day = today(); const previous = dayShift(day, -1);
  const create = async (data: Record<string, unknown>) => (await (await request.post(`${api}/api/tasks`, { data })).json()).data;
  const allDay = await create({ title: '全天事项', dueDate: day });
  const range = await create({ title: '跨午夜事项', scheduledStart: `${previous}T23:00`, scheduledEnd: `${day}T01:00` });
  const point = await create({ title: '时间点事项', scheduledStart: `${day}T15:00` });
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await expect(page.locator(`[data-drop-id="allday:${day}"]`)).toContainText(allDay.title);
  const continuation = page.locator(`[data-task-id="${range.id}"]`);
  await expect(continuation).toHaveCount(1);
  await expect(continuation.getByLabel('调整开始：跨午夜事项')).toHaveCount(0);
  await expect(continuation.getByLabel('调整结束：跨午夜事项')).toHaveCount(1);
  await expect(page.locator(`[data-task-id="${point.id}"]`)).toHaveAttribute('data-point', 'true');
  await page.getByRole('button', { name: '周', exact: true }).click();
  await expect(page.locator(`[data-drop-id="allday:${day}"]`)).toContainText('全天事项');
  await expect(page.locator(`[data-task-id="${range.id}"][data-date="${day}"]`)).toHaveCount(1);
  await page.getByRole('button', { name: '月', exact: true }).click();
  await expect(page.locator(`[data-drop-id="cell:${day}"]`)).toContainText('跨午夜事项');
  await page.goto('/#/today');
  await expect(page.getByTestId(`task-row-${range.id}`)).toHaveCount(1);
  await expect(page.getByRole('heading', { name: /^逾期/ })).toHaveCount(0);
});

test('全天任务超过两条时收起，展开后刷新和周视图保持', async ({ page }) => {
  const day = today();
  await e2eDatabase.task.createMany({ data: [
    { id: 'allday-1', title: '全天甲', dueDate: day, sortOrder: 0 },
    { id: 'allday-2', title: '全天乙', dueDate: day, sortOrder: 1 },
    { id: 'allday-3', title: '全天丙', dueDate: day, sortOrder: 2 },
  ] });
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  const zone = page.locator(`[data-drop-id="allday:${day}"]`);
  await expect(zone).toContainText('全天甲');
  await expect(zone).toContainText('全天乙');
  await expect(page.getByText('全天丙', { exact: true })).toHaveCount(0);
  await expect(zone.getByRole('button', { name: '还有 1 个', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '展开全天任务', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({ path: test.info().outputPath('wwa-allday-collapsed-light.png') });
  await zone.getByRole('button', { name: '还有 1 个', exact: true }).click();
  await expect(page.getByText('全天丙', { exact: true })).toBeVisible();
  const expanded = page.getByRole('button', { name: '收起全天任务', exact: true });
  await expect(expanded).toHaveAttribute('aria-expanded', 'true');
  await expect(zone).toHaveCSS('overflow-y', 'visible');
  await page.screenshot({ path: test.info().outputPath('wwa-allday-expanded-light.png') });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.screenshot({ path: test.info().outputPath('wwa-allday-expanded-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await expanded.click();
  await expect(page.getByText('全天丙', { exact: true })).toHaveCount(0);
  await expect(zone).toHaveCSS('max-height', 'none');
  await page.getByRole('button', { name: '展开全天任务', exact: true }).click();
  await page.reload();
  await expect(page.getByText('全天丙', { exact: true })).toBeVisible();
  await e2eDatabase.task.createMany({ data: Array.from({ length: 8 }, (_, index) => ({ id: `allday-extra-${index}`, title: `全天更多${index}`, dueDate: day, sortOrder: 3 + index })) });
  await page.reload();
  const capped = await zone.evaluate((node) => ({ client: node.clientHeight, scroll: node.scrollHeight }));
  expect(capped.scroll).toEqual(capped.client);
  expect(await page.getByTestId('timeline-scroll').evaluate((node) => node.getBoundingClientRect().top)).toBeLessThan(700);
  await page.getByRole('button', { name: '周', exact: true }).click();
  await expect(page.locator(`[data-drop-id="allday:${day}"]`)).toContainText('全天丙');
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.screenshot({ path: test.info().outputPath('wwa-allday-week-1200.png') });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: test.info().outputPath('wwa-allday-week-390.png') });
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  const scroll = page.getByTestId('calendar-horizontal-scroll');
  expect(await scroll.evaluate((node) => node.scrollWidth)).toBeGreaterThan(375);
});

test('详情安排显式保存，取消不写入，时长按钮改变结束时间', async ({ page, request }) => {
  const day = today();
  const item = (await (await request.post(`${api}/api/tasks`, { data: { title: '编辑安排', scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T15:00`, estimatedMinutes: 60 } })).json()).data;
  const read = async () => (await (await request.get(`${api}/api/tasks/${item.id}`)).json()).data;
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click(); await openDetails(page, '编辑安排');
  await page.getByRole('button', { name: '2小时', exact: true }).click();
  expect((await read()).scheduledEnd).toBe(`${day}T15:00`);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '安排时间', exact: true }).click();
  await expect(page.getByLabel('结束时间', { exact: true })).toContainText('15:00');
  await page.getByRole('button', { name: '2小时', exact: true }).click();
  await page.getByRole('button', { name: '保存安排', exact: true }).click();
  await expect.poll(async () => (await read()).scheduledEnd).toBe(`${day}T16:00`);
  await page.getByRole('button', { name: '预计时长', exact: true }).click();
  await page.getByLabel('预计时长分钟', { exact: true }).fill('30');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(async () => (await read()).estimatedMinutes).toBe(30);
  expect((await read()).scheduledEnd).toBe(`${day}T16:00`);
  await page.getByRole('button', { name: '安排时间', exact: true }).click();
  await page.getByLabel('安排方式', { exact: true }).selectOption('point');
  await page.getByRole('button', { name: '保存安排', exact: true }).click();
  await expect.poll(async () => (await read()).scheduledEnd).toBeNull();
});

test('点开时间下拉改时钟，未保存不写入', async ({ page, request }) => {
  const day = today();
  const item = (await (await request.post(`${api}/api/tasks`, { data: { title: '齿轮安排', scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T15:00` } })).json()).data;
  const read = async () => (await (await request.get(`${api}/api/tasks/${item.id}`)).json()).data;
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await openDetails(page, '齿轮安排');
  await page.getByLabel('安排日期', { exact: true }).click();
  const calendar = page.getByRole('dialog', { name: '选择日期', exact: true });
  const selectedDay = calendar.getByRole('button', { name: day, exact: true });
  const lightDay = await selectedDay.evaluate((node) => getComputedStyle(node));
  expect(contrastRatio(lightDay.color, lightDay.backgroundColor)).toBeGreaterThanOrEqual(4.5);
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  const darkDay = await selectedDay.evaluate((node) => getComputedStyle(node));
  expect(contrastRatio(darkDay.color, darkDay.backgroundColor)).toBeGreaterThanOrEqual(4.5);
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await calendar.getByRole('button', { name: '完成', exact: true }).click();

  await page.getByLabel('开始时间', { exact: true }).click();
  const picker = page.getByRole('dialog', { name: '选择时间', exact: true });
  await expect(picker).toBeVisible();
  const viewport = page.viewportSize();
  const box = await picker.boundingBox();
  if (!viewport || !box) throw new Error('时间下拉没有布局');
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.y).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
  const minuteBox = await picker.getByRole('button', { name: '00分', exact: true }).boundingBox();
  if (!minuteBox) throw new Error('分钟滚轮没有布局');
  expect(minuteBox.x + minuteBox.width).toBeLessThanOrEqual(box.x + box.width + 1);
  const hour = picker.getByRole('button', { name: '14时', exact: true });
  await expect.poll(async () => rgbSum(await hour.evaluate((node) => getComputedStyle(node).color))).toBeLessThan(200);
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await expect.poll(async () => rgbSum(await hour.evaluate((node) => getComputedStyle(node).color))).toBeGreaterThan(600);
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  const main = picker.locator('svg').nth(0);
  const pinion = picker.locator('svg').nth(1);
  await expect.poll(async () => gearDegrees(await main.evaluate((node) => node.style.transform))).toBe(420);
  await picker.getByRole('button', { name: '00时', exact: true }).locator('xpath=..').evaluate((node) => { node.scrollTop += 36; });
  await expect.poll(async () => gearDegrees(await main.evaluate((node) => node.style.transform))).toBe(450);
  expect(gearDegrees(await pinion.evaluate((node) => node.style.transform))).toBe(-675);
  await expect(page.getByLabel('开始时间', { exact: true })).toHaveText('15:00');
  await picker.getByRole('button', { name: '18时', exact: true }).click();
  await expect(page.getByLabel('开始时间', { exact: true })).toHaveText('18:00');
  await expect(page.getByLabel('结束时间', { exact: true })).toHaveText('19:00');
  await page.getByLabel('安排方式', { exact: true }).selectOption('point');
  await expect(page.getByLabel('结束时间', { exact: true })).toHaveCount(0);
  await page.getByLabel('时间', { exact: true }).click();
  await expect(page.getByRole('dialog', { name: '选择时间', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存安排', exact: true })).toBeVisible();
  expect((await read()).scheduledStart).toBe(`${day}T14:00`);
  expect((await read()).scheduledEnd).toBe(`${day}T15:00`);
});

test('时间段结束可单独改，跨天和改到次日不写库', async ({ page, request }) => {
  const day = today();
  const next = dayShift(day, 1);
  const item = (await (await request.post(`${api}/api/tasks`, { data: { title: '跨天安排', scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T15:00` } })).json()).data;
  const read = async () => (await (await request.get(`${api}/api/tasks/${item.id}`)).json()).data;
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await openDetails(page, '跨天安排');
  await page.getByLabel('结束时间', { exact: true }).click();
  const picker = page.getByRole('dialog', { name: '选择时间', exact: true });
  const viewport = page.viewportSize();
  const box = await picker.boundingBox();
  if (!viewport || !box) throw new Error('结束时间下拉没有布局');
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  await picker.getByRole('button', { name: '16时', exact: true }).click();
  await expect(page.getByLabel('开始时间', { exact: true })).toHaveText('14:00');
  await expect(page.getByLabel('结束时间', { exact: true })).toHaveText('16:00');
  await picker.getByRole('button', { name: '完成', exact: true }).click();
  const pickDay = async (iso: string) => {
    await page.getByLabel('结束日期', { exact: true }).click();
    const calendar = page.getByRole('dialog', { name: '选择日期', exact: true });
    await expect(calendar).toBeVisible();
    await calendar.getByRole('button', { name: iso, exact: true }).dispatchEvent('click');
    await expect(calendar).toBeHidden();
  };
  await pickDay(next);
  await expect(page.getByLabel('安排日期', { exact: true })).toContainText(showDate(day));
  await expect(page.getByLabel('结束日期', { exact: true })).toContainText(showDate(next));
  await expect(page.getByLabel('开始时间', { exact: true })).toHaveText('14:00');
  await pickDay(day);
  await page.getByLabel('结束时间', { exact: true }).click();
  const endClock = page.getByRole('dialog', { name: '选择时间', exact: true });
  await endClock.getByRole('button', { name: '13时', exact: true }).click();
  await endClock.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('结束时间必须晚于开始时间');
  await expect(page.getByRole('button', { name: '保存安排', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '改到次日', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('结束日期', { exact: true })).toContainText(showDate(next));
  await expect(page.getByLabel('结束时间', { exact: true })).toHaveText('13:00');
  await expect(page.getByLabel('开始时间', { exact: true })).toHaveText('14:00');
  await expect(page.getByRole('button', { name: '保存安排', exact: true })).toBeEnabled();
  expect(await read()).toMatchObject({ scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T15:00` });
});

test('月历翻到闰日再保存', async ({ page, request }) => {
  const day = today();
  const item = (await (await request.post(`${api}/api/tasks`, { data: { title: '闰日安排', dueDate: day } })).json()).data;
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await page.getByRole('button', { name: '闰日安排', exact: true }).click();
  await page.getByRole('button', { name: '安排时间', exact: true }).click();
  await page.getByLabel('安排日期', { exact: true }).click();
  const calendar = page.getByRole('dialog', { name: '选择日期', exact: true });
  for (let step = 0; step < 24; step += 1) {
    if ((await calendar.getByText(/\d+年\d+月/).textContent()) === '2028年2月') break;
    await calendar.getByRole('button', { name: '下个月', exact: true }).click();
  }
  await expect(calendar.getByText('2028年2月', { exact: true })).toBeVisible();
  await calendar.getByRole('button', { name: '2028-02-29', exact: true }).dispatchEvent('click');
  await expect(page.getByLabel('安排日期', { exact: true })).toContainText('2028/02/29');
  await page.getByRole('button', { name: '保存安排', exact: true }).click();
  await expect.poll(async () => (await (await request.get(`${api}/api/tasks/${item.id}`)).json()).data.dueDate).toBe('2028-02-29');
});

test('创建任务时打开时刻和月历，对话框保持打开', async ({ page, request }) => {
  const day = today();
  const next = dayShift(day, 1);
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await page.getByRole('button', { name: `在${day} 15:00添加任务`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '创建任务', exact: true });
  await dialog.getByLabel('开始时间', { exact: true }).click();
  const picker = page.getByRole('dialog', { name: '选择时间', exact: true });
  await expect(picker).toBeVisible();
  await expect(dialog).toBeVisible();
  await picker.getByRole('button', { name: '18时', exact: true }).click();
  await expect(dialog.getByLabel('开始时间', { exact: true })).toHaveText('18:00');
  await expect(dialog.getByLabel('结束时间', { exact: true })).toHaveText('19:00');
  await picker.getByRole('button', { name: '完成', exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('安排日期', { exact: true }).click();
  const calendar = page.getByRole('dialog', { name: '选择日期', exact: true });
  await calendar.getByRole('button', { name: next, exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('安排日期', { exact: true })).toContainText(showDate(next));
  await expect(dialog.getByLabel('结束日期', { exact: true })).toContainText(showDate(next));
  await expect(dialog.getByLabel('开始时间', { exact: true })).toHaveText('18:00');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect((await (await request.get(`${api}/api/tasks`)).json()).data).toHaveLength(0);
});

test('空白处创建支持输入法和取消，完成后保留且隐藏选择可恢复', async ({ page, request }) => {
  const day = today();
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  const slot = page.getByRole('button', { name: `在${day} 15:00添加任务`, exact: true });
  await slot.click();
  let dialog = page.getByRole('dialog', { name: '创建任务', exact: true });
  await dialog.getByLabel('任务标题').fill('取消的草稿');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect((await (await request.get(`${api}/api/tasks`)).json()).data).toHaveLength(0);
  await slot.click(); dialog = page.getByRole('dialog', { name: '创建任务', exact: true });
  const title = dialog.getByLabel('任务标题');
  await title.dispatchEvent('compositionstart'); await title.fill('输入法创建'); await title.press('Enter');
  expect((await (await request.get(`${api}/api/tasks`)).json()).data).toHaveLength(0);
  await title.dispatchEvent('compositionend');
  await dialog.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const rows = (await (await request.get(`${api}/api/tasks`)).json()).data;
  expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ title: '输入法创建', topicId: null, scheduledStart: `${day}T15:00`, scheduledEnd: `${day}T16:00` });
  const block = page.locator(`[data-task-id="${rows[0].id}"]`);
  await block.getByLabel('完成任务：输入法创建', { exact: true }).click();
  await expect(block.getByLabel('重开任务：输入法创建')).toBeChecked();
  await page.getByRole('button', { name: '更多规划操作', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true }).click();
  await expect(block).toHaveCount(0);
  await page.reload(); await page.getByRole('button', { name: '更多规划操作', exact: true }).click();
  await expect(page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true })).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true }).click(); await expect(block).toHaveCount(1);
});

test('提示条显示时排期页头与菜单仍可点，撤销仍可用', async ({ page, request }) => {
  const day = today();
  const phone = () => page.viewportSize()!.width <= 639;
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await page.getByRole('button', { name: `在${day} 15:00添加任务`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '创建任务', exact: true });
  await dialog.getByLabel('任务标题').fill('带提示操作');
  await dialog.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const block = page.locator('[data-task-id]').filter({ hasText: '带提示操作' });
  await block.getByLabel('完成任务：带提示操作', { exact: true }).click();
  const banners = page.locator('[data-sonner-toast]');
  await expect(banners).toHaveCount(2);
  // 横幅刚出现时还在入场动画中，先等它停稳，再看真实的命中点。
  let previousBoxes = '';
  await expect.poll(async () => {
    const boxes = await banners.evaluateAll((nodes) => nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return `${rect.x},${rect.y},${rect.width},${rect.height}`;
    }).join('|'));
    const settled = boxes.length > 0 && boxes === previousBoxes;
    previousBoxes = boxes;
    return settled;
  }, { message: '提示条位置稳定' }).toBe(true);
  const coveredByBanner = (selector: string, text?: string) => page.evaluate(([query, label]) => {
    const nodes = [...document.querySelectorAll(query)];
    const node = label ? nodes.find((item) => item.textContent === label) : nodes[0];
    if (!node) return true;
    const rect = node.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return Boolean(hit?.closest('[data-sonner-toast]'));
  }, [selector, text ?? ''] as const);
  // 页头“更多规划操作”和菜单首项都不能被提示条盖住，然后用真实点击/触摸操作。
  await expect.poll(() => coveredByBanner('button[aria-label="更多规划操作"]')).toBe(false);
  const more = page.getByRole('button', { name: '更多规划操作', exact: true });
  if (phone()) await more.tap(); else await more.click();
  const showCompleted = page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true });
  await expect(showCompleted).toBeVisible();
  await expect.poll(() => coveredByBanner('[role="menuitemcheckbox"]', '显示已完成')).toBe(false);
  if (phone()) await showCompleted.tap(); else await showCompleted.click();
  await expect(block).toHaveCount(0);
  // 显式撤销仍可用：撤销刚才的完成，任务回到未完成，提示条在场时也能点。
  await expect(banners).toHaveCount(2);
  const undo = banners.filter({ hasText: '已完成 1 项任务' }).getByRole('button', { name: '撤销', exact: true });
  await expect(undo).toBeVisible();
  if (phone()) await undo.tap(); else await undo.click();
  await expect.poll(async () => (await (await request.get(`${api}/api/tasks?status=all`)).json()).data
    .find((row: { title: string }) => row.title === '带提示操作')?.status).toBe('todo');
});

test('提示条显示时暂存栏最后一行仍能拖动，栏头仍可展开', async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', '暂存栏和底部抽屉只在手机视口出现');
  const titles = ['暂存甲', '暂存乙', '暂存丙'];
  for (const title of titles) expect((await request.post(`${api}/api/tasks`, { data: { title } })).ok()).toBe(true);
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await expect(page.getByTestId('timeline-scroll')).toBeVisible();
  await stageTasks(page, titles);
  const dock = page.getByTestId('staging-dock');
  const rows = dock.getByTestId('staged-drag');
  await expect(rows).toHaveCount(3);
  await createAndComplete(page, '提示条拖动验收');
  await expect.poll(() => bannersClearOf(page, '[data-testid="staging-dock"]'), { message: '横幅应整体让开暂存栏' }).toBe(true);
  const last = rows.last();
  await expect.poll(() => centerHitsBanner(page, last), { message: '暂存栏最后一行中心不应命中横幅' }).toBe(false);

  // 从最后一行起手，用真实触摸事件拖到当前可见的时间格；拖到一半取消，暂存保持不变。
  await page.locator('main.app-main').evaluate((el) => { el.scrollTop = 0; });
  await page.getByTestId('timeline-scroll').evaluate((el) => {
    const main = el.closest('main');
    if (main) main.scrollTop = Math.max(0, el.getBoundingClientRect().top - main.getBoundingClientRect().top - 235);
  });
  const rowBox = await last.boundingBox();
  if (!rowBox) throw new Error('暂存行没有几何');
  const target = await page.evaluate(() => {
    const scroll = document.querySelector('[data-testid="timeline-scroll"]')!.getBoundingClientRect();
    const dock = document.querySelector('[data-testid="staging-dock"]')!.getBoundingClientRect();
    const floor = Math.min(scroll.bottom, dock.top) - 8;
    for (const slot of document.querySelectorAll<HTMLElement>('[data-drop-id^="slot:"]')) {
      const rect = slot.getBoundingClientRect();
      if (rect.height < 8 || rect.top < Math.max(scroll.top, 80) + 4 || rect.bottom > floor) continue;
      const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 4 };
      const hit = document.elementFromPoint(point.x, point.y);
      if (hit?.closest('[data-drop-id^="slot:"]') === slot) return point;
    }
    return null;
  });
  if (!target) throw new Error('当前视口没有可拖入的时间格');
  await touchDragStagedRow(page, { x: rowBox.x + rowBox.width / 2, y: rowBox.y + rowBox.height / 2 }, target);
  await expect(rows).toHaveCount(3);

  // 暂存栏栏头的展开按钮和随后打开的托盘关闭按钮都不能被横幅盖住。
  const expand = dock.getByRole('button', { name: /^展开暂存区/ });
  await expect.poll(() => centerHitsBanner(page, expand), { message: '展开暂存区中心不应命中横幅' }).toBe(false);
  await expand.tap();
  const tray = page.getByRole('dialog', { name: '待安排', exact: true });
  await expect(tray).toBeVisible();
  const close = tray.getByRole('button', { name: '关闭面板', exact: true });
  if (await page.locator('[data-sonner-toast]').count()) {
    await expect.poll(() => centerHitsBanner(page, close), { message: '托盘关闭按钮中心不应命中横幅' }).toBe(false);
  }
  await close.tap();
  await expect(tray).toBeHidden();
});

test('提示条显示时助手输入与发送不被盖住', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', '助手底部抽屉只在手机视口出现');
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await createAndComplete(page, '提示条助手验收');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).tap();
  const sheet = page.locator('aside.dovun-mobile-sheet[data-chat]');
  await expect(sheet).toBeVisible();
  await expect.poll(() => bannersClearOf(page, 'aside.dovun-mobile-sheet[data-chat]'), { message: '横幅应整体让开助手抽屉' }).toBe(true);
  const input = sheet.getByRole('textbox', { name: '向 AI 提问' });
  const send = sheet.getByRole('button', { name: '发送', exact: true });
  await expect.poll(() => centerHitsBanner(page, input), { message: '助手输入框中心不应命中横幅' }).toBe(false);
  await expect.poll(() => centerHitsBanner(page, send), { message: '助手发送按钮中心不应命中横幅' }).toBe(false);
  await input.tap();
  await expect(input).toBeFocused();
  await input.fill('提示条在场时仍可输入');
  await expect(input).toHaveValue('提示条在场时仍可输入');
  await expect.poll(() => centerHitsBanner(page, send), { message: '助手发送按钮中心不应命中横幅' }).toBe(false);
});

test('提示条显示时任务详情底部控件仍可点', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', '任务详情底部抽屉只在手机视口出现');
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await createAndComplete(page, '提示条详情验收');
  await page.getByRole('button', { name: '打开任务：提示条详情验收', exact: true }).tap();
  const sheet = page.locator('.dovun-mobile-task-rail');
  await expect(sheet).toBeVisible();
  await expect.poll(() => bannersClearOf(page, '.dovun-mobile-task-rail'), { message: '横幅应整体让开任务详情抽屉' }).toBe(true);
  const panel = sheet.locator('[id^="detail-panel-"][role="tabpanel"]');
  await panel.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  const subtask = sheet.getByLabel('子任务名称', { exact: true });
  await expect(subtask).toBeVisible();
  const box = await subtask.boundingBox();
  if (!box) throw new Error('子任务输入框没有几何');
  expect(box.y + box.height / 2).toBeGreaterThan(600);
  await expect.poll(() => centerHitsBanner(page, subtask), { message: '详情底部子任务输入框中心不应命中横幅' }).toBe(false);
  await subtask.tap();
  await expect(subtask).toBeFocused();
});

test('窄屏 375×667 下提示条仍让开暂存栏和页头', async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', '手机暂存栏只在手机视口出现');
  await page.setViewportSize({ width: 375, height: 667 });
  const titles = ['窄屏甲', '窄屏乙', '窄屏丙'];
  for (const title of titles) expect((await request.post(`${api}/api/tasks`, { data: { title } })).ok()).toBe(true);
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await expect(page.getByTestId('timeline-scroll')).toBeVisible();
  await stageTasks(page, titles);
  await createAndComplete(page, '窄屏提示条验收');
  await expect.poll(() => bannersClearOf(page, '[data-testid="staging-dock"]'), { message: '窄屏横幅应让开暂存栏' }).toBe(true);
  const more = page.getByRole('button', { name: '更多规划操作', exact: true });
  await expect.poll(() => centerHitsBanner(page, more), { message: '窄屏页头菜单中心不应命中横幅' }).toBe(false);
  const last = page.getByTestId('staging-dock').getByTestId('staged-drag').last();
  await expect.poll(() => centerHitsBanner(page, last), { message: '窄屏暂存栏最后一行不应命中横幅' }).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('桌面提示条仍在顶部居中，不挡页头菜单', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', '桌面浏览器宽度');
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await createAndComplete(page, '桌面提示条验收');
  const toaster = page.locator('[data-sonner-toaster]');
  await expect(toaster).toHaveAttribute('data-y-position', 'top');
  const more = page.getByRole('button', { name: '更多规划操作', exact: true });
  await expect.poll(() => centerHitsBanner(page, more), { message: '桌面页头菜单中心不应命中横幅' }).toBe(false);
  const banner = (await page.locator('[data-sonner-toast]').first().boundingBox())!;
  const header = (await more.boundingBox())!;
  expect(banner.x + banner.width <= header.x || banner.x >= header.x + header.width).toBe(true);
});

test('安排任务超过50条可搜索、筛选并打开，窄屏周视图没有页面溢出', async ({ page, request }) => {
  // Seed directly in the isolated E2E database to avoid 55 command round-trips.
  await e2eDatabase.task.createMany({ data: Array.from({ length: 55 }, (_, index) => ({ id: `tray-${index}`, title: `待安排${index}` })) });
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await page.getByRole('button', { name: /^待安排/ }).click();
  if (page.viewportSize()!.width <= 639) {
    // Phone tray now stages rather than opening task detail; the entire list remains available.
    const sheet = page.getByRole('dialog', { name: '待安排', exact: true });
    await expect(sheet.getByRole('button', { name: /^安排：/ })).toHaveCount(55);
    await sheet.getByRole('button', { name: '安排：待安排54', exact: true }).click();
    await expect(sheet.getByRole('button', { name: '已暂存：待安排54' })).toBeDisabled();
    await sheet.getByRole('button', { name: '关闭面板' }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByTestId('staging-dock')).toContainText('待安排54');
    await page.getByRole('button', { name: '隐藏底部暂存栏' }).click();
    await expect(page.getByTestId('hidden-staging-indicator')).toHaveText('暂存 1 项');
  } else {
    await expect(page.getByTestId('tray-item')).toHaveCount(55);
    await page.getByLabel('搜索安排任务').fill('待安排54');
    await expect(page.getByTestId('tray-item')).toHaveCount(1);
    await page.getByTestId('tray-item').click();
    await expect(page.getByRole('dialog', { name: '任务详情', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '关闭工作侧栏', exact: true }).click();
  }
  await page.setViewportSize({ width: 375, height: 800 });
  await page.getByRole('button', { name: '周', exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  const scroll = page.getByTestId('calendar-horizontal-scroll');
  expect(await scroll.evaluate((node) => node.scrollWidth)).toBeGreaterThan(375);
  // Capture both themes for visual verification without adding tracked artifacts.
  await page.screenshot({ path: test.info().outputPath('wwa-schedule-mobile-light.png') });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.screenshot({ path: test.info().outputPath('wwa-schedule-mobile-dark.png') });
  expect((await (await request.get(`${api}/api/tasks`)).json()).data).toHaveLength(55);
});

test('拖动安排、缩放、拖回取消和撤销保持一致', async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '触屏使用已覆盖的详情编辑入口');
  await page.setViewportSize({ width: 1500, height: 1000 });
  const day = today();
  const item = (await (await request.post(`${api}/api/tasks`, { data: { title: '拖动完整闭环', estimatedMinutes: 90 } })).json()).data;
  const read = async () => (await (await request.get(`${api}/api/tasks/${item.id}`)).json()).data;
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  const slot = page.locator(`[data-drop-id="slot:${day}:14:00"]`);
  await page.getByRole('button', { name: /^待安排/ }).click();
  await drag(page, page.getByTestId('tray-item'), slot);
  await expect.poll(async () => (await read()).scheduledStart).toBe(`${day}T14:00`);
  const block = page.locator(`[data-task-id="${item.id}"]`);
  await block.scrollIntoViewIfNeeded();
  const handle = block.getByLabel('调整结束：拖动完整闭环'); const box = await handle.boundingBox();
  if (!box) throw new Error('No resize handle');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 28, { steps: 10 }); await page.mouse.up();
  await expect.poll(async () => (await read()).scheduledEnd).toBe(`${day}T16:00`);
  await page.screenshot({ path: test.info().outputPath('wwa-schedule-desktop-light.png') });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.screenshot({ path: test.info().outputPath('wwa-schedule-desktop-dark.png') });
  await drag(page, block.getByRole('button', { name: '打开任务：拖动完整闭环', exact: true }), page.locator('[data-drop-id="unschedule"]'));
  await expect.poll(async () => (await read()).dueDate).toBeNull();
  expect(await read()).toMatchObject({ scheduledStart: null, scheduledEnd: null, estimatedMinutes: 90 });
  await page.goto('/#/changes');
  const cancellation = page.getByTestId('change-row').filter({ hasText: '拖动完整闭环' })
    .filter({ has: page.getByText('更新', { exact: true }) }).first();
  await cancellation.getByRole('button', { name: '撤销', exact: true }).click();
  await expect.poll(read).toMatchObject({
    dueDate: day, scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T16:00`, estimatedMinutes: 90,
  });
});

test('打开弹层期间外部更新会触发版本冲突，不覆盖安排或预计时长', async ({ page, request }) => {
  const day = today();
  const item = (await (await request.post(`${api}/api/tasks`, { data: { title: '外部并发安排', scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T15:00`, estimatedMinutes: 60 } })).json()).data;
  const read = async () => (await (await request.get(`${api}/api/tasks/${item.id}`)).json()).data;
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click(); await openDetails(page, '外部并发安排');
  await page.getByRole('button', { name: '2小时', exact: true }).click();
  await request.patch(`${api}/api/tasks/${item.id}`, { data: { scheduledStart: `${day}T17:00`, scheduledEnd: `${day}T18:00` } });
  await expect(page.getByRole('button', { name: '安排时间', exact: true })).toContainText('17:00');
  const [conflict] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`/api/tasks/${item.id}`) && response.request().method() === 'PATCH'),
    page.getByRole('button', { name: '保存安排', exact: true }).click(),
  ]);
  expect(conflict.status()).toBe(409);
  expect(await read()).toMatchObject({ scheduledStart: `${day}T17:00`, scheduledEnd: `${day}T18:00` });
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '预计时长', exact: true }).click();
  await page.getByLabel('预计时长分钟', { exact: true }).fill('30');
  await request.patch(`${api}/api/tasks/${item.id}`, { data: { estimatedMinutes: 90 } });
  await expect(page.getByRole('button', { name: '预计时长', exact: true })).toContainText('90分钟');
  const [estimateConflict] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`/api/tasks/${item.id}`) && response.request().method() === 'PATCH'),
    page.getByRole('button', { name: '保存', exact: true }).click(),
  ]);
  expect(estimateConflict.status()).toBe(409);
  expect((await read()).estimatedMinutes).toBe(90);
});

test('拖动保存失败后恢复原安排，不留下预览块', async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '触屏使用详情编辑');
  await page.setViewportSize({ width: 1500, height: 1000 });
  const day = today();
  const item = (await (await request.post(`${api}/api/tasks`, { data: { title: '保存失败安排', scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T15:00` } })).json()).data;
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await page.route(`**/api/tasks/${item.id}`, async (route) => {
    if (route.request().method() === 'PATCH') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ data: null, code: 'TEST_FAILURE', error: '安排保存失败' }) });
    return route.continue();
  });
  const block = page.locator(`[data-task-id="${item.id}"]`);
  const cardTop = () => block.evaluate(node => (node.parentElement as HTMLElement).style.top);
  const savedTop = await cardTop();
  await page.getByRole('button', { name: /^待安排/ }).click();
  await drag(page, block.getByRole('button', { name: '打开任务：保存失败安排', exact: true }), page.locator('[data-drop-id="unschedule"]'));
  await expect(page.getByText('安排保存失败', { exact: true })).toBeVisible();
  await expect(block).toHaveCount(1);
  expect((await (await request.get(`${api}/api/tasks/${item.id}`)).json()).data).toMatchObject({ dueDate: day, scheduledStart: `${day}T14:00`, scheduledEnd: `${day}T15:00` });
  expect(await cardTop()).toBe(savedTop);
});
