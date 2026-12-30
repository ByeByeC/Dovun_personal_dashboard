import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// The fixed mast replaces paging through the narrow left rail. The mobile drawer still scrolls.
const DOWN = '向下翻看导航';
test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => {
    localStorage.setItem('dovun.theme', 'dark');
    (window as any).__REACT_GRAB_DISABLED__ = true;
  });
});
test.afterAll(() => e2eDatabase.$disconnect());

for (const width of [1024, 1100, 1280, 1440])
  test('顶栏在短窗口内仍能完整导航 ' + width, async ({ page, isMobile }) => {
    test.skip(isMobile, 'Desktop layout');
    await page.setViewportSize({ width, height: 420 });
    await page.goto('/#/inbox');
    const mast = page.getByTestId('workspace-mast');
    await expect(mast).toBeInViewport();
    await expect(page.locator('.dovun-workspace > .app-sidebar')).toHaveCount(0);
    const buttons = mast.getByRole('button');
    expect(await buttons.count()).toBeGreaterThanOrEqual(11);
    for (const button of await buttons.all()) await expect(button).toBeInViewport({ ratio: 1 });
    const lists = mast.getByRole('button', { name: '清单', exact: true });
    await lists.focus();
    await page.keyboard.press('Space');
    await expect(page.locator('.por-lists')).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(lists).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/library/);
    await mast.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
    await expect(page.getByTestId('ai-assistant')).toBeVisible();
    await expect(mast.getByRole('button', { name: '全部', exact: true })).toBeInViewport({ ratio: 1 });
  });

test('目录在短窗口用键盘到达最后一项并回到工作区', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop layout');
  await page.setViewportSize({ width: 1100, height: 480 });
  await page.goto('/#/more');
  const directory = page.locator('main .por-directory');
  await directory.getByRole('searchbox').fill('回收站');
  await page.keyboard.press('Tab');
  const trash = directory.getByRole('button', { name: '回收站', exact: true });
  await expect(trash).toBeFocused();
  await expect(trash).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/trash/);
  await expect(page.getByRole('dialog')).toBeVisible();
});
test('手机导航抽屉不变：仍是完整侧栏和原滑块', async ({ page, isMobile }) => {
  if (!isMobile) await page.setViewportSize({ width: 390, height: 640 });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '主导航', exact: true }).click();
  const sheet = page.locator('.assistant-navigation-sheet');
  await expect(sheet.locator('.app-sidebar')).toBeVisible();
  await expect(sheet.locator('.assistant-compact-nav')).toHaveCount(0);
  await expect(sheet.locator('.sidebar-rail .sidebar-scroll-thumb')).toHaveCount(1);
  await expect(sheet.locator('.compact-nav-rail')).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: DOWN, exact: true })).toHaveCount(0);
});

test('跨桌面和手机断点不占双份空间，保留当前页面', async ({ page }) => {
  await page.goto('/#/inbox');
  for (const width of [1440, 1100, 1023, 390, 1024, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(page.getByTestId(width >= 1024 ? 'workspace-mast' : 'workspace-dock')).toBeVisible();
    await expect(page.getByTestId(width < 1024 ? 'workspace-mast' : 'workspace-dock')).toHaveCount(0);
    await expect(page.locator('main')).toHaveAttribute('data-page', 'inbox');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});
