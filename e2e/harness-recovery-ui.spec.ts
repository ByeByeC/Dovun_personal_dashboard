import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// Real browser proof of the Harness recovery state: a stream `unavailable` frame must keep
// the accepted session, show an explicit resync action, and never POST the pending command.
test('shows the recovery state and only resyncs the stream', async ({ page }) => {
  await resetE2eDatabase();
  const stamp = new Date().toISOString();
  const nodeId = 'recovery-node';
  const directoryId = 'recovery-directory';
  const sessionId = 'recovery-session';
  await e2eDatabase.agentNode.create({ data: {
    id: nodeId, name: 'Recovery Mac', tokenHash: 'recovery-token', status: 'active', platform: 'darwin', version: 'test',
    capabilitiesJson: JSON.stringify({ harnessSessions: 'harness_sessions_v1', harnessWorkspace: 'harness_workspace_v1', harnessKinds: ['claude'] }), lastSeenAt: stamp, createdAt: stamp, updatedAt: stamp,
  } });
  await e2eDatabase.harnessDirectory.create({ data: { id: directoryId, nodeId, path: '/tmp/recovery-project', name: 'Recovery project' } });
  await e2eDatabase.harnessSession.create({ data: {
    id: sessionId, nodeId, activeNodeId: nodeId, harness: 'claude', locationId: directoryId,
    projectName: 'Recovery project', cwd: '/tmp/recovery-project', threadId: 'claude-native-thread', epoch: 1,
    startCommandId: 'recovery-start', status: 'ready', nativeTitle: 'Recovery session', title: 'Recovery session',
    createdAt: stamp, updatedAt: stamp,
  } });

  let reconnectRequested = false;
  let eventsCalls = 0;
  let releasePending: (() => void) | undefined;
  const snapshot = (epoch: number) => JSON.stringify({
    type: 'snapshot', threadId: 'claude-native-thread', epoch, seq: 1,
    view: { messages: [{ id: 'm1', turnId: 't1', role: 'assistant', text: '恢复前的原会话内容' }], turn: null, approvals: [], error: null },
  });
  await page.route(`**/api/v1/harness-sessions/${sessionId}/events**`, async (route) => {
    eventsCalls += 1;
    if (!reconnectRequested && eventsCalls > 1) await new Promise<void>((resolve) => { releasePending = resolve; });
    const body = reconnectRequested || eventsCalls > 1
      ? `data: ${snapshot(2)}\n\ndata: ${JSON.stringify({ type: 'caughtUp', epoch: 2, seq: 1 })}\n\n`
      : `data: ${snapshot(1)}\n\ndata: ${JSON.stringify({ type: 'unavailable', epoch: 1, error: '本机会话已断开' })}\n\n`;
    await route.fulfill({ status: 200, contentType: 'text/event-stream', body });
  });
  let commandPosts = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes(`/api/v1/harness-sessions/${sessionId}/commands`)) commandPosts += 1;
  });

  await page.goto(`/#/runs?tab=sessions&sessionId=${sessionId}`);
  const banner = page.getByTestId('harness-recovering');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('本机会话已断开');
  await expect(banner.getByRole('button', { name: '重新同步', exact: true })).toBeVisible();
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();

  reconnectRequested = true;
  releasePending?.();
  const before = eventsCalls;
  await banner.getByRole('button', { name: '重新同步', exact: true }).click();
  // The explicit resync must open a new stream and must not POST the pending command.
  await expect.poll(() => eventsCalls).toBeGreaterThan(before);
  await expect(page.getByText('恢复前的原会话内容')).toBeVisible();
  expect(commandPosts).toBe(0);
});
