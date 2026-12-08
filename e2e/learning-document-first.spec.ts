import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// Document-first reading against the local API and loopback mock model.
// Figure bindings are stored by the owner command learning.figure.save into learning_figures.svg.
// The SVG already uses the created node ids, so data-source-* is not rewritten. No direct table seed.
const api = process.env.E2E_API_URL ?? 'http://127.0.0.1:3015';
const quote = '读者先看确认边界，再决定是否继续。';
const otherQuote = '围栏落地之后才恢复读。';

let mapId = '';
let ledgerId = '';
let recoveryId = '';
let quorumId = '';
let staleId = '';
let ensembleId = '';
let articleAId = '';

async function command(request: APIRequestContext, commands: unknown[]) {
  const response = await request.post(`${api}/api/v1/commands`, { data: { requestId: randomUUID(), commands } });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data.results as Array<{ id: string }>;
}

async function createRich(request: APIRequestContext, title: string, blocks: Array<Record<string, unknown>>) {
  const response = await request.post(`${api}/api/v1/library/resources`, {
    data: { requestId: randomUUID(), title, format: 'richdoc-v1', schemaVersion: 1, content: { schemaVersion: 1, blocks } },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data as { id: string; revision: number };
}

function circle(id: string, cx: number, cy: number, extra = '') {
  return `<circle data-node-id="${id}" ${extra} cx="${cx}" cy="${cy}" r="18"/>`;
}

test.beforeEach(async ({ page, request, isMobile }) => {
  await resetE2eDatabase();
  await request.patch(`${api}/api/settings`, { data: { baseUrl: 'http://127.0.0.1:4010/v1', model: 'mock-model', apiKey: 'e2e-key' } });
  const articleA = await createRich(request, '确认边界正文', [
    { id: 'h-bound', kind: 'heading', level: 2, text: [{ text: '确认边界' }] },
    { id: 'p-ack', kind: 'paragraph', text: [{ text: quote }] },
    { id: 'p-similar', kind: 'paragraph', text: [{ text: '后文也写了确认边界，但不是锚点。' }] },
    { id: 'fence', kind: 'codeBlock', language: 'markdown', text: [{ text: '## 伪标题\n![## 图片里的标题](cover.png)' }] },
    { id: 'h-scope', kind: 'heading', level: 2, text: [{ text: '账本范围' }] },
  ]);
  const articleB = await createRich(request, '隔离恢复正文', [
    { id: 'h-recover', kind: 'heading', level: 2, text: [{ text: '隔离恢复' }] },
    { id: 'p-land', kind: 'paragraph', text: [{ text: otherQuote }] },
  ]);
  articleAId = articleA.id;
  const rows = await command(request, [
    { kind: 'learning.map.create', clientRef: 'map', input: { title: '原文阅读验收主题', goal: '只打开图上写明的原文。' } },
    { kind: 'learning.node.create', clientRef: 'group', input: { mapId: { $ref: 'map' }, parentId: null, kind: 'topic', title: '阅读材料', detail: '', sortOrder: 0 } },
    { kind: 'learning.node.create', clientRef: 'ledger', input: { mapId: { $ref: 'map' }, parentId: { $ref: 'group' }, kind: 'item', title: '账本', detail: '', status: 'todo', sortOrder: 0 } },
    { kind: 'learning.node.create', clientRef: 'ensemble', input: { mapId: { $ref: 'map' }, parentId: { $ref: 'group' }, kind: 'item', title: '集合', detail: '', status: 'todo', sortOrder: 1 } },
    { kind: 'learning.node.create', clientRef: 'quorum', input: { mapId: { $ref: 'map' }, parentId: { $ref: 'group' }, kind: 'item', title: '确认', detail: '', status: 'todo', sortOrder: 2 } },
    { kind: 'learning.node.create', clientRef: 'recovery', input: { mapId: { $ref: 'map' }, parentId: { $ref: 'group' }, kind: 'item', title: '恢复', detail: '', status: 'todo', sortOrder: 3 } },
    { kind: 'learning.node.create', clientRef: 'stale', input: { mapId: { $ref: 'map' }, parentId: { $ref: 'group' }, kind: 'item', title: '过期锚点', detail: '', status: 'todo', sortOrder: 4 } },
  ]);
  mapId = rows[0].id;
  ledgerId = rows[2].id;
  ensembleId = rows[3].id;
  quorumId = rows[4].id;
  recoveryId = rows[5].id;
  staleId = rows[6].id;
  // Real ids go in the saved SVG. A later command cannot see the previous batch's $ref.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 298">${[
    circle(ledgerId, 48, 40, `data-source-resource="${articleA.id}"`),
    circle(ensembleId, 130, 40),
    circle(quorumId, 220, 40, `data-source-resource="${articleA.id}" data-source-block="p-ack"`),
    circle(staleId, 80, 150, `data-source-resource="${articleA.id}" data-source-block="p-missing"`),
    circle(recoveryId, 290, 270, `data-source-resource="${articleB.id}" data-source-revision="${articleB.revision}" data-source-block="p-land"`),
  ].join('')}</svg>`;
  await command(request, [{ kind: 'learning.figure.save', input: { mapId, svg } }]);
  const figure = await e2eDatabase.learningFigure.findFirstOrThrow({ where: { mapId } });
  expect(figure.svg).toContain(`data-source-resource="${articleA.id}"`);
  expect(figure.svg).toContain(`data-source-block="p-land"`);
  expect(figure.svg).toContain(`data-node-id="${recoveryId}"`);
  await page.addInitScript(() => { localStorage.setItem('dovun.theme', 'light'); (window as unknown as { __REACT_GRAB_DISABLED__: boolean }).__REACT_GRAB_DISABLED__ = true; });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize(isMobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  await page.goto(`/#/learning?map=${mapId}`);
});

test.afterAll(() => e2eDatabase.$disconnect());

async function openReading(page: Page, isMobile: boolean) {
  if (isMobile) await page.getByRole('button', { name: '主导航', exact: true }).click();
  await page.getByRole('button', { name: '原文阅读', exact: true }).click();
  await expect(page.getByTestId('reading-page')).toBeVisible();
  await expect(page.getByTestId('reading-article')).toContainText(quote);
}

async function openMapPage(page: Page) {
  await page.getByRole('button', { name: '学习主图', exact: true }).click();
  await expect(page.getByTestId('reading-map-page')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '打开主图页', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '打开主图页', exact: true }).click();
  const viewport = page.getByTestId('reading-map-page').getByTestId('learning-figure-viewport');
  await expect(viewport).toBeVisible();
  await expect(viewport).toHaveAttribute('data-fitted', '');
}

async function activateNode(page: Page, nodeId: string, isMobile: boolean) {
  const point = await page.evaluate(async (id) => {
    const read = () => {
      const node = document.querySelector(`[data-testid="reading-map-page"] [data-node-id="${CSS.escape(id)}"]`);
      if (!(node instanceof Element)) return null;
      const box = node.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) return null;
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      const target = document.elementFromPoint(x, y);
      if (!target || target.closest('.figure-controls')) return null;
      if (target.closest('[data-node-id]')?.getAttribute('data-node-id') !== id) return null;
      return { x, y };
    };
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const deadline = performance.now() + 5000;
    let previous: { x: number; y: number } | null = null;
    let steady = 0;
    while (performance.now() < deadline) {
      await frame();
      const current = read();
      if (current && previous && Math.abs(current.x - previous.x) <= 0.5 && Math.abs(current.y - previous.y) <= 0.5) steady += 1;
      else steady = current ? 1 : 0;
      previous = current;
      if (steady >= 5) return previous;
    }
    return null;
  }, nodeId);
  expect(point, `node ${nodeId} center did not stay under the pointer`).toBeTruthy();
  if (isMobile) await page.touchscreen.tap(point!.x, point!.y);
  else await page.mouse.click(point!.x, point!.y);
}

async function openBoundSource(page: Page, title: string) {
  const detail = page.getByTestId('reading-map-page').getByTestId('reading-source-detail');
  await expect(detail.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '打开原文', exact: true }).click();
}

async function expectOldMap(page: Page) {
  await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#/learning?map=${mapId}`);
  await expect(page.getByRole('heading', { name: '学习地图', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: '学习主题', exact: true })).toContainText('原文阅读验收主题');
  await expect(page.getByRole('region', { name: '原文阅读验收主题 · 学习主图' })).toBeVisible();
}

async function expectParagraphInView(page: Page, blockId: string, text: string) {
  const paragraph = page.locator(`[data-paragraph-id="${blockId}"]`);
  await expect(paragraph).toBeVisible();
  await expect(paragraph).toContainText(text);
  await expect.poll(async () => paragraph.evaluate((element) => {
    const scroller = element.closest('[data-reading-scroll]');
    if (!(scroller instanceof HTMLElement) || scroller.hidden) return false;
    const node = element.getBoundingClientRect();
    const host = scroller.getBoundingClientRect();
    return node.height > 0 && node.top >= host.top - 1 && node.bottom <= host.bottom + 1;
  })).toBe(true);
  return paragraph;
}

test('global nav opens source reading and the old map link stays the same map', async ({ page, isMobile }) => {
  const writes: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'GET' || req.method() === 'HEAD' || req.method() === 'OPTIONS') return;
    if (/practice|attempt|answers/i.test(req.url())) writes.push(`${req.method()} ${req.url()}`);
  });
  await expectOldMap(page);
  await openReading(page, isMobile);
  await expect(page.getByRole('button', { name: '提交答案' })).toHaveCount(0);
  await expect(page.getByTestId('reading-toc')).toContainText('确认边界');
  await expect(page.getByTestId('reading-toc')).toContainText('账本范围');
  await expect(page.getByTestId('reading-toc')).not.toContainText('伪标题');
  await page.getByRole('button', { name: '在学习地图中打开', exact: true }).click();
  await expectOldMap(page);
  expect(writes).toEqual([]);
});

test('peek is separate from the map page, and real paragraphs land then clear', async ({ page, isMobile }) => {
  await openReading(page, isMobile);
  await openMapPage(page);
  await activateNode(page, quorumId, isMobile);
  await openBoundSource(page, '确认');
  const same = await expectParagraphInView(page, 'p-ack', quote);
  await expect(same).toHaveAttribute('data-landing', '');
  await expect(same).toHaveAttribute('data-hint', '已定位到这一段');
  await expect(same).not.toHaveAttribute('data-landing', { timeout: 4000 });
  await expect(page.getByTestId('reading-toc')).toContainText('确认边界');
  await expect(page.getByTestId('reading-toc')).toContainText('账本范围');
  await expect(page.getByTestId('reading-toc')).not.toContainText('伪标题');
  await expect(page.getByTestId('reading-toc')).not.toContainText('图片里的标题');
  await expect(page.getByTestId('reading-article')).toContainText('伪标题');

  await openMapPage(page);
  await activateNode(page, recoveryId, isMobile);
  await openBoundSource(page, '恢复');
  const landed = await expectParagraphInView(page, 'p-land', otherQuote);
  await expect(landed).toHaveAttribute('data-landing', '');
  await expect(landed).toHaveAttribute('data-hint', '已定位到这一段');
  await expect(landed).not.toHaveAttribute('data-landing', { timeout: 4000 });
  await expect(page.getByTestId('reading-toc')).toContainText('隔离恢复');
  await expect(page.getByTestId('reading-toc')).not.toContainText('确认边界');

  await openMapPage(page);
  await activateNode(page, ledgerId, isMobile);
  await openBoundSource(page, '账本');
  await expect(page.getByTestId('reading-article')).toContainText(quote);
  await expect(page.locator('[data-current-article] [data-landing]')).toHaveCount(0);
  await expect(page.locator('[data-paragraph-id="p-ack"]')).not.toHaveAttribute('data-landing');

  await openMapPage(page);
  await activateNode(page, staleId, isMobile);
  await openBoundSource(page, '过期锚点');
  await expect(page.getByTestId('reading-status')).toContainText('锚点已不在这一版正文里');
  await expect(page.locator('[data-current-article] [data-landing]')).toHaveCount(0);
  await expect(page.locator('[data-paragraph-id="p-similar"]')).not.toHaveAttribute('data-landing');
  await expect(page.locator('[data-paragraph-id="p-ack"]')).not.toHaveAttribute('data-landing');
  await expect(page.locator('[data-article-heading][data-landing]')).toHaveCount(0);

  await openMapPage(page);
  await activateNode(page, ensembleId, isMobile);
  await expect(page.getByTestId('reading-map-page').getByTestId('reading-source-detail').getByRole('heading', { name: '集合', exact: true })).toBeVisible();
  await expect(page.getByTestId('reading-map-page').getByRole('button', { name: '打开原文' })).toHaveCount(0);
  await expect(page.getByTestId('reading-map-page').getByTestId('reading-source-detail')).toContainText('这个知识点没有声明原文');
});

test('a highlight stays in the article until discussion marks, then the real assistant sends it', async ({ page, isMobile }) => {
  const chatPosts: Array<Record<string, unknown>> = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/chat')) chatPosts.push(req.postDataJSON() as Record<string, unknown>);
  });
  await openReading(page, isMobile);
  await page.locator('[data-paragraph-id="p-ack"]').evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await page.getByRole('button', { name: '荧光笔标记', exact: true }).click();
  await expect(page.getByTestId('reading-marks')).toHaveCount(0);
  await expect(page.getByTestId('reading-article')).toContainText(quote);
  expect(chatPosts).toEqual([]);
  await page.getByRole('button', { name: '讨论标记', exact: true }).click();
  const marks = page.getByTestId('reading-marks');
  await expect(marks).toContainText('选择一条标记后才会进入学习助手，不会自动发送。');
  await marks.getByRole('button', { name: quote, exact: true }).click();
  const panel = page.getByTestId('ai-assistant');
  await expect(panel.getByRole('heading', { name: '学习助手', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '继续阅读', exact: true })).toBeVisible();
  expect(chatPosts).toEqual([]);
  await panel.getByRole('textbox', { name: '向 AI 提问' }).fill('请只讨论这段已标出的原文');
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(() => chatPosts.length).toBe(1);
  const body = chatPosts[0];
  const attachment = (body.context as { attachments: Array<Record<string, unknown>> }).attachments[0];
  const map = await e2eDatabase.learningMap.findUniqueOrThrow({ where: { id: mapId } });
  expect(attachment).toMatchObject({ kind: 'selection', unsaved: false, materialId: articleAId, learningMapId: mapId, learningRevision: map.revision });
  expect(attachment.text).toContain(quote);
  expect(attachment.text).toContain('所在标题');
  expect(JSON.stringify(body)).toContain('请只讨论这段已标出的原文');
  expect(JSON.stringify(body)).not.toContain('sk-');
});
