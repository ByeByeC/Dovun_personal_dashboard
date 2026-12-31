import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => { (window as unknown as { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true; });
});
test.afterAll(() => { e2eDatabase.$disconnect(); });

test('legacy #/more is replaced by Today and the old navigation map is gone', async ({ page, isMobile }) => {
  await page.goto('/#/more');
  await expect(page).toHaveURL(/#\/today$/);
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toHaveCount(0);
  await expect(page.getByTestId('more-harness-sessions')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: '今天' })).toBeVisible();
  if (isMobile) {
    await page.getByRole('button', { name: '主导航', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '主导航', exact: true }).locator('#dovun-main-navigation')).toHaveCount(1);
  } else {
    await expect(page.locator('.app-sidebar')).toHaveCount(1);
  }
  await page.reload();
  await expect(page).toHaveURL(/#\/today$/);
});

test('entering #/more with a query from Library replaces it and Back returns to Library', async ({ page }) => {
  await page.goto('/#/library');
  const before = await page.evaluate(() => history.length);
  await page.evaluate(() => { location.hash = '#/more?x=1'; });
  await expect(page).toHaveURL(/#\/today$/);
  expect(await page.evaluate(() => history.length)).toBe(before + 1);
  await page.goBack();
  await expect(page).toHaveURL(/#\/library$/);
});

test('phone navigation drawer opens Settings from the same sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/today');
  await page.getByRole('button', { name: '主导航', exact: true }).click();
  const nav = page.getByRole('dialog', { name: '主导航', exact: true });
  await nav.locator('.sidebar-footer').getByRole('button', { name: '设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('settings-category-list')).toBeVisible();
  await expect(page).toHaveURL(/#\/settings$/);
});
