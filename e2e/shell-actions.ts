import type { Page } from './fixtures.js';

/** Open the AI assistant through the single global navigation: sidebar on desktop, main drawer on phones. */
export async function openAssistantFromNavigation(page: Page) {
  const narrow = await page.evaluate(() => window.matchMedia('(max-width: 1023px)').matches);
  if (narrow) {
    const mainNav = page.getByRole('button', { name: '主导航', exact: true }).first();
    await mainNav.waitFor({ state: 'visible', timeout: 10_000 });
    await mainNav.click();
    await page.getByRole('dialog', { name: '主导航', exact: true }).getByRole('button', { name: '打开 AI 助手', exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
}
