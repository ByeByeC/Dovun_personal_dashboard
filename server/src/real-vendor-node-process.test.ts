import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { ownerActor } from './application/security.js';
import { authorizeWorkDispatchPlan, createWorkDispatchPlan, runWorkDispatchOnce } from './application/work-dispatch.js';
import { readWorkReceipt } from './application/work-requests.js';
import { supportsHarness } from './application/harness-sessions.js';
import type { HarnessKind } from './node-agent/harness-protocol.js';

// Real vendor smoke. It is skipped unless explicitly enabled, because it spawns the installed
// Codex/Claude/ZCode/OpenCode/Grok/DSH/Kimi CLIs with the user's existing official login.
// Dovun itself stays isolated: temporary SQLite, loopback Express, temporary project and
// temporary NodeAgent data dir. No production service, real project or Dovun data directory is
// used, and no vendor credential is read, printed or copied by this test.
const real = process.env.DOVUN_REAL_VENDORS === '1';
const api = (path: string) => `/api/v1${path}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const exec = promisify(execFile);
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];
const projectIds: string[] = [];
const conversationIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-vendor-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.workAttemptFinalResult.deleteMany({});
  await prisma.workAttemptEvidence.deleteMany({});
  await prisma.workAttempt.deleteMany({});
  await prisma.harnessDispatch.deleteMany({});
  await prisma.harnessDispatchPlan.deleteMany({});
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { in: nodeIds } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.workRequest.deleteMany({});
  await prisma.projectLocation.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
  await prisma.conversation.deleteMany({ where: { id: { in: conversationIds } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function version(binary: string) {
  try {
    const { stdout } = await exec(binary, ['--version'], { timeout: 10_000 });
    return stdout.trim().split('\n')[0] ?? '';
  } catch (error) {
    return `unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function runVendor(harness: HarnessKind, binary: string) {
  const name = `real-${harness}`;
  const owner = ownerRequest(app);
  const node = await owner.post('/api/nodes').send({ name: `${name} node` });
  expect(node.status).toBe(200);
  const nodeId = node.body.data.node.id as string;
  nodeIds.push(nodeId);
  const token = node.body.data.token as string;
  const timestamp = new Date().toISOString();
  const root = join(folder, `${name}-${nodeId}`);
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'README.md'), '# Synthetic vendor smoke project\n');
  if (harness === 'opencode') {
    // Project-level model selection only; the global provider/auth config is untouched.
    await writeFile(join(cwd, 'opencode.json'), JSON.stringify({
      '$schema': 'https://opencode.ai/config.json',
      model: process.env.DOVUN_OPENCODE_MODEL || 'opencode/deepseek-v4.1-flash',
    }, null, 2) + '\n');
  }
  await exec('git', ['init', '-q'], { cwd });
  await exec('git', ['add', 'README.md'], { cwd });
  await exec('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'fixture'], { cwd });
  const project = await prisma.project.create({ data: { id: `${name}-project-${nodeId}`, name: `${name} project`, createdAt: timestamp, updatedAt: timestamp } });
  projectIds.push(project.id);
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: timestamp, updatedAt: timestamp,
  } });
  const conversationId = `${name}-conversation-${nodeId}`;
  conversationIds.push(conversationId);
  await prisma.conversation.create({ data: { id: conversationId, identityId: 'work', createdAt: timestamp, updatedAt: timestamp } });
  const marker = `REAL_VENDOR_OK_${harness.toUpperCase()}`;
  const userPrompt = `请只回复 ${marker}，不要调用任何工具。 在 ${name} project 用 ${harness} 执行`;
  const message = await prisma.message.create({ data: { conversationId, role: 'user', content: userPrompt, createdAt: timestamp } });
  const runId = `${name}-run-${nodeId}`;
  await prisma.agentRun.create({ data: {
    id: runId, conversationId, sourceUserMessageId: message.id,
    requestKey: `${name}-key-${nodeId}`, requestHash: `${name}-hash-${nodeId}`, state: 'completed',
    contextJson: JSON.stringify({
      schemaVersion: 2, identityId: 'work', page: 'chat', scope: { kind: 'inbox' }, taskId: null, materialId: null,
      selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null,
    }), modelMessagesJson: '[]', cursorJson: '{}', createdAt: timestamp, updatedAt: timestamp,
  } });
  let child: ChildProcess | undefined;
  const started = Date.now();
  try {
    child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      env: {
        ...process.env,
        DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'child-node') }),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.push(child);
    child.stderr?.on('data', (chunk) => process.stderr.write(`[${harness}-real-child] ${chunk}`));
    const readyBy = Date.now() + 30_000;
    while (Date.now() < readyBy) {
      const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
      if (row && row.lastSeenAt && supportsHarness(row, harness)) break;
      await sleep(100);
    }
    const ready = await prisma.agentNode.findUniqueOrThrow({ where: { id: nodeId } });
    expect(supportsHarness(ready, harness)).toBe(true);

    const plan = await createWorkDispatchPlan(ownerActor, {
      conversationId, messageId: message.id, harness, nodeId, locationId: location.id,
    }, { runId });
    expect('planId' in plan).toBe(true);
    const planId = 'planId' in plan ? plan.planId : undefined;
    if (!planId) throw new Error(`expected dispatch plan for ${harness}`);
    const planRow = await prisma.harnessDispatchPlan.findUniqueOrThrow({ where: { id: planId } });
    const authorized = await authorizeWorkDispatchPlan(ownerActor, planId, { conversationId, planHash: planRow.planHash });
    const workRequestId = authorized.workRequestId!;
    expect(workRequestId).toBeTruthy();

    const deadline = Date.now() + 150_000;
    let receipt: Awaited<ReturnType<typeof readWorkReceipt>> | null = null;
    while (Date.now() < deadline) {
      await runWorkDispatchOnce();
      receipt = await readWorkReceipt(ownerActor, workRequestId);
      if (receipt.attempts[0]?.finalResult) break;
      await sleep(250);
    }
    const result = receipt?.attempts[0]?.finalResult as { text?: string; resultId?: string; nativeTurnId?: string } | undefined;
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId } });
    const session = await prisma.harnessSession.findUniqueOrThrow({ where: { id: intent.sessionId! } });
    expect(result, `${harness} did not produce a final result (state=${intent.state}, error=${intent.lastError ?? ''})`).toBeTruthy();
    expect(result!.text).toContain(marker);
    expect(result!.resultId).toMatch(/^[a-f0-9]{64}$/);
    const route = await owner.get(api(`/work-requests/${workRequestId}/receipt`));
    expect(route.status).toBe(200);
    expect(route.body.data.attempts[0].finalResult).toMatchObject({ resultId: result!.resultId, text: result!.text });
    console.log(JSON.stringify({
      event: 'real-vendor-final-result', harness, version: await version(binary), protocol: session.harness,
      workRequestId, resultId: result!.resultId, nativeTurnId: result!.nativeTurnId,
      textLength: (result!.text ?? '').length, elapsedMs: Date.now() - started, nodeId, sessionId: session.id,
    }));
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => { child!.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
    }
  }
}

it.runIf(real)('Codex real CLI dispatch, stream and final result', async () => {
  await runVendor('codex', 'codex');
}, 200_000);

it.runIf(real)('Claude Code real CLI dispatch, stream and final result', async () => {
  await runVendor('claude', 'claude');
}, 200_000);

it.runIf(real)('ZCode real app-server dispatch, stream and final result', async () => {
  await runVendor('zcode', '/Applications/ZCode.app/Contents/MacOS/ZCode');
}, 200_000);

it.runIf(real)('OpenCode real shared service dispatch, stream and final result', async () => {
  await runVendor('opencode', 'opencode');
}, 200_000);

it.runIf(real)('Grok real ACP dispatch, stream and final result', async () => {
  await runVendor('grok', 'grok');
}, 200_000);

it.runIf(real)('DSH real ACP dispatch, stream and final result', async () => {
  await runVendor('dsh', 'dsh');
}, 200_000);

it.runIf(real)('Kimi Code real ACP dispatch, stream and final result', async () => {
  await runVendor('kimi', 'kimi');
}, 200_000);
