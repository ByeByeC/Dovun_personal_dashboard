import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, symlink } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { app } from './app.js';
import { createWorkDispatchPlan, processWorkDispatch } from './application/work-dispatch.js';
import { ownerActor } from './application/security.js';
import { prisma } from './infrastructure/prisma.js';
import { NodeAgent } from './node-agent/agent.js';
import ownerRequest, { ownerSession } from './test-auth.js';

const now = () => new Date().toISOString();
const plans = '/api/v1/work-dispatch-plans';
const receiptPath = (requestId: string) => '/api/v1/work-requests/' + requestId + '/receipt';
const isolatedFixture = process.env.DOVUN_DISPATCH_BOUNDARY_FIXTURE === '1';

async function propose(conversationId: string, content: string, sessionId?: string) {
  const message = await prisma.message.create({ data: { conversationId, role: 'user', content, createdAt: now() } });
  const run = await prisma.agentRun.create({ data: {
    conversationId, sourceUserMessageId: message.id, requestKey: message.id, requestHash: message.id, state: 'completed',
    contextJson: JSON.stringify({
      schemaVersion: 2, identityId: 'work', page: 'chat', scope: { kind: 'inbox' }, taskId: null, materialId: null,
      selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null,
    }),
    modelMessagesJson: '[]', cursorJson: '{}', createdAt: now(), updatedAt: now(),
  } });
  const plan = await createWorkDispatchPlan(ownerActor, { conversationId, messageId: message.id, harness: 'codex', sessionId }, { runId: run.id });
  if (!('planId' in plan) || !plan.planId) throw new Error('Expected the fixture target to resolve');
  return plan.planId;
}

async function pollUntil(agent: NodeAgent, ready: () => Promise<boolean>) {
  for (let tries = 0; tries < 120; tries++) {
    await agent.pollOnce();
    if (await ready()) return;
    await delay(30);
  }
  throw new Error('NodeAgent did not reach the expected state');
}

async function crashAfterQueueingStart(outboxId: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { processWorkDispatch } from './src/application/work-dispatch.ts';
    const result = await processWorkDispatch(process.argv[1]);
    if (result !== 'waiting') throw new Error('Unexpected initial outbox outcome: ' + result);
    process.kill(process.pid, 'SIGKILL');
  `, outboxId], { signal: AbortSignal.timeout(12_000), stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr!.on('data', data => { stderr += data; });
  const [exitCode, signal] = await once(child, 'exit');
  expect({ exitCode, signal }, stderr).toEqual({ exitCode: null, signal: 'SIGKILL' });
}

it.runIf(isolatedFixture)('confirms and recovers one dispatch over HTTP, withholding revoked leases and rejecting cwd drift before native send', async () => {
  // Keep durable crash evidence in a dedicated database, outside the default shared test run.
  expect(await prisma.agentNode.count()).toBe(0);
  expect(await prisma.workRequest.count()).toBe(0);
  expect(await prisma.harnessDispatchPlan.count()).toBe(0);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-dispatch-wire-')));
  const registered = join(root, 'project');
  const alternate = join(root, 'alternate');
  const library = join(root, 'library');
  const calls = join(root, 'calls.log');
  await Promise.all([mkdir(registered), mkdir(alternate), mkdir(library)]);
  vi.stubEnv('DOVUN_CODEX_BIN', fileURLToPath(new URL('../test/stub-harness-codex.mjs', import.meta.url)));
  vi.stubEnv('HARNESS_TEST_CALLS', calls);
  vi.stubEnv('HARNESS_TEST_HISTORY', join(root, 'history.json'));
  vi.stubEnv('HARNESS_TEST_LIBRARY', library);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const owner = ownerRequest(app);
  let agent: NodeAgent | undefined;
  try {
    const paired = await owner.post('/api/nodes').send({ name: 'Synthetic dispatch Mac' });
    expect(paired.status).toBe(200);
    const { node, token } = paired.body.data;
    let dropDelivery: string | null = null;
    let repointOnDelivery: string | null = null;
    const leased: string[] = [];
    agent = new NodeAgent({ server: origin, token, roots: [root], dataDir: join(root, 'agent') }, async (url, init) => {
      if (new URL(String(url)).origin !== origin) throw new Error('Unexpected fixture origin');
      // This fixture simulates a lost HTTP lease. A negotiated relay would deliver
      // the command over the socket before this interceptor could drop the response.
      const headers = new Headers(init?.headers);
      headers.delete('X-Dovun-Harness-Relay');
      const response = await fetch(url, { ...init, headers });
      if (!String(url).endsWith('/lease') || !response.ok) return response;
      type Assignment = { commands: Array<{ command: { commandId: string } }> };
      const { data } = await response.clone().json() as { data: { harness?: Assignment; harnesses?: Assignment[] } };
      const leases = data.harness ? [data.harness] : data.harnesses ?? [];
      const ids = leases.flatMap(lease => lease.commands.map(delivery => delivery.command.commandId));
      leased.push(...ids);
      if (dropDelivery && ids.includes(dropDelivery)) {
        dropDelivery = null;
        throw new Error('Synthetic lost lease response');
      }
      if (repointOnDelivery && ids.includes(repointOnDelivery)) {
        repointOnDelivery = null;
        await rename(registered, join(root, 'moved'));
        await symlink(alternate, registered, 'dir');
      }
      return response;
    });
    await agent.pollOnce();
    await agent.pollOnce();
    const activeNode = await prisma.agentNode.findUniqueOrThrow({ where: { id: node.id } });
    expect(JSON.parse(activeNode.capabilitiesJson)).toMatchObject({ harnessKinds: expect.arrayContaining(['codex']) });
    const project = await prisma.project.create({ data: { name: 'Synthetic dispatch', createdAt: now(), updatedAt: now() } });
    await prisma.projectLocation.create({ data: {
      projectId: project.id, nodeId: node.id, path: registered, status: 'verified', createdAt: now(), updatedAt: now(),
    } });
    const conversation = await prisma.conversation.create({ data: { identityId: 'work', createdAt: now(), updatedAt: now() } });
    const conversationId = conversation.id;
    const instruction = '完成测试：请在 Codex 执行合成任务';
    const planId = await propose(conversationId, instruction);
    const path = plans + '/' + planId;
    const preview = await owner.get(path).query({ conversationId });
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({ status: 'pending', workRequestId: null, preview: { sendText: instruction, target: { registeredCwd: registered } } });
    const confirm = { conversationId, planHash: preview.body.data.planHash };
    expect(await prisma.harnessDispatch.count({ where: { authorizationId: planId } })).toBe(0);
    const auth = await ownerSession(app);
    const missingCsrf = await fetch(origin + path + '/authorize', {
      method: 'POST', headers: { Cookie: auth.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(confirm),
    });
    expect(missingCsrf.status).toBe(403);
    const confirmations = await Promise.all([owner.post(path + '/authorize').send(confirm), owner.post(path + '/authorize').send(confirm)]);
    expect(confirmations.map(item => item.status)).toEqual([200, 200]);
    const workRequestId = confirmations[0]!.body.data.workRequestId;
    expect(confirmations[1]!.body.data.workRequestId).toBe(workRequestId);
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId } });
    expect(intent).toMatchObject({ authorizationId: planId, authorizationHash: confirm.planHash, requestHash: confirm.planHash });

    await crashAfterQueueingStart(intent.id);
    const started = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } });
    const sessionId = started.sessionId!;
    expect(sessionId).toBeTruthy();
    await prisma.harnessDispatchPlan.update({ where: { id: planId }, data: { usedAt: null } });
    await agent.pollOnce();
    expect(leased).not.toContain(intent.startCommandId);
    expect(await prisma.harnessCommand.findUnique({ where: { sessionId_commandId: { sessionId, commandId: intent.startCommandId } } }))
      .toMatchObject({ status: 'queued' });
    await prisma.harnessDispatchPlan.update({ where: { id: planId }, data: { usedAt: started.authorizedAt, operationId: 'different-operation' } });
    await agent.pollOnce();
    expect(leased).not.toContain(intent.startCommandId);
    await prisma.harnessDispatchPlan.update({ where: { id: planId }, data: { operationId: intent.operationId! } });

    dropDelivery = intent.startCommandId;
    await expect(agent.pollOnce()).rejects.toThrow();
    const firstLease = await prisma.harnessCommand.findUniqueOrThrow({
      where: { sessionId_commandId: { sessionId, commandId: intent.startCommandId } },
    });
    expect(firstLease).toMatchObject({ status: 'dispatched', dispatchedAt: expect.any(String) });
    await pollUntil(agent, async () => {
      const command = await prisma.harnessCommand.findUnique({ where: { sessionId_commandId: { sessionId, commandId: intent.startCommandId } } });
      return command?.status === 'accepted';
    });
    expect(await prisma.harnessCommand.findUnique({ where: { sessionId_commandId: { sessionId, commandId: intent.startCommandId } } }))
      .toMatchObject({ status: 'accepted', dispatchedAt: firstLease.dispatchedAt });
    await expect(processWorkDispatch(intent.id)).resolves.toBe('sent');
    await pollUntil(agent, async () => (await owner.get(receiptPath(workRequestId))).body.data?.receipt?.status === 'completed');
    expect(await prisma.harnessCommand.count({ where: { sessionId } })).toBe(2);
    expect(await prisma.workAttempt.count({ where: { requestId: workRequestId } })).toBe(1);
    expect(await prisma.workRequest.count({ where: { ownerId: intent.ownerId, requestId: intent.operationId! } })).toBe(1);
    expect(await prisma.harnessDispatch.count({ where: { ownerId: intent.ownerId, operationId: intent.operationId } })).toBe(1);
    expect((await readFile(calls, 'utf8')).match(/^turn\/start$/gm)).toHaveLength(1);

    const before = (await owner.get(receiptPath(workRequestId))).body.data;
    // The activity endpoint lives on the separate activity branch. Apply its visibility
    // transition here to exercise the shared receipt and dispatcher on this candidate.
    await prisma.workRequest.update({ where: { id: workRequestId }, data: { tracking: 'activity' } });
    expect(await processWorkDispatch(intent.id)).toBe('skipped');
    await agent.pollOnce();
    const after = (await owner.get(receiptPath(workRequestId))).body.data;
    expect(after).toMatchObject({ id: workRequestId, tracking: 'activity', receipt: before.receipt, attempts: before.attempts });
    expect(await prisma.harnessCommand.count({ where: { sessionId } })).toBe(2);

    const next = await propose(conversationId, '完成测试：请用 Codex 继续会话 ' + sessionId, sessionId);
    const continuation = (await owner.get(plans + '/' + next).query({ conversationId })).body.data;
    const second = await owner.post(plans + '/' + next + '/authorize').send({ conversationId, planHash: continuation.planHash });
    expect(second.status).toBe(200);
    const nextIntent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: second.body.data.workRequestId } });
    expect(await processWorkDispatch(nextIntent.id)).toBe('sent');
    await prisma.harnessDispatch.update({ where: { id: nextIntent.id }, data: { authorizationHash: '' } });
    await agent.pollOnce();
    expect(leased).not.toContain(nextIntent.sendCommandId);
    await prisma.harnessDispatch.update({ where: { id: nextIntent.id }, data: { authorizationHash: continuation.planHash } });
    repointOnDelivery = nextIntent.sendCommandId;
    await pollUntil(agent, async () => (await owner.get(receiptPath(nextIntent.workRequestId))).body.data?.receipt?.status === 'failed');
    expect(leased).toContain(nextIntent.sendCommandId);
    expect((await owner.get(receiptPath(nextIntent.workRequestId))).body.data.receipt.error).toContain('执行目录已变化');
    expect((await readFile(calls, 'utf8')).match(/^turn\/start$/gm)).toHaveLength(1);

    const fresh = await propose(conversationId, '完成测试：用 Codex 新建合成会话');
    const freshPreview = (await owner.get(plans + '/' + fresh).query({ conversationId })).body.data;
    const freshConfirmation = await owner.post(plans + '/' + fresh + '/authorize').send({ conversationId, planHash: freshPreview.planHash });
    expect(freshConfirmation.status).toBe(200);
    const freshIntent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: freshConfirmation.body.data.workRequestId } });
    expect(await processWorkDispatch(freshIntent.id)).toBe('waiting');
    await pollUntil(agent, async () => (await prisma.harnessCommand.findFirst({ where: { commandId: freshIntent.startCommandId } }))?.status === 'rejected');
    expect((await prisma.harnessCommand.findFirst({ where: { commandId: freshIntent.startCommandId } }))?.error).toContain('执行目录已变化');
    expect((await readFile(calls, 'utf8')).match(/^thread\/start$/gm)).toHaveLength(1);
  } finally {
    if (agent) await agent.shutdown('signal');
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs();
  }
}, 35_000);
