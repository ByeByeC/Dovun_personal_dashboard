import { expect, test, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const storageKey = 'dovun.focusOn.v1';

test.beforeEach(resetE2eDatabase);
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

async function openToday(page: Page) {
  await page.goto('/#/today');
  await expect(page.getByRole('heading', { name: '今天', exact: true })).toBeVisible();
  await expect(page.locator('.focus-on-trigger')).toBeVisible();
}

async function expandFocusOn(page: Page) {
  const disclosure = page.locator('.focus-on');
  if (await disclosure.getAttribute('open') === null) await page.locator('.focus-on-trigger').click();
  await expect(disclosure).toHaveAttribute('open', '');
}

async function readStoredState(page: Page) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), storageKey);
}

test('今天页新增、编辑、逐条字体、切换并在刷新后恢复，其他任务页不显示', async ({ page }) => {
  await openToday(page);
  await expect(page.locator('.focus-on-active')).toHaveText('完美基于存在。');
  await expandFocusOn(page);

  await page.getByRole('button', { name: '新增', exact: true }).click();
  await page.getByRole('textbox', { name: '主句', exact: true }).fill('  今天只关注这一件事  ');
  await page.getByRole('textbox', { name: '完整表述', exact: true }).fill('  完成比开始更多事情更重要。  ');
  await page.getByRole('button', { name: '宋体', exact: true }).click();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('.focus-on-active')).toHaveText('今天只关注这一件事');
  await expect(page.locator('.focus-on-active')).toHaveClass(/focus-on-font-serif/);
  await expect(page.locator('.focus-on-option-detail')).toHaveText('完成比开始更多事情更重要。');

  await page.getByRole('button', { name: '编辑当前', exact: true }).click();
  await page.getByRole('textbox', { name: '主句', exact: true }).fill('先完成，再完善');
  await page.getByRole('button', { name: '无衬线', exact: true }).click();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('.focus-on-active')).toHaveText('先完成，再完善');
  await expect(page.locator('.focus-on-active')).not.toHaveClass(/focus-on-font-serif/);
  const original = page.locator('.focus-on-option-row').filter({ hasText: '完美基于存在。' });
  await expect(original.locator('.focus-on-option-text')).toHaveClass(/focus-on-font-serif/);
  await original.locator('.focus-on-option').click();
  await expect(page.locator('.focus-on-active')).toHaveText('完美基于存在。');

  await page.reload();
  await expect(page.locator('.focus-on-active')).toHaveText('完美基于存在。');
  await expandFocusOn(page);
  const saved = page.locator('.focus-on-option-row').filter({ hasText: '先完成，再完善' });
  await expect(saved.locator('.focus-on-option-text')).not.toHaveClass(/focus-on-font-serif/);
  const stored = await readStoredState(page);
  expect(stored).toMatchObject({ version: 1, activeId: 'perfect' });
  expect(stored.items).toHaveLength(4);
  expect(stored.items[0]).toMatchObject({ text: '先完成，再完善', detail: '完成比开始更多事情更重要。', font: 'sans' });

  await page.goto('/#/inbox');
  await expect(page.getByRole('heading', { name: '收集箱', exact: true })).toBeVisible();
  await expect(page.locator('.focus-on')).toHaveCount(0);
});

test('真实存储的长列表每批加载二十条，删除必须明确确认', async ({ page }) => {
  await page.addInitScript(key => {
    if (localStorage.getItem(key) !== null) return;
    const items = Array.from({ length: 45 }, (_, index) => ({
      id: `reminder-${index + 1}`,
      text: `提醒 ${String(index + 1).padStart(2, '0')}`,
      font: index % 2 === 0 ? 'sans' : 'serif',
    }));
    localStorage.setItem(key, JSON.stringify({ version: 1, items, activeId: 'reminder-1' }));
  }, storageKey);
  await openToday(page);
  await expandFocusOn(page);
  const rows = page.locator('.focus-on-option-row');
  await expect(rows).toHaveCount(20);
  const options = page.locator('.focus-on-options');
  await options.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(rows).toHaveCount(40);
  await options.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(rows).toHaveCount(45);
  await expect(page.locator('.focus-on-load-more')).toHaveCount(0);
  await expect(page.locator('.focus-on-active')).toHaveText('提醒 01');

  const remove = page.getByRole('button', { name: '删除 提醒 01', exact: true });
  const dialog = page.getByRole('dialog', { name: '删除这条提醒？', exact: true });
  await remove.click();
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await expect(dialog.locator('[data-slot="dialog-close"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(rows).toHaveCount(45);

  await remove.click();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(rows).toHaveCount(45);
  await remove.click();
  await page.locator('[data-slot="dialog-overlay"]').click({ position: { x: 8, y: 8 } });
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(45);
  expect((await readStoredState(page)).items).toHaveLength(45);

  await remove.click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(rows).toHaveCount(44);
  await expect(page.locator('.focus-on-active')).toHaveText('提醒 02');
  expect((await readStoredState(page)).items).toHaveLength(44);
  await page.reload();
  await expect(page.locator('.focus-on-active')).toHaveText('提醒 02');
});

test('深色主题与 390px 窄屏无横向溢出', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(key => {
    localStorage.setItem('dovun.theme', 'dark');
    localStorage.setItem(key, JSON.stringify({
      version: 1,
      activeId: 'narrow',
      items: [{ id: 'narrow', text: '在窄屏里也要完整阅读和操作这条提醒', detail: '删除前仍然会保留清晰的二次确认。', font: 'serif' }],
    }));
  }, storageKey);
  await openToday(page);
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expandFocusOn(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByRole('button', { name: '删除 在窄屏里也要完整阅读和操作这条提醒', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除这条提醒？', exact: true });
  await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('focus-on-today-390-dark.png'), fullPage: true, animations: 'disabled' });
});
