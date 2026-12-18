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
async function expectSingleGraphTool(process: import('@playwright/test').Locator, preview = '图谱返回 2 项') {
  const rows = process.locator('.assistant-process-step').filter({ hasText: '查询关系图' });
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(preview);
  await expect(rows).not.toContainText('没有返回结果');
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
  await expectSingleGraphTool(success);
  await expect(page.getByTestId('ai-assistant').getByTestId('assistant-sources')).toBeVisible();

  const conversations = await (await request.get(`${process.env.E2E_API_URL}/api/conversations?identityId=work`)).json();
  const current = conversations.data.items.find((item: { title: string }) => item.title.includes('[g137-graph] 查询小王'));
  const publicSnapshot = await (await request.get(`${process.env.E2E_API_URL}/api/conversations/${current.id}/snapshot?limit=40`)).json();
  const graphToolRow = publicSnapshot.data.messages.find((message: { role: string; content: string }) => message.role === 'tool' && message.content.includes('graph_read'));
  expect(graphToolRow.content).toContain('"matched":2');
  expect(graphToolRow.content).not.toContain('小王');
  expect(graphToolRow.content).not.toContain('edges');
  expect(graphToolRow.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
  expect(graphToolRow.toolCallId).toBe(graphToolRow.id);
  expect(JSON.parse(graphToolRow.content).toolCallId).toBe(graphToolRow.toolCallId);
  expect(publicSnapshot.data.contextStats.toolResults.some((result: { toolCallId: string | null }) => result.toolCallId === graphToolRow.toolCallId)).toBe(true);
  const graphCaller = publicSnapshot.data.messages.find((message: { role: string; toolCalls?: string }) => message.role === 'assistant' && message.toolCalls?.includes('graph_read'));
  expect(graphCaller.toolCalls).toContain('"arguments":"{}"');
  expect(graphCaller.toolCalls).not.toContain('小王');
  expect(JSON.parse(graphCaller.toolCalls).find((call: { function: { name: string } }) => call.function.name === 'graph_read').id).toBe(graphToolRow.toolCallId);
  expect(JSON.stringify(publicSnapshot.data)).not.toContain('g137-graph-call-小王');
  const runIds = Object.keys(publicSnapshot.data.watermarks);
  expect(runIds).toHaveLength(1);
  const publicEvents = await (await request.get(`${process.env.E2E_API_URL}/api/agent/runs/${runIds[0]}/events`)).json();
  expect(JSON.stringify(publicEvents.data)).not.toContain('g137-graph-call-小王');
  const publicCall = publicEvents.data.find((event: { type: string }) => event.type === 'tool_call');
  const publicResult = publicEvents.data.find((event: { type: string }) => event.type === 'tool_result');
  expect(publicCall.data.toolCallId).toBe(graphToolRow.toolCallId);
  expect(publicResult.data.toolCallId).toBe(graphToolRow.toolCallId);
  expect(publicEvents.data.some((event: { type: string; data: { contextStats?: { toolResults?: Array<{ toolCallId: string | null }> } } }) => event.type === 'context_stats' && event.data.contextStats?.toolResults?.some(result => result.toolCallId === graphToolRow.toolCallId))).toBe(true);

  await (await assistantHeaderAction(page, '新对话')).click();
  await send(page, '[g137-graph:miss] 查询不存在');
  await expect(page.getByText('图谱没有找到这一项。', { exact: true })).toBeVisible({ timeout: 15_000 });
  const miss = await expandLastProcess(page);
  await expect(miss.getByTestId('graph-active-status')).toHaveText('主动查询：未命中（1 次）');
  await expect(miss.getByTestId('graph-automatic-status')).toHaveText('自动召回：未使用图谱');
  await expectSingleGraphTool(miss, '图谱返回 0 项');

  // Switch back to the successful run; its status must not be replaced by the miss.
  await openHistory(page, '[g137-graph] 查询小王');
  const reopenedSuccess = await expandLastProcess(page);
  await expect(reopenedSuccess.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expectSingleGraphTool(reopenedSuccess);
  await page.reload();
  const reloadedSuccess = await expandLastProcess(page);
  await expect(reloadedSuccess.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expect(reloadedSuccess.getByTestId('graph-attempts').locator('li')).toHaveCount(2);
  await expectSingleGraphTool(reloadedSuccess);

  // The graph read succeeds, the follow-up model request fails once, and retry creates a distinct run.
  await (await assistantHeaderAction(page, '新对话')).click();
  await send(page, '[g137-graph:retry] 查询小王');
  await expect(page.getByText('模型服务错误：502', { exact: true })).toBeVisible({ timeout: 15_000 });
  const failed = await expandLastProcess(page);
  await expect(failed.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expectSingleGraphTool(failed);
  await send(page, '[g137-graph:retry] 查询小王');
  await expect(page.getByText('图谱验收回答', { exact: false })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('ai-assistant').getByTestId('assistant-process').filter({ visible: true })).toHaveCount(2);
  const retried = await expandLastProcess(page);
  await expect(retried.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expect(retried.getByTestId('graph-attempts').locator('li')).toHaveCount(2);
  await expectSingleGraphTool(retried);

  await (await assistantHeaderAction(page, '新对话')).click();
  await send(page, '[g137-graph:block] 查询小王');
  const blocked = await expandLastProcess(page);
  await expect(blocked.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）', { timeout: 15_000 });
  await expect(blocked.getByTestId('graph-attempts').locator('li')).toHaveCount(2);
  await expectSingleGraphTool(blocked);
  await expect(page.getByText('图谱验收回答', { exact: false })).toHaveCount(0);
  expect((await request.post(`http://127.0.0.1:${process.env.E2E_MOCK_PORT}/g137/release`)).ok()).toBe(true);
  await expect(page.getByText('图谱验收回答', { exact: false })).toBeVisible({ timeout: 15_000 });
  await page.reload();
  const released = await expandLastProcess(page);
  await expect(released.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expect(released.getByTestId('graph-attempts').locator('li')).toHaveCount(2);
  await expectSingleGraphTool(released);

  await openHistory(page, '[g137-graph:miss] 查询不存在');
  const switchedMiss = await expandLastProcess(page);
  await expect(switchedMiss.getByTestId('graph-active-status')).toHaveText('主动查询：未命中（1 次）');
  await openHistory(page, 'g137 legacy unrecorded');
  const legacy = await expandLastProcess(page);
  await expect(legacy.getByTestId('graph-active-status')).toHaveText('主动查询：未记录');
  await expect(legacy.getByTestId('graph-automatic-status')).toHaveText('自动召回：未记录');

  // English and a narrow viewport retain the same evidence without raw graph content.
  await page.evaluate(() => { localStorage.setItem('dovun.language', 'en'); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const english = await expandLastProcess(page);
  await expect(english.getByTestId('graph-active-status')).toHaveText('Active query: unrecorded');
  await expect(english.getByTestId('graph-automatic-status')).toHaveText('Automatic recall: unrecorded');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('graph-activity-english-mobile.png'), fullPage: true });
});

test('graph readback stays redacted in live and replayed browser views while non-graph sources remain intact', async ({ page, request }) => {
  await resetE2eDatabase();
  expect((await request.patch(`${process.env.E2E_API_URL}/api/settings`, { data: { baseUrl: `http://127.0.0.1:${process.env.E2E_MOCK_PORT}/v1`, model: 'mock-model', apiKey: 'g137-synthetic' } })).ok()).toBe(true);
  const created = await request.post(`${process.env.E2E_API_URL}/api/v1/knowledge/memories`, {
    data: { topicId: null, title: '图谱回读隐私', content: '小王负责图谱回读机密正文', kind: 'fact', reason: 'item137 synthetic', labels: ['小王'] },
  });
  expect(created.ok(), await created.text()).toBe(true);

  await page.goto('/#/chat');
  await send(page, '[g137-graph:context] 查询小王');
  await expect(page.getByText('图谱回读回答', { exact: false })).toBeVisible({ timeout: 15_000 });
  const live = await expandLastProcess(page);
  await expect(live.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expectSingleGraphTool(live);
  await expect(live.locator('.assistant-process-step').filter({ hasText: '回读对话原文' })).toHaveCount(1);
  await expect(page.getByTestId('ai-assistant').getByTestId('assistant-sources')).toBeVisible();

  const conversations = await (await request.get(`${process.env.E2E_API_URL}/api/conversations?identityId=work`)).json();
  const current = conversations.data.items.find((item: { title: string }) => item.title.includes('[g137-graph:context] 查询小王'));
  const snapshotResponse = await request.get(`${process.env.E2E_API_URL}/api/conversations/${current.id}/snapshot?limit=40`);
  expect(snapshotResponse.ok()).toBe(true);
  const snapshot = (await snapshotResponse.json()).data;
  expect(JSON.stringify(snapshot)).not.toContain('小王负责图谱回读机密正文');
  expect(JSON.stringify(snapshot)).not.toContain('g137-graph-call-小王');
  expect(JSON.stringify(snapshot)).not.toContain('g137-read-call-小王');
  const readRow = snapshot.messages.find((message: { role: string; content: string }) => message.role === 'tool' && message.content.includes('read_context_source'));
  expect(readRow.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
  expect(readRow.toolCallId).not.toBe('g137-read-call-小王');
  expect(JSON.parse(readRow.content)).toMatchObject({ toolName: 'read_context_source', toolCallId: readRow.toolCallId, data: { redacted: true } });
  expect(JSON.parse(readRow.content).data.content).toBeUndefined();
  expect(snapshot.messages.some((message: { citationSources?: Array<{ kind: string; id: string }> }) => message.citationSources?.some(source => source.kind === 'memory'))).toBe(true);
  const runIds = Object.keys(snapshot.watermarks);
  expect(runIds).toHaveLength(1);
  const eventsResponse = await request.get(`${process.env.E2E_API_URL}/api/agent/runs/${runIds[0]}/events`);
  expect(eventsResponse.ok()).toBe(true);
  const events = (await eventsResponse.json()).data;
  expect(JSON.stringify(events)).not.toContain('小王负责图谱回读机密正文');
  expect(JSON.stringify(events)).not.toContain('g137-graph-call-小王');
  expect(JSON.stringify(events)).not.toContain('g137-read-call-小王');
  const readResult = events.find((event: { type: string; data: { toolName?: string } }) => event.type === 'tool_result' && event.data.toolName === 'read_context_source');
  expect(readResult.data.toolCallId).toBe(readRow.toolCallId);
  expect(readResult.data.result).toMatchObject({ success: true, data: { redacted: true } });
  expect(readResult.data.result.data.content).toBeUndefined();

  await page.reload();
  const replayed = await expandLastProcess(page);
  await expect(replayed.getByTestId('graph-active-status')).toHaveText('主动查询：有结果（1 次，2 项）');
  await expect(replayed.getByTestId('graph-attempts').locator('li')).toHaveCount(3);
  await expectSingleGraphTool(replayed);
  await expect(replayed.locator('.assistant-process-step').filter({ hasText: '回读对话原文' })).toHaveCount(1);
  expect(await page.getByTestId('ai-assistant').innerText()).not.toContain('小王负责图谱回读机密正文');

  // A non-graph read_context_source keeps its content and uses the same safe public pairing ID.
  await (await assistantHeaderAction(page, '新对话')).click();
  await send(page, '[g137-plain] 普通回读请求原文');
  await expect(page.getByText('普通来源已回读。', { exact: true })).toBeVisible({ timeout: 15_000 });
  const plainProcess = await expandLastProcess(page);
  await expect(plainProcess.getByTestId('graph-active-status')).toHaveText('主动查询：未调用');
  await expect(plainProcess.locator('.assistant-process-step').filter({ hasText: '回读对话原文' })).toHaveCount(1);
  const plainList = await (await request.get(`${process.env.E2E_API_URL}/api/conversations?identityId=work`)).json();
  const plainConversation = plainList.data.items.find((item: { title: string }) => item.title.includes('[g137-plain] 普通回读请求原文'));
  const plainSnapshot = (await (await request.get(`${process.env.E2E_API_URL}/api/conversations/${plainConversation.id}/snapshot?limit=40`)).json()).data;
  expect(plainSnapshot.messages.find((message: { role: string; content: string }) => message.role === 'tool' && message.content.includes('get_time')).toolCallId).toBe('g137-plain-time');
  expect(JSON.stringify(plainSnapshot)).not.toContain('g137-plain-read');
  const plainRow = plainSnapshot.messages.find((message: { role: string; content: string }) => message.role === 'tool' && message.content.includes('read_context_source'));
  expect(plainRow.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
  const plainBody = JSON.parse(plainRow.content);
  expect(plainBody.toolCallId).toBe(plainRow.toolCallId);
  expect(typeof plainBody.data.content).toBe('string');
  expect(plainBody.data.content).toContain('get_time');
  expect(plainBody.data.redacted).toBeUndefined();
  const plainRunId = Object.keys(plainSnapshot.watermarks)[0];
  const plainEvents = (await (await request.get(`${process.env.E2E_API_URL}/api/agent/runs/${plainRunId}/events`)).json()).data;
  expect(JSON.stringify(plainEvents)).not.toContain('g137-plain-read');
  const plainResult = plainEvents.find((event: { type: string; data: { toolName?: string } }) => event.type === 'tool_result' && event.data.toolName === 'read_context_source');
  expect(plainResult.data.toolCallId).toBe(plainRow.toolCallId);
  expect(plainResult.data.result.data.content).toBe(plainBody.data.content);
});
