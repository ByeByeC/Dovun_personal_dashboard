import { positionTimeGrid } from './plan-grid-scroll.js';
import { openAssistantFromNavigation } from './shell-actions.js';
import { test, expect, type Locator, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const apiUrl = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const day = '2026-10-16';

test.use({ timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date('2026-10-16T13:00:00+08:00'));
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

const at = (time: string, date = day) => `${date}T${time}`;
/** The scenario from the requirement screenshot: three tasks chained from 15:00 to 17:00, the 15:00–16:00 one completed. */
async function seedScreenshotScenario() {
  await e2eDatabase.task.createMany({ data: [
    { id: 'bug-8925', title: '[BUGONLINE-8925] 抖音-在抖音平台使用青鸟协同智能退款时，退款原因映射不正确', scheduledStart: at('14:00'), scheduledEnd: at('15:00'), dueDate: day },
    { id: 'bug-10799', title: '[BUGONLINE-10799] 淘宝+青鸟工单登记时有消息提醒，但列表不刷新', scheduledStart: at('14:00'), scheduledEnd: at('15:00'), dueDate: day },
    { id: 'qps', title: '统计qps', scheduledStart: at('15:00'), scheduledEnd: at('16:00'), dueDate: day, status: 'done' },
    { id: 'alipay', title: '支付宝批量打款接口评估', scheduledStart: at('15:00'), scheduledEnd: at('16:30'), dueDate: day },
    { id: 'bugfix', title: 'bug修复', scheduledStart: at('16:00'), scheduledEnd: at('17:00'), dueDate: day },
  ] });
}
const column = (page: Page, date = day) => page.locator(`[data-testid="time-band-day"][data-date="${date}"]`);
const card = (scope: Locator, id: string) => scope.locator(`[data-testid="task-block"][data-task-id="${id}"]`).locator('xpath=..');
async function lanes(scope: Locator, id: string) {
  const node = card(scope, id);
  return { lane: Number(await node.getAttribute('data-lane')), count: Number(await node.getAttribute('data-lane-count')) };
}
/** "显示已完成" lives in the「更多」menu; selecting it closes the menu so it does not cover the grid. */
async function showCompleted(page: Page, on: boolean) {
  await page.getByRole('button', { name: '更多规划操作', exact: true }).click();
  const toggle = page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true });
  if ((await toggle.getAttribute('aria-checked') === 'true') !== on) await toggle.click(); else await page.keyboard.press('Escape');
  await expect(toggle).toHaveCount(0);
}
async function openDay(page: Page) {
  await page.goto('/#/plan');
  await page.getByRole('button', { name: '日', exact: true }).click();
  await expect(page.locator('[data-plan-mode="day"]')).toHaveAttribute('aria-pressed', 'true');
}
async function openCalendar(page: Page, mode: 'day' | 'week') {
  await page.goto('/#/plan');
  await page.getByRole('button', { name: mode === 'day' ? '日' : '周', exact: true }).click();
  await expect(page.locator(`[data-plan-mode="${mode}"]`)).toHaveAttribute('aria-pressed', 'true');
}
async function expectFullWidthLeft(scope: Locator, id: string) {
  const lane = (await scope.getByTestId('plan-task-lane').boundingBox())!;
  const box = (await card(scope, id).boundingBox())!;
  expect(box.x - lane.x).toBeGreaterThanOrEqual(1.5);
  expect(box.x - lane.x).toBeLessThanOrEqual(2.5);
  expect(Math.abs(box.width - (lane.width - 4))).toBeLessThan(1);
  return box;
}
async function revealCards(page: Page, scope: Locator, ids: string[], hour: number) {
  await positionTimeGrid(page, hour);
  await scope.scrollIntoViewIfNeeded();
  for (const id of ids) await card(scope, id).scrollIntoViewIfNeeded();
}
/** Every visible card and +N chip in a column stays inside the task lane and none overlap. */
async function expectNoCollisions(scope: Locator) {
  const problems = await scope.evaluate((node) => {
    const lane = node.querySelector('[data-testid="plan-task-lane"]')!.getBoundingClientRect();
    const items = [...node.querySelectorAll('[data-testid="plan-task-lane"] > *')].map((element) => ({ rect: element.getBoundingClientRect(), name: (element.textContent ?? '').trim().slice(0, 12) }));
    const out: string[] = [];
    for (const item of items) if (item.rect.left < lane.left - 0.5 || item.rect.right > lane.right + 0.5) out.push(`溢出 ${item.name}`);
    for (let i = 0; i < items.length; i += 1) for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i].rect; const b = items[j].rect;
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) out.push(`${items[i].name} × ${items[j].name}`);
    }
    return out;
  });
  expect(problems).toEqual([]);
}

test('截图场景：三条分成两条泳道，完成状态不改变既有左右顺序', async ({ page }) => {
  await seedScreenshotScenario();
  await openDay(page);
  await showCompleted(page, true);
  const col = column(page);
  await positionTimeGrid(page, 13);
  await expect(page.getByTestId('plan-stack')).toHaveCount(0);
  await expect(card(col, 'qps')).toBeVisible();
  expect(await lanes(col, 'alipay')).toEqual({ lane: 0, count: 2 });
  expect(await lanes(col, 'qps')).toEqual({ lane: 1, count: 2 });
  expect(await lanes(col, 'bugfix')).toEqual({ lane: 1, count: 2 });
  // Same start and length: ids break the tie, so bug-10799 sorts first.
  expect(await lanes(col, 'bug-10799')).toEqual({ lane: 0, count: 2 });
  expect(await lanes(col, 'bug-8925')).toEqual({ lane: 1, count: 2 });
  await expect(col.getByTestId('plan-lane-more')).toHaveCount(0);
  await expectNoCollisions(col);
  const left = (await card(col, 'alipay').boundingBox())!;
  const right = (await card(col, 'qps').boundingBox())!;
  expect(right.x).toBeGreaterThan(left.x + left.width - 1);

  await showCompleted(page, false);
  await expect(card(col, 'qps')).toHaveCount(0);
  expect(await lanes(col, 'alipay')).toEqual({ lane: 0, count: 2 });
  expect(await lanes(col, 'bugfix')).toEqual({ lane: 1, count: 2 });
  await col.getByLabel('完成任务：bug修复', { exact: true }).click();
  await expect(card(col, 'bugfix')).toHaveCount(0);
  await expect.poll(() => lanes(col, 'alipay')).toEqual({ lane: 0, count: 1 });
});

test('截图时间组合：22:32—22:52 与 23:00—00:00 上下排且各自整宽', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'bath', title: '洗澡', scheduledStart: at('22:32'), scheduledEnd: at('22:52'), dueDate: day },
    { id: 'review', title: '复盘', scheduledStart: at('23:00'), scheduledEnd: at('00:00', '2026-10-17'), dueDate: day },
  ] });
  const check = async () => {
    for (const mode of ['day', 'week'] as const) {
      await openCalendar(page, mode);
      const col = column(page);
      await revealCards(page, col, ['bath', 'review'], 22);
      expect(await lanes(col, 'bath')).toEqual({ lane: 0, count: 1 });
      expect(await lanes(col, 'review')).toEqual({ lane: 0, count: 1 });
      const bath = await expectFullWidthLeft(col, 'bath');
      const review = await expectFullWidthLeft(col, 'review');
      expect(bath.y + bath.height).toBeLessThanOrEqual(review.y + 0.5);
      await expectNoCollisions(col);
    }
  };
  await check();
  await page.setViewportSize({ width: 390, height: 844 });
  await check();
});

test('恰好接边不并排，孤立任务左对齐占满整列', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'touch-a', title: '接边甲', scheduledStart: at('10:00'), scheduledEnd: at('10:20'), dueDate: day },
    { id: 'touch-b', title: '接边乙', scheduledStart: at('10:20'), scheduledEnd: at('10:40'), dueDate: day },
    { id: 'solo', title: '孤立卡', scheduledStart: at('12:00'), scheduledEnd: at('12:30'), dueDate: day },
  ] });
  const check = async () => {
    for (const mode of ['day', 'week'] as const) {
      await openCalendar(page, mode);
      const col = column(page);
      await revealCards(page, col, ['touch-a', 'touch-b'], 9.5);
      expect(await lanes(col, 'touch-a')).toEqual({ lane: 0, count: 1 });
      expect(await lanes(col, 'touch-b')).toEqual({ lane: 0, count: 1 });
      expect(await lanes(col, 'solo')).toEqual({ lane: 0, count: 1 });
      const a = await expectFullWidthLeft(col, 'touch-a');
      const b = await expectFullWidthLeft(col, 'touch-b');
      expect(a.y + a.height).toBeLessThanOrEqual(b.y + 0.5);
      await expectFullWidthLeft(col, 'solo');
      await expectNoCollisions(col);
    }
  };
  await check();
  await page.setViewportSize({ width: 390, height: 844 });
  await check();
});

test('较短卡按最小高度真实视觉重叠时继续分列，窄屏实际渲染不遮挡', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    // 10 minutes draw with a 20px minimum (~16.7 minutes), visually reaching 23:01:40.
    { id: 'short-card', title: '短卡', scheduledStart: at('22:45'), scheduledEnd: at('22:55'), dueDate: day },
    { id: 'next-card', title: '复盘', scheduledStart: at('23:00'), scheduledEnd: at('00:00', '2026-10-17'), dueDate: day },
  ] });
  const check = async () => {
    for (const mode of ['day', 'week'] as const) {
      await openCalendar(page, mode);
      const col = column(page);
      await revealCards(page, col, ['short-card', 'next-card'], 22);
      expect(await lanes(col, 'short-card')).toEqual({ lane: 0, count: 2 });
      expect(await lanes(col, 'next-card')).toEqual({ lane: 1, count: 2 });
      const short = (await card(col, 'short-card').boundingBox())!;
      const next = (await card(col, 'next-card').boundingBox())!;
      expect(Math.min(short.y + short.height, next.y + next.height) - Math.max(short.y, next.y)).toBeGreaterThan(0.5);
      expect(next.x).toBeGreaterThanOrEqual(short.x + short.width - 0.5);
      await expect(card(col, 'short-card').getByRole('button', { name: '打开任务：短卡', exact: true })).toBeVisible();
      await expect(card(col, 'next-card').getByRole('button', { name: '打开任务：复盘', exact: true })).toBeVisible();
      await expectNoCollisions(col);
    }
  };
  await check();
  await page.setViewportSize({ width: 390, height: 844 });
  await check();
});

test('午夜边界：23:32—23:50 与 23:59 起始任务按向上容纳后的视觉区间分列、留在格内并保留时间', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'late-range', title: '夜间整理', scheduledStart: at('23:32'), scheduledEnd: at('23:50'), dueDate: day },
    { id: 'late-point', title: '午夜提醒', scheduledStart: at('23:59'), dueDate: day },
  ] });
  const check = async (mode: 'day' | 'week') => {
    await openCalendar(page, mode);
    const col = column(page);
    await revealCards(page, col, ['late-range', 'late-point'], 23);
    expect(await lanes(col, 'late-range')).toEqual({ lane: 0, count: 2 });
    expect(await lanes(col, 'late-point')).toEqual({ lane: 1, count: 2 });
    const range = (await card(col, 'late-range').boundingBox())!;
    const point = (await card(col, 'late-point').boundingBox())!;
    // 23:59 point draws 28px high, shifted up to 23:36:40, so it really intersects the 23:32–23:50 card vertically.
    expect(Math.min(range.y + range.height, point.y + point.height) - Math.max(range.y, point.y)).toBeGreaterThan(0.5);
    expect(Math.min(range.x + range.width, point.x + point.width) - Math.max(range.x, point.x)).toBeLessThanOrEqual(0.5);
    const colBox = (await col.boundingBox())!;
    expect(point.y).toBeGreaterThanOrEqual(colBox.y - 0.5);
    expect(point.y + point.height).toBeLessThanOrEqual(colBox.y + colBox.height + 0.5);
    expect(Math.abs(point.y + point.height - (colBox.y + colBox.height))).toBeLessThanOrEqual(1);
    await expect(card(col, 'late-range').getByRole('button', { name: '打开任务：夜间整理', exact: true })).toBeVisible();
    await expect(card(col, 'late-point').getByRole('button', { name: '打开任务：午夜提醒', exact: true })).toContainText('23:59');
    await expectNoCollisions(col);
  };
  await check('day');
  await check('week');
  await page.setViewportSize({ width: 390, height: 844 });
  await check('day');
  await check('week');
  const rangeTask = (await (await page.request.get(`${apiUrl}/api/tasks/late-range`)).json()).data;
  const pointTask = (await (await page.request.get(`${apiUrl}/api/tasks/late-point`)).json()).data;
  expect(rangeTask).toMatchObject({ scheduledStart: at('23:32'), scheduledEnd: at('23:50'), dueDate: day });
  expect(pointTask).toMatchObject({ scheduledStart: at('23:59'), scheduledEnd: null, dueDate: day });
});

test('午夜真正超短卡片按最小高度向上容纳后与前一任务分列，不越出时间格', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'short-range', title: '收尾清单', scheduledStart: at('23:32'), scheduledEnd: at('23:50'), dueDate: day },
    { id: 'ultra-short', title: '一分钟任务', scheduledStart: at('23:59'), scheduledEnd: at('00:00', '2026-10-17'), dueDate: day },
  ] });
  const check = async (mode: 'day' | 'week') => {
    await openCalendar(page, mode);
    const col = column(page);
    await revealCards(page, col, ['short-range', 'ultra-short'], 23);
    expect(await lanes(col, 'short-range')).toEqual({ lane: 0, count: 2 });
    expect(await lanes(col, 'ultra-short')).toEqual({ lane: 1, count: 2 });
    const range = (await card(col, 'short-range').boundingBox())!;
    const short = (await card(col, 'ultra-short').boundingBox())!;
    expect(Math.abs(short.height - 20)).toBeLessThanOrEqual(1);
    expect(Math.min(range.x + range.width, short.x + short.width) - Math.max(range.x, short.x)).toBeLessThanOrEqual(0.5);
    const colBox = (await col.boundingBox())!;
    expect(short.y).toBeGreaterThanOrEqual(colBox.y - 0.5);
    expect(Math.abs(short.y + short.height - (colBox.y + colBox.height))).toBeLessThanOrEqual(1);
    await expect(card(col, 'ultra-short').getByRole('button', { name: '打开任务：一分钟任务', exact: true })).toBeVisible();
    await expectNoCollisions(col);
  };
  await check('day');
  await check('week');
  await page.setViewportSize({ width: 390, height: 844 });
  await check('day');
  await check('week');
  const shortTask = (await (await page.request.get(`${apiUrl}/api/tasks/ultra-short`)).json()).data;
  expect(shortTask).toMatchObject({ scheduledStart: at('23:59'), scheduledEnd: at('00:00', '2026-10-17'), dueDate: day });
});

test('午夜 +N 按视觉区间合并相邻隐藏组并留在时间格内，可打开全部隐藏任务', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'night-anchor', title: '夜间值守', scheduledStart: at('22:20'), scheduledEnd: at('00:00', '2026-10-17'), dueDate: day },
    { id: 'night-early-a', title: '早段甲', scheduledStart: at('22:30'), scheduledEnd: at('22:35'), dueDate: day },
    { id: 'night-early-b', title: '早段乙', scheduledStart: at('22:30'), scheduledEnd: at('22:35'), dueDate: day },
    { id: 'night-hidden-a', title: '整理一', scheduledStart: at('23:21'), scheduledEnd: at('23:25'), dueDate: day },
    { id: 'night-hidden-b', title: '整理二', scheduledStart: at('23:59'), scheduledEnd: at('00:00', '2026-10-17'), dueDate: day },
  ] });
  const check = async () => {
    await openCalendar(page, 'week');
    const col = column(page);
    await revealCards(page, col, ['night-anchor'], 23);
    await expect(col.getByTestId('plan-lane-more')).toHaveCount(2);
    const more = col.getByTestId('plan-lane-more').last();
    await expect(more).toHaveText('+2');
    const chip = (await more.boundingBox())!;
    const colBox = (await col.boundingBox())!;
    expect(chip.y).toBeGreaterThanOrEqual(colBox.y - 0.5);
    expect(chip.y + chip.height).toBeLessThanOrEqual(colBox.y + colBox.height + 0.5);
    expect(Math.abs(chip.y + chip.height - (colBox.y + colBox.height))).toBeLessThanOrEqual(1);
    await expectNoCollisions(col);
  };
  await check();
  await page.setViewportSize({ width: 390, height: 844 });
  await check();
  const more = column(page).getByTestId('plan-lane-more').last();
  await more.scrollIntoViewIfNeeded();
  await more.click();
  const dialog = page.getByRole('dialog', { name: '重叠任务' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('整理一');
  await expect(dialog).toContainText('整理二');
  await page.keyboard.press('Escape');
  const hiddenA = (await (await page.request.get(`${apiUrl}/api/tasks/night-hidden-a`)).json()).data;
  const hiddenB = (await (await page.request.get(`${apiUrl}/api/tasks/night-hidden-b`)).json()).data;
  expect(hiddenA).toMatchObject({ scheduledStart: at('23:21'), scheduledEnd: at('23:25'), dueDate: day });
  expect(hiddenB).toMatchObject({ scheduledStart: at('23:59'), scheduledEnd: at('00:00', '2026-10-17'), dueDate: day });
});

test('午夜跨组 +N 不遮挡前一条任务，窄屏保持 24px 入口并可打开隐藏任务', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'night-before', title: '夜间文档', scheduledStart: at('23:24'), scheduledEnd: at('23:41'), dueDate: day },
    ...['甲', '乙', '丙'].map((name, index) => ({ id: `night-tiny-${index}`, title: `超短${name}`, scheduledStart: at('23:44'), scheduledEnd: at('23:45'), dueDate: day })),
  ] });
  const titles: Record<string, string> = { 'night-tiny-0': '超短甲', 'night-tiny-1': '超短乙', 'night-tiny-2': '超短丙' };
  const check = async (narrow: boolean, openMore: boolean) => {
    await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1280, height: 900 });
    await openCalendar(page, 'week');
    const col = column(page);
    await revealCards(page, col, ['night-before'], 23);
    const before = card(col, 'night-before');
    await expect(before).toBeVisible();
    expect(await lanes(col, 'night-before')).toEqual({ lane: 0, count: 2 });
    const tinyCards = col.locator('[data-testid="task-block"][data-task-id^="night-tiny-"]');
    await expect(tinyCards).toHaveCount(1);
    const visibleTinyId = (await tinyCards.getAttribute('data-task-id'))!;
    expect(await lanes(col, visibleTinyId)).toEqual({ lane: 0, count: 2 });
    const tinyBox = (await card(col, visibleTinyId).boundingBox())!;
    expect(Math.abs(tinyBox.height - 20)).toBeLessThanOrEqual(1);
    const more = col.getByTestId('plan-lane-more');
    await expect(more).toHaveCount(1);
    await expect(more).toHaveText('+2');
    await expect(more).toHaveAttribute('aria-label', /^还有 2 个重叠任务，23:40–24:00/);
    const chip = (await more.boundingBox())!;
    expect(Math.abs(chip.height - 24)).toBeLessThanOrEqual(1);
    const colBox = (await col.boundingBox())!;
    expect(Math.abs(chip.y + chip.height - (colBox.y + colBox.height))).toBeLessThanOrEqual(1);
    await expectNoCollisions(col);
    await expect(before.getByRole('button', { name: '打开任务：夜间文档', exact: true })).toBeVisible();
    if (openMore) {
      await more.scrollIntoViewIfNeeded();
      await more.click();
      const dialog = page.getByRole('dialog', { name: '重叠任务' });
      await expect(dialog).toBeVisible();
      for (const id of ['night-tiny-0', 'night-tiny-1', 'night-tiny-2'].filter((id) => id !== visibleTinyId)) await expect(dialog).toContainText(titles[id]);
      await expect(dialog).not.toContainText(titles[visibleTinyId]);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }
  };
  await check(false, false);
  await check(true, true);
  const beforeTask = (await (await page.request.get(`${apiUrl}/api/tasks/night-before`)).json()).data;
  expect(beforeTask).toMatchObject({ scheduledStart: at('23:24'), scheduledEnd: at('23:41'), dueDate: day });
  for (const index of [0, 1, 2]) {
    const tinyTask = (await (await page.request.get(`${apiUrl}/api/tasks/night-tiny-${index}`)).json()).data;
    expect(tinyTask).toMatchObject({ scheduledStart: at('23:44'), scheduledEnd: at('23:45'), dueDate: day });
  }
});

test('日间跨组 +N 不遮挡下一个任务，保持短卡 20px 且可打开隐藏任务', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    ...['甲', '乙', '丙'].map((name, index) => ({ id: `day-tiny-${index}`, title: `日间短${name}`, scheduledStart: at('10:00'), scheduledEnd: at('10:01'), dueDate: day })),
    { id: 'day-next', title: '下一任务', scheduledStart: at('10:18'), scheduledEnd: at('10:40'), dueDate: day },
  ] });
  const titles: Record<string, string> = { 'day-tiny-0': '日间短甲', 'day-tiny-1': '日间短乙', 'day-tiny-2': '日间短丙' };
  const check = async (narrow: boolean, openMore: boolean) => {
    await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1280, height: 900 });
    await openCalendar(page, 'week');
    const col = column(page);
    await revealCards(page, col, ['day-next'], 9.5);
    const next = card(col, 'day-next');
    await expect(next).toBeVisible();
    expect(await lanes(col, 'day-next')).toEqual({ lane: 0, count: 2 });
    const tinyCards = col.locator('[data-testid="task-block"][data-task-id^="day-tiny-"]');
    await expect(tinyCards).toHaveCount(1);
    const visibleTinyId = (await tinyCards.getAttribute('data-task-id'))!;
    expect(await lanes(col, visibleTinyId)).toEqual({ lane: 0, count: 2 });
    const tinyBox = (await card(col, visibleTinyId).boundingBox())!;
    expect(Math.abs(tinyBox.height - 20)).toBeLessThanOrEqual(1);
    const more = col.getByTestId('plan-lane-more');
    await expect(more).toHaveCount(1);
    await expect(more).toHaveText('+2');
    await expect(more).toHaveAttribute('aria-label', /^还有 2 个重叠任务，10:00–10:20/);
    const chip = (await more.boundingBox())!;
    expect(Math.abs(chip.height - 24)).toBeLessThanOrEqual(1);
    await expectNoCollisions(col);
    await expect(next.getByRole('button', { name: '打开任务：下一任务', exact: true })).toBeVisible();
    if (openMore) {
      await more.scrollIntoViewIfNeeded();
      await more.click();
      const dialog = page.getByRole('dialog', { name: '重叠任务' });
      await expect(dialog).toBeVisible();
      for (const id of ['day-tiny-0', 'day-tiny-1', 'day-tiny-2'].filter((id) => id !== visibleTinyId)) await expect(dialog).toContainText(titles[id]);
      await expect(dialog).not.toContainText(titles[visibleTinyId]);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }
  };
  await check(false, false);
  await check(true, true);
  const nextTask = (await (await page.request.get(`${apiUrl}/api/tasks/day-next`)).json()).data;
  expect(nextTask).toMatchObject({ scheduledStart: at('10:18'), scheduledEnd: at('10:40'), dueDate: day });
  for (const index of [0, 1, 2]) {
    const tinyTask = (await (await page.request.get(`${apiUrl}/api/tasks/day-tiny-${index}`)).json()).data;
    expect(tinyTask).toMatchObject({ scheduledStart: at('10:00'), scheduledEnd: at('10:01'), dueDate: day });
  }
});

test('跨组 +N 恰好接边时保持整宽，不合并占位', async ({ page }) => {
  await e2eDatabase.task.createMany({ data: [
    ...['甲', '乙', '丙'].map((name, index) => ({ id: `edge-day-${index}`, title: `晨间短${name}`, scheduledStart: at('10:00'), scheduledEnd: at('10:01'), dueDate: day })),
    { id: 'edge-day-next', title: '接边任务', scheduledStart: at('10:20'), scheduledEnd: at('10:40'), dueDate: day },
    { id: 'edge-night-before', title: '接边前项', scheduledStart: at('23:20'), scheduledEnd: at('23:40'), dueDate: day },
    ...['甲', '乙', '丙'].map((name, index) => ({ id: `edge-night-${index}`, title: `夜间短${name}`, scheduledStart: at('23:44'), scheduledEnd: at('23:45'), dueDate: day })),
  ] });
  const check = async (narrow: boolean) => {
    await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1280, height: 900 });
    await openCalendar(page, 'week');
    const col = column(page);
    await revealCards(page, col, ['edge-day-next'], 9.5);
    expect(await lanes(col, 'edge-day-next')).toEqual({ lane: 0, count: 1 });
    await expectFullWidthLeft(col, 'edge-day-next');
    expect(await lanes(col, 'edge-night-before')).toEqual({ lane: 0, count: 1 });
    await expectFullWidthLeft(col, 'edge-night-before');
    const mores = col.getByTestId('plan-lane-more');
    await expect(mores).toHaveCount(2);
    await expect(mores.nth(0)).toHaveText('+2');
    await expect(mores.nth(0)).toHaveAttribute('aria-label', /^还有 2 个重叠任务，10:00–10:20/);
    await expect(mores.nth(1)).toHaveText('+2');
    await expect(mores.nth(1)).toHaveAttribute('aria-label', /^还有 2 个重叠任务，23:40–24:00/);
    for (const box of await mores.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))) expect(Math.abs(box - 24)).toBeLessThanOrEqual(1);
    await expectNoCollisions(col);
  };
  await check(false);
  await check(true);
});

test('链式重叠复用泳道，五条以上并排，窄列出现 +N 并能用键盘打开操作', async ({ page }, testInfo) => {
  await e2eDatabase.task.createMany({ data: [
    { id: 'chain-a', title: 'A 梳理需求', scheduledStart: at('09:00'), scheduledEnd: at('10:00'), dueDate: day },
    { id: 'chain-b', title: 'B 联调沙箱', scheduledStart: at('09:30'), scheduledEnd: at('11:00'), dueDate: day },
    { id: 'chain-c', title: 'C 评审材料', scheduledStart: at('10:30'), scheduledEnd: at('11:30'), dueDate: day },
    ...['甲', '乙', '丙', '丁', '戊', '己'].map((name, index) => ({ id: `heavy-${index}`, title: `并行${name}`, scheduledStart: at(index === 5 ? '14:15' : '14:00'), scheduledEnd: at('15:30'), dueDate: day })),
  ] });
  await openDay(page);
  const col = column(page);
  await positionTimeGrid(page, 8.5);
  expect(await lanes(col, 'chain-a')).toEqual({ lane: 0, count: 2 });
  expect(await lanes(col, 'chain-b')).toEqual({ lane: 1, count: 2 });
  expect(await lanes(col, 'chain-c')).toEqual({ lane: 0, count: 2 });
  await positionTimeGrid(page, 13.5);
  if (testInfo.project.name === 'mobile') {
    await expect(col.getByTestId('plan-lane-more')).toHaveText('+2');
  } else {
    await expect(col.getByTestId('plan-lane-more')).toHaveCount(0);
    for (let index = 0; index < 6; index += 1) expect((await lanes(col, `heavy-${index}`)).count).toBe(6);
  }
  await expectNoCollisions(col);

  await page.getByRole('button', { name: '周', exact: true }).click();
  const week = column(page);
  await positionTimeGrid(page, 13.5);
  const more = week.getByTestId('plan-lane-more');
  await expect(more).toHaveCount(1);
  await more.scrollIntoViewIfNeeded();
  // Equal-width week columns at both default project sizes preserve one visible lane and an overflow entry.
  const initialMore = 5;
  await expect(more).toHaveText(`+${initialMore}`);
  await expect(more).toHaveAttribute('aria-label', new RegExp(`^还有 ${initialMore} 个重叠任务，14:00–15:30`));
  await expectNoCollisions(week);
  await more.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '重叠任务' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('并行己');
  await expect(dialog).not.toContainText('并行甲');
  await dialog.getByLabel('完成任务：并行己', { exact: true }).click();
  await expect(dialog).not.toContainText('并行己');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();
  await expect(more).toHaveText(`+${initialMore - 1}`);
  await more.click();
  await dialog.getByRole('button', { name: /并行戊/ }).click();
  await expect(page.getByRole('button', { name: '安排时间', exact: true })).toContainText('14:00');
});

test('1024 宽并打开 AI 助手时日、周视图卡片不重叠、不溢出', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '桌面侧栏布局');
  await seedScreenshotScenario();
  await page.setViewportSize({ width: 1024, height: 800 });
  await openDay(page);
  await showCompleted(page, true);
  await openAssistantFromNavigation(page);
  await expect(page.locator('[data-assistant-open]')).toHaveCount(1);
  for (const span of ['日', '周'] as const) {
    await page.getByRole('button', { name: span, exact: true }).click();
    await positionTimeGrid(page, 13.5);
    const col = column(page);
    await expect(card(col, 'alipay')).toBeVisible();
    await expectNoCollisions(col);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1025);
  }
  // Two lanes remain available in the narrow week columns.
  expect((await lanes(column(page), 'alipay')).count).toBe(2);
});

test('拖动泳道里的任务只改时间，拖进拥挤时段不会中断，另一条恢复整宽', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '鼠标拖动；触屏安排由详情编辑覆盖');
  await e2eDatabase.task.createMany({ data: [
    { id: 'pair-a', title: '并排甲', scheduledStart: at('10:00'), scheduledEnd: at('11:00'), dueDate: day },
    { id: 'pair-b', title: '并排乙', scheduledStart: at('10:00'), scheduledEnd: at('11:00'), dueDate: day },
    { id: 'busy-a', title: '拥挤甲', scheduledStart: at('14:00'), scheduledEnd: at('16:00'), dueDate: day },
    { id: 'busy-b', title: '拥挤乙', scheduledStart: at('14:00'), scheduledEnd: at('16:00'), dueDate: day },
  ] });
  // Both drop slots must stay clear of the bottom edge, where dragging auto-scrolls.
  await page.setViewportSize({ width: 1280, height: 1100 });
  await openDay(page);
  const col = column(page);
  await positionTimeGrid(page, 9.5);
  expect(await lanes(col, 'pair-b')).toEqual({ lane: 1, count: 2 });
  const drag = async (id: string, slot: string) => {
    const from = (await card(col, id).locator('article').getByRole('button', { name: /^打开任务/ }).boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 + 2, from.y + from.height / 2 + 8, { steps: 3 });
    const target = col.locator(`[data-drop-id="slot:${day}:${slot}"]`);
    const to = (await target.boundingBox())!;
    await page.mouse.move(to.x + 6, to.y + to.height / 2, { steps: 20 });
    await page.mouse.up();
  };
  await drag('pair-b', '12:00');
  await expect.poll(async () => (await (await page.request.get(`${apiUrl}/api/tasks/pair-b`)).json()).data.scheduledStart).toBe(`${day}T12:00`);
  await expect.poll(() => lanes(col, 'pair-a')).toEqual({ lane: 0, count: 1 });
  // Wait for the save to finish; cards cannot be dragged while it is in flight.
  await expect(col.locator('[data-task-id="pair-a"]').getByRole('checkbox')).toBeEnabled();
  // The refetch after the first save can re-render the card mid-press; retry the gesture until it lands.
  await expect(async () => {
    await drag('pair-a', '14:00');
    await expect.poll(async () => (await (await page.request.get(`${apiUrl}/api/tasks/pair-a`)).json()).data.scheduledStart, { timeout: 2000 }).toBe(`${day}T14:00`);
  }).toPass({ timeout: 15_000 });
  // The day column fits all three lanes.
  await expect(col.getByTestId('plan-lane-more')).toHaveCount(0);
  for (const id of ['busy-a', 'busy-b', 'pair-a']) await expect(col.locator(`[data-task-id="${id}"]`)).toHaveCount(1);
  await expectNoCollisions(col);
});


test('父子默认相邻，水平换列持久化且不改排期或清单顺序', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '鼠标水平换列');
  await e2eDatabase.task.createMany({ data: [
    { id: 'a-parent', title: '主任务', scheduledStart: at('10:00'), scheduledEnd: at('11:00'), dueDate: day, sortOrder: 0 },
    { id: 'b-child', title: '子任务', parentId: 'a-parent', scheduledStart: at('10:00'), scheduledEnd: at('11:00'), dueDate: day, sortOrder: 0 },
    { id: 'z-other', title: '其他任务', scheduledStart: at('10:00'), scheduledEnd: at('11:00'), dueDate: day, sortOrder: 0 },
  ] });
  await openDay(page);
  await showCompleted(page, true);
  const col = column(page);
  await positionTimeGrid(page, 9.5);
  expect(await lanes(col, 'a-parent')).toEqual({ lane: 0, count: 3 });
  expect(await lanes(col, 'b-child')).toEqual({ lane: 1, count: 3 });
  expect(await lanes(col, 'z-other')).toEqual({ lane: 2, count: 3 });

  const source = (await card(col, 'b-child').locator('article').getByRole('button', { name: /^打开任务/ }).boundingBox())!;
  const target = (await card(col, 'a-parent').boundingBox())!;
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(source.x + source.width / 2 - 20, source.y + source.height / 2, { steps: 4 });
  await page.mouse.move(target.x + target.width * 0.25, target.y + target.height / 2, { steps: 16 });
  await expect(card(col, 'a-parent').locator('article')).toHaveAttribute('data-lane-drop', 'before');
  await page.mouse.up();

  await expect.poll(() => lanes(col, 'b-child')).toEqual({ lane: 0, count: 3 });
  expect(await lanes(col, 'a-parent')).toEqual({ lane: 1, count: 3 });
  expect(await lanes(col, 'z-other')).toEqual({ lane: 2, count: 3 });
  const child = (await (await page.request.get(`${apiUrl}/api/tasks/b-child`)).json()).data;
  expect(child).toMatchObject({ scheduledStart: at('10:00'), scheduledEnd: at('11:00'), dueDate: day, parentId: 'a-parent', sortOrder: 0 });

  await page.reload();
  await expect.poll(() => lanes(column(page), 'b-child')).toEqual({ lane: 0, count: 3 });
  expect(await lanes(column(page), 'a-parent')).toEqual({ lane: 1, count: 3 });
  await column(page).getByLabel('完成任务：子任务', { exact: true }).click();
  await page.getByRole('dialog', { name: '确认连带修改' }).getByRole('button', { name: '确认影响并执行', exact: true }).click();
  await expect(column(page).getByLabel('重开任务：子任务', { exact: true })).toBeVisible();
  expect(await lanes(column(page), 'b-child')).toEqual({ lane: 0, count: 3 });
  await expectNoCollisions(column(page));
});
