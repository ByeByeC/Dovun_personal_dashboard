import { expect, type Page } from '@playwright/test';

/**
 * Library entry buttons follow the layout: a wide list keeps "新建文档" and "添加" as
 * their own buttons, while a narrow list folds them into the "新建或导入" menu.
 * The product decides by the measured list width (< 760px), so read the same flag.
 */
async function narrowLibrary(page: Page) {
  const surface = page.getByTestId('library-surface');
  await expect(surface).toBeVisible();
  // The flag is measured after mount; wait until it agrees with the rendered list width.
  const width = (await surface.boundingBox())?.width ?? 0;
  const narrow = width < 760;
  await expect(surface).toHaveAttribute('data-narrow', String(narrow));
  return narrow;
}

export async function openNewDocument(page: Page) {
  if (await narrowLibrary(page)) {
    await page.getByRole('button', { name: '新建或导入', exact: true }).click();
    await page.getByRole('menuitem', { name: '新建文档', exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: '新建文档', exact: true }).click();
}

export async function openLinkComposer(page: Page) {
  if (await narrowLibrary(page)) {
    await page.getByRole('button', { name: '新建或导入', exact: true }).click();
  } else {
    await page.getByRole('button', { name: '添加', exact: true }).click();
  }
  await page.getByRole('menuitem', { name: '链接', exact: true }).click();
  return page.getByRole('dialog', { name: '添加链接', exact: true });
}
