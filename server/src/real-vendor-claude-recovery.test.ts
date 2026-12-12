import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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

// Opt-in real Claude Code 2.1.345 recovery probe. It checks the one officially supported natural
// replay boundary available without editing the transcript: `--resume` after the executor restarts.
// Synthetic cwd/session, temporary SQLite/data dir, OS-assigned loopback port, disabled sync.
const real = process.env.DOVUN_REAL_CLAUDE_RECOVERY === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-claude-recovery-'));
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
  await prisma.project.deleteMany({ where: { id: { startsWith: 'cld48-project-' } } });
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
  child.stderr?.on('data', (chunk) => process.stderr.write(`[cld48] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'claude')) return child;
    await sleep(100);
  }
  throw new Error('real Claude NodeAgent did not become ready');
}

it.runIf(real)('real Claude resume after an executor restart replays the final answer exactly once', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'cld48-node' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  nodeIds.push(nodeId);
  const root = join(folder, 'cld48');
  const rawCwd = join(root, 'project');
  await mkdir(rawCwd, { recursive: true });
  const cwd = await realpath(rawCwd);
  await writeFile(join(cwd, 'README.md'), '# synthetic\n');
  const stamp = new Date().toISOString();
  const project = await prisma.project.create({ data: { id: `cld48-project-${nodeId}`, name: 'cld48 project', createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  let child = await spawnAgent(root, nodeId, token, cwd);

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'claude', commandId: 'cld48-start' });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1`).then((response) => response.body.data.snapshot as Record<string, any> | null);
  let snapshot = await detail();
  for (let i = 0; i < 150 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot?.epoch).toBeGreaterThan(0);
  const threadId = String(snapshot!.threadId);

  const prompt = 'Reply with CLAUDE48_RECOVERY_OK and nothing else.';
  const sent = await owner.post(`${base}/commands`).send({ operation: 'send', commandId: 'cld48-one', expectedEpoch: snapshot!.epoch, text: prompt });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  let done = await detail();
  for (let i = 0; i < 600; i += 1) {
    if (done?.view?.turn?.id === 'cld48-one' && done?.view?.turn?.status === 'completed') break;
    await sleep(200);
    done = await detail();
  }
  await sleep(1_000);
  done = await detail();
  const liveMessages = (done?.view?.messages ?? []) as Array<Record<string, any>>;
  const liveFinals = liveMessages.filter((message) => message.role === 'assistant' && message.phase === 'final_answer' && String(message.text).includes('CLAUDE48_RECOVERY_OK')).length;
  const liveUsers = liveMessages.filter((message) => message.role === 'user' && message.clientCommandId === 'cld48-one').length;
  const liveIds = liveMessages.map((message) => String(message.id));
  const beforeEpoch = Number(done?.epoch ?? 0);

  child.kill('SIGTERM');
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  child = await spawnAgent(root, nodeId, token, cwd);
  let reattached = await detail();
  for (let i = 0; i < 300 && Number(reattached?.epoch ?? 0) <= beforeEpoch; i += 1) { await sleep(250); reattached = await detail(); }
  const recoveredMessages = (reattached?.view?.messages ?? []) as Array<Record<string, any>>;
  const recoveredFinals = recoveredMessages.filter((message) => message.role === 'assistant' && String(message.text).includes('CLAUDE48_RECOVERY_OK')).length;
  const recoveredUsers = recoveredMessages.filter((message) => message.role === 'user' && String(message.text).includes('CLAUDE48_RECOVERY_OK')).length;
  const history = await owner.post(`${base}/history`).send({});
  expect(history.status, JSON.stringify(history.body)).toBe(200);
  const historyMessages = (history.body.data.view.messages ?? []) as Array<Record<string, any>>;
  const historyFinals = historyMessages.filter((message) => message.role === 'assistant' && String(message.text).includes('CLAUDE48_RECOVERY_OK')).length;
  const historyUsers = historyMessages.filter((message) => message.role === 'user' && String(message.text).includes('CLAUDE48_RECOVERY_OK')).length;

  const out = {
    version: '2.1.345', sessionId, threadId,
    live: { turn: done?.view?.turn?.status ?? null, finals: liveFinals, users: liveUsers, uniqueIds: new Set(liveIds).size === liveIds.length },
    recovered: { epoch: reattached?.epoch ?? null, threadId: reattached?.threadId ?? null, turn: reattached?.view?.turn?.status ?? null,
      finals: recoveredFinals, users: recoveredUsers },
    history: { finals: historyFinals, users: historyUsers,
      messages: historyMessages.map((message) => [message.id, message.turnId, message.role, message.phase, String(message.text).slice(0, 80)]) },
  };
  console.log(JSON.stringify({ event: 'real-claude-recovery', ...out }));

  expect(done?.view?.turn?.status).toBe('completed');
  expect(liveFinals).toBe(1);
  expect(liveUsers).toBe(1);
  expect(reattached?.threadId).toBe(threadId);
  expect(recoveredFinals).toBe(1);
  expect(recoveredUsers).toBe(1);
  expect(historyFinals).toBe(1);
  expect(historyUsers).toBe(1);
}, 600_000);
