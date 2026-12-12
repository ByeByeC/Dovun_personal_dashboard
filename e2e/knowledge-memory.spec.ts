import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { resetE2eDatabase } from './database.js';

test.beforeEach(resetE2eDatabase);

async function project(request: APIRequestContext, name: string) {
  const response = await request.post('http://127.0.0.1:3015/api/topics', { data: { name } });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data.id as string;
}

async function selectList(page: Page, name: string) {
  await page.getByRole('button', { name: /^所属清单：/ }).click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
}

async function openKnowledge(page: Page, name: string) {
  await page.goto('/#/knowledge/materials');
  await page.getByRole('button', { name: /^所属清单：/ }).click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
}

test('记忆草稿分别留在各清单，切页签能找回，取消只丢弃当前草稿', async ({ page, request }) => {
  const first = await project(request, '记忆草稿清单甲');
  const second = await project(request, '记忆草稿清单乙');
  await page.goto(`/#/knowledge/memories?topicId=${first}`);
  const add = page.getByRole('button', { name: '手动记录', exact: true });
  const title = page.getByLabel('记忆标题', { exact: true });
  const body = page.getByLabel('记忆正文', { exact: true });
  await expect(page.getByRole('button', { name: '所属清单：记忆草稿清单甲，切换清单' })).toBeVisible();
  await add.click();
  await title.fill('甲的记忆');
  await body.fill('甲的未保存正文');
  await page.getByRole('tab', { name: '参考资料', exact: true }).click();
  await expect(body).toHaveCount(0);
  await page.getByRole('tab', { name: '长期记忆', exact: true }).click();
  await expect(body).toHaveValue('甲的未保存正文');

  await selectList(page, '记忆草稿清单乙');
  await expect(body).toHaveCount(0);
  await add.click();
  await title.fill('乙的记忆');
  await body.fill('乙的未保存正文');
  await selectList(page, '记忆草稿清单甲');
  await expect(title).toHaveValue('甲的记忆');
  await expect(body).toHaveValue('甲的未保存正文');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(body).toHaveCount(0);
  await selectList(page, '记忆草稿清单乙');
  await expect(title).toHaveValue('乙的记忆');
  await expect(body).toHaveValue('乙的未保存正文');
});

test('记忆可以按重要度和标签浏览，并在知识树与关系图里出现', async ({ page, request, isMobile }) => {
  await project(request, '记忆清单');
  await openKnowledge(page, '记忆清单');
  await page.getByRole('tab', { name: '长期记忆', exact: true }).click();
  await page.getByRole('button', { name: '手动记录', exact: true }).click();
  await page.getByLabel('记忆标题', { exact: true }).fill('采用 SQLite');
  await page.getByLabel('记忆正文', { exact: true }).fill('本地清单继续使用 SQLite。');
  await page.getByLabel('记忆类型', { exact: true }).selectOption('decision');
  await page.getByRole('radio', { name: '5 星', exact: true }).click();
  await page.getByLabel('记忆标签', { exact: true }).fill('存储 本地');
  await page.getByRole('button', { name: '保存记忆', exact: true }).click();
  const card = page.getByRole('button', { name: /采用 SQLite/ });
  await expect(card).toBeVisible();
  await expect(card).toContainText('决策');
  await expect(card).toContainText('存储');
  await expect(card).toContainText('本地');
  await expect(card.getByLabel('重要度 5，满分 5')).toBeVisible();
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '知识树', exact: true }).click();
  await page.getByRole('button', { name: /决策/ }).click();
  await expect(page.getByRole('button', { name: /采用 SQLite/ })).toBeVisible();
  await page.getByRole('button', { name: /当前进展/ }).click();
  // v2 brief shows pinned notes as read-only text until the user edits them.
  await expect(page.getByText('固定说明', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '关系图', exact: true }).click();
  await expect(page.getByLabel('知识关系图')).toBeVisible();
  const clusters = page.getByRole('group', { name: '聚类' });
  await expect(clusters).toContainText(/存储|本地/);
  await expect(clusters.locator('span')).toHaveCount(1);
  await page.getByRole('button', { name: '采用 SQLite', exact: true }).click();
  await expect(page.getByRole('heading', { name: '采用 SQLite' })).toBeVisible();
  await page.getByRole('button', { name: '3D', exact: true }).click();
  await expect(page.getByRole('button', { name: '地形', exact: true })).toBeVisible();
  await expect(page.getByText('高处代表更重要、连接更强的知识。')).toBeVisible();
  await expect.poll(async () => page.getByLabel('知识关系图').evaluate((canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext('2d');
    if (!ctx || !canvas.width) return 0;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let lit = 0;
    for (let index = 0; index < data.length; index += 64) if (data[index] + data[index + 1] + data[index + 2] > 90) lit += 1;
    return lit;
  })).toBeGreaterThan(30);
  await page.getByRole('button', { name: '增长', exact: true }).click();
  await expect(page.getByText('高处代表最近更新的知识。')).toBeVisible();
  await page.getByRole('button', { name: '结构', exact: true }).click();
  await expect(page.getByText('孤立的点贴在地面。')).toBeVisible();
  await page.getByRole('button', { name: '形态', exact: true }).click();
  await expect(page.getByText('各占一条脊。')).toBeVisible();
  await page.getByRole('button', { name: '知识星图', exact: true }).click();
  await expect(page.getByText('铺在透视平面上。')).toBeVisible();
  await expect(page.getByRole('heading', { name: '采用 SQLite' })).toBeVisible();
  // Graph/tree are sub-views; leave through the header back control before the tabs return.
  // Narrow layouts show it icon-only (aria-label 返回工作上下文), wide layouts keep the label 工作上下文.
  await page.getByTestId('context-toolbar').getByRole('button', { name: /^(工作上下文|返回工作上下文)$/ }).click();
  await page.getByRole('tab', { name: '长期记忆', exact: true }).click();
  await page.getByRole('button', { name: /采用 SQLite/ }).click();
  await page.getByRole('button', { name: '设为历史', exact: true }).click();
  // Phones show one memory detail page at a time; the empty state lives back on the list.
  if (isMobile) await page.getByRole('button', { name: '长期记忆', exact: true }).click();
  await expect(page.getByText('当前没有活跃记忆。', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '查看历史', exact: true }).click();
  const memoryRow = page.getByRole('button', { name: /采用 SQLite/ });
  await expect(memoryRow).toBeVisible();
  await expect(memoryRow).toHaveAttribute('aria-pressed', String(!isMobile));
  await page.setViewportSize({ width: 390, height: 844 });
  // The desktop selection opens a detail page after the media query updates.
  // Phones already returned to the list above. Don't inspect the pre-resize DOM.
  if (!isMobile) {
    await expect(page.getByRole('heading', { name: '采用 SQLite', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '长期记忆', exact: true }).click();
  }
  await expect(memoryRow).toBeVisible();
  // The history filter is active, so the shared "更多" trigger adds the filtered summary to its name.
  await page.getByRole('button', { name: /^更多/ }).click();
  await page.getByRole('menuitemradio', { name: '关系图', exact: true }).click();
  await page.getByRole('button', { name: '3D', exact: true }).click();
  await expect(page.getByRole('button', { name: '地形', exact: true })).toBeVisible();
  await expect(page.getByText('高度代表什么？')).toBeVisible();
});
