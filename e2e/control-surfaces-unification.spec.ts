import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

test.beforeEach(async () => { await resetE2eDatabase(); });
test.afterAll(() => e2eDatabase.$disconnect());

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} workspace fits the graph and all seven weekday labels on a phone`, async ({ page, request }) => {
    const seed = await request.post(`${process.env.E2E_API_URL}/api/tasks`, {
      data: { title: '核对导览手册的开放时间'.repeat(8) },
    });
    expect(seed.ok()).toBe(true);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/knowledge/graph');
    await expect(page.locator('html')).toHaveClass(new RegExp(theme));
    const graph = page.locator('.work-context canvas');
    await expect(graph).toBeVisible();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      expect.soft(await graph.evaluate(el => el.closest('main')!.scrollWidth)).toBeLessThanOrEqual(width);
      expect.soft(await graph.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(width);
    }
    await page.goto('/#/focus');
    const labels = page.getByTestId('focus-page').locator('article span[title]');
    await expect(labels).toHaveCount(7);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await labels.evaluateAll(items => items.every(el => {
        const box = el.getBoundingClientRect();
        const card = el.closest('article')!.getBoundingClientRect();
        return box.left >= card.left && box.right <= card.right && el.scrollWidth <= el.clientWidth + 1;
      }))).toBe(true);
    }
  });

  test(`${theme} portal menu keeps touch targets, keyboard selection and focus return`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/inbox');
    const trigger = page.locator('.dovun-page-header').getByRole('button', { name: '更多', exact: true });
    await expect(page.locator('html')).toHaveClass(new RegExp(theme));
    await trigger.press('Enter');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Home');
    const active = menu.locator('[data-highlighted]').first();
    await expect(active).toBeFocused();
    await expect(active).toHaveCSS('min-height', '44px');
    const rowSizes = await menu.locator('[role^="menuitem"]').evaluateAll(items =>
      items.map(el => ({ height: (el as HTMLElement).offsetHeight, radius: getComputedStyle(el).borderRadius })));
    expect(rowSizes.length).toBeGreaterThan(1);
    expect(rowSizes.every(row => row.height >= 44 && row.radius === '8px')).toBe(true);
    await expect(active).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  });
}

test('phone undo banner leaves the task header and bottom navigation usable', async ({ page, request, isMobile }) => {
  test.skip(!isMobile, 'Touch layout');
  await page.setViewportSize({ width: 390, height: 844 });
  const created = await request.post(`${process.env.E2E_API_URL}/api/tasks`, { data: { title: '核对入口时间' } });
  expect(created.ok()).toBe(true);
  const task = (await created.json()).data;
  await page.goto('/#/inbox');
  const check = page.getByTestId(`task-row-${task.id}`).getByRole('checkbox');
  await check.tap();
  const undo = page.getByRole('button', { name: '撤销', exact: true });
  await expect(undo).toBeVisible();
  const more = page.locator('.dovun-page-header').getByRole('button', { name: '更多', exact: true });
  const nav = page.getByRole('button', { name: '主导航', exact: true });
  await expect.poll(async () => {
    const [header, banner, navigation] = await Promise.all([
      more.boundingBox(), page.locator('[data-sonner-toast]').first().boundingBox(), nav.boundingBox(),
    ]);
    return Boolean(header && banner && navigation &&
      header.y + header.height <= banner.y && banner.y + banner.height <= navigation.y);
  }).toBe(true);
  await more.tap();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await undo.tap();
  await expect(check).not.toBeChecked();
});
