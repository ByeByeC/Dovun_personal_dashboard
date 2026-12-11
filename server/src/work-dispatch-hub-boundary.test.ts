import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import supertest from 'supertest';
import { app } from './app.js';
import { createWorkDispatchPlan, runHubDispatchLeaseOnce, runWorkDispatchOnce, processWorkDispatch } from './application/work-dispatch.js';
import { ownerActor } from './application/security.js';
import { desktopOwnerKeyPair } from './application/desktop-owner-proof.js';
import { prisma } from './infrastructure/prisma.js';
import { NodeAgent } from './node-agent/agent.js';

const now = () => new Date().toISOString();
const isolatedFixture = process.env.DOVUN_DISPATCH_BOUNDARY_FIXTURE === '1';
const plans = '/api/v1/work-dispatch-authority/plans';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

async function pollUntil(agent: NodeAgent, ready: () => Promise<boolean>) {
  for (let tries = 0; tries < 240; tries++) {
    await runWorkDispatchOnce();
    await agent.pollOnce();
    if (await ready()) return;
    await delay(30);
  }
  throw new Error('NodeAgent did not reach the expected state');
}

it.runIf(isolatedFixture)('Hub confirmation releases one real NodeAgent command and exposes the final result', async () => {
  expect(await prisma.agentNode.count()).toBe(0);
  expect(await prisma.workRequest.count()).toBe(0);
  expect(await prisma.harnessDispatchPlan.count()).toBe(0);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-dispatch-hub-')));
  const projectPath = join(root, 'project');
  const library = join(root, 'library');
  const calls = join(root, 'calls.log');
  await Promise.all([mkdir(projectPath), mkdir(library)]);
  const session = randomBytes(32).toString('base64url');
  const csrf = hash(`csrf:${session}`);
  await prisma.localSession.create({ data: {
    id: 'hub-owner-session', tokenHash: hash(session), csrfHash: hash(csrf),
    expiresAt: '2099-01-01T00:00:00Z', createdAt: now(),
  } });
  await prisma.syncWorkspace.create({ data: { id: 'workspace', workspaceId: 'hub-scope', createdAt: now() } });
  vi.stubEnv('DOVUN_CODEX_BIN', fileURLToPath(new URL('../test/stub-harness-codex.mjs', import.meta.url)));
  vi.stubEnv('HARNESS_TEST_CALLS', calls);
  vi.stubEnv('HARNESS_TEST_HISTORY', join(root, 'history.json'));
  vi.stubEnv('HARNESS_TEST_LIBRARY', library);
  const owner = (method: 'get' | 'post') => (path: string) => supertest(app)[method](path)
    .set('Cookie', `dovun_session=${session}`).set('X-CSRF-Token', csrf).set('X-Dovun-Workspace-Id', 'hub-scope');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let agent: NodeAgent | undefined;
  try {
    const paired = await owner('post')('/api/nodes').send({ name: 'Synthetic Hub dispatch Mac' });
    expect(paired.status).toBe(200);
    const { node, token } = paired.body.data;
    agent = new NodeAgent({ server: origin, token, roots: [root], dataDir: join(root, 'agent') }, async (url, init) => {
      if (new URL(String(url)).origin !== origin) throw new Error('Unexpected fixture origin');
      return fetch(url, init);
    });
    await pollUntil(agent, async () => {
      const active = await prisma.agentNode.findUniqueOrThrow({ where: { id: node.id } });
      return Boolean(active.capabilitiesJson && JSON.parse(active.capabilitiesJson).harnessKinds?.includes('codex'));
    });
    const project = await prisma.project.create({ data: { name: 'Synthetic Hub dispatch', createdAt: now(), updatedAt: now() } });
    await prisma.projectLocation.create({ data: {
      projectId: project.id, nodeId: node.id, path: projectPath, status: 'verified', createdAt: now(), updatedAt: now(),
    } });
    const conversation = await prisma.conversation.create({ data: { identityId: 'work', createdAt: now(), updatedAt: now() } });
    const conversationId = conversation.id;
    const instruction = '完成测试：请在 Codex 执行合成任务';
    const message = await prisma.message.create({ data: { conversationId, role: 'user', content: instruction, createdAt: now() } });
    const run = await prisma.agentRun.create({ data: {
      conversationId, sourceUserMessageId: message.id, requestKey: message.id, requestHash: message.id, state: 'completed',
      contextJson: JSON.stringify({
        schemaVersion: 2, identityId: 'work', page: 'chat', scope: { kind: 'inbox' }, taskId: null, materialId: null,
        selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null,
      }),
      modelMessagesJson: '[]', cursorJson: '{}', createdAt: now(), updatedAt: now(),
    } });
    const plan = await createWorkDispatchPlan(ownerActor, { conversationId, messageId: message.id, harness: 'codex' }, { runId: run.id });
    if (!('planId' in plan) || !plan.planId) throw new Error('Expected the synthetic target to resolve');
    const preview = await owner('get')(plans + '/' + plan.planId).query({ conversationId });
    expect(preview.status).toBe(200);
    expect(preview.body.data.status).toBe('pending');
    expect(preview.body.data.preview.target.registeredCwd).toBe(projectPath);
    const confirmation = await owner('post')(plans + '/' + plan.planId + '/authorize')
      .send({ conversationId, planHash: preview.body.data.planHash });
    expect(confirmation.status).toBe(200);
    const workRequestId = confirmation.body.data.workRequestId as string;
    const intent = await prisma.harnessDispatch.findUniqueOrThrow({ where: { workRequestId } });
    expect(intent).toMatchObject({
      authorizationId: plan.planId, authorizationHash: preview.body.data.planHash,
      requestHash: preview.body.data.planHash, state: 'awaiting_hub_lease', hubLeaseId: null,
    });
    expect(await prisma.harnessCommand.count({ where: { commandId: intent.startCommandId } })).toBe(0);

    // A parked row is not runnable, and a forced local state still cannot fall back without
    // the Hub activation lease.
    expect(await processWorkDispatch(intent.id)).toBe('skipped');
    await prisma.harnessDispatch.update({ where: { id: intent.id }, data: { state: 'pending_session' } });
    expect(await processWorkDispatch(intent.id)).toBe('failed');
    expect((await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } })).lastError).toBe('DISPATCH_LEASE_REQUIRED');
    expect(await prisma.harnessCommand.count({ where: { commandId: intent.startCommandId } })).toBe(0);

    // The Hub releases exactly this operation; the real NodeAgent leases one start and one send.
    await prisma.harnessDispatch.update({ where: { id: intent.id }, data: { state: 'awaiting_hub_lease', lastError: null, leaseUntil: null, attemptCount: 0 } });
    const released = await runHubDispatchLeaseOnce();
    expect(released.activated).toBe(1);
    const active = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } });
    expect(active.hubLeaseId).toBeTruthy();
    expect(active.hubLeaseAt).toBeTruthy();
    await pollUntil(agent, async () => (await owner('get')(`/api/v1/work-requests/${workRequestId}/receipt`)).body.data?.receipt?.status === 'completed');
    const receipt = await owner('get')(`/api/v1/work-requests/${workRequestId}/receipt`);
    expect(receipt.status).toBe(200);
    expect(receipt.body.data.receipt).toMatchObject({ status: 'completed' });
    expect(receipt.body.data.attempts).toHaveLength(1);
    expect(receipt.body.data.attempts[0].finalResult).toMatchObject({
      nativeMessageId: expect.any(String), nativeTurnId: expect.any(String), turnStatus: 'completed',
      text: instruction + ' 已回复', source: expect.stringMatching(/snapshot|events/),
    });
    expect(receipt.body.data.attempts[0].finalResult.resultId).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.body.data.attempts[0].finalResult.refs[0]).toMatchObject({ kind: 'native_message' });
    expect((await readFile(calls, 'utf8')).match(/^turn\/start$/gm)).toHaveLength(1);
    expect(await prisma.workAttempt.count({ where: { requestId: workRequestId } })).toBe(1);
    expect(await prisma.workRequest.count({ where: { requestId: intent.operationId! } })).toBe(1);
    expect(await prisma.harnessDispatch.count({ where: { operationId: intent.operationId } })).toBe(1);
    expect(await runHubDispatchLeaseOnce()).toMatchObject({ activated: 0 });

    // A changed operation hash and a revoked/wrong-generation trust are rejected at lease time.
    const secondMessage = await prisma.message.create({ data: { conversationId, role: 'user', content: instruction + '（第二个）', createdAt: now() } });
    const secondRun = await prisma.agentRun.create({ data: {
      conversationId, sourceUserMessageId: secondMessage.id, requestKey: secondMessage.id, requestHash: secondMessage.id, state: 'completed',
      contextJson: JSON.stringify({
        schemaVersion: 2, identityId: 'work', page: 'chat', scope: { kind: 'inbox' }, taskId: null, materialId: null,
        selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null,
      }),
      modelMessagesJson: '[]', cursorJson: '{}', createdAt: now(), updatedAt: now(),
    } });
    const secondPlan = await createWorkDispatchPlan(ownerActor, { conversationId, messageId: secondMessage.id, harness: 'codex' }, { runId: secondRun.id });
    if (!('planId' in secondPlan) || !secondPlan.planId) throw new Error('Expected the second synthetic target to resolve');
    const secondPreview = await owner('get')(plans + '/' + secondPlan.planId).query({ conversationId });
    const secondConfirmation = await owner('post')(plans + '/' + secondPlan.planId + '/authorize')
      .send({ conversationId, planHash: secondPreview.body.data.planHash });
    expect(secondConfirmation.status).toBe(200);
    const secondIntent = await prisma.harnessDispatch.findUniqueOrThrow({ where: { workRequestId: secondConfirmation.body.data.workRequestId } });
    await prisma.harnessDispatch.update({ where: { id: secondIntent.id }, data: { authorizationHash: 'f'.repeat(64) } });
    expect(await runHubDispatchLeaseOnce()).toMatchObject({ failed: 1 });
    expect((await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: secondIntent.id } })).lastError).toBe('DISPATCH_PLAN_CHANGED');

    await prisma.harnessDispatch.update({ where: { id: secondIntent.id }, data: {
      state: 'awaiting_hub_lease', lastError: null,
      authorizationHash: secondPreview.body.data.planHash,
      authorizationJson: JSON.stringify({ desktopOwner: { trustId: 'missing-trust', trustRevision: 1 } }),
    } });
    expect(await runHubDispatchLeaseOnce()).toMatchObject({ failed: 1 });
    expect((await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: secondIntent.id } })).lastError).toBe('DESKTOP_TRUST_REVOKED');

    // A stale trust generation (even for an otherwise active key) is rejected at lease time.
    const trust = await prisma.desktopDispatchTrust.create({ data: {
      workspaceId: 'hub-scope', deviceId: 'synthetic-desktop', ownerId: 'local-owner',
      publicKey: desktopOwnerKeyPair().publicKey, scopeJson: JSON.stringify(['work-dispatch.first-confirmation']),
      state: 'active', revision: 1, requestedAt: now(), approvedAt: now(), updatedAt: now(),
    } });
    await prisma.harnessDispatch.update({ where: { id: secondIntent.id }, data: {
      state: 'awaiting_hub_lease', lastError: null,
      authorizationHash: secondPreview.body.data.planHash,
      authorizationJson: JSON.stringify({ desktopOwner: { trustId: trust.id, trustRevision: 0 } }),
    } });
    expect(await runHubDispatchLeaseOnce()).toMatchObject({ failed: 1 });
    expect((await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: secondIntent.id } })).lastError).toBe('DESKTOP_TRUST_REVOKED');
    expect(await prisma.harnessCommand.count({ where: { commandId: secondIntent.startCommandId } })).toBe(0);
  } finally {
    if (agent) await agent.shutdown('signal');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
  }
}, 35_000);
