import { expect, test, type Page } from '@playwright/test';

async function expandFocusOn(page: Page) {
  await page.goto('/focus-on-demo.html');
  const trigger = page.locator('.focus-on-trigger');
  if (await page.locator('.focus-on').getAttribute('open') === null) await trigger.click();
  await expect(page.locator('.focus-on-option-row').first()).toBeVisible();
}

async function confirmDelete(page: Page, text: string) {
  await page.getByRole('button', { name: `删除 ${text}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除这条提醒？' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

test('新增、编辑、取消和逐条字体互不影响', async ({ page }) => {
  await expandFocusOn(page);
  await page.getByRole('button', { name: '新增', exact: true }).click();
  await page.getByRole('textbox', { name: '主句', exact: true }).fill('  新提醒  ');
  await page.getByRole('textbox', { name: '完整表述', exact: true }).fill('  完整内容  ');
  await page.getByRole('button', { name: '宋体', exact: true }).click();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('.focus-on-active')).toHaveText('新提醒');
  await expect(page.locator('.focus-on-active')).toHaveClass(/focus-on-font-serif/);
  await expect(page.locator('.focus-on-option-row')).toHaveCount(4);
  await expect(page.locator('.focus-on-option-detail')).toHaveText('完整内容');

  await page.getByRole('button', { name: '编辑当前', exact: true }).click();
  await page.getByRole('textbox', { name: '主句', exact: true }).fill('不应保存');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.locator('.focus-on-active')).toHaveText('新提醒');

  await page.getByRole('button', { name: '编辑当前', exact: true }).click();
  await page.getByRole('textbox', { name: '主句', exact: true }).fill('Esc 不保存');
  await page.getByRole('textbox', { name: '主句', exact: true }).press('Escape');
  await expect(page.locator('.focus-on-active')).toHaveText('新提醒');

  await page.getByRole('button', { name: '编辑当前', exact: true }).click();
  await page.getByRole('button', { name: '无衬线', exact: true }).click();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('.focus-on-active')).not.toHaveClass(/focus-on-font-serif/);
  const perfect = page.locator('.focus-on-option-row').filter({ hasText: '完美基于存在。' });
  await expect(perfect.locator('.focus-on-option-text')).toHaveClass(/focus-on-font-serif/);
});

test('超过二十条时每批追加二十条并保持当前选择', async ({ page }) => {
  await expandFocusOn(page);
  await page.getByRole('button', { name: '生成长列表', exact: true }).click();
  await expect(page.locator('.focus-on-option-row')).toHaveCount(20);
  await expect(page.locator('.focus-on-active')).toHaveText('完美基于存在。');
  const options = page.locator('.focus-on-options');
  await options.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(page.locator('.focus-on-option-row')).toHaveCount(40);
  await options.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(page.locator('.focus-on-option-row')).toHaveCount(50);
  await expect(page.locator('.focus-on-active')).toHaveText('完美基于存在。');
  await expect(page.locator('.focus-on-load-more')).toHaveCount(0);
});

test('Esc、取消和遮罩不删除，确认才删除并支持删空后新增', async ({ page }) => {
  await expandFocusOn(page);
  const rows = page.locator('.focus-on-option-row');
  const removePerfect = page.getByRole('button', { name: '删除 完美基于存在。', exact: true });
  const dialog = page.getByRole('dialog', { name: '删除这条提醒？' });

  await removePerfect.click();
  await expect(dialog).toBeVisible();
  await expect(rows).toHaveCount(3);
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await expect(dialog.locator('[data-slot="dialog-close"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(3);

  await removePerfect.click();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(rows).toHaveCount(3);
  await removePerfect.click();
  await page.locator('[data-slot="dialog-overlay"]').click({ position: { x: 8, y: 8 } });
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(3);

  await confirmDelete(page, '完美基于存在。');
  await expect(rows).toHaveCount(2);
  await expect(page.locator('.focus-on-active')).toHaveText('切换视角，使用者优先。');
  await confirmDelete(page, '切换视角，使用者优先。');
  await expect(page.locator('.focus-on-active')).toHaveText('面向结果编程');
  await confirmDelete(page, '面向结果编程');
  await expect(rows).toHaveCount(0);
  await expect(page.locator('.focus-on-empty')).toBeVisible();

  await page.getByRole('button', { name: '新增', exact: true }).click();
  await page.getByRole('textbox', { name: '主句', exact: true }).fill('删空后的新提醒');
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.locator('.focus-on-active')).toHaveText('删空后的新提醒');
});
