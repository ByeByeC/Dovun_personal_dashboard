import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { APIResponse } from '@playwright/test';
import { test, expect, type APIRequestContext, type Page } from './fixtures.js';
import { assistantHeaderAction } from './assistant-toolbar.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';
import { HARNESS_FEATURE, type HarnessLease, type HarnessSync } from '../server/src/node-agent/harness-protocol.js';
import { NODE_PROTOCOL_VERSION } from '../server/src/node-agent/protocol.js';
import type { DispatchPlan } from '../client/src/lib/harness-dispatch-plan.js';

const api = process.env.E2E_API_URL ?? '';
const planApi = '/api/v1/work-dispatch-plans';
const now = () => new Date().toISOString();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const assistant = (page: Page) => page.getByTestId('ai-assistant');
const input = (page: Page) => assistant(page).getByRole('textbox', { name: '向 AI 提问' });
const card = (page: Page) => page.getByTestId('harness-dispatch-card');
const confirm = (page: Page) => card(page).getByRole('button', { name: '交给 Harness', exact: true });
const draft = '尚未发送的原会话草稿';
const excerpt = '历史正文里真正选中的句子';

test.skip(process.env.DOVUN_ITEM23_REAL_FIXTURE !== '1', 'Requires the isolated item 23 browser configuration.');

async function data<T>(response: Pick<APIResponse, 'ok' | 'text' | 'json'>): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data as T;
}

async function clearWork() {
  await db.harnessDispatchPlan.deleteMany();
  await db.workAttemptEvidence.deleteMany();
  await db.workAttempt.deleteMany();
  await db.harnessDispatch.deleteMany();
  await db.workRequest.deleteMany();
  await db.harnessCommand.deleteMany();
  await db.harnessSession.deleteMany();
}

test.beforeEach(async () => {
  expect(new URL(api).hostname).toBe('127.0.0.1');
  expect(process.env.E2E_DATABASE_URL).toMatch(/e2e\/.data\/item23-.+\.db$/);
  await clearWork();
  await resetE2eDatabase();
});
test.afterAll(async () => {
  await clearWork();
  await db.$disconnect();
});

async function fixture(request: APIRequestContext, testOutput: string, withSession = true) {
  const cwd = join(testOutput, 'fixture-project');
  await mkdir(cwd, { recursive: true });
  const { node, token } = await data<{ node: { id: string }; token: string }>(
    await request.post(api + '/api/nodes', { data: { name: 'Item 23 合成电脑' } }),
  );
  const headers = { Authorization: 'Node ' + token, 'X-Dovun-Node-Features': HARNESS_FEATURE };
  const lease = async () => data<{ harness?: HarnessLease }>(await request.post(api + '/api/v1/node/lease', {
    headers, data: { capabilities: { protocol: NODE_PROTOCOL_VERSION, platform: 'darwin', version: 'fixture', providers: [],
      allowedRoots: [cwd], harnessSessions: HARNESS_FEATURE, harnessKinds: ['codex'] }, activeJobIds: [], max: 1 },
  }));
  await lease();
  const project = await db.project.create({ data: { name: 'Item 23 合成项目', createdAt: now(), updatedAt: now() } });
  const location = await db.projectLocation.create({ data: { nodeId: node.id, projectId: project.id,
    path: cwd, status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now() } });
  const sessionId = 'item23-session-' + randomUUID();
  const threadId = 'item23-native-' + randomUUID();
  const sync = async (frame: HarnessSync) => data(await request.post(api + '/api/v1/node/harness-sessions/' + sessionId + '/sync', { headers, data: frame }));
  if (withSession) {
    await db.harnessSession.create({ data: { id: sessionId, nodeId: node.id, activeNodeId: node.id, cwd, locationId: location.id,
      harness: 'codex', startCommandId: randomUUID(), projectName: project.name, title: '原生合成会话', threadId, epoch: 1,
      status: 'ready', createdAt: now(), updatedAt: now() } });
    await sync({ type: 'snapshot', threadId, epoch: 1, seq: 1, view: { messages: [], turn: null, approvals: [], error: null } });
  }
  return { cwd, node, location, sessionId, threadId, lease, sync };
}

async function startChat(page: Page, request: APIRequestContext) {
  const mockOrigin = 'http://127.0.0.1:' + process.env.E2E_MOCK_PORT;
  await data(await request.patch(api + '/api/settings', { data: { baseUrl: mockOrigin + '/v1', model: 'mock-model', apiKey: 'item23-fixture' } }));
  await page.goto('/#/chat');
}

async function readPending(page: Page, instruction: string) {
  const response = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname.startsWith(planApi + '/') && url.searchParams.has('conversationId') && response.ok();
  });
  await input(page).fill(instruction);
  await assistant(page).getByRole('button', { name: '发送', exact: true }).click();
  const pending = (await (await response).json()).data as DispatchPlan;
  expect(pending.status).toBe('pending');
  if (pending.status !== 'pending') throw new Error('The real plan API did not return a pending preview');
  return pending;
}

test('real original chat confirms its frozen historical excerpt and recovers the same native receipt once', async ({ page, request }, testInfo) => {
  const target = await fixture(request, testInfo.outputPath());
  const material = await db.material.create({ data: { title: '历史合成资料', kind: 'text', revision: 7, createdAt: now(), updatedAt: now(),
    versions: { create: [
      { revision: 3, content: '不应发送的前缀 ' + excerpt + ' 不应发送的后缀', contentHash: digest(excerpt), createdAt: now() },
      { revision: 7, content: '这个是第七版的完整正文', contentHash: digest('version seven'), createdAt: now() },
    ] } } });
  // Supply the same saved chat selection shape as a historical material excerpt. The real
  // browser chat POST, model fixture, agent tool, plan GET/POST and receipt all run normally.
  await page.route(url => url.pathname === '/api/chat', route => {
    const body = route.request().postDataJSON();
    return route.continue({ postData: JSON.stringify({ ...body, context: { ...body.context,
      materialId: material.id, materialRevision: 7, materialVersionMode: 'historical', attachments: [
        { id: 'item23-picked', kind: 'selection', title: '历史选段', text: excerpt, materialId: material.id, materialRevision: 3, unsaved: false },
      ],
    } }) });
  });
  await startChat(page, request);
  const instruction = `请将 [item23-dispatch] [item23-selection] 交给 Codex，并续接原会话 ${target.sessionId}。\n${'这里是实际冻结交代。'.repeat(56)}请核对五百字之后的末尾。`;
  const pending = await readPending(page, instruction);
  const route = planApi + '/' + pending.planId;
  expect(pending.preview.brief.attachments).toMatchObject([{ id: material.id, selectionId: 'item23-picked', revision: 3, content: excerpt }]);
  expect(pending.preview.continuation).toMatchObject({ sessionId: target.sessionId, nativeThreadId: target.threadId, registeredCwd: target.cwd });
  expect(await db.workRequest.count()).toBe(0);
  expect(await db.harnessDispatch.count()).toBe(0);
  const submitted: unknown[] = [];
  page.on('request', outgoing => {
    if (new URL(outgoing.url()).pathname === route + '/authorize') submitted.push(outgoing.postDataJSON());
  });

  await card(page).getByText('查看完整派发详情', { exact: true }).click();
  await expect(card(page)).toContainText('工作目录：' + target.cwd);
  await expect(card(page)).toContainText('历史合成资料 · 冻结版本 3');
  await expect(card(page)).toContainText('原生线程：' + target.threadId);
  await expect(card(page)).toContainText(pending.preview.sendText, { useInnerText: false });
  expect(pending.preview.sendText).not.toMatch(/不应发送的前缀|不应发送的后缀|第七版/);
  await input(page).fill(draft);
  await confirm(page).dispatchEvent('click');
  expect(submitted).toEqual([]);

  const confirmation = { conversationId: pending.conversationId, planHash: pending.planHash };
  const missingCsrf = await request.post(api + route + '/authorize', { headers: { 'X-CSRF-Token': '' }, data: confirmation });
  expect(missingCsrf.status()).toBe(403);
  expect(await db.workRequest.count()).toBe(0);
  const response = page.waitForResponse(result => new URL(result.url()).pathname === route + '/authorize');
  await confirm(page).click();
  const authorized = await data<{ workRequestId: string }>(await response);
  expect(submitted).toEqual([confirmation]);
  expect(await db.workRequest.count()).toBe(1);
  expect(await db.harnessDispatch.count()).toBe(1);
  const replay = await data<{ workRequestId: string }>(await request.post(api + route + '/authorize', { data: confirmation }));
  expect(replay.workRequestId).toBe(authorized.workRequestId);

  let commandId = '';
  await expect.poll(async () => {
    const { harness } = await target.lease();
    const send = harness?.commands.find(item => item.command.operation === 'send');
    if (!send || send.command.operation !== 'send') return '';
    expect(harness?.sessionId).toBe(target.sessionId);
    commandId = send.command.commandId;
    return send.command.text;
  }).toBe(pending.preview.sendText);
  await target.sync({ type: 'receipt', commandId, status: 'accepted' });
  await expect(card(page).getByText('Harness 已受理', { exact: true })).toBeVisible();
  await expect(card(page)).toContainText('原命令：' + commandId);
  await expect(input(page)).toHaveValue(draft);

  await page.reload();
  await expect(card(page).getByText('Harness 已受理', { exact: true })).toBeVisible();
  await expect(confirm(page)).toHaveCount(0);
  await expect(input(page)).toHaveValue(draft);
  const laterLease = await target.lease();
  expect(laterLease.harness?.commands ?? []).toEqual([]);
  expect(await db.harnessCommand.count({ where: { sessionId: target.sessionId } })).toBe(1);
  expect(await db.workRequest.count({ where: { tracking: 'activity' } })).toBe(0);
  await card(page).getByRole('button', { name: '打开 Harness 会话' }).click();
  await expect(page.getByRole('region', { name: '会话详情' })).toBeVisible();

  await testInfo.attach('wired-receipt', { contentType: 'application/json', body: JSON.stringify({
    planStatus: pending.status, authorizationPostCount: submitted.length, sameWorkRequestId: replay.workRequestId === authorized.workRequestId,
    sameNativeSession: target.sessionId, sameCommand: commandId, excerptRevision: 3, frozenBodyLength: pending.preview.sendText.length,
  }) });
});

test('real plan rejects other conversation, drift and stale readback while retaining the original draft', async ({ page, request }, testInfo) => {
  const target = await fixture(request, testInfo.outputPath(), false);
  await startChat(page, request);
  const pending = await readPending(page, '请将 [item23-dispatch] 交给本机 Codex 执行。');
  const route = planApi + '/' + pending.planId;
  expect((await request.get(api + route + '?conversationId=not-the-original')).status()).toBe(404);
  await expect(confirm(page)).toBeVisible();
  await input(page).fill(draft);
  await db.projectLocation.update({ where: { id: target.location.id }, data: { path: join(target.cwd, 'repointed') } });
  // The mounted view still has the old proof. The server independently rejects it even if the
  // browser poll catches the change before the user can click.
  const stale = await request.post(api + route + '/authorize', { data: { conversationId: pending.conversationId, planHash: pending.planHash } });
  expect(stale.status()).toBe(409);
  expect((await stale.json()).code).toBe('DISPATCH_PLAN_CHANGED');
  const localized = await request.get(api + route + '?conversationId=' + pending.conversationId, {
    headers: { 'X-Dovun-Language': 'en' },
  });
  expect(localized.status()).toBe(409);
  expect(await localized.json()).toMatchObject({
    code: 'DISPATCH_PLAN_CHANGED', error: 'The source, attachments, target, or original session changed. Request a new plan',
  });
  await expect(card(page).getByRole('alert')).toHaveText('暂时读不到派发方案。');
  await expect(confirm(page)).toHaveCount(0);
  await expect(card(page).getByText('查看完整派发详情')).toHaveCount(0);
  await expect(input(page)).toHaveValue(draft);
  expect(await db.workRequest.count()).toBe(0);
  expect(await db.harnessDispatch.count()).toBe(0);
  expect(await db.harnessCommand.count()).toBe(0);
});

test('real work activity focuses the exact message and the previous conversation keeps its own draft', async ({ page, request }, testInfo) => {
  const target = await fixture(request, testInfo.outputPath(), false);
  const makeConversation = () => db.conversation.create({ data: { identityId: 'work', createdAt: now(), updatedAt: now() } });
  const old = await makeConversation();
  const source = await makeConversation();
  await db.message.create({ data: { conversationId: old.id, content: '已有原会话正文', role: 'user', createdAt: now() } });
  const exact = await db.message.create({ data: { conversationId: source.id, content: '活动绑定的确切消息', role: 'user', createdAt: now() } });
  await db.message.create({ data: { conversationId: source.id, content: '同会话的另一条消息', role: 'user', createdAt: now() } });
  await data(await request.post(api + '/api/v1/work-activities', { data: {
    requestId: randomUUID(), source: { kind: 'conversation', conversationId: source.id, messageId: exact.id },
    brief: { instruction: exact.content, scope: '', acceptance: '' },
    target: { nodeId: target.node.id, locationId: target.location.id, harness: 'codex' },
  } }));
  await page.addInitScript(id => {
    if (!localStorage.getItem('dovun.conversationId')) localStorage.setItem('dovun.conversationId', id);
  }, old.id);
  await page.goto('/#/chat');
  await expect(assistant(page)).toContainText('已有原会话正文');
  await input(page).fill(draft);
  await page.evaluate(() => { window.location.hash = '/runs?tab=activities'; });
  const activity = page.getByRole('tabpanel', { name: '工作活动' });
  await activity.getByRole('button', { name: /活动绑定的确切消息/ }).click();
  await activity.getByRole('button', { name: '打开原会话' }).click();
  const exactRow = assistant(page).locator('[data-chat-message="' + exact.id + '"]');
  await expect(exactRow).toBeVisible();
  await expect(exactRow).toBeInViewport();
  await expect(exactRow).toBeFocused();
  await expect(input(page)).toHaveValue('');
  await page.goBack();
  await expect(activity).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/chat$/);
  await (await assistantHeaderAction(page, '历史对话')).click();
  await page.getByRole('button', { name: /^已有原会话正文/ }).click();
  await expect(assistant(page)).toContainText('已有原会话正文');
  await expect(input(page)).toHaveValue(draft);
  expect(await db.workRequest.count({ where: { tracking: 'activity' } })).toBe(1);
  expect(await db.harnessDispatch.count()).toBe(0);
});
