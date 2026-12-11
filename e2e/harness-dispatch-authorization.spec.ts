import { createHash } from 'node:crypto';
import { expect, test, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const stamp = '2026-12-10T06:00:00.000Z';
const conversationId = 'plan-chat';
const messageId = 'plan-source-message';
const assistantId = 'planning-assistant-message';
const runId = 'plan-source-run';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const operationId = 'dispatch-' + digest(`${conversationId}\0${messageId}`).slice(0, 40);
const sessionId = 'explicit-native-session';
const instruction = `请续接原会话 ${sessionId} 并核对工作。\n${'这是必须能展开核对的原始交代。'.repeat(42)}\n核对完整正文的末尾。`;
const root = '/api/v1/work-dispatch-plans/owner-plan';
const recentDraft = '授权旁边保留这段尚未发送的草稿';
const target = {
  nodeId: 'mac-node', nodeName: '真实目标电脑', locationId: 'work-location', projectName: '真实目标项目',
  path: '/synthetic/authorized/project', registeredCwd: '/synthetic/authorized/project',
  kind: 'project', projectId: 'target-project', pairingRevision: 3, harness: 'codex', label: '真实目标电脑 · 真实目标项目',
};
const part = {
  schemaVersion: 1, type: 'harness_dispatch', id: 'original-plan-card', planId: 'owner-plan', conversationId, requestId: operationId,
  targetLabel: target.label, instruction: instruction.slice(0, 500), status: 'pending_authorization',
};
const isPath = (path: string) => (url: URL) => url.pathname === path;
const card = (page: Page) => page.getByTestId('harness-dispatch-card');
const composer = (page: Page) => page.getByRole('textbox', { name: '向 AI 提问' });
const row = (id: string, content: string, role: string) => ({ id, role, content, status: 'completed', createdAt: stamp });
const native = () => ({
  status: 'accepted', source: 'harness_command', attemptId: 'same-attempt', sessionId, commandId: 'same-command',
  epoch: 1, commandStatus: 'accepted', updatedAt: stamp,
});

test.beforeEach(resetE2eDatabase);
test.afterAll(() => e2eDatabase.$disconnect());

async function mockNormalConversation(page: Page, options: { initiallyProposed?: boolean; selection?: 'match' | 'drift'; expired?: boolean } = {}) {
  let proposed = Boolean(options.initiallyProposed);
  let workRequestId: string | null = null;
  let denied = false;
  let drifted = false;
  const writes: string[] = [];
  const expiresAt = new Date(Date.now() + (options.expired ? -60_000 : 120_000)).toISOString();
  const planHash = 'a'.repeat(64);
  const selection = { id: 'original-selection', kind: 'selection', materialId: 'selected-document', materialRevision: 3,
    title: '选中的资料', text: '实际精确冻结的选段', unsaved: false };
  const scope = { kind: 'all' };
  const context = { schemaVersion: 3, page: 'chat', scope, mode: 'follow', identityId: 'work', label: 'Dovun 工作助手',
    section: null, taskId: null, taskRevision: null, taskFilter: null, timeZone: 'UTC', referencedApprovalId: null,
    materialId: options.selection ? selection.materialId : null, materialRevision: options.selection ? 7 : null,
    materialVersionMode: 'historical', selectedTaskIds: [], selectedMaterialIds: [], pageState: {},
    attachments: options.selection ? [selection] : [] };
  const args = { sessionId, scope: '核对现有记录', acceptance: '保留原数据', ...(options.selection ? { attachmentIds: [selection.id] } : {}) };
  const frozen = { type: 'material', id: selection.materialId, selectionId: selection.id, revision: options.selection === 'drift' ? 7 : 3,
    hash: 'b'.repeat(64), title: selection.title, content: selection.text };
  const preview = {
    source: { conversationId, messageId, runId, scope, contextMode: 'follow', taskId: null, binding: null,
      contentHash: digest(JSON.stringify({ content: instruction, createdAt: stamp, role: 'user' })) },
    target,
    continuation: { sessionId, nativeThreadId: 'verified-native-thread', registeredCwd: target.path, epoch: 1 },
    brief: { version: 1, instruction, scope: args.scope, acceptance: args.acceptance, attachments: options.selection ? [frozen] : [],
      truncated: false, capturedAt: stamp },
    sendText: instruction + '\n\n范围：核对现有记录\n\n验收：保留原数据' + (options.selection ? '\n\n【附件：选中的资料】\n' + selection.text : ''),
  };
  const history = [
    { ...row(messageId, instruction, 'user'), context },
    { ...row(assistantId, '这里是方案。', 'assistant'), runId, partsJson: JSON.stringify([part]),
      toolCalls: JSON.stringify([{ id: 'same-tool', function: { name: 'dispatch_harness', arguments: JSON.stringify(args) } }]) },
    { ...row('same-tool-result', JSON.stringify({ assistantMessageId: assistantId, success: true, data: {
      status: 'pending_authorization', planId: part.planId, instruction: part.instruction, target,
    } }), 'tool'), toolCallId: 'same-tool' },
  ];
  await page.addInitScript(id => { localStorage.setItem('dovun.conversationId', id); }, conversationId);
  await page.route(isPath('/api/settings'), route => route.fulfill({ json: { data: {
    model: 'synthetic-model', baseUrl: 'http://fixture.invalid', apiKeyConfigured: true, profiles: [],
  } } }));
  await page.route(isPath('/api/conversations/' + conversationId + '/snapshot'), route => route.fulfill({ json: { data: {
    identityId: 'work', messages: proposed ? history : [row('intro', '工作助手已打开', 'assistant')],
    approvals: [], watermarks: {}, activeRun: null,
  } } }));
  await page.route(isPath('/api/chat'), route => {
    writes.push('chat');
    proposed = true;
    return route.fulfill({ contentType: 'text/event-stream', body: 'event: done\ndata: ' + JSON.stringify({ conversationId }) + '\n\n' });
  });
  await page.route(isPath(root), route => {
    expect(new URL(route.request().url()).searchParams.get('conversationId')).toBe(conversationId);
    if (denied) return route.fulfill({ status: 403, json: { error: 'Revoked plan access' } });
    if (drifted) return route.fulfill({ status: 409, json: { code: 'DISPATCH_PLAN_CHANGED', error: 'Frozen target changed' } });
    const status = workRequestId ? 'used' : options.expired ? 'expired' : 'pending';
    return route.fulfill({ json: { data: { planId: part.planId, conversationId, workspaceId: 'isolated-local-workspace',
      operationId, status, expiresAt, workRequestId, planHash, preview: status === 'pending' ? preview : null } } });
  });
  await page.route(isPath(root + '/authorize'), route => {
    writes.push(route.request().method() + ' authorize');
    expect(route.request().postDataJSON()).toEqual({ conversationId, planHash });
    workRequestId = 'confirmed-work';
    // The action took effect but its response did not reach the page.
    return route.abort('failed');
  });
  await page.route(isPath('/api/v1/work-requests/confirmed-work/receipt'), route => {
    const receipt = native();
    return route.fulfill({ json: { data: { id: 'confirmed-work', requestId: operationId, tracking: 'direct', receipt,
      attempts: [{ id: receipt.attemptId, sessionId, commandId: receipt.commandId, receipt }],
    } } });
  });
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() !== 'GET' && /\/(work-activities|work-requests|tasks)(\/|$)/.test(url.pathname)) writes.push(url.pathname);
  });
  return { writes, deny: () => { denied = true; }, changeTarget: () => { drifted = true; } };
}

test('normal chat proposes without dispatch, then one trusted click recovers the same receipt without replaying or replacing the draft', async ({ page }) => {
  const fixture = await mockNormalConversation(page);
  await page.goto('/#/chat');
  await composer(page).fill(instruction);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(card(page).getByText('等待你确认', { exact: true })).toBeVisible();
  const authorize = card(page).getByRole('button', { name: '交给 Harness', exact: true });
  await expect(authorize).toBeVisible();
  await card(page).getByText('查看完整派发详情', { exact: true }).click();
  await expect(card(page)).toContainText('核对完整正文的末尾。');
  await expect(card(page)).toContainText('工作目录：/synthetic/authorized/project');
  await expect(card(page)).toContainText('续接原会话：' + sessionId);
  await expect(card(page)).toContainText('原生线程：verified-native-thread');
  await composer(page).fill(recentDraft);
  await authorize.dispatchEvent('click');
  expect(fixture.writes).toEqual(['chat']);
  await authorize.click();
  await expect(card(page).getByText('已记录授权', { exact: true })).toBeVisible();
  await expect(card(page).getByText('Harness 已受理', { exact: true })).toBeVisible();
  await expect(card(page).getByText('原命令：same-command', { exact: true })).toBeVisible();
  await expect(composer(page)).toHaveValue(recentDraft);
  await page.reload();
  await expect(card(page).getByText('Harness 已受理', { exact: true })).toBeVisible();
  await expect(composer(page)).toHaveValue(recentDraft);
  await expect(authorize).toHaveCount(0);
  expect(fixture.writes).toEqual(['chat', 'POST authorize']);

  const second = await page.context().newPage();
  try {
    // Model a second tab whose status read still reports pending after the first POST.
    const stale = await mockNormalConversation(second, { initiallyProposed: true });
    await second.goto('/#/chat');
    await expect(card(second).getByText('正在核对授权结果', { exact: true })).toBeVisible();
    await expect(card(second).getByRole('button', { name: '交给 Harness' })).toHaveCount(0);
    await composer(second).fill('第二个标签页自己的草稿');
    await expect(composer(page)).toHaveValue(recentDraft);
    expect(stale.writes).toEqual([]);
  } finally { await second.close(); }
});

test('the card displays the exact frozen selection revision rather than the surrounding material page revision', async ({ page }) => {
  const fixture = await mockNormalConversation(page, { initiallyProposed: true, selection: 'match' });
  await page.goto('/#/chat');
  await card(page).getByText('查看完整派发详情', { exact: true }).click();
  await expect(card(page)).toContainText('选中的资料 · 冻结版本 3');
  await expect(card(page)).toContainText('实际精确冻结的选段');
  await expect(card(page).getByRole('button', { name: '交给 Harness', exact: true })).toBeEnabled();
  expect(fixture.writes).toEqual([]);
});

test('a mismatched historical selection revision cannot be shown as reviewed or authorized', async ({ page }) => {
  const fixture = await mockNormalConversation(page, { initiallyProposed: true, selection: 'drift' });
  await page.goto('/#/chat');
  await expect(card(page)).toContainText('暂时无法核实原消息与派发详情。');
  await expect(card(page).getByText('查看完整派发详情')).toHaveCount(0);
  await expect(card(page).getByRole('button', { name: '交给 Harness', exact: true })).toHaveCount(0);
  expect(fixture.writes).toEqual([]);
});

test('a revoked proposal cannot be authorized from the original card', async ({ page }) => {
  const fixture = await mockNormalConversation(page, { initiallyProposed: true });
  await page.goto('/#/chat');
  const authorize = card(page).getByRole('button', { name: '交给 Harness', exact: true });
  await expect(authorize).toBeVisible();
  await composer(page).fill(recentDraft);
  fixture.deny();
  await authorize.click();
  await expect(card(page).getByRole('alert')).toHaveText('暂时读不到派发方案。');
  await expect(authorize).toHaveCount(0);
  await expect(card(page).getByText('查看完整派发详情')).toHaveCount(0);
  await expect(composer(page)).toHaveValue(recentDraft);
  expect(fixture.writes).toEqual([]);
});

test('target drift on the fresh GET hides the old preview and leaves the originating draft intact', async ({ page }) => {
  const fixture = await mockNormalConversation(page, { initiallyProposed: true });
  await page.goto('/#/chat');
  const authorize = card(page).getByRole('button', { name: '交给 Harness', exact: true });
  await expect(authorize).toBeVisible();
  await composer(page).fill(recentDraft);
  fixture.changeTarget();
  await authorize.click();
  await expect(card(page).getByRole('alert')).toHaveText('暂时读不到派发方案。');
  await expect(authorize).toHaveCount(0);
  await expect(card(page).getByText('查看完整派发详情')).toHaveCount(0);
  await expect(composer(page)).toHaveValue(recentDraft);
  expect(fixture.writes).toEqual([]);
});

test('an expired plan stays visible as expired and offers no authorization', async ({ page }) => {
  const fixture = await mockNormalConversation(page, { initiallyProposed: true, expired: true });
  await page.goto('/#/chat');
  await expect(card(page).getByText('方案已过期', { exact: true })).toBeVisible();
  await expect(card(page).getByRole('button', { name: '交给 Harness', exact: true })).toHaveCount(0);
  expect(fixture.writes).toEqual([]);
});
