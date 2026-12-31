import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
import { assistantHeaderAction, assistantMenuItem } from './assistant-toolbar.js';
import { openAssistantFromNavigation } from './shell-actions.js';

const panel = (page: Page) => page.getByTestId('ai-assistant');
const input = (page: Page) => panel(page).getByRole('textbox', { name: '向 AI 提问' });
const tools = (page: Page) => panel(page).getByRole('button', { name: '输入工具', exact: true });
const toolsLayer = (page: Page) => page.getByRole('dialog', { name: '输入工具', exact: true });
const composer = (page: Page) => panel(page).locator('[data-compact-composer]');
const headerHistory = (page: Page) => panel(page).locator('[data-chat-tools-region="header"]').getByRole('button', { name: '历史对话', exact: true });

/** Shared pill chrome. Work-only history stays a separate business check. */
async function expectSharedChrome(page: Page, composerReady: boolean) {
  const header = panel(page).locator('header');
  await expect(header).toHaveCSS('position', 'absolute');
  await expect(header).toHaveCSS('border-top-left-radius', '999px');
  await expect(header).toHaveCSS('height', '52px');
  if (!composerReady) return;
  const phone = (page.viewportSize()?.width ?? 1280) < 1024;
  await expect(composer(page)).toHaveAttribute('data-composer-reflow', 'true');
  await expect(composer(page)).toHaveAttribute('data-arrangement', phone ? 'mobile' : 'reflow');
}
const longTitle = '项目复盘讨论记录以及需要下周继续跟踪的事项';
const seedStudyId = 'assistant-v7-study';
const seedWorkId = 'assistant-v7-work';

test.beforeEach(async ({ page, request }) => {
  await resetE2eDatabase();
  const saved = await request.patch(`${process.env.E2E_API_URL}/api/settings`, {
    data: { baseUrl: `http://127.0.0.1:${process.env.E2E_MOCK_PORT ?? '4010'}/v1`, model: 'mock-model', apiKey: 'e2e-key' },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.addInitScript(() => {
    (window as Window & { __REACT_GRAB_DISABLED__?: boolean }).__REACT_GRAB_DISABLED__ = true;
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
});
test.afterAll(() => e2eDatabase.$disconnect());

async function seedConversation(id: string, identityId: 'work' | 'study', messages: string[]) {
  const stamp = (index: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString();
  await e2eDatabase.conversation.create({ data: {
    id, identityId, createdAt: stamp(0), updatedAt: stamp(messages.length),
    messages: { create: messages.map((content, index) => ({ content, role: index % 2 ? 'assistant' : 'user', createdAt: stamp(index) })) },
  } });
}

async function seedDrafts(page: Page, workConversationId = '') {
  // Use the keys initialized by the real authenticated editor runtime.
  await page.goto('/#/chat');
  await expect(input(page)).toBeVisible();
  await page.evaluate(({ workId, studyId }) => {
    const scope = localStorage.getItem('dovun.chatScope');
    if (!scope) throw new Error('The real editor runtime did not initialize chat storage');
    for (const [identity, conversationId, text] of [
      ['work', workId, '工作草稿一'], ['study', studyId, '学习草稿一'],
    ]) {
      const key = `dovun.chat:${JSON.stringify([scope, `composer:${identity}`])}`;
      localStorage.setItem(key, JSON.stringify({
        schemaVersion: 1, conversationId, input: text, attachments: [], pinnedContext: null,
        referencedApproval: null, webSearchEnabled: false, webSearchPending: false, refusedRequest: null,
      }));
    }
  }, { workId: workConversationId, studyId: seedStudyId });
}

test('known identity renders while settings and history wait, and a late snapshot cannot cross drafts', async ({ page }) => {
  await seedConversation(seedStudyId, 'study', ['已有学习会话', '只属于学习的历史回复']);
  await seedDrafts(page);
  const historyGate = Promise.withResolvers<void>();
  const historySeen = Promise.withResolvers<void>();
  const settingsGate = Promise.withResolvers<void>();
  const settingsSeen = Promise.withResolvers<void>();
  const isStudySnapshot = (url: URL) => url.pathname === `/api/conversations/${seedStudyId}/snapshot`;
  await page.route(isStudySnapshot, async route => {
    historySeen.resolve();
    await historyGate.promise;
    await route.continue();
  });
  await page.route(url => url.pathname === '/api/settings', async route => {
    settingsSeen.resolve();
    await settingsGate.promise;
    await route.continue();
  });

  try {
    await page.reload();
    await settingsSeen.promise;
    await expect(input(page)).toHaveValue('工作草稿一');
    await (await assistantMenuItem(page, '学习助手')).click();
    await historySeen.promise;
    await expect(panel(page).getByRole('heading', { name: '学习助手', exact: true })).toBeVisible();
    await expectSharedChrome(page, true);
    await expect(headerHistory(page)).toHaveCount(0);
    await expect(input(page)).toHaveValue('学习草稿一');
    await expect(panel(page).getByText('只属于学习的历史回复')).toHaveCount(0);
    await input(page).fill('学习草稿二');

    await (await assistantMenuItem(page, '工作助手')).click();
    await expectSharedChrome(page, true);
    await expect(headerHistory(page)).toBeVisible();
    await expect(input(page)).toHaveValue('工作草稿一');
    await input(page).fill('工作草稿二');

    const late = page.waitForResponse(response => isStudySnapshot(new URL(response.url())));
    historyGate.resolve();
    settingsGate.resolve();
    expect((await late).ok()).toBe(true);
    await expectSharedChrome(page, true);
    await expect(headerHistory(page)).toBeVisible();
    await expect(panel(page).getByText('只属于学习的历史回复')).toHaveCount(0);
    await expect(input(page)).toHaveValue('工作草稿二');

    await (await assistantMenuItem(page, '学习助手')).click();
    await expect(panel(page).getByText('只属于学习的历史回复')).toBeVisible();
    await expect(input(page)).toHaveValue('学习草稿二');
    await (await assistantMenuItem(page, '工作助手')).click();
    await expect(input(page)).toHaveValue('工作草稿二');
    await expect.poll(() => page.evaluate(() => {
      const scope = localStorage.getItem('dovun.chatScope');
      return ['work', 'study'].map(identity => {
        const raw = localStorage.getItem(`dovun.chat:${JSON.stringify([scope, `composer:${identity}`])}`);
        return raw ? JSON.parse(raw).input : null;
      });
    })).toEqual(['工作草稿二', '学习草稿二']);
  } finally {
    historyGate.resolve();
    settingsGate.resolve();
  }
});

test('a restored history ID with unknown ownership keeps Work controls out until the snapshot resolves', async ({ page }) => {
  await seedConversation(seedStudyId, 'study', ['需要辨认归属的旧会话', '学习历史']);
  await seedDrafts(page, seedStudyId);
  const gate = Promise.withResolvers<void>();
  await page.route(url => url.pathname === `/api/conversations/${seedStudyId}/snapshot`, async route => {
    await gate.promise;
    await route.continue();
  });
  try {
    await page.reload();
    await expect(panel(page).getByRole('heading', { name: '正在读取会话…' })).toBeVisible();
    await expectSharedChrome(page, false);
    await expect(headerHistory(page)).toHaveCount(0);
    await expect(tools(page)).toHaveCount(0);
    gate.resolve();
    await expect(panel(page).getByRole('heading', { name: '学习助手', exact: true })).toBeVisible();
    await expect(input(page)).toHaveValue('学习草稿一');
    await (await assistantMenuItem(page, '工作助手')).click();
    await expect(input(page)).toHaveValue('工作草稿一');
    await expectSharedChrome(page, true);
    await expect(headerHistory(page)).toBeVisible();
  } finally {
    gate.resolve();
  }
});

test('dragging the real rail to 312px keeps the title and five independent round controls', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The resizable rail is a desktop surface');
  await seedConversation(seedWorkId, 'work', [longTitle, '当前会话的回复']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/inbox');
  const open = page.getByRole('button', { name: '打开 AI 助手', exact: true });
  await open.click();
  await (await assistantHeaderAction(page, '历史对话')).click();
  await page.getByRole('dialog', { name: '历史对话', exact: true }).getByRole('button', { name: new RegExp(longTitle) }).click();

  const rail = page.getByRole('complementary', { name: '工作区' });
  const separator = page.getByRole('separator', { name: '调整 AI 助手宽度' });
  const initial = (await rail.boundingBox())!.width;
  const handle = (await separator.boundingBox())!;
  const x = handle.x + handle.width / 2, y = handle.y + 60;
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x + initial - 312, y, { steps: 8 });
    await expect.poll(async () => (await rail.boundingBox())!.width).toBeCloseTo(312, 0);
  } finally {
    await page.mouse.up();
  }
  await expect.poll(async () => (await rail.boundingBox())!.width).toBeCloseTo(312, 0);

  const title = panel(page).getByRole('heading', { name: longTitle, exact: true });
  await expect(title).toBeVisible();
  await expect(title).toHaveCSS('text-overflow', 'ellipsis');
  const titleSize = await title.evaluate(element => ({ available: element.clientWidth, text: element.scrollWidth }));
  expect(titleSize.available).toBeGreaterThanOrEqual(48);
  expect(titleSize.text).toBeGreaterThan(titleSize.available);
  await expect(panel(page).getByTestId('assistant-context-meta')).toBeHidden();

  const names = ['关闭聊天', '放大到独立页', '历史对话', '新对话', '更多会话操作'];
  const buttons = await Promise.all(names.map(name => assistantHeaderAction(page, name)));
  const bounds = await Promise.all(buttons.map(button => button.boundingBox()));
  for (const [index, button] of buttons.entries()) {
    const box = bounds[index]!;
    expect([box.width, box.height]).toEqual([44, 44]);
    if (index) expect(bounds[index - 1]!.x + 44).toBeLessThanOrEqual(box.x + 0.1);
    const restingPaint = await button.evaluate(element => getComputedStyle(element, '::after').backgroundColor);
    await button.hover();
    // A completed pointer move can precede the browser's update of :hover styles.
    await expect.poll(() => button.evaluate((element, resting) => {
      const disc = getComputedStyle(element, '::after');
      return {
        hovered: element.matches(':hover'),
        width: disc.width,
        height: disc.height,
        radius: disc.borderRadius,
        paintChanged: disc.backgroundColor !== resting && disc.backgroundColor !== 'rgba(0, 0, 0, 0)',
        targetPaint: getComputedStyle(element).backgroundColor,
      };
    }, restingPaint), { message: `${names[index]} paints only its circular hover area` }).toEqual({
      hovered: true, width: '32px', height: '32px', radius: '50%', paintChanged: true, targetPaint: 'rgba(0, 0, 0, 0)',
    });
  }

  const clickEdge = async (name: typeof names[number], edge: 'left' | 'right') => {
    const button = await assistantHeaderAction(page, name);
    const box = (await button.boundingBox())!;
    const point = { x: box.x + (edge === 'left' ? 1 : box.width - 1), y: box.y + box.height / 2 };
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label'), point)).toBe(name);
    await page.mouse.click(point.x, point.y);
  };

  await clickEdge('历史对话', 'right');
  const history = page.getByRole('dialog', { name: '历史对话', exact: true });
  await expect(history).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(history).toHaveCount(0);
  await expect(await assistantHeaderAction(page, '历史对话')).toBeFocused();
  await clickEdge('更多会话操作', 'left');
  await expect(page.getByRole('menuitem', { name: '学习助手', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem', { name: '学习助手', exact: true })).toHaveCount(0);
  await input(page).fill('放大前的草稿');
  await tools(page).click();
  const railBounds = (await rail.boundingBox())!;
  await expect.poll(async () => {
    const box = await toolsLayer(page).boundingBox();
    return Boolean(box && box.x >= railBounds.x && box.x + box.width <= railBounds.x + railBounds.width + 0.5);
  }, { message: 'The anchored tools fit inside the real 312px rail' }).toBe(true);
  await page.getByTestId('assistant-context-trigger').click();
  await expect(page.getByRole('dialog', { name: '本次参考范围', exact: true })).toBeVisible();
  await clickEdge('放大到独立页', 'left');
  await expect(panel(page)).toHaveAttribute('data-presentation', 'expanded');
  await expect(page.locator('[data-assistant-floating]')).toHaveCount(0);
  await expect(input(page)).toHaveValue('放大前的草稿');
  await (await assistantHeaderAction(page, '缩小回原页面')).click();
  await expect(panel(page)).toHaveAttribute('data-presentation', 'side');
  await expect.poll(async () => (await rail.boundingBox())!.width).toBeCloseTo(312, 0);
  await clickEdge('新对话', 'right');
  await expect(panel(page).getByRole('heading', { name: '工作助手', exact: true, level: 2 })).toBeVisible();
  await clickEdge('关闭聊天', 'right');
  await expect(panel(page)).toBeHidden();
});

test('owned layers close on same-hash task tab change and host move without taking focus or the textarea', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop can click the task tab through the nonmodal tools');
  await e2eDatabase.task.create({ data: { id: 'v7-task', title: '工具宿主验收' } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '工具宿主验收', exact: true }).click();
  // 任务单开只有任务头部；显式打开助手后才出现「任务 / AI 助手」局部页签。
  await openAssistantFromNavigation(page);
  const taskTab = page.getByRole('tab', { name: '任务', exact: true });
  const assistantTab = page.getByRole('tab', { name: 'AI 助手', exact: true });
  await assistantTab.click();
  const originalUrl = page.url();
  await input(page).fill('保留第一行\n保留第二行');
  await panel(page).getByRole('button', { name: '展开输入框', exact: true }).click();
  const original = await input(page).elementHandle();
  await input(page).evaluate(node => (node as HTMLTextAreaElement).setSelectionRange(2, 5));
  await tools(page).click();
  await page.getByTestId('assistant-model-trigger').click();
  await expect(page.getByRole('dialog', { name: '切换模型', exact: true })).toBeVisible();

  await taskTab.click();
  expect(page.url()).toBe(originalUrl);
  await expect(taskTab).toBeFocused();
  await expect(page.getByRole('textbox', { name: '详情', exact: true })).toBeVisible();
  await expect(page.locator('[data-assistant-floating]')).toHaveCount(0);
  await assistantTab.click();
  await expect(composer(page)).toHaveAttribute('data-expanded', 'true');
  await expect(input(page)).toHaveValue('保留第一行\n保留第二行');
  expect(await input(page).evaluate((node, previous) => [node === previous, (node as HTMLTextAreaElement).selectionStart, (node as HTMLTextAreaElement).selectionEnd], original)).toEqual([true, 2, 5]);

  await tools(page).click();
  await page.getByTestId('assistant-context-trigger').click();
  await expect(page.getByRole('dialog', { name: '本次参考范围', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(page.locator('[data-assistant-floating]')).toHaveCount(0);
  await expect(tools(page)).not.toBeFocused();
  await expect(composer(page)).toHaveAttribute('data-expanded', 'true');
  await expect(input(page)).toHaveValue('保留第一行\n保留第二行');
  await input(page).focus();
  await input(page).evaluate(node => (node as HTMLTextAreaElement).setSelectionRange(5, 5));
  await page.keyboard.press('Enter');
  await expect(input(page)).toHaveValue('保留第一行\n\n保留第二行');
  await panel(page).getByRole('button', { name: '收起输入框', exact: true }).click();
  await input(page).focus();
  const requests: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/chat') requests.push(request.url()); });
  const imeDefault = await input(page).evaluate(node => {
    node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    const allowed = node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
    node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    return allowed;
  });
  expect(imeDefault).toBe(true);
  expect(requests).toEqual([]);
  await expect(input(page)).toHaveValue('保留第一行\n\n保留第二行');
});

test('real tools in the desktop popover and narrow sheet, and the transcript clears both fixed surfaces', async ({ page, request, isMobile }) => {
  await seedConversation(seedWorkId, 'work', [
    '最早一条消息', ...Array.from({ length: 18 }, (_, index) => `中间第 ${index} 条对话内容`), '最后一条消息',
  ]);
  await e2eDatabase.material.create({ data: {
    id: 'v7-material', kind: 'markdown', title: '开放日安排', createdAt: '2026-12-01', updatedAt: '2026-12-01',
    versions: { create: { revision: 1, content: '开放日安排正文', contentHash: 'v7', createdAt: '2026-12-01' } },
  } });
  await page.setViewportSize(isMobile ? { width: 390, height: 844 } : { width: 1200, height: 800 });
  await page.emulateMedia({ colorScheme: isMobile ? 'dark' : 'light' });
  await page.goto('/#/chat');
  await (await assistantHeaderAction(page, '历史对话')).click();
  await page.getByRole('dialog', { name: '历史对话' }).getByRole('button', { name: /最早一条消息/ }).click();
  const scroller = panel(page).locator('[data-chat-scroll]');
  const last = scroller.getByText('最后一条消息', { exact: true });
  await expect(last).toBeVisible();
  await expect.poll(async () => (await last.boundingBox())!.y + (await last.boundingBox())!.height <= (await panel(page).locator('.assistant-dock').boundingBox())!.y).toBe(true);
  await scroller.evaluate(el => { el.scrollTop = 0; });
  const first = scroller.getByText('最早一条消息', { exact: true });
  await expect.poll(async () => (await first.boundingBox())!.y >= (await panel(page).locator('header').boundingBox())!.y + 52).toBe(true);

  await expect(page.getByTestId('assistant-next-model')).toHaveCount(0);
  await input(page).fill('工具关闭后保留');
  await expect(page.getByTestId('assistant-next-model')).toHaveText('mock-model');
  await tools(page).focus();
  await page.keyboard.press('Enter');
  await expect(toolsLayer(page)).toBeVisible();
  if (isMobile) {
    await expect(toolsLayer(page)).toHaveAttribute('data-slot', 'dialog-content');
    const box = await toolsLayer(page).evaluate(async element => {
      // The dialog enters at scale .95. Measure its bottom after that animation.
      await Promise.allSettled(element.getAnimations().map(animation => animation.finished));
      const { bottom, height } = element.getBoundingClientRect();
      return { bottom, height };
    });
    expect(box.bottom).toBeCloseTo(844, 0);
    expect(box.height).toBeLessThan(340);
  } else {
    await expect(toolsLayer(page)).toHaveAttribute('data-slot', 'popover-content');
    expect((await toolsLayer(page).boundingBox())!.y).toBeLessThan((await tools(page).boundingBox())!.y);
  }

  const add = toolsLayer(page).getByRole('button', { name: '添加参考资料', exact: true });
  await add.click();
  await page.getByRole('dialog', { name: '添加参考资料', exact: true }).getByRole('button', { name: '开放日安排', exact: true }).click();
  await expect(page.getByTestId('assistant-context-trigger')).toContainText('已固定 · 1');
  const model = page.getByTestId('assistant-model-trigger');
  await model.click();
  const modelLayer = page.getByRole('dialog', { name: '切换模型', exact: true });
  await expect(modelLayer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modelLayer).toHaveCount(0);
  await expect(model).toBeFocused();
  let catalogProfileId = '';
  await page.route('**/api/settings/models', async route => {
    const body = route.request().postDataJSON() as { profileId?: string };
    expect(typeof body.profileId).toBe('string');
    expect(body.profileId!.length).toBeGreaterThan(0);
    catalogProfileId = body.profileId!;
    await route.fulfill({ json: { data: { models: [{ id: 'v7-model' }] }, error: null } });
  });
  await model.click();
  const modelSaved = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/settings/model-selection/work');
  await modelLayer.getByRole('button', { name: '获取模型列表', exact: true }).click();
  await modelLayer.getByRole('option', { name: 'v7-model', exact: true }).click();
  const savedModel = await modelSaved;
  expect(savedModel.ok()).toBe(true);
  expect(savedModel.request().postDataJSON()).toEqual({ source: 'api', profileId: catalogProfileId, model: 'v7-model' });
  await expect(model).toContainText('v7-model');

  await expect(page.getByTestId('web-search-toggle')).toBeDisabled();
  await expect(page.getByTestId('web-search-toggle')).toContainText('未配置');
  await page.keyboard.press('Escape');
  await expect(toolsLayer(page)).toHaveCount(0);
  // WebKit does not always focus a mouse-clicked button; Escape explicitly returns focus.
  await expect(tools(page)).toBeFocused();
  await expect(input(page)).toHaveValue('工具关闭后保留');
  await input(page).focus();
  await expect(page.getByTestId('assistant-next-model')).toHaveText('v7-model');

  const searchConfig = await request.patch(`${process.env.E2E_API_URL}/api/settings/web-search`, { data: { apiKey: 'synthetic-search-test-key' } });
  expect(searchConfig.ok()).toBe(true);
  await tools(page).click();
  const webSearch = page.getByTestId('web-search-toggle');
  await expect(webSearch).toBeEnabled();
  for (const enabled of [true, false]) {
    const saved = page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/api/conversations/${seedWorkId}`);
    await webSearch.click();
    expect((await saved).ok()).toBe(true);
    await expect(webSearch).toHaveAttribute('aria-pressed', String(enabled));
  }
  await page.keyboard.press('Escape');
  await expect(toolsLayer(page)).toHaveCount(0);
  await expect(tools(page)).toBeFocused();

  await tools(page).click();
  await expect(toolsLayer(page)).toBeVisible();
  if (isMobile) {
    await page.touchscreen.tap(195, 4);
    await expect(toolsLayer(page)).toHaveCount(0);
    await expect(tools(page)).toBeFocused();
  } else {
    await tools(page).click();
    await expect(toolsLayer(page)).toHaveCount(0);
  }
});
