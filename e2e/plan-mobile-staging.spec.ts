import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const day = '2026-10-23';
const at = (time: string) => `${day}T${time}`;
const titles = ['先安排第一项', '先安排第二项', '先安排第三项', '需要完整显示的逾期任务标题，核对特别长的文字在窄屏时能够换行并且不遮住安排入口'];
const ids = ['staging-a', 'staging-b', 'staging-c', 'staging-overdue'];
const extraTitles = ['额外待安排 1', '额外待安排 2', '额外待安排 3', '额外待安排 4', '额外待安排 5'];
const entry = (page: Page) => page.getByTestId('compact-tray-entry');
const panel = (page: Page) => page.locator('#plan-staging-panel');
const block = (page: Page, id: string) => page.locator(`[data-testid="task-block"][data-task-id="${id}"]`);
const stagedIds = (page: Page) => panel(page).getByTestId('staged-drag').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.stageId));
const readSchedule = (id: string) => e2eDatabase.task.findUniqueOrThrow({ where: { id }, select: { dueDate: true, scheduledStart: true, scheduledEnd: true, revision: true, title: true } });
const readAll = () => e2eDatabase.task.findMany({ orderBy: { id: 'asc' }, select: { id: true, dueDate: true, scheduledStart: true, scheduledEnd: true, revision: true, title: true } });

test.use({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Shanghai' });
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.clock.setFixedTime(new Date(`${day}T10:00:00+08:00`));
  await page.addInitScript(() => {
    localStorage.setItem('dovun.plan.mode', 'day');
    if (!localStorage.getItem('dovun.theme')) localStorage.setItem('dovun.theme', 'dark');
  });
});
test.afterAll(() => { e2eDatabase.$disconnect(); });

async function seed(extras = true) {
  await e2eDatabase.task.createMany({ data: [
    ...ids.map((id, index) => ({ id, title: titles[index], ...(index === 3 ? { dueDate: '2026-10-20' } : {}) })),
    ...(extras ? extraTitles.map((title, index) => ({ id: `staging-extra-${index + 1}`, title })) : []),
    { id: 'staging-existing', title: '保留原时间块', dueDate: day, scheduledStart: at('09:00'), scheduledEnd: at('10:00') },
    { id: 'staging-overlap', title: '时间格边缘已有任务', dueDate: day, scheduledStart: at('10:15'), scheduledEnd: at('11:30') },
    { id: 'staging-tomorrow', title: '明日任务', dueDate: '2026-10-24', scheduledStart: '2026-10-24T10:00', scheduledEnd: '2026-10-24T11:00' },
    { id: 'staging-done', title: '不计入待安排', status: 'done' },
  ] });
}

async function openPlan(page: Page) {
  await page.goto('/#/plan');
  // Allow the first Vite/WebKit compile and plan data fetch to settle before checking the grid.
  await expect(page.getByTestId('plan-page')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('timeline-scroll')).toBeVisible({ timeout: 15_000 });
  await page.locator('main.app-main').evaluate(el => { el.scrollTop = 0; });
}

async function stage(page: Page, indices: number[]) {
  if (!(await panel(page).isVisible())) await entry(page).click();
  await expect(panel(page)).toBeVisible();
  for (const i of indices) {
    const label = titles[i];
    await panel(page).getByRole('button', { name: `加入暂存：${label}`, exact: true }).click();
    await expect(panel(page).getByRole('button', { name: `已暂存：${label}`, exact: true })).toBeDisabled();
  }
  await expect.poll(() => stagedIds(page)).toEqual(indices.map(i => ids[i]));
}

async function visibleSlot(page: Page) {
  await page.locator('main.app-main').evaluate(el => { el.scrollTop = 0; });
  return page.evaluate(() => {
    const panelRect = document.querySelector('#plan-staging-panel')?.getBoundingClientRect();
    for (const el of document.querySelectorAll<HTMLElement>('[data-drop-id^="slot:"]')) {
      const id = el.dataset.dropId!;
      const match = /^slot:(\d{4}-\d{2}-\d{2}):(\d{2}):(\d{2})$/.exec(id);
      if (!match || Number(match[2]) >= 22) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 8 || rect.top < 60 || rect.bottom > innerHeight) continue;
      if (panelRect && rect.top < panelRect.bottom && rect.bottom > panelRect.top) continue;
      const point = { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 4, 16) };
      const hit = document.elementFromPoint(point.x, point.y);
      if (hit && (hit === el || el.contains(hit))) return { id, point, day: match[1], start: `${match[1]}T${match[2]}:${match[3]}` };
    }
    return null;
  });
}

function expectedEnd(start: string) {
  const time = new Date(`${start}:00`);
  time.setMinutes(time.getMinutes() + 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}T${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

async function drag(page: Page, id: string, action: 'cancel' | 'invalid' | 'success', touch: boolean) {
  const source = panel(page).locator(`[data-testid="staged-drag"][data-stage-id="${id}"]`);
  await source.scrollIntoViewIfNeeded();
  await expect(source).toBeVisible();
  const box = await source.boundingBox();
  if (!box) throw new Error('Missing staged source geometry');
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const target = action === 'invalid' ? null : await visibleSlot(page);
  if (action !== 'invalid' && (!target || !target.id.startsWith(`slot:${day}:`))) throw new Error('No visible slot in viewport');
  const session = touch ? await page.context().newCDPSession(page) : null;
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', p?: { x: number; y: number }) => session!.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ ...p, id: 1 }] : [] });
  let active = false;
  try {
    if (touch) await send('touchStart', start);
    else { await page.mouse.move(start.x, start.y); await page.mouse.down(); await page.mouse.move(start.x, start.y - 10); }
    active = true;
    await expect(page.getByTestId('plan-drag-overlay')).toBeVisible();
    let release: { x: number; y: number };
    if (action === 'invalid') {
      const toolbar = (await page.getByTestId('plan-toolbar').boundingBox())!;
      release = { x: toolbar.x + 20, y: toolbar.y + 20 };
    } else release = target!.point;
    if (touch) await send('touchMove', release); else await page.mouse.move(release.x, release.y, { steps: 12 });
    if (action === 'invalid') await expect(page.locator('[data-drop-id][data-over]')).toHaveCount(0);
    else await expect(page.locator('[data-drop-id][data-over]')).toHaveCount(1);
    if (touch) await send(action === 'cancel' ? 'touchCancel' : 'touchEnd'); else await page.mouse.up();
    active = false;
    await expect(page.getByTestId('plan-drag-overlay')).toBeHidden();
    return target;
  } finally {
    if (active && touch) await send('touchCancel').catch(() => undefined);
    else if (active) await page.mouse.up();
    await session?.detach();
  }
}

const noFixedDock = async (page: Page) => {
  await expect(page.getByTestId('staging-dock')).toHaveCount(0);
  await expect(page.locator('.mobile-global-assistant')).toHaveCount(0);
  expect(await page.evaluate(() => !Array.from(document.querySelectorAll<HTMLElement>('[data-testid="compact-tray-entry"], #plan-staging-panel')).some(el => getComputedStyle(el).position === 'fixed'))).toBe(true);
};

test('inline panel: entry/counts, four staged rows, bounded height, visible grid target, no dock or restore control', async ({ page }) => {
  await seed();
  const before = await readAll();
  await openPlan(page);
  await noFixedDock(page);
  await expect(entry(page)).toContainText('待安排 8 项');
  await expect(entry(page)).toContainText('暂存区 0 项');
  await expect(entry(page)).toContainText('有逾期');
  await expect(entry(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(panel(page)).toHaveCount(0);
  await entry(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(entry(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(panel(page)).toHaveAttribute('id', 'plan-staging-panel');
  await stage(page, [0, 1, 2, 3]);
  await expect(entry(page)).toContainText('待安排 8 项');
  await expect(entry(page)).toContainText('暂存区 4 项');
  await expect(panel(page).getByText(titles[3], { exact: true })).toHaveCount(2);
  await expect(panel(page).getByText('逾期 3 天', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCount(0);
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');
  const metrics = await panel(page).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const content = el.querySelector<HTMLElement>('.plan-staging-panel-scroll')!;
    return { height: r.height, limit: Math.min(innerHeight * 0.38, 340), scrollable: content.scrollHeight > content.clientHeight + 1, position: getComputedStyle(el).position };
  });
  expect(metrics.height).toBeLessThanOrEqual(metrics.limit + 1);
  expect(metrics.scrollable).toBe(true);
  expect(metrics.position).not.toBe('fixed');
  const slot = await visibleSlot(page);
  expect(slot, 'panel open should still leave a visible calendar drop target').not.toBeNull();
  await noFixedDock(page);
  // close/reopen preserves order and counts, without writing DB.
  const close = panel(page).getByRole('button', { name: '关闭面板', exact: true });
  await close.click();
  await expect(panel(page)).toHaveCount(0);
  await expect(entry(page)).toBeFocused();
  await entry(page).click();
  await expect.poll(() => stagedIds(page)).toEqual(ids);
  await expect(entry(page)).toContainText('暂存区 4 项');
  expect(await readAll()).toEqual(before);
});

test('touch drag from the inline panel: cancel, invalid, conflict retain staging; valid drop saves and removes only that row', async ({ page }) => {
  await seed(false);
  await openPlan(page);
  await stage(page, [0, 1]);
  const before = await readAll();
  for (const action of ['cancel', 'invalid'] as const) {
    await drag(page, ids[0], action, true);
    await expect.poll(() => stagedIds(page)).toEqual([ids[0], ids[1]]);
    expect(await readAll()).toEqual(before);
  }
  const target = await drag(page, ids[0], 'success', true);
  await expect.poll(() => readSchedule(ids[0])).toMatchObject({ dueDate: target!.day, scheduledStart: target!.start, scheduledEnd: expectedEnd(target!.start) });
  await expect(block(page, ids[0])).toBeVisible();
  await expect.poll(() => stagedIds(page)).toEqual([ids[1]]);
  await expect(entry(page)).toContainText('暂存区 1 项');
  await expect(panel(page)).toBeVisible();
  await noFixedDock(page);
});

test('dragging the last staged row with a toast stays reachable and cancel keeps staging', async ({ page }) => {
  await seed(false);
  await openPlan(page);
  await stage(page, [0, 1]);
  const last = panel(page).getByTestId('staged-drag').last();
  await last.scrollIntoViewIfNeeded();
  const box = (await last.boundingBox())!;
  const hit = await page.evaluate(([x, y]) => Boolean(document.elementFromPoint(x, y)?.closest('[data-testid="staged-drag"]')), [box.x + box.width / 2, box.y + box.height / 2] as const);
  expect(hit).toBe(true);
  await drag(page, ids[1], 'cancel', true);
  await expect.poll(() => stagedIds(page)).toEqual([ids[0], ids[1]]);
});

test('revision conflict retains staging and refreshes the row for a deliberate retry', async ({ page }) => {
  await seed(false);
  await openPlan(page);
  await stage(page, [0]);
  const old = await readSchedule(ids[0]);
  const revised = `${titles[0]}（另一端修订）`;
  let intercepted = false;
  await page.route(`**/api/tasks/${ids[0]}`, async route => {
    if (route.request().method() !== 'PATCH' || intercepted) return route.continue();
    intercepted = true;
    expect(route.request().postDataJSON().expectedRevision).toBe(old.revision);
    await e2eDatabase.task.update({ where: { id: ids[0] }, data: { title: revised, revision: { increment: 1 } } });
    return route.continue();
  });
  const response = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${ids[0]}`) && r.request().method() === 'PATCH');
  const target = await drag(page, ids[0], 'success', true);
  expect((await response).status()).toBe(409);
  expect(await readSchedule(ids[0])).toMatchObject({ title: revised, dueDate: null, scheduledStart: null, scheduledEnd: null });
  await expect.poll(() => stagedIds(page)).toEqual([ids[0]]);
  await expect(panel(page).getByTestId('staged-drag').first()).toContainText(revised);
  await drag(page, ids[0], 'success', true);
  await expect.poll(() => readSchedule(ids[0])).toMatchObject({ title: revised, scheduledStart: target!.start, scheduledEnd: expectedEnd(target!.start) });
  await expect.poll(() => stagedIds(page)).toEqual([]);
});

test('click arrange on an overdue all-day task uses the same anchor date and 09:00 start, validates empty/end-before-start, saves and returns focus to the entry', async ({ page }) => {
  await e2eDatabase.task.create({ data: { id: ids[0], title: titles[0], dueDate: '2026-10-20' } });
  await openPlan(page);
  await stage(page, [0]);
  const before = await readSchedule(ids[0]);
  const arrange = panel(page).getByRole('button', { name: `安排时间：${titles[0]}`, exact: true });
  await arrange.click();
  const dialog = page.getByRole('dialog', { name: '安排任务时间', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('安排方式')).toHaveValue('range');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(entry(page)).toBeFocused();
  expect(await readSchedule(ids[0])).toEqual(before);
  await expect.poll(() => stagedIds(page)).toEqual([ids[0]]);

  await arrange.click();
  const dialog2 = page.getByRole('dialog', { name: '安排任务时间', exact: true });
  await dialog2.getByLabel('安排方式').selectOption('none');
  await expect(dialog2.getByText('请选择日期或时段', { exact: true })).toBeVisible();
  await expect(dialog2.getByRole('button', { name: '确认安排', exact: true })).toBeDisabled();
  await dialog2.getByLabel('安排方式').selectOption('range');
  await dialog2.getByRole('button', { name: '结束时间', exact: true }).click();
  const pop = page.locator('[data-schedule-picker]');
  await expect(pop).toBeVisible();
  await pop.getByRole('button', { name: '08时', exact: true }).click();
  await pop.getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog2.getByRole('alert').filter({ hasText: '结束时间必须晚于开始时间' })).toBeVisible();
  await expect(dialog2.getByRole('button', { name: '确认安排', exact: true })).toBeDisabled();
  await dialog2.getByRole('button', { name: '结束时间', exact: true }).click();
  await page.locator('[data-schedule-picker]').getByRole('button', { name: '11时', exact: true }).click();
  await page.locator('[data-schedule-picker]').getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog2.getByRole('button', { name: '确认安排', exact: true })).toBeEnabled();
  const patch = page.waitForRequest(req => req.url().endsWith(`/api/tasks/${ids[0]}`) && req.method() === 'PATCH');
  await dialog2.getByRole('button', { name: '确认安排', exact: true }).click();
  const body = (await patch).postDataJSON();
  expect(body).toMatchObject({ dueDate: day, scheduledStart: at('09:00'), scheduledEnd: at('11:00'), expectedRevision: before.revision });
  await expect(dialog2).toHaveCount(0);
  await expect.poll(() => readSchedule(ids[0])).toMatchObject({ dueDate: day, scheduledStart: at('09:00'), scheduledEnd: at('11:00'), revision: before.revision + 1 });
  await expect.poll(() => stagedIds(page)).toEqual([]);
  await expect(panel(page)).toBeVisible();
  await expect(entry(page)).toBeFocused();
});

test('click arrange keeps staging on a 409 conflict and removes the row only after retry succeeds', async ({ page }) => {
  await e2eDatabase.task.create({ data: { id: ids[0], title: titles[0] } });
  await openPlan(page);
  await stage(page, [0]);
  const before = await readSchedule(ids[0]);
  let attempts = 0;
  await page.route(`**/api/tasks/${ids[0]}`, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    attempts += 1;
    if (attempts === 1) {
      await e2eDatabase.task.update({ where: { id: ids[0] }, data: { revision: { increment: 1 }, title: '另一端改过' } });
    }
    return route.continue();
  });
  await panel(page).getByRole('button', { name: `安排时间：${titles[0]}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '安排任务时间', exact: true });
  await dialog.getByRole('button', { name: '确认安排', exact: true }).click();
  await expect(dialog.getByText('保存失败，已保留暂存，请重试', { exact: true })).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect.poll(() => stagedIds(page)).toEqual([ids[0]]);
  expect((await readSchedule(ids[0])).scheduledStart).toBeNull();
  await expect(dialog.getByRole('button', { name: '确认安排', exact: true })).toBeEnabled();
  const retry = page.waitForRequest(req => req.url().endsWith(`/api/tasks/${ids[0]}`) && req.method() === 'PATCH');
  await dialog.getByRole('button', { name: '确认安排', exact: true }).click();
  expect((await retry).postDataJSON().expectedRevision).toBe(before.revision + 1);
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => stagedIds(page)).toEqual([]);
});

test('other pages do not render plan staging and the 639/640 breakpoint switches to the desktop notice', async ({ page }) => {
  await e2eDatabase.task.create({ data: { id: 'other-page-task', title: '其他页任务' } });
  for (const hash of ['#/today', '#/inbox', '#/library', '#/settings']) {
    await page.goto(`/${hash}`);
    await expect(entry(page)).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
    await expect(page.getByTestId('staging-dock')).toHaveCount(0);
  }
  await page.goto('/#/plan');
  await expect(entry(page)).toBeVisible();
  // A mounted PlanPage behind the settings modal must not render the staging entry into settings.
  await page.getByRole('button', { name: '主导航', exact: true }).click();
  await page.getByRole('dialog', { name: '主导航', exact: true }).locator('.sidebar-footer').getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings).toBeVisible();
  await expect(entry(page)).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByTestId('staging-dock')).toHaveCount(0);
  await settings.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect(page).toHaveURL(/#\/plan$/);
  await expect(entry(page)).toBeVisible();
  await page.setViewportSize({ width: 640, height: 844 });
  await expect(entry(page)).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByTestId('staging-dock')).toHaveCount(0);
  await expect(page.getByTestId('plan-notice')).toBeVisible();
  await page.setViewportSize({ width: 639, height: 844 });
  await expect(entry(page)).toBeVisible();
  await expect(page.getByTestId('staging-dock')).toHaveCount(0);
});

test('mouse drag uses the same inline staging source and writer', async ({ page }) => {
  await seed(false);
  await openPlan(page);
  await stage(page, [0]);
  const target = await drag(page, ids[0], 'success', false);
  await expect.poll(() => readSchedule(ids[0])).toMatchObject({ scheduledStart: target!.start, scheduledEnd: expectedEnd(target!.start) });
  await expect.poll(() => stagedIds(page)).toEqual([]);
});

test.describe('default phone agenda', () => {
  test.use({ planPhoneDay: 'agenda' });
  test('agenda opens inline staging, supports click scheduling, then switches to the time grid', async ({ page }) => {
    await e2eDatabase.task.create({ data: { id: 'agenda-a', title: '日程列表任务' } });
    await page.goto('/#/plan');
    await expect(page.getByTestId('plan-agenda')).toBeVisible();
    await expect(page.getByTestId('timeline-scroll')).toHaveCount(0);
    await entry(page).click();
    await expect(panel(page)).toBeVisible();
    await panel(page).getByRole('button', { name: '加入暂存：日程列表任务', exact: true }).click();
    await expect.poll(() => stagedIds(page)).toEqual(['agenda-a']);
    await panel(page).getByRole('button', { name: '安排时间：日程列表任务', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '安排任务时间', exact: true });
    await dialog.getByRole('button', { name: '确认安排', exact: true }).click();
    await expect.poll(() => readSchedule('agenda-a')).toMatchObject({ dueDate: day, scheduledStart: at('09:00'), scheduledEnd: at('10:00') });
    await expect.poll(() => stagedIds(page)).toEqual([]);
    await page.getByRole('button', { name: '在时间格中调整', exact: true }).click();
    await expect(page.getByTestId('timeline-scroll')).toBeVisible();
    await expect(block(page, 'agenda-a')).toBeVisible();
  });
});
