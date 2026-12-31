import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const sidebar = (page: Page) => page.locator('.app-sidebar');
const drawer = (page: Page) => page.getByRole('dialog', { name: '主导航', exact: true });
const mainNav = (page: Page) => page.getByRole('button', { name: '主导航', exact: true });

test.beforeEach(async ({ page, request }) => {
  await resetE2eDatabase();
  await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'e2e-key' } });
  await page.addInitScript(() => { (window as any).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(() => e2eDatabase.$disconnect());

async function createTask(request: any, title: string) {
  return (await (await request.post(`${api}/api/tasks`, { data: { title } })).json()).data as { id: string; title: string };
}

test.describe('desktop single sidebar and workspace modal', () => {
  test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false });

  test('single sidebar keeps current page, legacy floor entries are gone, and Back restores Today', async ({ page }) => {
    await page.goto('/#/today');
    await expect(mainNav(page)).toHaveCount(0);
    await expect(page.locator('.mobile-global-assistant')).toHaveCount(0);
    await expect(page.locator('.app-sidebar')).toHaveCount(1);
    await expect(sidebar(page).getByRole('button', { name: '今天', exact: true })).toHaveAttribute('aria-current', 'page');
    await sidebar(page).getByRole('button', { name: '规划', exact: true }).click();
    await expect(page).toHaveURL(/#\/plan$/);
    await expect(sidebar(page).getByRole('button', { name: '规划', exact: true })).toHaveAttribute('aria-current', 'page');
    await page.goBack();
    await expect(page).toHaveURL(/#\/today$/);
    await expect(sidebar(page).getByRole('button', { name: '今天', exact: true })).toHaveAttribute('aria-current', 'page');

    await page.goto('/#/topics');
    await expect(sidebar(page).getByRole('button', { name: '清单', exact: true })).toHaveAttribute('aria-current', 'page');

    await page.goto('/#/runs');
    await expect(sidebar(page).getByRole('button', { name: 'AI 执行', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(sidebar(page).getByTestId('sidebar-harness-sessions')).not.toHaveAttribute('aria-current', 'page');
    await page.goto('/#/runs?tab=sessions');
    await expect(sidebar(page).getByTestId('sidebar-harness-sessions')).toHaveAttribute('aria-current', 'page');
    await sidebar(page).getByText('AI 协作', { exact: true }).click();
    await expect(sidebar(page).getByRole('button', { name: 'AI 执行', exact: true })).not.toHaveAttribute('aria-current', 'page');
  });

  test('assistant link reflects real expansion and exposes a real controls target', async ({ page }) => {
    await page.goto('/#/today');
    const link = sidebar(page).locator('.sidebar-footer .sidebar-link').filter({ hasText: 'AI 助手' });
    await expect(link).toHaveAttribute('aria-expanded', 'false');
    await expect(link).toHaveAttribute('aria-controls', 'work-rail-panel-assistant');
    await link.click();
    await expect(link).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('ai-assistant')).toBeVisible();
    await page.getByRole('button', { name: '关闭聊天', exact: true }).click();
    await expect(link).toHaveAttribute('aria-expanded', 'false');
    await page.goto('/#/chat');
    await expect(sidebar(page).locator('.sidebar-footer .sidebar-link').filter({ hasText: 'AI 助手' })).toHaveAttribute('aria-current', 'page');
    await expect(sidebar(page).locator('.sidebar-footer .sidebar-link').filter({ hasText: 'AI 助手' })).not.toHaveAttribute('aria-expanded');
  });

  test('task opens alone, explicit 问 AI adds local tabs, and close actions only close the active pane', async ({ page, request }) => {
    const one = await createTask(request, '单侧栏任务甲');
    const two = await createTask(request, '单侧栏任务乙');
    await page.goto('/#/inbox');
    await page.getByTestId(`task-row-${one.id}`).getByRole('button', { name: one.title, exact: true }).click();
    await expect(page.getByRole('tablist', { name: '工作侧栏' })).toHaveCount(0);
    await expect(page.locator('.dovun-rail-header')).toContainText('任务详情');
    await expect(page.getByLabel('任务标题', { exact: true })).toHaveValue(one.title);
    const ask = page.getByRole('button', { name: '问 AI', exact: true });
    await expect(ask).toBeVisible();
    await ask.click();
    const tabs = page.getByRole('tablist', { name: '工作侧栏' });
    await expect(tabs).toBeVisible();
    await expect(tabs.getByRole('tab', { name: 'AI 助手', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('ai-assistant')).toBeVisible();
    await page.getByRole('button', { name: '关闭 AI 助手', exact: true }).click();
    await expect(page.getByTestId('ai-assistant')).toBeHidden();
    await expect(tabs).toHaveCount(0);
    await expect(page.getByLabel('任务标题', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: '问 AI', exact: true }).click();
    await tabs.getByRole('tab', { name: '任务', exact: true }).click();
    await page.getByRole('button', { name: '关闭任务详情', exact: true }).click();
    await expect(page.getByLabel('任务标题', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('ai-assistant')).toBeVisible();
    await expect(page.getByRole('tablist', { name: '工作侧栏' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '关闭聊天', exact: true })).toBeVisible();

    // Open another task while an assistant is open: the assistant closes and the target opens alone.
    await page.getByTestId(`task-row-${two.id}`).getByRole('button', { name: two.title, exact: true }).click();
    await expect(page.getByLabel('任务标题', { exact: true })).toHaveValue(two.title);
    await expect(page.getByTestId('ai-assistant')).toBeHidden();
    await expect(page.getByRole('tablist', { name: '工作侧栏' })).toHaveCount(0);
    await expect(page.locator('.dovun-rail-header')).toContainText('任务详情');
  });

  test('desktop workspace modal is non-modal, avoids the sidebar, switches views from the sidebar, and restores focus', async ({ page }) => {
    await page.goto('/#/library');
    const settingsEntry = sidebar(page).getByRole('button', { name: '设置', exact: true });
    await settingsEntry.click();
    const dialog = page.getByRole('dialog', { name: '设置', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toHaveAttribute('aria-modal', 'true');
    await expect(dialog.getByRole('navigation', { name: '工作区设置导航' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'AI 助手', exact: true })).toHaveCount(0);
    const sideBox = (await sidebar(page).boundingBox())!;
    const dialogBox = (await dialog.boundingBox())!;
    expect(dialogBox.x).toBeGreaterThanOrEqual(sideBox.x + sideBox.width - 1);
    const hit = await settingsEntry.evaluate((node) => {
      const r = node.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(top?.closest('.app-sidebar'));
    });
    expect(hit).toBe(true);
    await settingsEntry.click();
    await expect(dialog).toBeVisible();

    await sidebar(page).getByRole('button', { name: '回收站', exact: true }).click();
    await expect(page).toHaveURL(/#\/trash$/);
    await expect(page.getByRole('dialog', { name: '回收站', exact: true })).toBeVisible();
    await sidebar(page).getByRole('button', { name: '变更历史', exact: true }).click();
    await expect(page).toHaveURL(/#\/changes$/);
    await expect(page.getByRole('dialog', { name: '变更历史', exact: true })).toBeVisible();
    await page.getByRole('dialog', { name: '变更历史', exact: true }).getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/library$/);
    await expect(settingsEntry).toBeFocused();

    // Keyboard opening, Esc close and overlay blank click all restore the valid sidebar opener.
    await settingsEntry.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(settingsEntry).toBeFocused();

    await settingsEntry.click();
    const reopened = page.getByRole('dialog', { name: '设置', exact: true });
    await expect(reopened).toBeVisible();
    await expect.poll(async () => { const box = await reopened.boundingBox(); return box ? box.x + box.width : 0; }).toBeLessThan(1424);
    await page.mouse.click(1430, 20);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/library$/);
    await expect(settingsEntry).toBeFocused();
  });

  test('desktop modal geometry stays right of the sidebar at 1024/1280/1440, with and without the 400px assistant rail', async ({ page }) => {
    const measure = () => page.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>('[data-workspace-dialog-desktop]');
      const side = document.querySelector<HTMLElement>('.app-sidebar');
      const business = document.querySelector<HTMLElement>('[data-testid="workspace-modal-scroller"]');
      const rail = document.querySelector<HTMLElement>('#workspace-assistant-panel');
      if (!dialog || !side || !business || !rail) return null;
      const rect = (node: HTMLElement) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
      return { dialog: rect(dialog), side: rect(side), business: rect(business), rail: rect(rail) };
    });
    for (const width of [1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/#/library');
      const side = sidebar(page);
      await side.getByRole('button', { name: '设置', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '设置', exact: true });
      await expect(dialog).toBeVisible();
      await expect.poll(async () => {
        const m = await measure();
        return Boolean(m && m.dialog.left >= m.side.right - 0.5 && m.dialog.right <= width - 15);
      }).toBe(true);
      let m = (await measure())!;
      expect(m.dialog.left, `dialog left @${width}`).toBeGreaterThanOrEqual(m.side.right - 0.5);
      expect(m.dialog.right, `dialog right @${width}`).toBeLessThanOrEqual(width - 15);
      await side.locator('.sidebar-footer').getByRole('button', { name: '打开 AI 助手', exact: true }).click();
      await expect(page.getByTestId('ai-assistant')).toBeVisible();
      await expect.poll(async () => {
        const next = await measure();
        return Boolean(next && Math.abs(next.rail.width - 400) <= 1 && Math.abs(next.business.right - next.rail.left) <= 0.5 &&
          next.dialog.left >= next.side.right - 0.5 && next.dialog.right <= width - 15);
      }).toBe(true);
      m = (await measure())!;
      expect(m.dialog.left, `assistant dialog left @${width}`).toBeGreaterThanOrEqual(m.side.right - 0.5);
      expect(m.dialog.right, `assistant dialog right @${width}`).toBeLessThanOrEqual(width - 15);
      expect(Math.abs(m.rail.width - 400), `rail width @${width}`).toBeLessThanOrEqual(1);
      expect(m.business.right, `business right vs rail left @${width}`).toBeLessThanOrEqual(m.rail.left + 0.5);
      await page.goto('/#/library');
    }
  });

  test('non-modal desktop dialog does not trap Tab away from the sidebar', async ({ page }) => {
    await page.goto('/#/library');
    await page.locator('.app-sidebar').getByRole('button', { name: '设置', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '设置', exact: true });
    await expect(dialog).toBeVisible();
    await page.evaluate(() => {
      const d = document.querySelector('[role="dialog"]')!;
      const list = Array.from(d.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter((node) =>
        !node.hasAttribute('disabled') && node.getAttribute('aria-hidden') !== 'true' && !node.closest('[inert], [hidden]') && node.getClientRects().length > 0);
      list[list.length - 1]?.focus();
    });
    let reachedSidebar = false;
    for (let index = 0; index < 8; index += 1) {
      await page.keyboard.press('Tab');
      if (await page.evaluate(() => Boolean(document.activeElement?.closest('.app-sidebar')))) { reachedSidebar = true; break; }
    }
    expect(reachedSidebar).toBe(true);
  });

});

test.describe('mobile drawer, focus, and modal assistant layering', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('44px main nav drawer selects pages and assistant with explicit final focus', async ({ page, request }) => {
    await createTask(request, '手机任务');
    await page.goto('/#/today');
    const button = mainNav(page);
    await expect(button).toHaveCount(1);
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await expect(button).toHaveAttribute('aria-controls', 'dovun-main-navigation');
    const historyBefore = await page.evaluate(() => history.length);
    await button.click();
    const nav = drawer(page);
    await expect(nav).toBeVisible();
    await expect(nav.locator('#dovun-main-navigation')).toHaveCount(1);
    await expect(page.getByRole('button', { name: '主导航', exact: true, includeHidden: true })).toHaveAttribute('aria-expanded', 'true');
    await nav.getByRole('button', { name: '返回页面', exact: true }).click();
    await expect(drawer(page)).toHaveCount(0);
    await expect(button).toBeFocused();
    expect(await page.evaluate(() => history.length)).toBe(historyBefore);

    await button.click();
    await drawer(page).getByRole('button', { name: '规划', exact: true }).click();
    await expect(drawer(page)).toHaveCount(0);
    await expect(page).toHaveURL(/#\/plan$/);
    await expect.poll(async () => page.evaluate(() => document.activeElement?.tagName === 'H1' && document.activeElement?.textContent?.includes('规划'))).toBe(true);

    await mainNav(page).click();
    await drawer(page).getByRole('button', { name: '打开 AI 助手', exact: true }).click();
    await expect(drawer(page)).toHaveCount(0);
    await expect(page.getByTestId('ai-assistant')).toBeVisible();
    await expect.poll(async () => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="ai-assistant"]')))).toBe(true);
    await expect(page.getByRole('tablist', { name: '工作侧栏' })).toHaveCount(0);
    await expect(page.locator('.mobile-global-assistant')).toHaveCount(0);

    await page.goto('/#/reading');
    await mainNav(page).click();
    const nav2 = drawer(page);
    await expect(nav2.getByRole('button', { name: '原文阅读', exact: true })).toHaveAttribute('aria-current', 'page');
    const reading = nav2.getByRole('button', { name: '原文阅读', exact: true });
    await expect(reading).toHaveAttribute('aria-current', 'page');
    await expect.poll(async () => reading.evaluate((node) => {
      const r = node.getBoundingClientRect();
      const sr = node.closest('.sidebar-scroll')?.getBoundingClientRect();
      return Boolean(sr && sr.x >= -1 && r.top >= sr.top && r.bottom <= sr.bottom);
    })).toBe(true);
  });

  test('mobile settings modal opens the assistant in context and Esc pops assistant then modal', async ({ page }) => {
    await page.goto('/#/settings');
    const dialog = page.getByRole('dialog', { name: '设置', exact: true });
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('workspace-assistant-fab')).toHaveCount(0);
    const modalNav = dialog.getByRole('button', { name: '主导航', exact: true });
    await expect(modalNav).toHaveCount(1);
    await expect.poll(async () => (await modalNav.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(44);
    const box = (await modalNav.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await modalNav.click();
    await drawer(page).getByRole('button', { name: '打开 AI 助手', exact: true }).click();
    await expect(drawer(page)).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('ai-assistant')).toBeVisible();
    await expect(page.getByTestId('workspace-modal-scroller')).toBeVisible();
    await expect(page.getByRole('tablist', { name: '工作侧栏' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('ai-assistant')).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(modalNav).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/inbox$/);
  });

  test('legacy #/more is replaced by Today without adding history', async ({ page }) => {
    await page.goto('/#/library');
    const before = await page.evaluate(() => history.length);
    await page.evaluate(() => { location.hash = '#/more?x=1'; });
    await expect(page).toHaveURL(/#\/today$/);
    expect(await page.evaluate(() => history.length)).toBe(before + 1);
    await page.goBack();
    await expect(page).toHaveURL(/#\/library$/);
    await page.goto('/#/more');
    await expect(page).toHaveURL(/#\/today$/);
    await page.reload();
    await expect(page).toHaveURL(/#\/today$/);
  });


  test('modal assistant full screen keeps exactly one accessible main nav control and clears inert on close', async ({ page }) => {
    await page.goto('/#/settings');
    const dialog = page.getByRole('dialog', { name: '设置', exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '主导航', exact: true }).click();
    await drawer(page).getByRole('button', { name: '打开 AI 助手', exact: true }).click();
    const sheet = page.locator('.assistant-workspace-open .dovun-mobile-sheet');
    await expect(sheet).toHaveAttribute('data-sheet-snap', 'half');
    await expect(sheet.getByRole('button', { name: '主导航', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '主导航', exact: true })).toHaveCount(1);
    await expect(page.locator('main')).not.toHaveAttribute('inert', '');
    await sheet.getByRole('button', { name: '展开抽屉', exact: true }).click();
    await expect(sheet).toHaveAttribute('data-sheet-snap', 'full');
    await expect(page.locator('main')).toHaveAttribute('inert', '');
    const navs = page.getByRole('button', { name: '主导航', exact: true });
    await expect(navs).toHaveCount(1);
    await expect(sheet.getByRole('button', { name: '主导航', exact: true })).toHaveCount(1);
    await expect(dialog.locator('[inert]')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(page.locator('main')).not.toHaveAttribute('inert', '');
    await expect(page.getByRole('button', { name: '主导航', exact: true })).toHaveCount(1);
    await expect(dialog.getByRole('button', { name: '主导航', exact: true })).toBeFocused();
  });

  test('full mobile task sheet exposes one 44px main nav control and restores focus', async ({ page, request }) => {
    const task = await createTask(request, '全屏任务');
    await page.goto('/#/inbox');
    await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: task.title, exact: true }).click();
    const sheet = page.locator('#dovun-work-rail');
    await expect(sheet).toHaveAttribute('data-sheet-snap', 'half');
    await expect(sheet.getByRole('button', { name: '主导航', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '展开抽屉', exact: true }).click();
    await expect(sheet).toHaveAttribute('data-sheet-snap', 'full');
    await expect(page.locator('main')).toHaveAttribute('inert', '');
    const nav = sheet.getByRole('button', { name: '主导航', exact: true });
    await expect(nav).toHaveCount(1);
    const box = (await nav.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await nav.click();
    await expect(drawer(page)).toBeVisible();
    await drawer(page).getByRole('button', { name: '返回页面', exact: true }).click();
    await expect(drawer(page)).toHaveCount(0);
    await expect(nav).toBeFocused();
    await expect(sheet).toHaveAttribute('data-sheet-snap', 'full');
    await expect(page.getByLabel('任务标题', { exact: true })).toHaveValue(task.title);
  });

  test('cross 1023/1024 breakpoint cleans the drawer and focuses a visible target', async ({ page }) => {
    await page.setViewportSize({ width: 1023, height: 768 });
    await page.goto('/#/library');
    await page.getByRole('button', { name: '主导航', exact: true }).click();
    await expect(drawer(page)).toBeVisible();
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(drawer(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: '主导航', exact: true })).toHaveCount(0);
    await expect(page.locator('.app-sidebar')).toHaveCount(1);
    await expect.poll(async () => page.evaluate(() => document.activeElement?.getAttribute('data-page-title') !== null && document.activeElement?.textContent?.includes('资料库'))).toBe(true);
    await page.setViewportSize({ width: 1023, height: 768 });
    await page.getByRole('button', { name: '主导航', exact: true }).waitFor({ state: 'visible' });
    await expect(drawer(page)).toHaveCount(0);
    const activeVisible = await page.evaluate(() => { const el = document.activeElement as HTMLElement | null; return Boolean(el && el.isConnected && (el.getClientRects().length > 0 || el === document.body)); });
    expect(activeVisible).toBe(true);
  });

  test('drawer page selection focuses the page title on representative routes', async ({ page }) => {
    const cases: Array<{ label: string; group?: string; title: string }> = [
      { label: '资料库', group: '积累', title: '资料库' },
      { label: '原文阅读', group: '积累', title: '原文阅读' },
      { label: '个人助手', title: '个人助手' },
    ];
    for (const item of cases) {
      await page.goto('/#/today');
      await page.getByRole('button', { name: '主导航', exact: true }).click();
      const nav = drawer(page);
      if (item.group) {
        const group = nav.locator('details').filter({ has: page.locator('summary').filter({ hasText: item.group }) });
        if (!(await group.evaluate((node) => (node as HTMLDetailsElement).open))) await group.locator('summary').click();
      }
      await nav.getByRole('button', { name: item.label, exact: true }).click();
      await expect(drawer(page)).toHaveCount(0);
      await expect.poll(async () => page.evaluate((title) => {
        const active = document.activeElement as HTMLElement | null;
        return Boolean(active && active.getAttribute('data-page-title') !== null && (active.textContent ?? '').includes(title));
      }, item.title)).toBe(true);
    }
  });


  test('drawer Escape returns focus to the opener and a failed meta save guard cancel keeps the task', async ({ page, request }) => {
    await page.goto('/#/inbox');
    const nav = mainNav(page);
    await nav.click();
    await expect(drawer(page)).toBeVisible();
    const historyBefore = await page.evaluate(() => history.length);
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
    await expect(nav).toBeFocused();
    expect(await page.evaluate(() => history.length)).toBe(historyBefore);

    const task = await createTask(request, '守卫取消任务');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**/api/tasks/${task.id}`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await held;
      await route.fulfill({ status: 500, json: { data: null, error: '保存失败' } });
    });
    await page.goto('/#/inbox');
    await page.getByTestId(`task-row-${task.id}`).getByRole('button', { name: task.title, exact: true }).click();
    const title = page.getByLabel('任务标题', { exact: true });
    await expect(title).toHaveValue(task.title);
    await page.getByRole('group', { name: '旗标', exact: true }).getByRole('button').last().click();
    await mainNav(page).click();
    await drawer(page).getByRole('button', { name: '今天', exact: true }).click();
    release();
    const guard = page.getByRole('dialog', { name: '保存未完成的编辑？' });
    await expect(guard).toBeVisible();
    await guard.getByRole('button', { name: '继续编辑', exact: true }).click();
    await expect(guard).toHaveCount(0);
    await expect(page).toHaveURL(/#\/inbox$/);
    await expect(title).toHaveValue(task.title);
    await expect.poll(async () => page.evaluate(() => Boolean((document.activeElement as HTMLElement | null)?.matches?.('#work-rail-panel-task textarea[data-task-editor][aria-label]')))).toBe(true);
  });
});
