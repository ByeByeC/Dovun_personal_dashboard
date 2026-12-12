import type { ChatContextV3 } from '../server/src/domain/chat-context.js';
import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const settingsUrl = 'http://127.0.0.1:3015/api/settings';
const mockUrl = `http://127.0.0.1:${process.env.E2E_MOCK_PORT ?? '4010'}/v1`;
const workModel = 'mock-model-work';
const chatEndpoint = '**/api/chat';
type ChatRequest = { requestKey: string; identityId: string; message: string; context: ChatContextV3 };

async function captureMockCalls(request: APIRequestContext, scenario: string) {
  // Reuse the loopback mock's marker-based recorder and inspect just the model sent on the wire.
  const marker = `assistant-errors-${scenario}`;
  const captureUrl = `${new URL(mockUrl).origin}/personal-capture/${marker}`;
  expect((await request.post(captureUrl)).ok()).toBe(true);
  return {
    marker: `[personal-e2e:${marker}]`,
    async streamModels() {
      const recorded = await request.get(captureUrl);
      expect(recorded.ok()).toBe(true);
      const calls: Array<{ model: string; stream: boolean }> = await recorded.json();
      return calls.filter(call => call.stream).map(call => call.model);
    },
  };
}

async function readSettings(request: APIRequestContext) {
  const response = await request.get(settingsUrl);
  expect(response.ok()).toBe(true);
  return (await response.json()).data;
}

async function configureMock(request: APIRequestContext, workSelection?: string) {
  expect((await request.patch(settingsUrl, {
    data: { baseUrl: mockUrl, model: 'mock-model', apiKey: 'e2e-key' },
  })).ok()).toBe(true);
  const settings = await readSettings(request);
  expect(settings.assistantTargets.work).toMatchObject({ available: true, model: 'mock-model', inherited: true });
  if (workSelection) {
    expect((await request.put(`${settingsUrl}/model-selection/work`, {
      data: { source: 'api', profileId: settings.activeProfileId, model: workSelection },
    })).ok()).toBe(true);
    expect((await readSettings(request)).assistantTargets).toMatchObject({
      work: { available: true, model: workSelection, inherited: false },
      study: { available: true, model: 'mock-model', inherited: true },
    });
  }
}

async function attachDraft(page: Page, id: string, title: string) {
  await page.evaluate(({ id, title }) => window.dispatchEvent(new CustomEvent('dovun-open-assistant', {
    detail: { attachment: { id, kind: 'draft', title, text: `内容：${title}`, unsaved: true } },
  })), { id, title });
}

async function expectAccepted(body: ChatRequest, attachmentIds: string[]) {
  await expect.poll(async () => {
    const run = await e2eDatabase.agentRun.findUnique({ where: { requestKey: body.requestKey } });
    return run && { state: run.state, model: JSON.parse(run.cursorJson).modelPin?.model, attachments: JSON.parse(run.contextJson).attachments.map((item: { id: string }) => item.id) };
  }).toEqual({ state: 'completed', model: workModel, attachments: attachmentIds });
}

test.beforeEach(async () => { await resetE2eDatabase(); });
test.afterAll(() => e2eDatabase.$disconnect());

test('missing model is explicit and a deleted source leaves the conversation open', async ({ page, request }) => {
  const requests: string[] = [];
  page.on('request', sent => { if (new URL(sent.url()).pathname === '/api/chat') requests.push(sent.url()); });
  expect((await readSettings(request)).assistantTargets.work).toMatchObject({ available: false, inherited: true, model: null });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  await expect(assistant.getByRole('link', { name: '去配置', exact: true })).toBeVisible();
  await expect(assistant.getByRole('status')).toContainText('未配置模型');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  await input.fill('保留这条输入');
  const send = assistant.getByRole('button', { name: '发送', exact: true });
  await expect(send).toBeDisabled();
  await input.press('Enter');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('dovun-open-source', { detail: { kind: 'task', id: 'deleted-source', title: '已删除任务' } })));
  await expect(page.getByText('来源已删除、不可访问或版本不存在', { exact: true })).toBeVisible();
  await expect(assistant).toBeVisible();
  await expect(input).toHaveValue('保留这条输入');

  await configureMock(request);
  const created = await request.post(`${settingsUrl}/profiles`, {
    data: { name: '临时模型', baseUrl: mockUrl, model: workModel, apiKey: 'e2e-key' },
  });
  expect(created.ok()).toBe(true);
  const chosen = (await readSettings(request)).profiles.find((profile: { model: string }) => profile.model === workModel);
  expect(chosen?.id).toBeTruthy();
  expect((await request.put(`${settingsUrl}/model-selection/work`, {
    data: { source: 'api', profileId: chosen.id, model: workModel },
  })).ok()).toBe(true);
  expect((await request.delete(`${settingsUrl}/profiles/${chosen.id}`)).ok()).toBe(true);
  expect((await readSettings(request)).assistantTargets).toMatchObject({
    work: { available: false, inherited: false },
    study: { available: true, model: 'mock-model' },
  });
  await page.goto('/#/chat');
  await page.reload();
  await expect(assistant.getByRole('alert')).toHaveText('这个助手原来选择的模型配置已失效或被删除。请重新选择模型后再发送。');
  await expect(assistant.getByRole('link', { name: '去配置', exact: true })).toHaveCount(0);
  await input.fill('不要改用其他模型');
  await expect(send).toBeDisabled();
  await input.press('Enter');
  await expect(input).toHaveValue('不要改用其他模型');
  expect(requests).toEqual([]);
});

test('transport failure clears the box and recovers idempotently via the request key', async ({ page, request }) => {
  await configureMock(request, workModel);
  const mock = await captureMockCalls(request, 'exact-replay');
  const message = `对话思考验收：开始 ${mock.marker}`;
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  await input.fill(message);
  const chatCalls: ChatRequest[] = [];
  await page.route(chatEndpoint, async route => {
    chatCalls.push(route.request().postDataJSON());
    return chatCalls.length === 1 ? route.abort('failed') : route.continue();
  });
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  // The box is cleared at send time; an unknown outcome never restores the text (duplicate-send risk).
  await expect(input).toHaveValue('');
  await expect(page.getByText('先完成计数器练习。', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(input).toHaveValue('');
  await expect(assistant.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  expect(chatCalls).toHaveLength(2);
  expect(chatCalls[0]).toMatchObject({ identityId: 'work', message, requestKey: expect.any(String) });
  expect(chatCalls[1]).toEqual(chatCalls[0]);
  await expectAccepted(chatCalls[1], []);
  expect(await mock.streamModels()).toEqual([workModel]);
});

test('transport failure with no recovery keeps the retry entry and an empty box', async ({ page, request }) => {
  await configureMock(request);
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  await input.fill('彻底断线的请求');
  await page.route('**/api/chat', (route) => route.abort('failed'));
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await expect(assistant.getByText('连接中断', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(assistant.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await expect(input).toHaveValue('');
});

test('a new conversation’s first successful reply never reports a dropped connection', async ({ page, request }) => {
  await configureMock(request);
  const chatCalls: string[] = [];
  page.on('request', sent => {
    if (new URL(sent.url()).pathname === '/api/chat' && sent.method() === 'POST') chatCalls.push(sent.postData() ?? '');
  });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  await input.fill('首轮完成不应误报连接中断');
  // The first turn is where the pending request moves from the new-chat slot to the created
  // conversation. Give the reply a normal duration so that hand-over happens while it streams.
  await page.route('**/api/chat', async route => { await new Promise(resolve => setTimeout(resolve, 1_200)); await route.continue(); });
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await expect(assistant.locator('.assistant-thread')).toContainText('Mock 模型回复。', { timeout: 20_000 });
  // The completed first turn must read as available, not as a recovered interruption.
  await expect(assistant.locator('header').getByRole('status')).toHaveText('可用');
  await expect(assistant.getByText('聊天连接中断，可重试恢复本次请求。', { exact: true })).toHaveCount(0);
  await expect(assistant.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  // One user turn means exactly one send: a false retry entry must not replay it.
  expect(chatCalls).toHaveLength(1);
});

test('an explicit rejection restores the original only when no newer draft exists', async ({ page, request }) => {
  await configureMock(request);
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  const refuse = () => page.route('**/api/chat', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'mock 拒绝' }) }));
  await refuse();
  await input.fill('被拒后恢复的原文');
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByText('mock 拒绝', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('被拒后恢复的原文');
  await expect(assistant.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  // The refused message never reached the server, so it must not stay in the thread.
  await expect(assistant.locator('.assistant-thread')).not.toContainText('被拒后恢复的原文');

  await page.unroute('**/api/chat');
  await page.route('**/api/chat', async (route) => { await new Promise((resolve) => setTimeout(resolve, 600)); return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'mock 拒绝' }) }); });
  await input.fill('新稿场景的原文');
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await input.fill('等待时的新草稿');
  await expect(page.getByText('mock 拒绝', { exact: true }).last()).toBeVisible({ timeout: 10_000 });
  // The newer draft wins; the refused original stays visible in the thread as its recovery entry.
  await expect(input).toHaveValue('等待时的新草稿');
  await expect(assistant.locator('.assistant-thread')).toContainText('新稿场景的原文');
  await assistant.getByRole('button', { name: '重试', exact: true }).click();
  await expect(input).toHaveValue('等待时的新草稿');
});

test('an upstream failure keeps the cleared box and the accepted message', async ({ page, request }) => {
  await configureMock(request, workModel);
  const mock = await captureMockCalls(request, 'upstream-502');
  const message = `上游错误 ${mock.marker}`;
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  await input.fill(message);
  const accepted = page.waitForResponse(chatEndpoint);
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await expect(input).toHaveValue('');
  const response = await accepted;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ identityId: 'work', message });
  await expect(assistant.getByTestId('assistant-failure')).toContainText('模型服务错误：502', { timeout: 15_000 });
  await expect(assistant.getByTestId('assistant-failure-id')).toHaveText(/^mc_[a-f0-9]{16}$/);
  await expect(assistant.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect(input).toHaveValue('');
  await expect(assistant.locator('.assistant-thread')).toContainText('上游错误');
  await expect(page.getByText(/模型服务错误/)).toHaveCount(1);
  expect(await mock.streamModels()).toEqual([workModel]);
});

test('sending clears the box immediately and a retyped identical draft survives completion', async ({ page, request }) => {
  await configureMock(request);
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  await input.fill('对话思考验收：开始');
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(assistant.getByTestId('assistant-reasoning')).toHaveAttribute('data-state', 'streaming');
  await input.fill('对话思考验收：开始');
  await expect(assistant.getByText('先完成计数器练习。', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(input).toHaveValue('对话思考验收：开始');
});


test('a rejected exact replay restores the original after an initial transport failure', async ({ page, request }) => {
  await configureMock(request, workModel);
  const mock = await captureMockCalls(request, 'rejected-replay');
  const message = `重放被拒也不能丢失的原文 ${mock.marker}`;
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  await attachDraft(page, 'replayed-attachment', '重放附件');
  await expect(assistant.getByRole('button', { name: '移除 重放附件' })).toBeVisible();
  await page.route('**/api/agent/requests/*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: null }) }));
  const calls: ChatRequest[] = [];
  await page.route(chatEndpoint, route => {
    calls.push(route.request().postDataJSON());
    return calls.length === 1 ? route.abort('failed') : route.fulfill({ status: 409, json: { error: '明确拒绝重放' } });
  });
  await input.fill(message);
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await expect(assistant.getByRole('button', { name: '重试', exact: true })).toBeVisible({ timeout: 15_000 });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({
    identityId: 'work', requestKey: expect.any(String), message,
    context: { attachments: [{ id: 'replayed-attachment', text: '内容：重放附件' }] },
  });
  expect(calls[1]).toEqual(calls[0]);
  expect(await e2eDatabase.agentRun.findUnique({ where: { requestKey: calls[0].requestKey } })).toBeNull();
  await expect(input).toHaveValue(message);
  expect(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('dovun.chat:') && key.endsWith(':pending')))).toBe(false);
  await expect(assistant.getByText('重放附件 · 未保存草稿', { exact: true })).toBeVisible();
  expect(await mock.streamModels()).toEqual([]);
  await page.unroute('**/api/agent/requests/*');
  await page.unroute(chatEndpoint);
  const resend = page.waitForResponse(chatEndpoint);
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  const response = await resend;
  expect(response.ok()).toBe(true);
  expect(await response.finished()).toBeNull();
  const sent: ChatRequest = response.request().postDataJSON();
  expect(sent.requestKey).not.toBe(calls[0].requestKey);
  expect(sent).toMatchObject({ identityId: 'work', message: calls[0].message, context: { attachments: calls[0].context.attachments } });
  await expectAccepted(sent, ['replayed-attachment']);
  expect(await mock.streamModels()).toEqual([workModel]);
});

test('retry keeps a newer draft and its context until the box is cleared', async ({ page, request }) => {
  await configureMock(request, workModel);
  const mock = await captureMockCalls(request, 'newer-draft');
  const message = `被拒原文 ${mock.marker}`;
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  let release!: () => void;
  const responseReady = new Promise<void>((resolve) => { release = resolve; });
  const calls: ChatRequest[] = [];
  await page.route(chatEndpoint, async route => {
    calls.push(route.request().postDataJSON());
    await responseReady;
    await route.fulfill({ status: 409, json: { error: '明确拒绝' } });
  });
  await input.fill(message);
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await expect(input).toHaveValue('');
  await input.fill('新的独立草稿');
  await attachDraft(page, 'new-draft-attachment', '新草稿附件');
  const attachment = assistant.getByText('新草稿附件 · 未保存草稿', { exact: true });
  await expect(attachment).toBeVisible();
  release();
  const retry = assistant.getByRole('button', { name: '重试', exact: true });
  await expect(retry).toBeVisible();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ identityId: 'work', message, context: { attachments: [] } });
  const context = assistant.getByTestId('assistant-input-tools');
  const before = await context.getAttribute('title');
  await retry.click();
  await expect(input).toHaveValue('新的独立草稿');
  await expect(context).toHaveAttribute('title', before!);
  await expect(attachment).toBeVisible();
  await expect(retry).toBeVisible();
  await input.fill('');
  await retry.click();
  await expect(input).toHaveValue(message);
  await expect(assistant.locator('.assistant-thread')).not.toContainText('被拒原文');
  await expect(attachment).toHaveCount(0);
  expect(calls).toHaveLength(1);
  expect(await mock.streamModels()).toEqual([]);
  await page.unroute(chatEndpoint);
  const resend = page.waitForResponse(chatEndpoint);
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  const response = await resend;
  expect(response.ok()).toBe(true);
  expect(await response.finished()).toBeNull();
  const sent: ChatRequest = response.request().postDataJSON();
  expect(sent.requestKey).not.toBe(calls[0].requestKey);
  expect(sent).toMatchObject({ identityId: 'work', message, context: { attachments: [] } });
  await expectAccepted(sent, []);
  expect(await mock.streamModels()).toEqual([workModel]);
});


test('retry after a rejection does not mix the restored text with historical attachments', async ({ page, request }) => {
  await configureMock(request, workModel);
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: '打开 AI 助手', exact: true }).click();
  const assistant = page.getByTestId('ai-assistant');
  const input = assistant.getByRole('textbox', { name: '向 AI 提问' });
  await attachDraft(page, 'historical-attachment', '已发送附件');
  const oldAttachment = assistant.getByRole('button', { name: '移除 已发送附件' });
  await expect(oldAttachment).toBeVisible();
  await input.fill('对话思考验收：开始');
  const historicalRequest = page.waitForRequest(chatEndpoint);
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  await expect(assistant.getByText('先完成计数器练习。', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expectAccepted((await historicalRequest).postDataJSON(), ['historical-attachment']);
  await expect(oldAttachment).toHaveCount(0);
  await attachDraft(page, 'refused-attachment', '本次被拒附件');
  const attachment = assistant.getByText('本次被拒附件 · 未保存草稿', { exact: true });
  await expect(attachment).toBeVisible();
  await page.route(chatEndpoint, route => route.fulfill({ status: 409, json: { error: '明确拒绝' } }));
  await input.fill('本次被拒原文');
  const refused = page.waitForRequest(chatEndpoint);
  await assistant.getByRole('button', { name: '发送', exact: true }).click();
  const sent: ChatRequest = (await refused).postDataJSON();
  expect(sent.context.attachments.map(item => item.id)).toEqual(['refused-attachment']);
  const retry = assistant.getByRole('button', { name: '重试', exact: true });
  await expect(retry).toBeVisible();
  await expect(input).toHaveValue('本次被拒原文');
  await assistant.getByRole('button', { name: '移除 本次被拒附件' }).click();
  await expect(attachment).toHaveCount(0);
  await input.fill('');
  await retry.click();
  await expect(input).toHaveValue('本次被拒原文');
  await expect(attachment).toBeVisible();
  await expect(oldAttachment).toHaveCount(0);
});
