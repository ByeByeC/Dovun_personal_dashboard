import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { APIRequestContext, APIResponse, Page } from '@playwright/test';
import { test, expect } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';
import { HARNESS_FEATURE } from '../server/src/node-agent/harness-protocol.js';
import { NODE_PROTOCOL_VERSION } from '../server/src/node-agent/protocol.js';

// Owner activity surface on the isolated item 23 browser fixture. The real Express routes,
// SQLite rows and message rendering run; only the executor is a synthetic NodeAgent node.

const api = process.env.E2E_API_URL ?? '';
const activities = '/api/v1/work-activities';
const now = () => new Date().toISOString();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const panel = (page: Page) => page.getByRole('tabpanel', { name: '工作活动' });

test.skip(process.env.DOVUN_ITEM23_REAL_FIXTURE !== '1', 'Requires the isolated item 23 browser configuration.');

async function clearWork() {
  await db.harnessDispatchPlan.deleteMany();
  await db.workAttemptFinalResult.deleteMany();
  await db.workAttemptEvidence.deleteMany();
  await db.workActivityReview.deleteMany();
  await db.workAttempt.deleteMany();
  await db.harnessDispatch.deleteMany();
  await db.workRequest.updateMany({ data: { previousRequestId: null } });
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

async function data<T>(response: Pick<APIResponse, 'ok' | 'text' | 'json'>): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data as T;
}

async function createTarget(request: APIRequestContext, output: string) {
  const cwd = join(output, 'activity-owner-project');
  await mkdir(cwd, { recursive: true });
  const { node, token } = await data<{ node: { id: string }; token: string }>(
    await request.post(api + '/api/nodes', { data: { name: '活动验收合成电脑' } }),
  );
  await data(await request.post(api + '/api/v1/node/lease', {
    headers: { Authorization: 'Node ' + token, 'X-Dovun-Node-Features': HARNESS_FEATURE },
    data: { capabilities: { protocol: NODE_PROTOCOL_VERSION, platform: 'darwin', version: 'fixture', providers: [],
      allowedRoots: [cwd], harnessSessions: HARNESS_FEATURE, harnessKinds: ['codex'] }, activeJobIds: [], max: 1 },
  }));
  // The local workspace identity is created on first read; reviews are bound to it.
  await data(await request.get(api + '/api/v1/sync/status'));
  const project = await db.project.create({ data: { name: '活动验收合成项目', createdAt: now(), updatedAt: now() } });
  const location = await db.projectLocation.create({ data: {
    nodeId: node.id, projectId: project.id, path: cwd, status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now(),
  } });
  const task = await db.task.create({ data: { title: '整理验收结论', status: 'doing', createdAt: now(), updatedAt: now() } });
  return { nodeId: node.id, locationId: location.id, path: cwd, taskId: task.id };
}

async function createActivity(request: APIRequestContext, target: Awaited<ReturnType<typeof createTarget>>, instruction: string) {
  return data<{ id: string; groupId: string }>(await request.post(api + activities, { data: {
    requestId: randomUUID(),
    source: { kind: 'task', taskId: target.taskId },
    brief: { instruction, scope: '只读整理', acceptance: '结论完整' },
    target: { nodeId: target.nodeId, locationId: target.locationId, harness: 'codex' },
  } }));
}

/**
 * Seed one real attempt with a frozen final result. The review route re-verifies the accepted
 * command, the authorized outbox and the same workspace before it will show or record an action.
 */
async function seedRun(activityId: string, nodeId: string, locationId: string, instruction: string, finalText: string) {
  const workspace = await db.syncWorkspace.upsert({ where: { id: 'workspace' }, update: {}, create: { id: 'workspace', workspaceId: randomUUID(), createdAt: now() } });
  const request = await db.workRequest.findUniqueOrThrow({ where: { id: activityId } });
  const sessionId = 'owner-session-' + randomUUID();
  const threadId = 'owner-thread-' + randomUUID();
  const turnId = 'owner-turn-' + randomUUID();
  const commandId = 'owner-command-' + randomUUID();
  const messageId = 'owner-message-' + randomUUID();
  const startCommandId = 'owner-start-' + randomUUID();
  const epoch = 2;
  await db.harnessSession.create({ data: {
    id: sessionId, nodeId, activeNodeId: nodeId, locationId, harness: 'codex', projectName: '活动验收合成项目',
    title: '合成执行会话', threadId, epoch, status: 'ready', startCommandId, createdAt: now(), updatedAt: now(),
  } });
  await db.harnessCommand.create({ data: {
    sessionId, commandId, status: 'accepted', createdAt: now(), expiresAt: now(),
    payload: JSON.stringify({ commandId, expectedEpoch: epoch, operation: 'send', text: instruction }),
  } });
  const attempt = await db.workAttempt.create({ data: {
    requestId: activityId, sequence: 1, sessionId, commandId, nativeThreadId: threadId, nativeTurnId: turnId, createdAt: now(),
  } });
  await db.harnessDispatch.create({ data: {
    workRequestId: activityId, ownerId: 'local-owner', operationId: 'activity:' + activityId + ':fixture',
    conversationId: '', sourceMessageId: request.sourceMessageId ?? request.id, targetJson: request.targetJson, inputJson: '{}',
    authorizationJson: '{}', requestHash: request.requestHash, briefHash: request.briefHash,
    workspaceId: workspace.workspaceId, sessionId, pinnedSession: true, authorizedAt: now(), authorizationId: 'fixture-plan',
    authorizationHash: hash('fixture'), startCommandId, sendCommandId: commandId, state: 'sent', createdAt: now(), updatedAt: now(),
  } });
  await db.workAttemptEvidence.create({ data: {
    attemptId: attempt.id, sessionId, commandId, epoch, seq: 1, nativeThreadId: threadId, nativeTurnId: turnId,
    turnStatus: 'completed', observedAt: now(), source: 'snapshot',
  } });
  const contentHash = hash(finalText);
  await db.workAttemptFinalResult.create({ data: {
    attemptId: attempt.id, sessionId, commandId, epoch, nativeThreadId: threadId, nativeTurnId: turnId,
    nativeMessageId: messageId, phase: 'final_answer', turnStatus: 'completed', text: finalText, contentHash,
    source: 'snapshot', observedAt: now(), createdAt: now(),
  } });
  return {
    attemptId: attempt.id, sessionId, commandId,
    resultId: hash([attempt.id, commandId, String(epoch), turnId, messageId, contentHash].join('\0')),
  };
}

async function openActivity(page: Page, instruction: string) {
  await page.goto('/#/runs?tab=activities');
  await panel(page).getByRole('button', { name: new RegExp(instruction.slice(0, 10)) }).click();
  await expect(panel(page).getByRole('heading', { name: '活动详情' })).toBeVisible();
}

test('first send shows the frozen body and directory, and one confirmation sends once', async ({ page, request }, testInfo) => {
  const t = await createTarget(request, testInfo.outputPath());
  const instruction = '请整理验收结论并保留证据。';
  await createActivity(request, t, instruction);
  await openActivity(page, instruction);
  await expect(panel(page).getByRole('button', { name: '首次派发' })).toBeEnabled();
  await expect(panel(page).getByRole('button', { name: '继续原会话' })).toBeDisabled();
  await expect(panel(page).getByRole('button', { name: '返工', exact: true })).toBeDisabled();

  const preview = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/plans')
    && response.request().method() === 'POST' && response.ok());
  await panel(page).getByRole('button', { name: '首次派发' }).click();
  const plan = await data<{ planId: string; planHash: string; action: string; attemptSequence: number; target: { path: string } }>(await preview);
  expect(plan).toMatchObject({ action: 'first_send', attemptSequence: 1 });
  expect(plan.target.path).toBe(t.path);
  const planPanel = panel(page).getByRole('group', { name: '发送方案预览' });
  await expect(planPanel.getByText(instruction, { exact: true })).toBeVisible();
  await expect(planPanel.getByText(t.path, { exact: true })).toBeVisible();
  expect(await db.harnessDispatch.count()).toBe(0);

  let submissions = 0;
  page.on('request', (outgoing) => {
    if (outgoing.method() === 'POST' && new URL(outgoing.url()).pathname.endsWith('/authorize')) submissions += 1;
  });
  const confirmed = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/authorize'));
  await panel(page).getByRole('button', { name: '确认发送' }).click();
  const sent = await data<{ workRequestId: string }>(await confirmed);
  expect(submissions).toBe(1);
  expect(await db.harnessDispatch.count()).toBe(1);

  // The same plan hash replays to the first outbox instead of sending a second command.
  const replay = await request.post(api + activities + '/plans/' + plan.planId + '/authorize', { data: { planHash: plan.planHash } });
  expect((await data<{ workRequestId: string }>(replay)).workRequestId).toBe(sent.workRequestId);
  expect(await db.harnessDispatch.count()).toBe(1);
  const changed = await request.post(api + activities + '/plans/' + plan.planId + '/authorize', { data: { planHash: hash('changed') } });
  expect(changed.status()).toBe(409);
  expect(await db.harnessDispatch.count()).toBe(1);
  await expect(panel(page).getByRole('button', { name: '确认发送' })).toHaveCount(0);
  await expect(panel(page).getByText('这份方案已使用或过期，请重新生成。')).toBeVisible();

  await testInfo.attach('first-send', { contentType: 'application/json', body: JSON.stringify({
    planHash: plan.planHash, submissions, outbox: await db.harnessDispatch.count(), sameRequest: sent.workRequestId,
  }) });
});

test('continuation reuses the original session, rework keeps the old evidence, and the source stays linked', async ({ page, request }, testInfo) => {
  const t = await createTarget(request, testInfo.outputPath());
  const instruction = '先完成第一版结论。';
  const activity = await createActivity(request, t, instruction);
  const run = await seedRun(activity.id, t.nodeId, t.locationId, instruction, '第一版结论已经完成。');
  await openActivity(page, instruction);
  await expect(panel(page).getByText('第一版结论已经完成。', { exact: true })).toBeVisible();
  await expect(panel(page).getByRole('button', { name: '验收', exact: true })).toBeVisible();

  const continuation = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/plans')
    && response.request().method() === 'POST' && response.ok());
  await panel(page).getByRole('button', { name: '继续原会话' }).click();
  const plan = await data<{ planId: string; planHash: string; sessionId: string; action: string }>(await continuation);
  expect(plan).toMatchObject({ action: 'continue', sessionId: run.sessionId });
  await expect(panel(page).getByText(run.sessionId, { exact: true })).toBeVisible();
  const confirmedContinue = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/authorize'));
  await panel(page).getByRole('button', { name: '确认发送' }).click();
  await data(await confirmedContinue);
  const second = await db.harnessDispatch.findMany({ where: { workRequestId: activity.id }, orderBy: { createdAt: 'asc' } });
  expect(second).toHaveLength(2);
  expect(second[1]).toMatchObject({ sessionId: run.sessionId, pinnedSession: true });

  await page.reload();
  await expect(panel(page).getByRole('heading', { name: '活动详情' })).toBeVisible();
  const rework = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/plans')
    && response.request().method() === 'POST' && response.ok());
  await panel(page).getByRole('button', { name: '返工' }).click();
  const reworkPlan = await data<{ planId: string; planHash: string; previousRequestId: string; action: string }>(await rework);
  expect(reworkPlan).toMatchObject({ action: 'rework', previousRequestId: activity.id });
  await expect(panel(page).getByText('返工来源', { exact: true })).toBeVisible();
  await expect(panel(page).getByText(activity.id, { exact: true }).first()).toBeVisible();
  const reworkConfirmed = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/authorize'));
  await panel(page).getByRole('button', { name: '确认发送' }).click();
  await data(await reworkConfirmed);

  const group = await db.workRequest.findMany({ where: { ownerId: 'local-owner', groupId: activity.groupId } });
  expect(group).toHaveLength(2);
  const child = group.find((row) => row.id !== activity.id)!;
  expect(child).toMatchObject({ tracking: 'activity', previousRequestId: activity.id, groupId: activity.groupId });
  expect(await db.workAttempt.count({ where: { requestId: activity.id } })).toBe(1);
  expect(await db.workAttempt.count({ where: { requestId: child.id } })).toBe(0);
  expect(await db.harnessCommand.count({ where: { commandId: run.commandId } })).toBe(1);

  await page.reload();
  await expect(panel(page).getByRole('heading', { name: '活动详情' })).toBeVisible();
  await expect(panel(page).getByText('第一版结论已经完成。', { exact: true })).toBeVisible();
  await expect(panel(page).getByText('第 1 次尝试', { exact: true })).toBeVisible();
  await testInfo.attach('continuation-rework', { contentType: 'application/json', body: JSON.stringify({
    continuationSession: second[1].sessionId, sameGroup: child.groupId === activity.groupId,
    previous: child.previousRequestId, oldEvidence: true,
  }) });
});

test('review needs a frozen result, acceptance keeps the task, and completion previews its exact impact', async ({ page, request }, testInfo) => {
  const t = await createTarget(request, testInfo.outputPath());
  const childOne = await db.task.create({ data: { title: '子任务一', parentId: t.taskId, status: 'todo' } });
  const childTwo = await db.task.create({ data: { title: '子任务二', parentId: t.taskId, status: 'todo' } });
  const instruction = '完成第二版并给出结论。';
  const activity = await createActivity(request, t, instruction);
  const run = await seedRun(activity.id, t.nodeId, t.locationId, instruction, '第二版结论已经完成。');
  const other = await createActivity(request, t, '另一条不相关活动。');
  await openActivity(page, instruction);

  const accepted = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/reviews'));
  await panel(page).getByRole('button', { name: '验收', exact: true }).click();
  await data(await accepted);
  await expect(panel(page).getByText('已验收', { exact: true })).toBeVisible();
  await expect(panel(page).getByRole('button', { name: '验收', exact: true })).toHaveCount(0);
  expect((await db.task.findUniqueOrThrow({ where: { id: t.taskId } })).status).toBe('doing');
  expect(await db.workActivityReview.count({ where: { attemptId: run.attemptId } })).toBe(1);

  // The same operation cannot be reviewed twice, and another activity cannot address this attempt.
  const repeat = await request.post(api + activities + '/' + activity.id + '/reviews', { data: {
    activityId: activity.id, attemptId: run.attemptId, resultId: run.resultId, operationId: randomUUID(), decision: 'accept', comment: '',
  } });
  expect(repeat.status()).toBe(409);
  expect((await repeat.json()).code).toBe('WORK_ACTIVITY_ALREADY_REVIEWED');
  const cross = await request.post(api + activities + '/' + other.id + '/reviews', { data: {
    activityId: other.id, attemptId: run.attemptId, resultId: run.resultId, operationId: randomUUID(), decision: 'accept', comment: '',
  } });
  expect(cross.status()).toBe(404);
  const forged = await request.post(api + activities + '/' + activity.id + '/reviews', { data: {
    activityId: activity.id, attemptId: run.attemptId, resultId: hash('forged'), operationId: randomUUID(), decision: 'accept', comment: '',
  } });
  expect([404, 409]).toContain(forged.status());

  // A second activity owns the completion path, because an attempt can only be reviewed once.
  const completing = await createActivity(request, t, '完成并关闭原任务。');
  const second = await seedRun(completing.id, t.nodeId, t.locationId, '完成并关闭原任务。', '可以关闭任务了。');
  await page.goto('/#/runs?tab=activities');
  await panel(page).getByRole('button', { name: /完成并关闭原任务/ }).click();
  await expect(panel(page).getByRole('heading', { name: '活动详情' })).toBeVisible();
  await expect(panel(page).getByText('可以关闭任务了。', { exact: true })).toBeVisible();
    const impactPreview = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/completion/impact'));
  await panel(page).getByRole('button', { name: '完成任务' }).click();
  const preview = await data<{ previewToken: string; preview: Array<{ detail?: { target?: {
    taskId: string; revision: number; children: Array<{ id: string; revision: number }>;
  } } }> }>(await impactPreview);
  const target = preview.preview[0]?.detail?.target;
  const revision = target?.revision ?? 0;
  expect(revision).toBeGreaterThan(0);
  expect(target?.children).toHaveLength(2);
  await expect(panel(page).getByText('任务当前修订 ' + revision, { exact: true })).toBeVisible();
  await expect(panel(page).getByText('同时完成 2 个子任务', { exact: true })).toBeVisible();

  await db.task.update({ where: { id: t.taskId }, data: { revision: { increment: 1 } } });
  const stale = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/completion/confirm'));
  await panel(page).getByRole('button', { name: '确认完成任务' }).click();
  expect((await stale).status()).toBe(409);
  await expect(panel(page).getByText('对象已有后续修改，请重新读取并确认。', { exact: true })).toBeVisible();
  expect((await db.task.findUniqueOrThrow({ where: { id: t.taskId } })).status).toBe('doing');

  const freshPreview = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/completion/impact'));
  await panel(page).getByRole('button', { name: '完成任务' }).click();
  await data(await freshPreview);
  const done = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/completion/confirm'));
  await panel(page).getByRole('button', { name: '确认完成任务' }).click();
  await data(await done);
  await expect.poll(async () => (await db.task.findUniqueOrThrow({ where: { id: t.taskId } })).status).toBe('done');
  await expect.poll(async () => (await db.task.findUniqueOrThrow({ where: { id: childOne.id } })).status).toBe('done');
  await expect.poll(async () => (await db.task.findUniqueOrThrow({ where: { id: childTwo.id } })).status).toBe('done');
  expect(await db.workActivityReview.count({ where: { attemptId: second.attemptId } })).toBe(1);
  await expect(panel(page).getByText('任务已完成并把这次验收记录在同一事务里。', { exact: true })).toBeVisible();

  // Without a frozen final result the detail offers no review or completion action.
  const open = await createActivity(request, t, '还没有最终结果。');
  const sessionId = 'owner-session-' + randomUUID();
  const commandId = 'owner-command-' + randomUUID();
  await db.harnessSession.create({ data: {
    id: sessionId, nodeId: t.nodeId, activeNodeId: t.nodeId, locationId: t.locationId, harness: 'codex',
    projectName: '活动验收合成项目', startCommandId: 'owner-start-' + randomUUID(), epoch: 1, status: 'ready',
    createdAt: now(), updatedAt: now(),
  } });
  await db.harnessCommand.create({ data: {
    sessionId, commandId, status: 'accepted', createdAt: now(), expiresAt: now(),
    payload: JSON.stringify({ commandId, expectedEpoch: 1, operation: 'send', text: '还没有最终结果。' }),
  } });
  await db.workAttempt.create({ data: { requestId: open.id, sequence: 1, sessionId, commandId, createdAt: now() } });
  await page.goto('/#/runs?tab=activities');
  await panel(page).getByRole('button', { name: /还没有最终结果/ }).click();
  await expect(panel(page).getByText('结果待核实', { exact: true }).first()).toBeVisible();
  await expect(panel(page).getByRole('button', { name: '验收', exact: true })).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: '完成任务' })).toHaveCount(0);

  await testInfo.attach('review-completion', { contentType: 'application/json', body: JSON.stringify({
    acceptedTaskStatus: 'doing', completionRevision: revision, conflict: 409, finalStatus: 'done',
    reviewedAttempt: second.attemptId, failClosed: true,
  }) });
});
