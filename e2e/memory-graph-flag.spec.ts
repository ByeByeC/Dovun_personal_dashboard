import { randomUUID } from 'node:crypto';
import { resetE2eDatabase } from './database.js';
import { test, expect, type Page } from './fixtures.js';

/**
 * 发布阻断回归（#133）：隔离 Chromium + 合成资料，分别以 DOVUN_MEMORY_GRAPH=0/1 运行。
 * 关闭态：个人助手不显示图谱入口，直接请求个人视角明确拒绝，旧工作图可用且不混入个人记忆。
 * 开启态：个人图谱入口和中英文弹层标题可见，只返回个人记忆，不混入工作记忆。
 */

const enabled = process.env.DOVUN_MEMORY_GRAPH === '1';
const CAPABILITIES = '/api/v1/knowledge/graph/capabilities';
const GRAPH = '/api/v1/knowledge/graph';
const WORK_TITLE = '合成发布阻断工作标题';
const WORK_CONTENT = '合成发布阻断工作正文只属于工作收集箱';
const PERSONAL_CONTENT = '合成发布阻断个人事实只属于个人时间线';

async function openPersonalTools(page: Page, assistantLabel: string, toolsLabel: string) {
  await page.goto('/#/today');
  const capabilitiesPromise = page.waitForResponse((response) => new URL(response.url()).pathname === CAPABILITIES);
  await page.getByRole('button', { name: assistantLabel, exact: true }).click();
  await expect(page.getByTestId('personal-assistant')).toBeVisible();
  const capabilitiesResponse = await capabilitiesPromise;
  expect(capabilitiesResponse.status()).toBe(200);
  const perspectives = (await capabilitiesResponse.json()).data.perspectives as string[];
  await page.getByTestId('personal-tools').click();
  const tools = page.getByRole('dialog', { name: toolsLabel });
  await expect(tools).toBeVisible();
  return { perspectives, tools };
}

test('统一记忆图谱关闭/开启两态的个人入口、旧工作图与中英文翻译', async ({ page, request }) => {
  await resetE2eDatabase();
  const api = process.env.E2E_API_URL!;
  const work = await request.post(api + '/api/v1/knowledge/memories', {
    data: { topicId: null, title: WORK_TITLE, content: WORK_CONTENT, kind: 'fact', reason: '合成验证' },
  });
  expect(work.ok(), await work.text()).toBe(true);
  const personal = await request.post(api + '/api/personal/facts', {
    headers: { 'X-Dovun-Personal-Contract': '2' },
    data: { requestKey: randomUUID(), action: 'remember', content: PERSONAL_CONTENT, audiences: [] },
  });
  expect(personal.ok(), await personal.text()).toBe(true);

  const expectedPerspectives = enabled ? ['all', 'work', 'study', 'personal'] : ['all', 'work'];

  // 中文界面
  const zh = await openPersonalTools(page, '个人助手', '输入工具');
  expect(zh.perspectives).toEqual(expectedPerspectives);
  if (enabled) {
    const graphButton = zh.tools.getByRole('button', { name: '图谱', exact: true });
    await expect(graphButton).toBeVisible();
    const personalGraphPromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === GRAPH && url.searchParams.get('perspective') === 'personal';
    });
    await graphButton.click();
    const personalGraph = await personalGraphPromise;
    expect(personalGraph.status()).toBe(200);
    const data = (await personalGraph.json()).data;
    expect(data.perspective).toBe('personal');
    const result = JSON.stringify(data.nodes);
    expect(result).toContain(PERSONAL_CONTENT);
    expect(result).not.toContain(WORK_TITLE);
    expect(result).not.toContain(WORK_CONTENT);
    const dialog = page.getByRole('dialog', { name: '个人图谱', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('h3')).toHaveText('个人图谱');
    await expect(dialog.getByLabel('搜索图谱')).toBeVisible();
    await expect(dialog.getByRole('group', { name: '视角' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  } else {
    const names = await zh.tools.getByRole('button').allTextContents();
    expect(names.join('|')).not.toContain('graph.personalEntry');
    expect(names).not.toContain('图谱');
    await expect(zh.tools.getByRole('button', { name: /^(图谱|graph\.personalEntry)$/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
  }

  // 直接请求个人视角：开启态返回个人记忆；关闭态明确拒绝，不能静默返回工作记忆。
  const direct = await request.get(api + GRAPH + '?topicId=inbox&perspective=personal');
  if (enabled) {
    expect(direct.status(), await direct.text()).toBe(200);
    const directData = (await direct.json()).data;
    expect(directData.perspective).toBe('personal');
    const text = JSON.stringify(directData.nodes);
    expect(text).toContain(PERSONAL_CONTENT);
    expect(text).not.toContain(WORK_TITLE);
    expect(text).not.toContain(WORK_CONTENT);
  } else {
    expect(direct.status(), await direct.text()).toBe(409);
    const denied = await direct.json();
    expect(denied.code).toBe('GRAPH_PERSPECTIVE_UNAVAILABLE');
    const text = JSON.stringify(denied);
    expect(text).not.toContain(WORK_TITLE);
    expect(text).not.toContain(WORK_CONTENT);
    expect(text).not.toContain(PERSONAL_CONTENT);
  }

  // 旧工作图：关系图仍可打开；关闭态保持旧工作图，不显示视角切换，也不混入个人记忆。
  const oldGraphPromise = page.waitForResponse((response) => new URL(response.url()).pathname === GRAPH && response.status() === 200);
  await page.goto('/#/knowledge/graph');
  const oldGraph = await oldGraphPromise;
  const oldGraphData = (await oldGraph.json()).data;
  await expect(page.getByLabel('知识关系图')).toBeVisible();
  expect(JSON.stringify(oldGraphData.nodes)).toContain(WORK_TITLE);
  if (enabled) {
    await expect(page.getByRole('group', { name: '视角' })).toBeVisible();
  } else {
    expect(JSON.stringify(oldGraphData.nodes)).not.toContain(PERSONAL_CONTENT);
    await expect(page.getByRole('group', { name: '视角' })).toHaveCount(0);
  }

  // 英文界面
  await page.goto('/#/today');
  await page.evaluate(() => localStorage.setItem('dovun.language', 'en'));
  await page.reload();
  const en = await openPersonalTools(page, 'Personal assistant', 'Input tools');
  expect(en.perspectives).toEqual(expectedPerspectives);
  if (enabled) {
    const graphButton = en.tools.getByRole('button', { name: 'Graph', exact: true });
    await expect(graphButton).toBeVisible();
    const personalGraphPromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === GRAPH && url.searchParams.get('perspective') === 'personal';
    });
    await graphButton.click();
    const personalGraph = await personalGraphPromise;
    expect(personalGraph.status()).toBe(200);
    const data = (await personalGraph.json()).data;
    const result = JSON.stringify(data.nodes);
    expect(result).toContain(PERSONAL_CONTENT);
    expect(result).not.toContain(WORK_TITLE);
    const dialog = page.getByRole('dialog', { name: 'Personal graph', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('h3')).toHaveText('Personal graph');
    await expect(dialog.getByLabel('Search the graph')).toBeVisible();
  } else {
    const names = await en.tools.getByRole('button').allTextContents();
    expect(names.join('|')).not.toContain('graph.personalEntry');
    expect(names).not.toContain('Graph');
    await expect(en.tools.getByRole('button', { name: /^(Graph|graph\.personalEntry)$/ })).toHaveCount(0);
  }

  console.log(JSON.stringify({ enabled, expectedPerspectives, personalExcludedWork: true }));
});
