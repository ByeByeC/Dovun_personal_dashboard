import { randomUUID } from 'node:crypto';
import { test, expect } from './fixtures.js';
import { resetE2eDatabase, e2eDatabase } from './database.js';
import { assistantHeaderAction } from './assistant-toolbar.js';

async function send(page: import('@playwright/test').Page, text: string) {
  const panel = page.getByTestId('ai-assistant');
  await panel.getByLabel('向 AI 提问').fill(text);
  await panel.getByRole('button', { name: '发送', exact: true }).click();
}
async function expandLastProcess(page: import('@playwright/test').Page) {
  const process = page.getByTestId('ai-assistant').getByTestId('assistant-process').filter({ visible: true }).last();
  await process.locator(':scope > summary').click();
  return process;
}
async function openHistory(page: import('@playwright/test').Page, title: string) {
  await (await assistantHeaderAction(page, '历史对话')).click();
  await page.getByRole('dialog').getByRole('button', { name: new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).click();
}

test('per-run graph activity survives switching, reopen, retry and legacy history', async ({ page, request }) => {
  await resetE2eDatabase();
  expect((await request.patch(`${process.env.E2E_API_URL}/api/settings`, { data: { baseUrl: `http://127.0.0.1:${process.env.E2E_MOCK_PORT}/v1`, model: 'mock-model', apiKey: 'g137-synthetic' } })).ok()).toBe(true);
  const created = await request.post(`${process.env.E2E_API_URL}/api/v1/knowledge/memories`, {
    data: { topicId: null, title: '图谱验收报销负责人', content: '小王负责图谱验收报销接口', kind: 'fact', reason: 'item137 synthetic', labels: ['小王'] },
  });
  expect(created.ok(), await created.text()).toBe(true);

  // A legacy run has an ordinary read but no graph_activity evidence.
  const legacyId = `g137-legacy-${randomUUID()}`;
  await e2eDatabase.conversation.create({ data: { id: legacyId, identityId: 'work', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' } });
  await e2eDatabase.message.create({ data: { id: `${legacyId}-user`, conversationId: legacyId, role: 'user', content: 'g137 legacy unrecorded', status: 'completed', createdAt: '2026-12-01T00:00:00.000Z' } });
  await e2eDatabase.message.create({ data: { id: `${legacyId}-assistant`, conversationId: legacyId, role: 'assistant', content: '旧回答', status: 'completed', toolCalls: JSON.stringify([{ id: 'legacy-read', type: 'function', function: { name: 'read_app_knowledge', arguments: '{}' } }]), partsJson: JSON.stringify([{ type: 'assistant_citations', runId: `${legacyId}-run`, sources: [] }]), createdAt: '2026-12-01T00:00:01.000Z' } });
  await e2eDatabase.message.create({ data: { id: `${legacyId}-tool`, conversationId: legacyId, role: 'tool', content: JSON.stringify({ toolName: 'read_app_knowledge', success: true, data: { items: [] } }), status: 'completed', toolCallId: 'legacy-read', createdAt: '2026-12-01T00:00:02.000Z' } });

  await e2eDatabase.message.create({ data: { id: `${legacyId}-text`, conversationId: legacyId, role: 'assistant', content: '旧纯文本回答', status: 'completed', createdAt: '2026-12-01T00:00:03.000Z' } });

  await page.goto('/#/chat');
  await send(page, '[g137-graph] 查询小王');
  await expect(page.getByText('图谱验收回答', { exact: false })).toBeVisible({ timeout: 15_000 });
  const success = await expandLastProcess(page);
  await expect(success.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expect(success.getByTestId('graph-automatic-status')).toHaveText('自动召回：未使用图谱');
  await expect(success.getByTestId('graph-attempts').locator('li')).toHaveCount(2);
  await expect(page.getByTestId('ai-assistant').getByTestId('assistant-sources')).toBeVisible();

  const conversations = await (await request.get(`${process.env.E2E_API_URL}/api/conversations?identityId=work`)).json();
  const current = conversations.data.items.find((item: { title: string }) => item.title.includes('[g137-graph] 查询小王'));
  const publicSnapshot = await (await request.get(`${process.env.E2E_API_URL}/api/conversations/${current.id}/snapshot?limit=40`)).json();
  const graphToolRow = publicSnapshot.data.messages.find((message: { role: string; content: string }) => message.role === 'tool' && message.content.includes('graph_read'));
  expect(graphToolRow.content).toContain('"matched":2');
  expect(graphToolRow.content).not.toContain('小王');
  expect(graphToolRow.content).not.toContain('edges');
  const graphCaller = publicSnapshot.data.messages.find((message: { role: string; toolCalls?: string }) => message.role === 'assistant' && message.toolCalls?.includes('graph_read'));
  expect(graphCaller.toolCalls).toContain('"arguments":"{}"');
  expect(graphCaller.toolCalls).not.toContain('小王');

  await (await assistantHeaderAction(page, '新对话')).click();
  await send(page, '[g137-graph:miss] 查询不存在');
  await expect(page.getByText('图谱没有找到这一项。', { exact: true })).toBeVisible({ timeout: 15_000 });
  const miss = await expandLastProcess(page);
  await expect(miss.getByTestId('graph-active-status')).toHaveText('主动查询：未命中（1 次）');
  await expect(miss.getByTestId('graph-automatic-status')).toHaveText('自动召回：未使用图谱');

  // Switch back to the successful run; its status must not be replaced by the miss.
  await openHistory(page, '[g137-graph] 查询小王');
  const reopenedSuccess = await expandLastProcess(page);
  await expect(reopenedSuccess.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await page.reload();
  const reloadedSuccess = await expandLastProcess(page);
  await expect(reloadedSuccess.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expect(reloadedSuccess.getByTestId('graph-attempts').locator('li')).toHaveCount(2);

  // The graph read succeeds, the follow-up model request fails once, and retry creates a distinct run.
  await (await assistantHeaderAction(page, '新对话')).click();
  await send(page, '[g137-graph:retry] 查询小王');
  await expect(page.getByText('模型服务错误：502', { exact: true })).toBeVisible({ timeout: 15_000 });
  const failed = await expandLastProcess(page);
  await expect(failed.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await send(page, '[g137-graph:retry] 查询小王');
  await expect(page.getByText('图谱验收回答', { exact: false })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('ai-assistant').getByTestId('assistant-process').filter({ visible: true })).toHaveCount(2);
  const retried = await expandLastProcess(page);
  await expect(retried.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expect(retried.getByTestId('graph-attempts').locator('li')).toHaveCount(2);

  await (await assistantHeaderAction(page, '新对话')).click();
  await send(page, '[g137-graph:block] 查询小王');
  const blocked = await expandLastProcess(page);
  await expect(blocked.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）', { timeout: 15_000 });
  await expect(blocked.getByTestId('graph-attempts').locator('li')).toHaveCount(2);
  await expect(page.getByText('图谱验收回答', { exact: false })).toHaveCount(0);
  expect((await request.post(`http://127.0.0.1:${process.env.E2E_MOCK_PORT}/g137/release`)).ok()).toBe(true);
  await expect(page.getByText('图谱验收回答', { exact: false })).toBeVisible({ timeout: 15_000 });
  await page.reload();
  const released = await expandLastProcess(page);
  await expect(released.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expect(released.getByTestId('graph-attempts').locator('li')).toHaveCount(2);

  await openHistory(page, '[g137-graph:miss] 查询不存在');
  const switchedMiss = await expandLastProcess(page);
  await expect(switchedMiss.getByTestId('graph-active-status')).toHaveText('主动查询：未命中（1 次）');
  await openHistory(page, 'g137 legacy unrecorded');
  const legacy = await expandLastProcess(page);
  await expect(legacy.getByTestId('graph-active-status')).toHaveText('主动查询：未记录');
  await expect(legacy.getByTestId('graph-automatic-status')).toHaveText('自动召回：未记录');

  // English, dark mode and a narrow viewport retain the same evidence without raw graph content.
  await page.evaluate(() => { localStorage.setItem('dovun.language', 'en'); document.documentElement.classList.add('dark'); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const english = await expandLastProcess(page);
  await expect(english.getByTestId('graph-active-status')).toHaveText('Active query: unrecorded');
  await expect(english.getByTestId('graph-automatic-status')).toHaveText('Automatic recall: unrecorded');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('graph-activity-dark-mobile.png'), fullPage: true });
});
