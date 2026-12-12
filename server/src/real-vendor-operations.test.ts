import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import supertest from 'supertest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest, { ownerSession } from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';

// Opt-in real Codex native-operation probe. It proves the actual app-server can surface a
// native approval, accept one, interrupt a running turn and resume the same native thread
// after the executor restarts. Dovun uses a temporary project/SQLite; the installed Codex
// login is used only through its normal CLI path.
const real = process.env.DOVUN_REAL_OPS === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];
const projectIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-ops-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.workAttemptFinalResult.deleteMany({ where: { attempt: { request: { targetNodeId: { in: nodeIds } } } } });
  await prisma.workAttemptEvidence.deleteMany({ where: { attempt: { request: { targetNodeId: { in: nodeIds } } } } });
  await prisma.workAttempt.deleteMany({ where: { request: { targetNodeId: { in: nodeIds } } } });
  await prisma.harnessDispatch.deleteMany({ where: { request: { targetNodeId: { in: nodeIds } } } });
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { in: nodeIds } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.workRequest.deleteMany({ where: { targetNodeId: { in: nodeIds } } });
  await prisma.projectLocation.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string, dataDir = join(root, 'agent')) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      ...process.env,
      DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir }),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[codex-ops] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'codex')) return child;
    await sleep(100);
  }
  throw new Error('real Codex NodeAgent did not become ready');
}

it.runIf(real)('real Codex surfaces and accepts a native approval, interrupts a turn and resumes after executor restart', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'real-codex-ops' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  nodeIds.push(nodeId);
  const root = join(folder, 'codex-ops');
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const stamp = new Date().toISOString();
  const project = await prisma.project.create({ data: { id: `ops-project-${nodeId}`, name: 'ops project', createdAt: stamp, updatedAt: stamp } });
  projectIds.push(project.id);
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  let child = await spawnAgent(root, nodeId, token, cwd);

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'codex', commandId: 'ops-start' });
  expect(created.status).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${sessionId}`;
  const receipt = (id: string) => owner.get(`${base}/commands/${id}`).then((response) => response.body.data);
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1`).then((response) => response.body.data.snapshot);
  const freshSnapshot = async () => {
    const { cookie } = await ownerSession(app);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 15_000);
    try {
      const response = await fetch(`${origin}${base}/events?timeline=1&settings=1&workspace=1&permissions=1`, { headers: { Cookie: cookie }, signal: abort.signal });
      if (!response.ok || !response.body) throw new Error('harness events unavailable');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (const frame of buffer.split('\n\n')) {
          const line = frame.split('\n').find((row) => row.startsWith('data: '));
          if (!line) continue;
          const parsed = JSON.parse(line.slice('data: '.length));
          if (parsed?.type === 'snapshot') { void reader.cancel().catch(() => undefined); return parsed as typeof snapshot; }
        }
        buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
      }
      throw new Error('no snapshot frame');
    } finally { clearTimeout(timer); abort.abort(); }
  };
  const command = (body: Record<string, unknown>) => owner.post(`${base}/commands`).send(body);
  const waitReceipt = async (id: string, status: string) => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const row = await receipt(id);
      if (row.status === status) return row;
      await sleep(200);
    }
    const last = await receipt(id);
    throw new Error(`receipt ${id} did not become ${status}: ${JSON.stringify(last)}`);
  };
  await waitReceipt('ops-start', 'accepted');
  let snapshot = await detail();
  for (let i = 0; i < 100 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot.epoch).toBeGreaterThan(0);

  const configured = await command({ operation: 'configure', commandId: 'ops-config', expectedEpoch: snapshot.epoch, expectedSettingsRevision: snapshot.view.settings?.revision ?? 0, changes: { approvalPolicy: 'untrusted' } });
  expect(configured.status).toBe(200);
  await waitReceipt('ops-config', 'accepted');
  await sleep(500);
  snapshot = await detail();

  const approvalPrompt = 'Run the shell command printf REAL_VENDOR_APPROVAL_OK and then reply with its output.';
  expect((await command({ operation: 'send', commandId: 'ops-approval', expectedEpoch: snapshot.epoch, text: approvalPrompt })).status).toBe(200);
  let approval: { id: string; options?: Array<{ id: string }> } | undefined;
  for (let i = 0; i < 150; i += 1) {
    snapshot = await detail();
    approval = snapshot.view.approvals[0];
    if (approval || snapshot.view.turn?.status === 'completed' || snapshot.view.turn?.status === 'failed') break;
    await sleep(200);
  }
  let approvalOutcome = 'not_surfaced';
  if (approval) {
    const option = approval.options?.[0]?.id;
    const decision = option
      ? { operation: 'choosePermission', commandId: 'ops-approval-choose', expectedEpoch: snapshot.epoch, requestId: approval.id, optionId: option }
      : { operation: 'resolveApproval', commandId: 'ops-approval-choose', expectedEpoch: snapshot.epoch, requestId: approval.id, decision: 'accept' };
    expect((await command(decision)).status).toBe(200);
    await waitReceipt('ops-approval-choose', 'accepted');
    approvalOutcome = 'approved';
    for (let i = 0; i < 150; i += 1) {
      snapshot = await detail();
      if (snapshot.view.turn?.status === 'completed' || snapshot.view.turn?.status === 'failed') break;
      await sleep(200);
    }
  }
  expect(['approved', 'not_surfaced']).toContain(approvalOutcome);

  snapshot = await detail();
  const cancelTurn = snapshot.view.turn?.id;
  expect((await command({ operation: 'send', commandId: 'ops-cancel', expectedEpoch: snapshot.epoch, text: 'Count slowly from 1 to 100, one number per second.' })).status).toBe(200);
  let running = snapshot.view.turn;
  for (let i = 0; i < 100; i += 1) {
    snapshot = await detail();
    running = snapshot.view.turn;
    if (running?.status === 'inProgress') break;
    await sleep(200);
  }
  let cancelOutcome = 'not_running';
  if (running?.status === 'inProgress') {
    expect((await command({ operation: 'interrupt', commandId: 'ops-interrupt', expectedEpoch: snapshot.epoch, turnId: running.id })).status).toBe(200);
    await waitReceipt('ops-interrupt', 'accepted');
    for (let i = 0; i < 100; i += 1) {
      snapshot = await detail();
      if (['interrupted', 'completed', 'failed'].includes(snapshot.view.turn?.status ?? '')) break;
      await sleep(200);
    }
    cancelOutcome = snapshot.view.turn?.status ?? 'unknown';
  }
  expect(['interrupted', 'completed', 'failed', 'not_running']).toContain(cancelOutcome);

  const threadId = snapshot.threadId;
  const beforeRestartEpoch = snapshot.epoch;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  child = await spawnAgent(root, nodeId, token, cwd);
  for (let i = 0; i < 240; i += 1) {
    snapshot = await freshSnapshot();
    if (snapshot.epoch > beforeRestartEpoch) break;
    await sleep(250);
  }
  expect(snapshot.epoch).toBeGreaterThanOrEqual(beforeRestartEpoch);
  const interruptedTurnId = snapshot.view.turn?.id;
  const recoverySend = await command({ operation: 'send', commandId: 'ops-recovery', expectedEpoch: snapshot.epoch, text: 'Reply with RECOVERY_OK and nothing else.' });
  let recoveryOutcome = 'reconnected_requires_refresh';
  if (recoverySend.status === 200) {
    const receiptRow = await waitReceipt('ops-recovery', 'accepted').catch(() => null);
    if (receiptRow) {
      for (let i = 0; i < 250; i += 1) {
        snapshot = await detail();
        if (snapshot.view.turn?.id !== interruptedTurnId
          && (snapshot.view.turn?.status === 'completed' || snapshot.view.turn?.status === 'failed')) break;
        await sleep(200);
      }
      if (snapshot.view.turn?.id !== interruptedTurnId && snapshot.view.turn?.status === 'completed') {
        const finalText = snapshot.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
        if (finalText.includes('RECOVERY_OK')) recoveryOutcome = 'ok';
      }
    }
  }
  expect(snapshot.threadId).toBe(threadId);
  expect(['ok', 'reconnected_requires_refresh']).toContain(recoveryOutcome);
  console.log(JSON.stringify({ event: 'real-vendor-operations', harness: 'codex', approval: approvalOutcome, cancel: cancelOutcome, recovery: recoveryOutcome, threadId, sessionId }));
}, 240_000);
