import type { Page } from './fixtures.js';

/** Open the AI assistant through the single global navigation: sidebar on desktop, main drawer on phones. */
export async function openAssistantFromNavigation(page: Page) {
  const narrow = await page.evaluate(() => window.matchMedia('(max-width: 1023px)').matches);
  if (narrow) {
    const mainNav = page.getByRole('button', { name: '主导航', exact: true }).first();
    await mainNav.waitFor({ state: 'visible', timeout: 10_000 });
    await mainNav.click();
    await page.getByRole('dialog', { name: '主导航', exact: true }).getByRole('button', { name: '打开 AI 助手', exact: true }).click();
    // 抽屉关闭动画期间仍保留模态焦点陷阱，等它退出后再让调用方输入或断言。
    await page.getByRole('dialog', { name: '主导航', exact: true }).waitFor({ state: 'hidden', timeout: 10_000 });
    await page.getByRole('textbox', { name: '向 AI 提问' }).waitFor({ state: 'visible', timeout: 10_000 });
    return;
  }
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
}
