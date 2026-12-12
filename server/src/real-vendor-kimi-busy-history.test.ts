import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';

// Opt-in real Kimi Code 2.9.0 probe for the busy-turn history boundary. It sends a prompt whose
// tool use pauses the turn on a native permission request, confirms the live turn is inProgress,
// calls the product /history while the runtime still owns the session, resolves the approval, and
// then checks the normal terminal and post-settlement history. Synthetic cwd/session; installed
// login used normally; temporary SQLite/data dir and an OS-assigned loopback port.
const real = process.env.DOVUN_REAL_KIMI_BUSY === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-kimi-busy-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { in: nodeIds } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.project.deleteMany({ where: { id: { startsWith: 'kimi48b-project-' } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'agent') }) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[kimi48b] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'kimi')) return child;
    await sleep(100);
  }
  throw new Error('real Kimi NodeAgent did not become ready');
}

it.runIf(real)('real Kimi refuses history while a turn is in progress and resumes it after settlement', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'kimi48b-node' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  nodeIds.push(nodeId);
  const root = join(folder, 'kimi48b');
  const rawCwd = join(root, 'project');
  await mkdir(rawCwd, { recursive: true });
  const cwd = await realpath(rawCwd);
  const stamp = new Date().toISOString();
  const project = await prisma.project.create({ data: { id: `kimi48b-project-${nodeId}`, name: 'kimi48b project', createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  await spawnAgent(root, nodeId, token, cwd);

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'kimi', commandId: 'kimi48b-start' });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1&advancedPermissions=1`).then((response) => response.body.data.snapshot as Record<string, any> | null);
  let snapshot = await detail();
  for (let i = 0; i < 300 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot?.epoch).toBeGreaterThan(0);
  const threadId = String(snapshot!.threadId);

  const prompt = 'Run the shell command printf KIMI48_BUSY_OK and then reply with its output.';
  const sent = await owner.post(`${base}/commands`).send({ operation: 'send', commandId: 'kimi48b-busy', expectedEpoch: snapshot!.epoch, text: prompt });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);

  // Wait for a live inProgress turn. A pending native permission is the strongest overlap proof.
  let busy: Record<string, any> | null = null;
  let approval: { id: string; options?: Array<{ id: string; kind?: string; name?: string }> } | undefined;
  for (let i = 0; i < 600; i += 1) {
    snapshot = await detail();
    const view = snapshot?.view as { turn?: { id?: string; status?: string }; approvals?: Array<{ id: string; options?: Array<{ id: string; kind?: string; name?: string }> }> } | undefined;
    if (view?.turn?.id === 'kimi48b-busy' && view.turn.status === 'inProgress') {
      busy = snapshot!;
      approval = view.approvals?.[0];
      if (approval) break;
    }
    if (view?.turn?.id === 'kimi48b-busy' && ['completed', 'failed', 'interrupted'].includes(view.turn.status ?? '')) break;
    await sleep(100);
  }

  let busyHistory: Record<string, any> | null = null;
  if (busy) busyHistory = await owner.post(`${base}/history`).send({});

  let approvalDecision: string | null = null;
  if (busy && approval) {
    const options = approval.options ?? [];
    const chosen = options.find((option) => /reject|deny|decline/i.test(`${option.kind ?? ''} ${option.name ?? ''} ${option.id}`)) ?? options[0];
    if (chosen) {
      const decided = await owner.post(`${base}/commands`).send({
        operation: 'choosePermission', commandId: 'kimi48b-choose', expectedEpoch: busy.epoch,
        requestId: approval.id, optionId: chosen.id,
      });
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      approvalDecision = chosen.id;
    }
  }

  // The turn must settle normally after the approval decision (or after its own completion).
  let done = await detail();
  for (let i = 0; i < 600; i += 1) {
    const view = done?.view as { turn?: { id?: string; status?: string } } | undefined;
    if (view?.turn?.id === 'kimi48b-busy' && ['completed', 'failed', 'interrupted'].includes(view.turn.status ?? '')) break;
    await sleep(200);
    done = await detail();
  }
  await sleep(1_000);
  done = await detail();
  const doneView = done?.view as { turn?: { id?: string; status?: string }; messages?: Array<Record<string, any>>; approvals?: unknown[] } | undefined;
  const doneMessages = doneView?.messages ?? [];
  const finals = doneMessages.filter((message) => message.role === 'assistant' && message.phase === 'final_answer').length;
  const userEchoes = doneMessages.filter((message) => message.role === 'user' && message.clientCommandId === 'kimi48b-busy').length;
  const afterHistory = await owner.post(`${base}/history`).send({});
  expect(afterHistory.status, JSON.stringify(afterHistory.body)).toBe(200);
  const afterView = afterHistory.body.data.view as { turns?: Array<{ id: string }>; messages?: Array<Record<string, any>> };
  const afterMessages = afterView.messages ?? [];
  const afterFinals = afterMessages.filter((message) => message.role === 'assistant' && message.phase === 'final_answer').length;
  const afterUser = afterMessages.filter((message) => message.role === 'user' && message.clientCommandId === 'kimi48b-busy').length;
  const afterTurnAdopted = (afterView.turns ?? []).some((turn) => turn.id === 'kimi48b-busy');

  const out = {
    version: '2.9.0', sessionId, threadId,
    busy: busy ? {
      turn: (busy.view as { turn?: { id?: string; status?: string } }).turn,
      approvals: (busy.view as { approvals?: unknown[] }).approvals?.length ?? 0,
      http: busyHistory?.status ?? null,
      code: busyHistory?.body?.code ?? null,
      error: busyHistory?.body?.error ?? null,
    } : { observed: false },
    approvalDecision,
    settled: { turn: doneView?.turn ?? null, finals, userEchoes, approvals: doneView?.approvals?.length ?? 0 },
    historyAfter: { http: afterHistory.status, finals: afterFinals, users: afterUser, turnAdopted: afterTurnAdopted },
  };
  console.log(JSON.stringify({ event: 'real-kimi-busy-history', ...out }));

  expect(busy).toBeTruthy();
  expect(busyHistory?.status).toBe(409);
  expect(busyHistory?.body?.code).toBe('HARNESS_READ_UNAVAILABLE');
  expect(String(busyHistory?.body?.error ?? '')).toContain('正在处理当前轮');
  expect(['completed', 'failed', 'interrupted']).toContain(doneView?.turn?.status);
  expect(finals).toBeLessThanOrEqual(1);
  expect(userEchoes).toBe(1);
  expect(afterView.turns?.some((turn) => turn.id === 'kimi48b-busy')).toBe(true);
  expect(afterFinals).toBeLessThanOrEqual(1);
  expect(afterUser).toBe(1);
}, 600_000);
