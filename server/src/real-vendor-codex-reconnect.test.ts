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
import ownerRequest, { ownerSession } from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';
import { CodexAppServer, asObject } from './node-agent/harness-codex.js';

// Opt-in real Codex 0.172.0 reconnect/terminal/same-turn probe.
// The installed login is used normally. The model is a per-process override supplied by
// DOVUN_CODEX_BIN (a wrapper script); the global Codex config is never edited and no credential
// is read, copied or printed here. Dovun itself runs on a temporary SQLite, a temporary data
// directory, an OS-assigned loopback port and with sync disabled.
const real = process.env.DOVUN_REAL_CODEX_RECONNECT === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];
const projectIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-codex-reconnect-'));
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
  child.stderr?.on('data', (chunk) => process.stderr.write(`[cdx48] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'codex')) return child;
    await sleep(100);
  }
  throw new Error('real Codex NodeAgent did not become ready');
}

type Frame = {
  type?: string;
  view?: { turn?: { id?: string; status?: string } | null; messages?: Array<{ id?: string; role: string; text: string; clientCommandId?: string; phase?: string }> };
  event?: { kind?: string; turn?: { id?: string; status?: string }; message?: { id?: string; role?: string; text?: string; clientCommandId?: string } };
};

async function readEvents(base: string, timeoutMs: number, stopWhen?: (frames: Frame[]) => boolean) {
  const { cookie } = await ownerSession(app);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const frames: Frame[] = [];
  const turnIds: string[] = [];
  let sawInProgress = false;
  let completedTurnId = '';
  let finalText = '';
  try {
    const response = await fetch(`${origin}${base}/events?timeline=1&workspace=1&settings=1&permissions=1`, { headers: { Cookie: cookie }, signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`events HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      for (const packet of buffer.split('\n\n')) {
        const line = packet.split('\n').find((row) => row.startsWith('data: '));
        if (!line) continue;
        const parsed = JSON.parse(line.slice('data: '.length)) as Frame;
        frames.push(parsed);
        const turn = parsed.view?.turn ?? parsed.event?.turn;
        if (turn?.id && !turnIds.includes(turn.id)) turnIds.push(turn.id);
        if (turn?.status === 'inProgress') sawInProgress = true;
        const message = parsed.event?.kind === 'message' ? parsed.event?.message : undefined;
        const fromView = (parsed.view?.messages ?? []).filter((item) => item.role === 'assistant').at(-1);
        if (message?.role === 'assistant' && message.text) finalText = message.text;
        else if (fromView?.text) finalText = fromView.text;
        if (turn?.status === 'completed' && turn.id) {
          completedTurnId = turn.id;
          const messages = parsed.view?.messages ?? [];
          finalText = messages.filter((item) => item.role === 'assistant').at(-1)?.text ?? finalText;
        }
        if (stopWhen?.(frames)) { void reader.cancel().catch(() => undefined); return { frames, turnIds, sawInProgress, completedTurnId, finalText }; }
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
    }
  } catch { /* timeout/abort is part of the probe */ } finally { clearTimeout(timer); abort.abort(); }
  return { frames, turnIds, sawInProgress, completedTurnId, finalText };
}

it.runIf(real)('real Codex survives an SSE reconnect, ends once and does not duplicate the same command turn', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'cdx48-node' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  nodeIds.push(nodeId);
  const root = join(folder, 'cdx48');
  const rawCwd = join(root, 'project');
  await mkdir(rawCwd, { recursive: true });
  const cwd = await realpath(rawCwd);
  await writeFile(join(cwd, 'README.md'), '# synthetic\n');
  const stamp = new Date().toISOString();
  const project = await prisma.project.create({ data: { id: `cdx48-project-${nodeId}`, name: 'cdx48 project', createdAt: stamp, updatedAt: stamp } });
  projectIds.push(project.id);
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  let child = await spawnAgent(root, nodeId, token, cwd);

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'codex', commandId: 'cdx48-start' });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1`).then((response) => response.body.data.snapshot as Record<string, any> | null);
  let snapshot = await detail();
  for (let i = 0; i < 150 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot?.epoch).toBeGreaterThan(0);
  const threadId = String(snapshot!.threadId);

  const prompt = 'Reply with exactly these two tokens separated by a space: CODEX48_RECONNECT_OK CODEX48_RECONNECT_OK';
  const sendBody = { operation: 'send', commandId: 'cdx48-slow', expectedEpoch: snapshot!.epoch, text: prompt };
  // Open the event stream before the send, then drop it as soon as the turn is seen in progress.
  const firstPromise = readEvents(base, 30_000, (frames) =>
    frames.some((frame) => (frame.view?.turn ?? frame.event?.turn)?.status === 'inProgress'));
  const sent = await owner.post(`${base}/commands`).send(sendBody);
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  const first = await firstPromise;
  // Normal SSE reconnect: the second connection must observe the same native turn and its terminal.
  const second = await readEvents(base, 180_000);

  let done = await detail();
  for (let i = 0; i < 600 && done?.view?.turn?.status !== 'completed'; i += 1) { await sleep(200); done = await detail(); }
  await sleep(1_500);
  done = await detail();
  const doneMessages = (done?.view?.messages ?? []) as Array<Record<string, any>>;
  const finalTurnId = String(done?.view?.turn?.id ?? '');
  const userEchoes = doneMessages.filter((message) => message.role === 'user' && message.clientCommandId === 'cdx48-slow').length;
  const tokenFinals = doneMessages.filter((message) => message.role === 'assistant' && String(message.text).includes('CODEX48_RECONNECT_OK')).length;
  const ids = doneMessages.map((message) => String(message.id));
  const uniqueIds = new Set(ids).size === ids.length;

  // Native cross-check: one turn, one user echo and one final for this command.
  const native = await CodexAppServer.open(cwd, () => undefined, () => undefined);
  const nativeTurns = async () => {
    const page = await native.request('thread/turns/list', { threadId, limit: 20, sortDirection: 'desc', itemsView: 'full' });
    const rows = (page.data as Array<Record<string, unknown>>) ?? [];
    return rows;
  };
  const beforeDuplicate = await nativeTurns();
  const countNative = (rows: Array<Record<string, unknown>>) => {
    const matching = rows.filter((turn) => JSON.stringify(turn).includes('CODEX48_RECONNECT_OK'));
    const echoes = matching.flatMap((turn) => (asObject(turn).items as Array<Record<string, unknown>>) ?? [])
      .filter((item) => item.type === 'userMessage' && JSON.stringify(item).includes('cdx48-slow')).length;
    return { turns: matching.length, echoes };
  };
  const nativeBefore = countNative(beforeDuplicate);

  // Re-deliver the exact same command id/content after completion: no second native turn.
  const duplicate = await owner.post(`${base}/commands`).send(sendBody);
  expect(duplicate.status, JSON.stringify(duplicate.body)).toBe(200);
  const duplicateReceipt = await owner.get(`${base}/commands/cdx48-slow`).then((response) => response.body.data);
  await sleep(1_500);
  const afterDuplicate = await nativeTurns();
  const nativeAfter = countNative(afterDuplicate);

  // Executor restart + reattach: history must still show one terminal answer.
  const beforeRestartEpoch = Number(done?.epoch ?? 0);
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  child = await spawnAgent(root, nodeId, token, cwd);
  let reattached = await detail();
  for (let i = 0; i < 300 && Number(reattached?.epoch ?? 0) <= beforeRestartEpoch; i += 1) { await sleep(250); reattached = await detail(); }
  const history = await owner.post(`${base}/history`).send({});
  expect(history.status, JSON.stringify(history.body)).toBe(200);
  const historyMessages = (history.body.data.view.messages ?? []) as Array<Record<string, any>>;
  const historyTokenFinals = historyMessages.filter((message) => message.role === 'assistant' && String(message.text).includes('CODEX48_RECONNECT_OK')).length;
  const historyUserEchoes = historyMessages.filter((message) => message.role === 'user' && String(message.text).includes('CODEX48_RECONNECT_OK')).length;

  const out = {
    model: 'gpt-6.2-sol',
    sessionId, threadId,
    reconnect: {
      firstTurnIds: first.turnIds,
      firstSawInProgress: first.sawInProgress,
      secondTurnIds: second.turnIds,
      secondCompleted: second.completedTurnId,
      sameTurnAcrossConnections: second.turnIds.includes(finalTurnId) && (first.turnIds.length === 0 || first.turnIds.includes(finalTurnId)),
    },
    terminal: { turn: done?.view?.turn?.status ?? null, finalTurnId,
      finalText: (done?.view?.messages ?? []).filter((message: Record<string, any>) => message.role === 'assistant').at(-1)?.text ?? '' },
    product: { userEchoes, tokenFinals, uniqueIds, sameThreadAfterRestart: reattached?.threadId === threadId },
    native: { before: nativeBefore, after: nativeAfter },
    duplicate: { http: duplicate.status, receipt: duplicateReceipt?.status ?? null },
    restart: { epochBefore: beforeRestartEpoch, epochAfter: reattached?.epoch ?? null, historyTokenFinals, historyUserEchoes },
  };
  console.log(JSON.stringify({ event: 'real-codex-reconnect', version: '0.172.0', sessionId, threadId, outcome: out }));

  expect(first.sawInProgress).toBe(true);
  expect(second.completedTurnId).toBe(finalTurnId);
  expect(second.turnIds).toContain(finalTurnId);
  expect(done?.view?.turn?.status).toBe('completed');
  expect(userEchoes).toBe(1);
  expect(tokenFinals).toBe(1);
  expect(uniqueIds).toBe(true);
  expect(nativeBefore).toEqual({ turns: 1, echoes: 1 });
  expect(nativeAfter).toEqual({ turns: 1, echoes: 1 });
  expect(['accepted', 'unknown']).toContain(duplicateReceipt?.status ?? '');
  expect(reattached?.threadId).toBe(threadId);
  expect(historyTokenFinals).toBe(1);
  expect(historyUserEchoes).toBe(1);
  await native.close();
}, 600_000);
