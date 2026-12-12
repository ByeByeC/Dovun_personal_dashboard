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

// Opt-in real Codex 0.172.0 probe for the remaining 6.2 old/shared-session gap.
// A separate Codex client (the host app-server control socket) creates and completes a synthetic
// thread, so it exists before any Dovun row. Dovun then discovers it through native/index, reads it
// from the session list, attaches it through native/open on the shared channel and runs one explicit
// new send. Two Dovun event views plus the host turn list must agree on the same native turn/final
// and the native thread must receive the prompt once.
const real = process.env.DOVUN_REAL_CODEX_OLD === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];
const projectIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-codex-old-'));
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
  child.stderr?.on('data', (chunk) => process.stderr.write(`[cdxold] ${chunk}`));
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
  view?: { turn?: { id?: string; status?: string } | null; messages?: Array<{ role: string; text: string }> };
  event?: { kind?: string; turn?: { id?: string; status?: string }; message?: { role?: string; text?: string } };
};

function readViews(base: string, cookies: string[]) {
  const collected = cookies.map(() => ({ turnId: '', completedTurnId: '', final: '', lastAssistant: '' }));
  const stops = cookies.map((cookie, index) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 120_000);
    void (async () => {
      try {
        const response = await fetch(`${origin}${base}/events?timeline=1&workspace=1&settings=1&permissions=1`, { headers: { Cookie: cookie }, signal: abort.signal });
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          for (const frame of buffer.split('\n\n')) {
            const line = frame.split('\n').find((row) => row.startsWith('data: '));
            if (!line) continue;
            const parsed = JSON.parse(line.slice('data: '.length)) as Frame;
            const turn = parsed.view?.turn ?? parsed.event?.turn;
            if (turn?.id) collected[index].turnId = turn.id;
            const assistant = (parsed.view?.messages ?? []).filter((message) => message.role === 'assistant').at(-1)?.text;
            if (assistant) collected[index].lastAssistant = assistant;
            if (parsed.event?.kind === 'message' && parsed.event.message?.role === 'assistant' && parsed.event.message.text) {
              collected[index].lastAssistant = parsed.event.message.text;
            }
            const status = parsed.view?.turn?.status ?? parsed.event?.turn?.status;
            if (status === 'completed' && turn?.id) {
              collected[index].completedTurnId = turn.id;
              const messages = parsed.view?.messages ?? [];
              collected[index].final = messages.filter((message) => message.role === 'assistant').at(-1)?.text ?? collected[index].final;
            }
          }
          buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
        }
      } catch { /* the timeout is recorded by the caller */ } finally { clearTimeout(timer); abort.abort(); }
    })();
    return () => abort.abort();
  });
  return { collected, stop: () => stops.forEach((stop) => stop()) };
}

it.runIf(real)('real Codex discovers and reattaches a host-created old thread, then two views share one native turn', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'cdxold-node' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  nodeIds.push(nodeId);
  const root = join(folder, 'cdxold');
  const rawCwd = join(root, 'project');
  await mkdir(rawCwd, { recursive: true });
  const cwd = await realpath(rawCwd);
  await writeFile(join(cwd, 'README.md'), '# synthetic\n');
  const stamp = new Date().toISOString();
  const project = await prisma.project.create({ data: { id: `cdxold-project-${nodeId}`, name: 'cdxold project', createdAt: stamp, updatedAt: stamp } });
  projectIds.push(project.id);
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  await spawnAgent(root, nodeId, token, cwd);
  const out: Record<string, unknown> = {};

  // ---- a different client (the Codex host shared app-server socket) creates and completes the thread.
  let creator: CodexAppServer | null = null;
  let usedShared = true;
  try {
    creator = await CodexAppServer.open(cwd, () => undefined, () => undefined, { shared: true });
  } catch {
    usedShared = false;
    creator = await CodexAppServer.open(cwd, () => undefined, () => undefined);
  }
  const started = await creator.request('thread/start', { cwd, ephemeral: false });
  const oldThread = String(asObject(started.thread).id ?? '');
  expect(oldThread).not.toBe('');
  await creator.request('turn/start', { threadId: oldThread, input: [{ type: 'text', text: 'Reply with the exact token CODEX_OLD_OK and nothing else.' }] });
  let hostTurns: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 180; i += 1) {
    const page = await creator.request('thread/turns/list', { threadId: oldThread, limit: 5, sortDirection: 'desc', itemsView: 'full' });
    hostTurns = (page.data as Array<Record<string, unknown>>) ?? [];
    if (hostTurns.some((turn) => turn.status === 'completed')) break;
    await sleep(1000);
  }
  out.creator = { usedShared, threadId: oldThread, status: hostTurns[0]?.status ?? null };
  await creator.close();
  creator = null;
  expect(hostTurns.some((turn) => turn.status === 'completed')).toBe(true);

  // ---- no Dovun row exists yet.
  const beforeDb = await prisma.harnessSession.findFirst({ where: { nodeId, harness: 'codex', threadId: oldThread } });
  const beforeList = await owner.get('/api/v1/harness-sessions?harness=codex');
  const beforeRow = (beforeList.body.data.sessions as Array<{ threadId?: string }>).find((session) => session.threadId === oldThread);
  out.before = { db: Boolean(beforeDb), list: Boolean(beforeRow) };
  expect(beforeDb).toBeNull();
  expect(beforeRow).toBeUndefined();

  // ---- the real page discovery request: POST native/index with nodeId/cursor (codex omits harness).
  let cursor: string | null = null;
  let pages = 0;
  let foundByIndex = false;
  do {
    const page = await owner.post('/api/v1/harness-sessions/native/index').send({ nodeId, cursor });
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    cursor = (page.body.data as { nextCursor?: string | null }).nextCursor ?? null;
    pages += 1;
    if (pages > 12) break;
    // The row is written by the index call; the list check below confirms the same thread.
    foundByIndex = Boolean(await prisma.harnessSession.findFirst({ where: { nodeId, harness: 'codex', threadId: oldThread } }));
  } while (cursor && !foundByIndex);
  out.index = { pages, found: foundByIndex, lastCursor: cursor };

  // ---- the default page reads rows back from GET /harness-sessions.
  let listed: Record<string, unknown> | undefined;
  for (let i = 0; i < 60; i += 1) {
    const list = await owner.get('/api/v1/harness-sessions?harness=codex');
    listed = (list.body.data.sessions as Array<Record<string, unknown>>).find((session) => session.threadId === oldThread);
    if (listed) break;
    await sleep(500);
  }
  expect(listed, `thread not listed after native/index: ${oldThread}`).toBeTruthy();
  out.listed = { threadId: listed!.threadId, status: listed!.status, native: listed!.native, locationId: listed!.locationId, projectName: listed!.projectName };
  expect(listed!.threadId).toBe(oldThread);
  expect(listed!.locationId).toBe(location.id);
  expect(listed!.projectName).toBe('cdxold project');
  expect(listed!.status).toBe('ready');
  expect(listed!.native).toBe(true);

  // ---- history is readable once from the row before native/open.
  const sessionId = String(listed!.id);
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const history = await owner.post(`${base}/history`).send({});
  expect(history.status, JSON.stringify(history.body)).toBe(200);
  const historyOld = ((history.body.data.view.messages as Array<{ role: string; text: string }>) ?? [])
    .filter((message) => message.role === 'assistant' && message.text.includes('CODEX_OLD_OK')).length;
  out.history = { old: historyOld };
  expect(historyOld).toBe(1);

  // ---- native/open resolves to the same Dovun row and native thread.
  const opened = await owner.post('/api/v1/harness-sessions/native/open').send({ nodeId, locationId: location.id, threadId: oldThread });
  expect(opened.status, JSON.stringify(opened.body)).toBe(200);
  out.open = { sessionId: opened.body.data.sessionId, same: opened.body.data.sessionId === sessionId };
  expect(opened.body.data.sessionId).toBe(sessionId);

  // ---- one explicit new send completes on the same thread.
  const { cookie } = await ownerSession(app);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    const response = await fetch(`${origin}${base}/events?timeline=1&settings=1&permissions=1&after=0:0`, { headers: { Cookie: cookie }, signal: abort.signal });
    const reader = response.body?.getReader();
    if (reader) { await reader.read().catch(() => undefined); void reader.cancel().catch(() => undefined); }
  } catch { /* the refresh still marks the session */ } finally { clearTimeout(timer); abort.abort(); }
  let current: Record<string, unknown> | null = null;
  for (let i = 0; i < 150; i += 1) {
    const row = await owner.get(`${base}?timeline=1&settings=1&permissions=1`);
    const snapshot = row.body.data.snapshot as Record<string, unknown> | null;
    if (snapshot && Number(snapshot.epoch) > 0) { current = snapshot; break; }
    await sleep(400);
  }
  expect(current, 'attached snapshot did not arrive').toBeTruthy();
  const sent = await owner.post(`${base}/commands`).send({
    operation: 'send', commandId: 'cdxold-new-send', expectedEpoch: current!.epoch, text: 'Reply with CODEX_NEW_OK and nothing else.',
  });
  expect(sent.status).toBe(200);
  let done = current;
  const turnBefore = (current!.view as { turn?: { id?: string } }).turn?.id ?? null;
  for (let i = 0; i < 300; i += 1) {
    const row = await owner.get(`${base}?timeline=1&settings=1&permissions=1`);
    const snapshot = row.body.data.snapshot as Record<string, unknown> | null;
    const view = snapshot?.view as { turn?: { id?: string; status?: string } } | undefined;
    if (view?.turn?.id !== turnBefore && view?.turn?.status && ['completed', 'failed'].includes(view.turn.status)) { done = snapshot; break; }
    await sleep(400);
  }
  const doneMessages = ((done!.view as { messages?: Array<{ role: string; text: string }> }).messages ?? []);
  out.newSend = {
    turn: (done!.view as { turn?: { status?: string } }).turn?.status ?? null,
    newText: (doneMessages.filter((message) => message.role === 'assistant').at(-1)?.text ?? '').includes('CODEX_NEW_OK') ? 'CODEX_NEW_OK' : 'other',
    oldOnce: doneMessages.filter((message) => message.role === 'assistant' && message.text.includes('CODEX_OLD_OK')).length,
    sameThread: done!.threadId === oldThread,
  };
  expect(out.newSend).toMatchObject({ turn: 'completed', newText: 'CODEX_NEW_OK', oldOnce: 1, sameThread: true });

  // ---- cross-client shared view: the host app-server still points at the same native thread.
  const host = await CodexAppServer.open(cwd, () => undefined, () => undefined, { shared: true }).catch(() => null);
  expect(host).toBeTruthy();
  const hostAfter = await host!.request('thread/turns/list', { threadId: oldThread, limit: 5, sortDirection: 'desc', itemsView: 'full' });
  const hostThread = await host!.request('thread/read', { threadId: oldThread, includeTurns: false });
  out.host = { sameThread: asObject(hostThread.thread).id === oldThread, turns: ((hostAfter.data as Array<Record<string, unknown>>) ?? []).length };
  expect(asObject(hostThread.thread).id).toBe(oldThread);

  // ---- two Dovun event views on one slow turn: same native turn and final, one echo, no second send.
  const beforeLive = await owner.get(`${base}?timeline=1&settings=1&permissions=1`);
  const liveEpoch = (beforeLive.body.data.snapshot as { epoch?: number } | null)?.epoch ?? 0;
  const liveSent = await owner.post(`${base}/commands`).send({
    operation: 'send', commandId: 'cdxold-share-send', expectedEpoch: liveEpoch,
    text: 'Count slowly from 1 to 6, one number per second, then reply with CODEX_SHARE_OK.',
  });
  expect(liveSent.status).toBe(200);
  const { cookie: viewCookie } = await ownerSession(app);
  const { collected, stop } = readViews(base, [viewCookie, viewCookie]);
  const liveTurnBefore = ((beforeLive.body.data.snapshot as { view?: { turn?: { id?: string } } } | null)?.view?.turn?.id) ?? null;
  let liveDone = await owner.get(`${base}?timeline=1&settings=1&permissions=1`);
  for (let i = 0; i < 300; i += 1) {
    const snapshot = liveDone.body.data.snapshot as { view?: { turn?: { id?: string; status?: string } } } | null;
    if (snapshot?.view?.turn?.id !== liveTurnBefore && snapshot?.view?.turn?.status === 'completed') break;
    await sleep(400);
    liveDone = await owner.get(`${base}?timeline=1&settings=1&permissions=1`);
  }
  await sleep(1_500);
  stop();
  const liveSnapshot = liveDone.body.data.snapshot as { view?: { turn?: { id?: string; status?: string }; messages?: Array<{ role: string; text: string }> } } | null;
  const liveFinal = (liveSnapshot?.view?.messages ?? []).filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
  const hostLive = await host!.request('thread/turns/list', { threadId: oldThread, limit: 5, sortDirection: 'desc', itemsView: 'full' });
  const hostTurnsAfter = (hostLive.data as Array<Record<string, unknown>>) ?? [];
  const sharedTurns = hostTurnsAfter.filter((turn) => JSON.stringify(turn).includes('CODEX_SHARE_OK'));
  const userEchoes = (liveSnapshot?.view?.messages ?? []).filter((message) => message.role === 'user' && message.text.includes('CODEX_SHARE_OK')).length;
  const finalTurnId = liveSnapshot?.view?.turn?.id ?? '';
  out.shared = {
    views: collected.map((view) => ({ turnId: view.turnId, completedTurnId: view.completedTurnId, lastAssistant: view.lastAssistant.slice(0, 40) })),
    turnId: finalTurnId, turnBefore: liveTurnBefore,
    final: liveFinal.includes('CODEX_SHARE_OK') ? 'CODEX_SHARE_OK' : liveFinal.slice(0, 40),
    hostTurns: sharedTurns.length, userEchoes,
  };
  expect(liveSnapshot?.view?.turn?.status).toBe('completed');
  expect(finalTurnId).not.toBe(liveTurnBefore);
  expect(liveFinal).toContain('CODEX_SHARE_OK');
  expect(collected.every((view) => view.completedTurnId === finalTurnId)).toBe(true);
  expect(collected.every((view) => view.lastAssistant.includes('CODEX_SHARE_OK'))).toBe(true);
  expect(sharedTurns.length).toBe(1);
  expect(userEchoes).toBe(1);

  await host!.close();
  console.log(JSON.stringify({ event: 'real-codex-old', version: '0.172.0', threadId: oldThread, sessionId, outcome: out }));
}, 900_000);
