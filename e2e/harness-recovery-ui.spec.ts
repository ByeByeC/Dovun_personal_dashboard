import { randomUUID } from 'node:crypto';
import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';
import { HARNESS_FEATURE, type HarnessSync } from '../server/src/node-agent/harness-protocol.js';
import { NODE_PROTOCOL_VERSION } from '../server/src/node-agent/protocol.js';

const api = process.env.E2E_API_URL ?? '';
const now = () => new Date().toISOString();

async function fixture(request: APIRequestContext) {
  const paired = await request.post(api + '/api/nodes', { data: { name: 'Recovery Mac' } });
  expect(paired.ok(), await paired.text()).toBe(true);
  const { node, token } = (await paired.json()).data as { node: { id: string }; token: string };
  const headers = { Authorization: 'Node ' + token, 'X-Dovun-Node-Features': HARNESS_FEATURE };
  const sessionId = 'recovery-session-' + randomUUID();
  const threadId = 'claude-native-thread-' + randomUUID();
  const lease = () => request.post(api + '/api/v1/node/lease', { headers, data: {
    capabilities: { protocol: NODE_PROTOCOL_VERSION, platform: 'darwin', version: 'fixture', providers: [], allowedRoots: [],
      harnessSessions: HARNESS_FEATURE, harnessLibrary: 'harness_library_v1', harnessWorkspace: 'harness_workspace_v1',
      harnessKinds: ['claude'] },
    activeJobIds: [], max: 0,
  } });
  const leased = await lease();
  expect(leased.ok(), await leased.text()).toBe(true);
  await db.harnessSession.create({ data: {
    id: sessionId, nodeId: node.id, activeNodeId: node.id, harness: 'claude', locationId: 'recovery-location',
    projectName: 'Recovery project', cwd: '/tmp/recovery-project', threadId, epoch: 1, status: 'ready',
    startCommandId: 'recovery-start-' + randomUUID(), nativeTitle: 'Recovery session', title: 'Recovery session', createdAt: now(), updatedAt: now(),
  } });
  const sync = async (frame: HarnessSync) => {
    const response = await request.post(api + '/api/v1/node/harness-sessions/' + sessionId + '/sync', { headers, data: frame });
    expect(response.ok(), await response.text()).toBe(true);
  };
  return { sessionId, threadId, sync, lease };
}

const view = (text: string) => ({ messages: [{ id: 'm1', turnId: 't1', role: 'assistant' as const, text }], turn: null, approvals: [], error: null });

async function connected(page: Page, mobile: boolean) {
  const header = page.getByRole('region', { name: '会话详情' }).locator('header');
  const status = header.getByRole('status');
  await expect(status).toHaveText('已连接');
  if (mobile) {
    await expect(status).toHaveAccessibleName('已连接');
    await expect(status.getByText('已连接', { exact: true })).toBeHidden();
  } else await expect(status.getByText('已连接', { exact: true })).toBeVisible();
}

// Real server + real browser proof of the Harness recovery state: a stream `unavailable` frame must
// keep the accepted session, show an explicit resync action and never POST the pending command.
// After the resync reaches a fresh snapshot the composer is ready and one explicit new request is
// submitted on the same session.
test('shows the recovery state, becomes ready again and sends only the new request', async ({ page, request, isMobile }) => {
  await resetE2eDatabase();
  const { sessionId, threadId, sync } = await fixture(request);
  await sync({ type: 'snapshot', threadId, epoch: 1, seq: 1, view: view('恢复前的原会话内容') });

  await page.goto(`/#/runs?tab=sessions&sessionId=${sessionId}`);
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();
  await connected(page, isMobile);

  const commandPosts: Array<Record<string, unknown>> = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes(`/api/v1/harness-sessions/${sessionId}/commands`)) {
      commandPosts.push(request.postDataJSON() as Record<string, unknown>);
    }
  });

  // The executor drops: the accepted session and its history stay, with an explicit resync action.
  await sync({ type: 'unavailable', epoch: 1, error: '本机会话已断开' });
  const banner = page.getByTestId('harness-recovering');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('本机会话已断开');
  await expect(banner.getByRole('button', { name: '重新同步', exact: true })).toBeVisible();
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();
  const composer = page.getByRole('textbox', { name: '输入消息' });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await composer.fill('离线编辑的草稿');
  await expect(send).toBeDisabled();
  expect(commandPosts).toHaveLength(0);

  // Resync opens a new stream; the server's stale cache asks the executor for a snapshot.
  const nextStream = page.waitForRequest((request) => request.url().includes(`/harness-sessions/${sessionId}/events`));
  await banner.getByRole('button', { name: '重新同步', exact: true }).click();
  await nextStream;
  await sync({ type: 'snapshot', threadId, epoch: 2, seq: 1, view: view('恢复前的原会话内容') });

  await expect(page.getByTestId('harness-recovering')).toHaveCount(0);
  await connected(page, isMobile);
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();
  await expect(composer).toHaveValue('离线编辑的草稿');
  await expect(send).toBeEnabled();
  expect(commandPosts).toHaveLength(0);

  // The same session is ready; one explicit new request goes out with the restored epoch.
  await expect(composer).toBeEnabled();
  await composer.fill('恢复后新请求');
  await send.click();
  await expect.poll(() => commandPosts.length).toBe(1);
  expect(commandPosts[0]).toMatchObject({ operation: 'send', text: '恢复后新请求', expectedEpoch: 2 });
  expect(page.url()).toContain(`sessionId=${sessionId}`);
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();
});

test('reconciles one lost command reply and missed progress on the original thread across a network change', async ({ page, request, context, isMobile }) => {
  await resetE2eDatabase();
  const { sessionId, threadId, sync, lease } = await fixture(request);
  await sync({ type: 'snapshot', threadId, epoch: 1, seq: 1, view: view('原有进度') });
  const path = '/api/v1/harness-sessions/' + sessionId;
  const writes: string[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (req.method() === 'POST' && (url.pathname === '/api/v1/harness-sessions' || url.pathname.endsWith('/commands'))) {
      writes.push(url.pathname);
    }
  });
  await page.goto(`/#/runs?tab=sessions&sessionId=${sessionId}`);
  await connected(page, isMobile);
  await expect(page.getByText('原有进度')).toBeVisible();

  // Drop the HTTP reply only after the real server has accepted the command.
  const lostReply = page.waitForEvent('requestfailed', req => new URL(req.url()).pathname === path + '/commands');
  await page.route(url => url.pathname === path + '/commands', async route => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.abort('connectionreset');
  }, { times: 1 });
  const composer = page.getByRole('textbox', { name: '输入消息' });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await composer.fill('只提交一次的原指令');
  await send.click();
  const command = (await lostReply).postDataJSON();
  expect(command).toMatchObject({ operation: 'send', text: '只提交一次的原指令', expectedEpoch: 1, commandId: expect.any(String) });
  await context.setOffline(true);
  try {
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await composer.fill('切换网络期间的新草稿');
    await expect(send).toBeDisabled();
    // The executor receives exactly the original command, but cannot establish
    // the native outcome. This receipt and the next progress frame are missed.
    const claim = await lease();
    expect(claim.ok()).toBe(true);
    const { harness, harnesses } = (await claim.json()).data;
    const assignment = harness ?? harnesses.find((item: { sessionId: string }) => item.sessionId === sessionId);
    expect(assignment).toMatchObject({ sessionId, threadId, epoch: 1, commands: [{ command }] });
    await sync({ type: 'receipt', commandId: command.commandId, status: 'unknown' });
    await sync({ type: 'events', epoch: 1, events: [
      { seq: 2, event: { kind: 'message', message: { id: 'm2', turnId: 't2', role: 'assistant', text: '断线期间补回的进度' } } },
      { seq: 3, event: { kind: 'turn', turn: { id: 't2', status: 'completed' } } },
    ] });
    await expect(page.getByText('原有进度')).toBeVisible();
    await expect(page.getByText('断线期间补回的进度')).toHaveCount(0);
  } catch (error) {
    await context.setOffline(false);
    throw error;
  }
  const resumed = page.waitForRequest(req => {
    const url = new URL(req.url());
    return url.pathname === path + '/events' && url.searchParams.get('after') === '1:1';
  });
  const receipt = page.waitForResponse(res => res.request().method() === 'GET'
    && new URL(res.url()).pathname === path + '/commands/' + command.commandId && res.ok());
  await context.setOffline(false);
  await resumed;
  expect((await (await receipt).json()).data).toMatchObject({ commandId: command.commandId, status: 'unknown' });
  await expect(page.getByText('操作结果待核实', { exact: true })).toBeVisible();
  await expect(page.getByText('断线期间补回的进度', { exact: true })).toBeVisible();
  await expect(composer).toHaveValue('切换网络期间的新草稿');
  await connected(page, isMobile);

  // A delayed chunk from the completed turn must not revive its streaming text.
  await sync({ type: 'events', epoch: 1, events: [
    { seq: 4, event: { kind: 'delta', turnId: 't2', id: 'm2', delta: '过期增量' } },
    { seq: 5, event: { kind: 'message', message: { id: 'm3', turnId: 't3', role: 'assistant', text: '已追上当前进度' } } },
  ] });
  await expect(page.getByText('已追上当前进度')).toBeVisible();
  await expect(page.getByText('断线期间补回的进度', { exact: true })).toBeVisible();
  await expect(page.getByText(/过期增量/)).toHaveCount(0);
  await page.reload();
  await connected(page, isMobile);
  await expect(page.getByText('已追上当前进度')).toBeVisible();
  await expect(composer).toHaveValue('切换网络期间的新草稿');
  await expect(page.getByText('操作结果待核实', { exact: true })).toBeVisible();
  await expect(page.getByText(/Failed to fetch|Load failed/)).toHaveCount(0);
  expect(page.url()).toContain('sessionId=' + sessionId);
  expect(writes).toEqual([path + '/commands']);
  expect(await db.harnessCommand.findMany({ where: { sessionId } })).toMatchObject([{ commandId: command.commandId, status: 'unknown' }]);
  expect(await db.harnessSession.findUnique({ where: { id: sessionId } })).toMatchObject({ threadId, epoch: 1 });
});
