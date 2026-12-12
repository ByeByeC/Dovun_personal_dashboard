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

// Opt-in real Kimi Code 2.9.0 probe for the remaining 6.8 gap: whether a real native
// session/load replay can be paired with the in-memory live snapshot by the same tail rules the
// product uses. Synthetic cwd/session only; the installed login is used normally. Dovun runs on a
// temporary SQLite, temporary data directory, OS-assigned loopback port and disabled sync.
const real = process.env.DOVUN_REAL_KIMI_HISTORY === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];
const projectIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-kimi-history-'));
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
  await prisma.projectLocation.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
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
  child.stderr?.on('data', (chunk) => process.stderr.write(`[kimi48] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'kimi')) return child;
    await sleep(100);
  }
  throw new Error('real Kimi NodeAgent did not become ready');
}

type Message = { id?: string; turnId?: string; role?: string; text?: string; clientCommandId?: string; phase?: string };
type View = { turn?: { id?: string; status?: string } | null; turns?: Array<{ id: string; status: string }>; messages?: Message[] };

it.runIf(real)('real Kimi history read reuses the live connection and adopts the command identity', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'kimi48-node' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  nodeIds.push(nodeId);
  const root = join(folder, 'kimi48');
  const rawCwd = join(root, 'project');
  await mkdir(rawCwd, { recursive: true });
  const cwd = await realpath(rawCwd);
  const stamp = new Date().toISOString();
  const project = await prisma.project.create({ data: { id: `kimi48-project-${nodeId}`, name: 'kimi48 project', createdAt: stamp, updatedAt: stamp } });
  projectIds.push(project.id);
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  await spawnAgent(root, nodeId, token, cwd);

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'kimi', commandId: 'kimi48-start' });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1`).then((response) => response.body.data.snapshot as Record<string, any> | null);
  let snapshot = await detail();
  for (let i = 0; i < 300 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot?.epoch).toBeGreaterThan(0);
  const threadId = String(snapshot!.threadId);

  const send = async (commandId: string, text: string) => {
    const sent = await owner.post(`${base}/commands`).send({ operation: 'send', commandId, expectedEpoch: snapshot!.epoch, text });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    let done = await detail();
    for (let i = 0; i < 600; i += 1) {
      const view = done?.view as View | undefined;
      if (view?.turn?.id === commandId && ['completed', 'failed', 'interrupted'].includes(view.turn.status ?? '')) break;
      await sleep(200);
      done = await detail();
    }
    await sleep(300);
    done = await detail();
    snapshot = done;
    return done;
  };

  const oneText = 'Reply with KIMI48_HISTORY_ONE and nothing else.';
  const twoText = 'Reply with KIMI48_HISTORY_TWO and nothing else.';
  const afterOne = await send('kimi48-one', oneText);
  expect((afterOne?.view as View)?.turn?.status).toBe('completed');
  const afterTwo = await send('kimi48-two', twoText);
  const liveView = (afterTwo?.view ?? {}) as View;
  expect(liveView.turn?.status).toBe('completed');
  const liveMessages = liveView.messages ?? [];

  const historyResponse = await owner.post(`${base}/history`).send({});
  expect(historyResponse.status, JSON.stringify(historyResponse.body)).toBe(200);
  const historyView = historyResponse.body.data.view as View;
  const historyMessages = historyView.messages ?? [];
  const pick = (messages: Message[], marker: string) => messages.filter((message) => message.role === 'assistant' && message.phase === 'final_answer' && String(message.text).includes(marker));
  const liveOne = pick(liveMessages, 'KIMI48_HISTORY_ONE');
  const liveTwo = pick(liveMessages, 'KIMI48_HISTORY_TWO');
  const historyOne = pick(historyMessages, 'KIMI48_HISTORY_ONE');
  const historyTwo = pick(historyMessages, 'KIMI48_HISTORY_TWO');
  const historyUser = (commandId: string) => historyMessages.filter((message) => message.role === 'user' && message.clientCommandId === commandId);

  const out = {
    version: '2.9.0',
    sessionId, threadId,
    live: {
      turn: liveView.turn?.status,
      turns: liveView.turns?.map((turn) => [turn.id, turn.status]),
      one: liveOne.map((message) => [message.id, message.turnId, message.phase, message.text]),
      two: liveTwo.map((message) => [message.id, message.turnId, message.phase, message.text]),
      userOne: liveMessages.filter((message) => message.role === 'user' && message.clientCommandId === 'kimi48-one').map((message) => [message.id, message.turnId]),
      userTwo: liveMessages.filter((message) => message.role === 'user' && message.clientCommandId === 'kimi48-two').map((message) => [message.id, message.turnId]),
    },
    history: {
      http: historyResponse.status,
      turns: historyView.turns?.map((turn) => [turn.id, turn.status]),
      one: historyOne.map((message) => [message.id, message.turnId, message.text]),
      two: historyTwo.map((message) => [message.id, message.turnId, message.text]),
      userOne: historyUser('kimi48-one').map((message) => [message.id, message.turnId, message.clientCommandId]),
      userTwo: historyUser('kimi48-two').map((message) => [message.id, message.turnId, message.clientCommandId]),
    },
    paired: {
      secondTurnAdopted: historyTwo.length === 1 && historyTwo[0].turnId === 'kimi48-two',
      secondMessageAdopted: historyTwo.length === 1 && liveTwo.length === 1 && historyTwo[0].id === liveTwo[0].id,
      firstTurnAdopted: historyOne.length === 1 && historyOne[0].turnId === 'kimi48-one',
      firstMessageAdopted: historyOne.length === 1 && liveOne.length === 1 && historyOne[0].id === liveOne[0].id,
      userTwoHasLiveCommand: historyUser('kimi48-two').length === 1,
      userOneHasLiveCommand: historyUser('kimi48-one').length === 1,
      sameTurnIds: (historyView.turns ?? []).some((turn) => turn.id === 'kimi48-one')
        && (historyView.turns ?? []).some((turn) => turn.id === 'kimi48-two'),
      noDuplicateFinals: historyOne.length === 1 && historyTwo.length === 1,
    },
  };
  console.log(JSON.stringify({ event: 'real-kimi-history', ...out }));

  expect(liveOne.length).toBe(1);
  expect(liveTwo.length).toBe(1);
  expect(liveView.turn?.status).toBe('completed');
  expect(out.paired).toEqual({
    secondTurnAdopted: true,
    secondMessageAdopted: true,
    firstTurnAdopted: true,
    firstMessageAdopted: true,
    userTwoHasLiveCommand: true,
    userOneHasLiveCommand: true,
    sameTurnIds: true,
    noDuplicateFinals: true,
  });
}, 600_000);
