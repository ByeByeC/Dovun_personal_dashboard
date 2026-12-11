import { createHash } from 'node:crypto';
import { expect, test, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const stamp = '2026-12-10T06:00:00.000Z';
const conversationId = 'plan-chat';
const messageId = 'plan-source-message';
const assistantId = 'planning-assistant-message';
const operationId = 'dispatch-' + createHash('sha256').update(`${conversationId}\0${messageId}`).digest('hex').slice(0, 40);
const sessionId = 'explicit-native-session';
const instruction = `请核对原会话 ${sessionId} 中的工作。\n${'这是必须能展开核对的原始交代。'.repeat(42)}\n核对完整正文的末尾。`;
const root = '/api/v1/work-dispatch-plans/owner-plan';
const recentDraft = '授权旁边保留这段尚未发送的草稿';
const target = {
  nodeId: 'mac-node', nodeName: '真实目标电脑', locationId: 'work-location', projectName: '真实目标项目',
  path: '/synthetic/authorized/project', harness: 'codex', label: '真实目标电脑 · 真实目标项目',
};
const part = {
  schemaVersion: 1, type: 'harness_dispatch', id: 'original-plan-card', planId: 'owner-plan', requestId: operationId,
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

async function mockNormalConversation(page: Page, options: { initiallyProposed?: boolean; attachments?: boolean; expired?: boolean } = {}) {
  let proposed = Boolean(options.initiallyProposed);
  let workRequestId: string | null = null;
  let denied = false;
  const writes: string[] = [];
  const reads: string[] = [];
  const expiresAt = new Date(Date.now() + (options.expired ? -60_000 : 120_000)).toISOString();
  const args = { sessionId, scope: '核对现有记录', acceptance: '保留原数据', ...(options.attachments ? { materialIds: ['selected-document'] } : {}) };
  const history = [
    { ...row(messageId, instruction, 'user'), ...(options.attachments ? { context: { schemaVersion: 3, materialId: 'selected-document', materialRevision: 7,
      attachments: [{ id: 'selected-reference', materialId: 'selected-document', unsaved: false, title: '选中的资料', text: '选中的资料引用' }],
    } } : {}) },
    { ...row(assistantId, '这里是方案。', 'assistant'), partsJson: JSON.stringify([part]),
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
    reads.push('plan');
    if (denied) return route.fulfill({ status: 403, json: { error: 'Revoked plan access' } });
    const status = workRequestId ? 'used' : options.expired ? 'expired' : 'pending';
    return route.fulfill({ json: { data: { planId: part.planId, operationId, status, expiresAt, workRequestId } } });
  });
  await page.route(isPath(root + '/authorize'), route => {
    writes.push(route.request().method() + ' authorize');
    workRequestId = 'confirmed-work';
    // The action took effect but its response did not reach the page.
    return route.abort('failed');
  });
  await page.route(isPath('/api/v1/work-requests/confirmed-work'), route => route.fulfill({ json: { data: {
    id: 'confirmed-work', requestId: operationId, tracking: 'direct', sourceKind: 'conversation', sourceConversationId: conversationId,
    sourceMessageId: messageId, target, brief: { instruction, scope: args.scope, acceptance: args.acceptance, attachments: [] }, attempts: [{ sessionId }],
  } } }));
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
  return { writes, reads, deny: () => { denied = true; } };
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

test('a selected attachment shows its original reference version and holds authorization while the frozen version is unavailable', async ({ page }) => {
  const fixture = await mockNormalConversation(page, { initiallyProposed: true, attachments: true });
  await page.goto('/#/chat');
  await card(page).getByText('查看完整派发详情', { exact: true }).click();
  await expect(card(page)).toContainText('选中的资料 · 聊天引用版本 7');
  await expect(card(page)).toContainText('派发方案尚未提供实际冻结的附件版本');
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

test('an expired plan stays visible as expired and offers no authorization', async ({ page }) => {
  const fixture = await mockNormalConversation(page, { initiallyProposed: true, expired: true });
  await page.goto('/#/chat');
  await expect(card(page).getByText('方案已过期', { exact: true })).toBeVisible();
  await expect(card(page).getByRole('button', { name: '交给 Harness', exact: true })).toHaveCount(0);
  expect(fixture.writes).toEqual([]);
});
