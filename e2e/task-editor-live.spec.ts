import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';

test.beforeEach(async ({ page }) => {
  await resetE2eDatabase();
  await page.addInitScript(() => {
    (window as any).__REACT_GRAB_DISABLED__ = true;
  });
});

test.afterAll(async () => {
  await e2eDatabase.$disconnect();
});

async function openTask(page: Page, request: APIRequestContext, title: string, description: string) {
  const created = await request.post(`${api}/api/tasks`, { data: { title, description } });
  const body = await created.text();
  expect(created.ok(), `${created.status()} ${api} ${body.slice(0, 400)}`).toBe(true);
  const task = JSON.parse(body).data as { id: string };
  await page.goto('/#/inbox');
  await page.getByTestId(`task-row-${task.id}`).click();
  const detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('group', { name: '正文显示' })).toBeVisible();
  await expect(detail.locator('.document-live-editor .cm-content')).toBeVisible();
  return { detail, id: task.id };
}

test('新任务的空白正文可直接点入并保存第一条备注', async ({ page, request }) => {
  const { detail, id } = await openTask(page, request, '整理读书笔记', '');
  const editor = detail.getByRole('textbox', { name: '详情', exact: true });
  const hint = detail.getByText('添加详情', { exact: true });
  await expect(hint).toBeVisible();
  const saved = detail.getByRole('status').filter({ hasText: /^已保存$/ });
  await expect(saved).toHaveCount(0);
  const scroller = detail.locator('.document-live-editor .cm-scroller');
  const available = await scroller.evaluate(node => node.clientWidth);
  expect(available).toBeGreaterThan(0);
  await expect.poll(() => editor.evaluate(node => node.clientWidth)).toBeGreaterThanOrEqual(available - 1);
  await editor.click();
  await expect(editor).toBeFocused();
  const note = '摘录第三章的两个例子';
  await page.keyboard.insertText(note);
  await expect(hint).toHaveCount(0);
  await expect(saved).toBeVisible();
  await expect.poll(async () => {
    const response = await request.get(`${api}/api/tasks/${id}`);
    return (await response.json()).data.description;
  }).toBe(note);
  await expect(saved).toHaveCount(0);
});

test('生产同面预览用同一组模式，短正文跟资料，深色光标可见', async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const { detail } = await openTask(page, request, '同面短正文', '测\n\n`kept`');
  const modes = detail.getByRole('group', { name: '正文显示' });
  await expect(modes.getByRole('button', { name: '同面预览', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(modes.getByRole('button', { name: '源码', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(modes.getByRole('button', { name: '阅读', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(detail.locator('.document-text-actions button')).toHaveCount(0);

  const editor = detail.locator('.document-live-editor .cm-content');
  await editor.click({ position: { x: 8, y: 8 } });
  const drawnCaret = detail.locator('.document-live-editor .cm-cursor');
  await expect(drawnCaret).toBeVisible();
  const light = await detail.evaluate((node) => {
    const content = node.querySelector<HTMLElement>('.document-live-editor .cm-content');
    const scroller = node.querySelector<HTMLElement>('.document-live-editor .cm-scroller');
    const button = node.querySelector<HTMLElement>('[aria-label="正文显示"] button');
    const code = node.querySelector<HTMLElement>('.lp-inline-code');
    const materials = node.querySelector<HTMLElement>('[data-testid="task-materials"]');
    if (!content || !scroller || !button || !materials) return null;
    const contentBox = content.getBoundingClientRect();
    const focused = node.querySelector<HTMLElement>('.cm-editor.cm-focused');
    return {
      fontSize: getComputedStyle(content).fontSize,
      lineHeight: getComputedStyle(content).lineHeight,
      scrollerFont: getComputedStyle(scroller).fontFamily,
      buttonFont: getComputedStyle(button).fontFamily,
      codeFont: code ? getComputedStyle(code).fontFamily : '',
      caret: getComputedStyle(content).caretColor,
      text: getComputedStyle(content).color,
      outline: focused ? getComputedStyle(focused).outlineStyle : '',
      height: contentBox.height,
      gap: materials.getBoundingClientRect().top - contentBox.bottom,
      scrollerOverflow: scroller.scrollWidth - scroller.clientWidth,
    };
  });
  expect(light).not.toBeNull();
  expect(light!.fontSize).toBe('14px');
  expect(light!.lineHeight).toBe('24px');
  expect(light!.scrollerFont).toBe(light!.buttonFont);
  expect(light!.codeFont.toLowerCase()).toContain('monospace');
  expect(light!.caret).toBe('rgba(0, 0, 0, 0)');
  await expect(drawnCaret).toHaveCSS('border-left-color', light!.text);
  expect(light!.outline).toBe('none');
  expect(light!.height).toBeGreaterThanOrEqual(128);
  expect(light!.height).toBeLessThan(180);
  expect(light!.gap).toBeGreaterThanOrEqual(0);
  expect(light!.gap).toBeLessThan(160);
  expect(light!.scrollerOverflow).toBeLessThanOrEqual(1);

  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await editor.click({ position: { x: 8, y: 8 } });
  await expect(drawnCaret).toHaveCSS('border-left-color', 'rgb(244, 241, 234)');
  const dark = await detail.evaluate((node) => {
    const content = node.querySelector<HTMLElement>('.document-live-editor .cm-content');
    const focused = node.querySelector<HTMLElement>('.cm-editor.cm-focused');
    if (!content || !focused) return null;
    return {
      caret: getComputedStyle(content).caretColor,
      text: getComputedStyle(content).color,
      outline: getComputedStyle(focused).outlineStyle,
    };
  });
  expect(dark).not.toBeNull();
  expect(dark!.caret).toBe('rgba(0, 0, 0, 0)');
  expect(dark!.text).toBe('rgb(244, 241, 234)');
  expect(dark!.outline).toBe('none');

  await modes.getByRole('button', { name: '源码', exact: true }).click();
  await expect(modes.getByRole('button', { name: '源码', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(editor).toContainText('`kept`');
  await modes.getByRole('button', { name: '阅读', exact: true }).click();
  await expect(modes.getByRole('button', { name: '阅读', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(detail.locator('code')).toHaveText('kept');
  await expect(detail.locator('.document-live-editor')).toBeHidden();
  await modes.getByRole('button', { name: '同面预览', exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(modes.getByRole('button', { name: '同面预览', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('长正文在详情里滚动，窄栏不另出编辑器横条', async ({ page, request }) => {
  const description = Array.from({ length: 24 }, (_, index) => `第 ${index + 1} 行仍然可以编辑。`).join('\n\n');
  await page.setViewportSize({ width: 1400, height: 900 });
  const opened = await openTask(page, request, '同面长正文', description);
  let detail = opened.detail;
  const tall = await detail.evaluate((node) => {
    const content = node.querySelector<HTMLElement>('.document-live-editor .cm-content');
    const scroller = node.querySelector<HTMLElement>('.document-live-editor .cm-scroller');
    const panel = node.querySelector<HTMLElement>('.overflow-y-auto');
    const materials = node.querySelector<HTMLElement>('[data-testid="task-materials"]');
    if (!content || !scroller || !panel || !materials) return null;
    return {
      contentOverflow: content.scrollHeight - content.clientHeight,
      scrollerOverflow: scroller.scrollWidth - scroller.clientWidth,
      panelOverflow: panel.scrollHeight - panel.clientHeight,
      materialsBelow: materials.getBoundingClientRect().top >= content.getBoundingClientRect().bottom - 1,
    };
  });
  expect(tall).not.toBeNull();
  expect(tall!.contentOverflow).toBeLessThanOrEqual(2);
  expect(tall!.scrollerOverflow).toBeLessThanOrEqual(1);
  expect(tall!.panelOverflow).toBeGreaterThan(40);
  expect(tall!.materialsBelow).toBe(true);
  const content = detail.locator('.document-live-editor .cm-content');
  await content.click({ position: { x: 12, y: 12 } });
  await page.keyboard.type('补');
  await expect.poll(async () => {
    const response = await request.get(`${api}/api/tasks/${opened.id}`);
    return (await response.json()).data.description as string;
  }).toContain('补');

  await page.setViewportSize({ width: 390, height: 800 });
  detail = page.getByRole('dialog', { name: '任务详情', exact: true });
  await expect(detail.getByRole('group', { name: '正文显示' })).toBeVisible();
  const narrow = await detail.evaluate((node) => {
    const scroller = node.querySelector<HTMLElement>('.document-live-editor .cm-scroller');
    if (!scroller) return null;
    return {
      editorOverflow: scroller.scrollWidth - scroller.clientWidth,
      dialogOverflow: node.scrollWidth - node.clientWidth,
    };
  });
  expect(narrow).not.toBeNull();
  expect(narrow!.editorOverflow).toBeLessThanOrEqual(1);
  expect(narrow!.dialogOverflow).toBeLessThanOrEqual(1);
});

test('阅读后再进入源码保持源码和焦点，且不写正文', async ({ page, request }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const description = '测\n\n`kept`';
  const opened = await openTask(page, request, '阅读回源码', description);
  const before = (await (await request.get(`${api}/api/tasks/${opened.id}`)).json()).data as { description: string; revision: number };
  const writes: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && new URL(req.url()).pathname === `/api/tasks/${opened.id}`) writes.push(req.postData() ?? '');
  });
  await page.clock.install();
  const modes = opened.detail.getByRole('group', { name: '正文显示' });
  await modes.getByRole('button', { name: '阅读', exact: true }).click();
  await expect(modes.getByRole('button', { name: '阅读', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await modes.getByRole('button', { name: '源码', exact: true }).click();
  const editor = opened.detail.locator('.document-live-editor .cm-content');
  await expect(modes.getByRole('button', { name: '源码', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(modes.getByRole('button', { name: '同面预览', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(editor).toBeVisible();
  await expect(editor).toContainText('`kept`');
  await expect(editor).toBeFocused();
  await page.clock.fastForward(2500);
  expect(writes).toEqual([]);
  const after = (await (await request.get(`${api}/api/tasks/${opened.id}`)).json()).data as { description: string; revision: number };
  expect(after.description).toBe(before.description);
  expect(after.revision).toBe(before.revision);
});
