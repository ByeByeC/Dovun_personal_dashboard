import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// Page hierarchy v2 (reference page-visual-hierarchy-v2, variant "new") on the production planning page.
// Same timeline shape as the reference fixture: Friday 2026-10-23, now 13:20; titles are neutral test data.
const day = '2026-10-23';
const at = (time: string) => `${day}T${time}`;

test.use({ timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date(`${day}T13:20:00+08:00`));
  await e2eDatabase.task.createMany({ data: [
    { id: 'v2-done', title: '已完成安排', status: 'done', scheduledStart: at('09:00'), scheduledEnd: at('09:30'), dueDate: day },
    { id: 'v2-current', title: '进行中安排', scheduledStart: at('13:00'), scheduledEnd: at('13:45'), dueDate: day },
    { id: 'v2-next', title: '下一项安排', scheduledStart: at('14:00'), scheduledEnd: at('15:00'), dueDate: day },
    { id: 'v2-later', title: '稍后安排', scheduledStart: at('16:00'), scheduledEnd: at('16:30'), dueDate: day },
    { id: 'v2-last', title: '最后安排', scheduledStart: at('17:00'), scheduledEnd: at('17:30'), dueDate: day },
    { id: 'v2-overdue', title: '逾期事项', dueDate: '2026-10-22' },
    { id: 'v2-unplanned', title: '未安排事项' },
  ] });
});
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

async function openPlan(page: Page, mode: 'day' | 'week') {
  await page.addInitScript((value) => localStorage.setItem('dovun.plan.mode', value), mode);
  await page.goto('/#/plan');
  await expect(page.locator(`[data-plan-mode="${mode}"]`)).toHaveAttribute('aria-pressed', 'true');
}

test('日期、导航和待安排在日周月共享，锚点跨视图保持', async ({ page }) => {
  await openPlan(page, 'week');
  const toolbar = page.getByTestId('plan-toolbar');
  const date = toolbar.getByRole('button', { name: /^选择日期/ });
  await expect(date).toHaveText('10月19日 – 25日');
  await expect(page.getByRole('button', { name: '新建任务', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '更多规划操作', exact: true })).toBeVisible();

  await date.click();
  const picker = page.getByRole('dialog');
  await picker.locator('input[type=date]').fill('2026-11-01');
  await picker.getByRole('button', { name: '查看', exact: true }).click();
  await toolbar.getByRole('button', { name: '月', exact: true }).click();
  await expect(page.locator('[data-drop-id="cell:2026-11-01"]')).toHaveClass(/plan-month-selected/);
  await expect(page.locator('[data-drop-id="cell:2026-10-31"]')).toHaveClass(/plan-month-outside/);
  await toolbar.getByRole('button', { name: '日', exact: true }).click();
  await expect(date).toHaveText('11月1日');
  await toolbar.getByRole('button', { name: '今天', exact: true }).click();
  await expect(date).toHaveText('10月23日');
  await expect(page.getByRole('group', { name: '视图' })).toBeVisible();

  const notice = page.getByTestId('plan-notice');
  await expect(notice.getByRole('button')).toHaveCount(1);
  const queue = notice.getByRole('button');
  await expect(queue).toHaveAttribute('aria-expanded', 'false');
  await queue.click();
  if (page.viewportSize()!.width <= 639) {
    const sheet = page.getByRole('dialog', { name: '待安排', exact: true });
    await expect(sheet).toContainText('逾期 1 天');
    await expect(sheet).toContainText('逾期事项');
  } else {
    await expect(notice).toContainText('逾期 1 天');
    await expect(notice).toContainText('逾期事项');
    await expect(page.getByRole('complementary', { name: '待安排任务' })).toBeVisible();
  }
});

test('周格等宽对齐，今天和当前、下一项有明确状态', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openPlan(page, 'week');
  const today = page.locator(`[data-testid="time-band-day"][data-date="${day}"]`);
  const other = page.locator('[data-testid="time-band-day"][data-date="2026-10-22"]');
  await expect(today).toHaveAttribute('data-today', 'true');
  const [todayBox, otherBox] = [await today.boundingBox(), await other.boundingBox()];
  expect(Math.abs(todayBox!.width - otherBox!.width)).toBeLessThan(1);
  expect(Math.abs(todayBox!.x - (otherBox!.x + otherBox!.width))).toBeLessThan(1);

  const card = (id: string) => page.locator(`[data-testid="task-block"][data-task-id="${id}"]`);
  await expect(card('v2-current')).toHaveAttribute('data-focus', 'current');
  await expect(card('v2-next')).toHaveAttribute('data-focus', 'next');
  expect(await card('v2-next').evaluate(el => getComputedStyle(el).borderColor)).not.toBe(await card('v2-later').evaluate(el => getComputedStyle(el).borderColor));
  await expect(card('v2-later')).not.toHaveAttribute('data-focus', /.+/);
  await expect(page.locator('.plan-axis-now')).toHaveText('13:20 现在');
  await expect(page.locator('.plan-axis-now')).toBeVisible();
  await expect(page.locator('.plan-day-heading [aria-current=date] .plan-day-number')).toHaveText('23');
});

test('单日以实际分钟布局、没有内层滚动，也能打开清晨和深夜', async ({ page }) => {
  await page.setViewportSize({ width: 698, height: 913 });
  await page.clock.setFixedTime(new Date(`${day}T13:20:00+08:00`));
  await openPlan(page, 'day');
  const grid = page.getByTestId('timeline-scroll');
  await expect(grid).toHaveCSS('overflow-y', 'visible');
  await expect(grid).toHaveAttribute('data-hour-height', '72');
  await expect(page.getByRole('button', { name: /^选择日期/ })).toHaveText('10月23日');
  await expect(page.locator('.plan-axis-now')).toHaveText('13:20 现在');
  const current = page.locator('[data-task-id="v2-current"]');
  const geometry = await current.evaluate(card => {
    const line = document.querySelector('.plan-axis-now')!.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    return { height: rect.height, lineClear: line.right < rect.left };
  });
  expect(geometry).toEqual({ height: 54, lineClear: true });
  await page.getByRole('button', { name: '显示更早时段' }).click();
  await expect(grid.locator(`[data-drop-id="slot:${day}:00:00"]`)).toHaveCount(1);
  await page.getByRole('button', { name: '收起更早时段' }).click();
  await expect(grid.locator(`[data-drop-id="slot:${day}:00:00"]`)).toHaveCount(0);
  await page.getByRole('button', { name: '显示更晚时段' }).click();
  await expect(grid.locator(`[data-drop-id="slot:${day}:23:30"]`)).toHaveCount(1);
});

test('紧凑月历区分今天和选中日，溢出可进入全天任务', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 698, height: 913 });
  await openPlan(page, 'day');
  const picker = page.getByRole('button', { name: /^选择日期/ });
  await picker.click();
  await page.locator('input[type=date]').fill('2026-10-24');
  await page.getByRole('dialog').getByRole('button', { name: '查看', exact: true }).click();
  await page.getByRole('button', { name: '月', exact: true }).click();
  await expect(page.locator('[data-drop-id="cell:2026-10-24"]')).toHaveClass(/plan-month-selected/);
  const todayCell = page.locator(`[data-drop-id="cell:${day}"]`);
  await expect(todayCell.locator('[aria-current=date]')).toHaveText('23');
  await expect(todayCell).not.toHaveClass(/plan-month-selected/);
  await expect(todayCell.getByRole('button', { name: /^查看.*其余/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('month-dense-698.png') });
  await todayCell.getByRole('button', { name: /^查看.*其余/ }).click();
  await expect(page.getByRole('button', { name: /^选择日期/ })).toHaveText('10月23日');
});

test.describe('phone day agenda (v2 PlanAgenda)', () => {
  test.use({ planPhoneDay: 'agenda', viewport: { width: 390, height: 844 } });

  test('lists all-day and timed items with the now line, next and in-progress marks; rows open the real task', async ({ page }) => {
    await e2eDatabase.task.create({ data: { id: 'v2-allday', title: '全天事项', dueDate: day } });
    await openPlan(page, 'day');
    const agenda = page.getByTestId('plan-agenda');
    await expect(agenda).toBeVisible();
    await expect(page.getByTestId('timeline-scroll')).toHaveCount(0);
    const rows = agenda.locator('.plan-agenda-row');
    // Default preference (dovun.plan.showCompleted unset = off): the planning query leaves completed tasks out.
    await expect(rows.locator('.plan-agenda-title')).toHaveText(['全天事项', '进行中安排', '下一项安排', '稍后安排', '最后安排']);
    await expect(agenda.locator('.plan-agenda-row[data-done]')).toHaveCount(0);
    await expect(rows.first().locator('.plan-agenda-time')).toHaveText('全天');

    // Turning on "显示已完成" in the production planning menu brings the completed item back as a struck-through row.
    await page.getByRole('button', { name: '更多规划操作', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: '显示已完成', exact: true }).click();
    await expect(rows.locator('.plan-agenda-title')).toHaveText(['全天事项', '已完成安排', '进行中安排', '下一项安排', '稍后安排', '最后安排']);
    const done = agenda.locator('.plan-agenda-row[data-done]');
    await expect(done).toHaveCount(1);
    await expect(done.locator('.plan-agenda-time')).toHaveText('09:00');
    await expect(done.locator('.plan-agenda-title')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(done.locator('.plan-agenda-title')).toHaveCSS('font-weight', '450');
    // A completed item is never the current or next one.
    await expect(done).not.toHaveAttribute('data-next');
    await expect(done).not.toHaveAttribute('data-current');
    expect(await page.evaluate(() => localStorage.getItem('dovun.plan.showCompleted'))).toBe('true');
    const current = agenda.locator('.plan-agenda-row[data-current]');
    await expect(current.locator('.plan-agenda-meta')).toHaveText('进行中 · 到 13:45');
    await expect(current.getByText('进行中', { exact: true })).toBeVisible();
    const next = agenda.locator('.plan-agenda-row[data-next]');
    await expect(next.locator('.plan-agenda-time')).toHaveText('14:00');
    await expect(next.locator('.plan-agenda-meta')).toHaveText('40 分钟后开始 · 到 15:00');
    await expect(next.getByText('下一项', { exact: true })).toBeVisible();
    await expect(next.locator('.plan-agenda-title')).toHaveCSS('font-size', '16px');
    // The now line sits right before the next item.
    await expect(page.getByTestId('plan-agenda-now')).toHaveText('13:20 现在');
    expect(await page.getByTestId('plan-agenda-now').evaluate((el) => el.parentElement?.querySelector('.plan-agenda-row')?.getAttribute('data-next'))).toBe('true');
    await next.click();
    await expect(page.getByRole('dialog', { name: '任务详情', exact: true }).getByLabel('任务标题', { exact: true })).toHaveValue('下一项安排');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test('the time grid stays one switch away, with drag targets and the day/week/month switch', async ({ page }) => {
    await openPlan(page, 'day');
    await page.getByRole('button', { name: '在时间格中调整', exact: true }).click();
    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await expect(page.locator(`[data-drop-id="slot:${day}:14:00"]`)).toHaveCount(1);
    await expect(page.getByTestId('plan-agenda')).toHaveCount(0);
    // The choice persists; the menu switches back to the list.
    await page.reload();
    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await page.getByRole('button', { name: '更多规划操作', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: '按时间格显示', exact: true }).click();
    await expect(page.getByTestId('plan-agenda')).toBeVisible();
    // Week and month keep their own views on the phone.
    await page.getByRole('button', { name: '周', exact: true }).click();
    await expect(page.getByTestId('plan-agenda')).toHaveCount(0);
    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await page.getByRole('button', { name: '日', exact: true }).click();
    await expect(page.getByTestId('plan-agenda')).toBeVisible();
  });
});

for (const width of [320, 390]) {
  test(`phone keeps the time grid and puts title actions on the right at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openPlan(page, 'day');
    const title = page.getByRole('heading', { level: 1, name: '规划' });
    const date = page.getByTestId('plan-toolbar').getByRole('button', { name: /^选择日期/ });
    const add = page.getByRole('button', { name: '新建任务', exact: true });
    const more = page.getByRole('button', { name: '更多规划操作', exact: true });
    await expect(date).toHaveText('10月23日');
    await expect(title).toBeVisible();
    await expect(add).toBeVisible();
    await expect(more).toBeVisible();
    const [heading, dateBox, addBox, moreBox] = await Promise.all([title.boundingBox(), date.boundingBox(), add.boundingBox(), more.boundingBox()]);
    expect(heading!.x + heading!.width).toBeLessThan(addBox!.x);
    expect(addBox!.y).toBeCloseTo(heading!.y, 0);
    expect(addBox!.y + addBox!.height).toBeLessThan(dateBox!.y);
    expect(addBox!.x + addBox!.width).toBeLessThanOrEqual(moreBox!.x + 1);
    expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(width);
    const [dateActions, viewMode] = await Promise.all([
      page.locator('.plan-date-actions').boundingBox(),
      page.getByRole('group', { name: '视图' }).boundingBox(),
    ]);
    expect(dateActions!.x + dateActions!.width).toBeCloseTo(viewMode!.x + viewMode!.width, 0);
    await expect(page.getByTestId('timeline-scroll')).toHaveCSS('overflow-y', 'visible');

    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await expect(page.locator(`[data-drop-id="slot:${day}:14:00"]`)).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
