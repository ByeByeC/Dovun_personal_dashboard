import { randomUUID } from 'node:crypto';
import type { APIRequestContext } from '@playwright/test';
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
  const leased = await request.post(api + '/api/v1/node/lease', { headers, data: {
    capabilities: { protocol: NODE_PROTOCOL_VERSION, platform: 'darwin', version: 'fixture', providers: [], allowedRoots: [],
      harnessSessions: HARNESS_FEATURE, harnessLibrary: 'harness_library_v1', harnessWorkspace: 'harness_workspace_v1',
      harnessKinds: ['claude'] },
    activeJobIds: [], max: 0,
  } });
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
  return { sessionId, threadId, sync };
}

const view = (text: string) => ({ messages: [{ id: 'm1', turnId: 't1', role: 'assistant', text }], turn: null, approvals: [], error: null });

// Real server + real browser proof of the Harness recovery state: a stream `unavailable` frame must
// keep the accepted session, show an explicit resync action and never POST the pending command.
// After the resync reaches a fresh snapshot the composer is ready and one explicit new request is
// submitted on the same session.
test('shows the recovery state, becomes ready again and sends only the new request', async ({ page, request }) => {
  await resetE2eDatabase();
  const { sessionId, threadId, sync } = await fixture(request);
  await sync({ type: 'snapshot', threadId, epoch: 1, seq: 1, view: view('恢复前的原会话内容') });

  await page.goto(`/#/runs?tab=sessions&sessionId=${sessionId}`);
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();
  await expect(page.getByText('已连接')).toBeVisible();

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
  expect(commandPosts).toHaveLength(0);

  // Resync opens a new stream; the server's stale cache asks the executor for a snapshot.
  const nextStream = page.waitForRequest((request) => request.url().includes(`/harness-sessions/${sessionId}/events`));
  await banner.getByRole('button', { name: '重新同步', exact: true }).click();
  await nextStream;
  // Idempotent frame: repeated once so the assertion cannot depend on the exact subscribe timing.
  await sync({ type: 'snapshot', threadId, epoch: 2, seq: 1, view: view('恢复前的原会话内容') });
  await page.waitForTimeout(200);
  await sync({ type: 'snapshot', threadId, epoch: 2, seq: 1, view: view('恢复前的原会话内容') });

  await expect(page.getByTestId('harness-recovering')).toHaveCount(0);
  await expect(page.getByText('已连接')).toBeVisible();
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();
  expect(commandPosts).toHaveLength(0);

  // The same session is ready; one explicit new request goes out with the restored epoch.
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await expect(composer).toBeEnabled();
  await composer.fill('恢复后新请求');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(() => commandPosts.length).toBe(1);
  expect(commandPosts[0]).toMatchObject({ operation: 'send', text: '恢复后新请求', expectedEpoch: 2 });
  expect(page.url()).toContain(`sessionId=${sessionId}`);
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();
});
