import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest, { ownerSession } from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';

// Opt-in real OpenCode 2.4.1 probe for the default-page discovery path:
// indexNativeHarnessThreads scans the native library and upserts local rows, while the HTTP
// response only carries nextCursor. The client then reads the rows back from GET /harness-sessions.
// This test creates a native session before any Dovun row exists and proves the real page entry
// (native/index -> list) finds it before native/open.
const real = process.env.DOVUN_REAL_OPENCODE_INDEX === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const children: ChildProcess[] = [];
let folder = '';
let origin = '';
let server: Server;
let service: ChildProcess | undefined;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-opencode-index-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  service?.kill('SIGTERM');
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { startsWith: 'ocidx-' } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { startsWith: 'ocidx-' } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { startsWith: 'ocidx-' } } });
  await prisma.project.deleteMany({ where: { id: { startsWith: 'ocidx-' } } });
  await prisma.agentNode.deleteMany({ where: { id: { startsWith: 'ocidx-' } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function startOpenCode(base: string) {
  const state = join(base, 'state');
  const data = join(base, 'data');
  await mkdir(state, { recursive: true });
  await mkdir(data, { recursive: true });
  service = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '4789', '--print-logs'], {
    env: { ...process.env, OPENCODE_DB: join(data, 'opencode.db'), OPENCODE_STATE_DIR: state, OPENCODE_DATA_DIR: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = createWriteStream(join(base, 'serve.log'));
  service.stdout?.pipe(log);
  service.stderr?.pipe(log);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const text = await readFile(join(base, 'serve.log'), 'utf8').catch(() => '');
    const password = /password\s+(\S+)/.exec(text)?.[1];
    if (password) {
      const info = await fetch('http://127.0.0.1:4789/api/info', {
        headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') },
      }).catch(() => null);
      if (info?.ok) return password;
    }
    await sleep(200);
  }
  throw new Error('OpenCode service did not start');
}

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string, env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, ...env, DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'agent') }) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[ocidx] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'opencode')) return child;
    await sleep(100);
  }
  throw new Error('real OpenCode NodeAgent did not become ready');
}

async function prepareProject(label: string, password: string) {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: `ocidx-${label}` });
  expect(paired.status).toBe(200);
  const rawId = paired.body.data.node.id as string;
  const nodeId = 'ocidx-' + rawId;
  const token = paired.body.data.token as string;
  await prisma.agentNode.update({ where: { id: rawId }, data: { id: nodeId } });
  const root = join(folder, `ocidx-${label}`);
  const rawCwd = join(root, 'project');
  await mkdir(rawCwd, { recursive: true });
  const cwd = await realpath(rawCwd);
  await writeFile(join(cwd, 'opencode.json'), JSON.stringify({
    '$schema': 'https://opencode.ai/config.json', model: 'opencode/deepseek-v4.1-flash', permission: { bash: 'allow' },
  }, null, 2) + '\n');
  const stamp = new Date().toISOString();
  const projectId = `ocidx-project-${label}-${rawId}`;
  await prisma.project.create({ data: { id: projectId, name: `ocidx ${label}`, createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: { projectId, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp } });
  await spawnAgent(root, nodeId, token, cwd, { OPENCODE_SERVICE_URL: 'http://127.0.0.1:4789', OPENCODE_PASSWORD: password });
  return { owner, nodeId, locationId: location.id, cwd, projectName: `ocidx ${label}` };
}

async function nativeMessages(threadId: string, password: string) {
  const response = await fetch(`http://127.0.0.1:4789/api/session/${encodeURIComponent(threadId)}/message?limit=50`, {
    headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') },
  });
  const text = await response.text();
  expect(response.ok, text).toBe(true);
  return (JSON.parse(text) as { data?: Array<Record<string, unknown>> }).data ?? [];
}

it.runIf(real)('real OpenCode default page discovers a pre-existing native thread through native/index and the list before native/open', async () => {
  const password = await startOpenCode(folder);
  const project = await prepareProject('index', password);
  const auth = { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') };
  const out: Record<string, unknown> = {};

  // ---- a native session exists before any Dovun row is created.
  const created = await fetch('http://127.0.0.1:4789/api/session', { method: 'POST', headers: auth, body: JSON.stringify({ location: { directory: project.cwd } }) });
  const createdText = await created.text();
  expect(created.ok, createdText).toBe(true);
  const oldThread = String((JSON.parse(createdText) as { data?: { id?: string } }).data?.id ?? '');
  await fetch(`http://127.0.0.1:4789/api/session/${encodeURIComponent(oldThread)}/prompt`, {
    method: 'POST', headers: auth, body: JSON.stringify({ id: 'msg_' + randomUUID(), text: 'Reply with INDEX_OLD_OK and nothing else.' }),
  });
  let native: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 150; i += 1) {
    native = await nativeMessages(oldThread, password);
    if (native.some((row) => row.type === 'assistant' && JSON.stringify(row).includes('INDEX_OLD_OK'))) break;
    await sleep(400);
  }
  out.nativeReply = native.some((row) => row.type === 'assistant' && JSON.stringify(row).includes('INDEX_OLD_OK'));

  // ---- no Dovun row exists yet (DB and the default list).
  const beforeDb = await prisma.harnessSession.findFirst({ where: { nodeId: project.nodeId, harness: 'opencode', threadId: oldThread } });
  const beforeList = await project.owner.get('/api/v1/harness-sessions?harness=opencode');
  const beforeRow = (beforeList.body.data.sessions as Array<{ threadId?: string }>).find((session) => session.threadId === oldThread);
  out.before = { db: Boolean(beforeDb), list: Boolean(beforeRow) };
  expect(beforeDb).toBeNull();
  expect(beforeRow).toBeUndefined();

  // ---- the real page discovery request: POST native/index with nodeId/cursor/harness, paginated.
  let cursor: string | null = null;
  let pages = 0;
  const indexResponses: string[] = [];
  do {
    const page = await project.owner.post('/api/v1/harness-sessions/native/index').send({ nodeId: project.nodeId, cursor, harness: 'opencode' });
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    indexResponses.push(JSON.stringify(page.body.data));
    cursor = (page.body.data as { nextCursor?: string | null }).nextCursor ?? null;
    pages += 1;
  } while (cursor && pages < 10);
  out.index = { pages, lastCursor: cursor, responses: indexResponses.slice(0, 3) };

  // ---- the default page reads rows back from GET /harness-sessions (no project filter).
  let listed: Record<string, unknown> | undefined;
  for (let i = 0; i < 60; i += 1) {
    const list = await project.owner.get('/api/v1/harness-sessions?harness=opencode');
    listed = (list.body.data.sessions as Array<Record<string, unknown>>).find((session) => session.threadId === oldThread);
    if (listed) break;
    await sleep(500);
  }
  expect(listed, `thread not listed after native/index: ${oldThread}`).toBeTruthy();
  out.listed = {
    threadId: listed!.threadId, status: listed!.status, native: listed!.native,
    locationId: listed!.locationId, projectName: listed!.projectName, harness: listed!.harness,
  };
  expect(listed!.threadId).toBe(oldThread);
  expect(listed!.locationId).toBe(project.locationId);
  expect(listed!.projectName).toBe(project.projectName);
  expect(listed!.status).toBe('ready');
  expect(listed!.native).toBe(true);

  // ---- reading history through the row (still before native/open) shows the old reply once.
  const sessionId = String(listed!.id);
  const sessionBase = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const history = await project.owner.post(`${sessionBase}/history`).send({});
  expect(history.status, JSON.stringify(history.body)).toBe(200);
  const historyView = history.body.data.view as { messages?: Array<{ role: string; text: string }> };
  const historyOld = (historyView.messages ?? []).filter((message) => message.role === 'assistant' && message.text.includes('INDEX_OLD_OK')).length;
  out.history = { old: historyOld };
  expect(historyOld).toBe(1);

  // ---- native/open resolves to the same Dovun row and native thread.
  const opened = await project.owner.post('/api/v1/harness-sessions/native/open').send({
    nodeId: project.nodeId, locationId: project.locationId, threadId: oldThread, harness: 'opencode',
  });
  expect(opened.status, JSON.stringify(opened.body)).toBe(200);
  out.open = { sessionId: opened.body.data.sessionId, same: opened.body.data.sessionId === sessionId };
  expect(opened.body.data.sessionId).toBe(sessionId);

  // ---- one explicit new send on the same native thread completes.
  const { cookie } = await ownerSession(app);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    const response = await fetch(`${origin}${sessionBase}/events?timeline=1&settings=1&workspace=1&permissions=1&after=0:0`, { headers: { Cookie: cookie }, signal: abort.signal });
    const reader = response.body?.getReader();
    if (reader) { await reader.read().catch(() => undefined); void reader.cancel().catch(() => undefined); }
  } catch { /* the refresh still marks the session */ } finally { clearTimeout(timer); abort.abort(); }
  let current: Record<string, unknown> | null = null;
  for (let i = 0; i < 120; i += 1) {
    const row = await project.owner.get(`${sessionBase}?timeline=1&settings=1&permissions=1`);
    const snapshot = row.body.data.snapshot as Record<string, unknown> | null;
    if (snapshot && Number(snapshot.epoch) > 0) { current = snapshot; break; }
    await sleep(400);
  }
  expect(current, 'attached snapshot did not arrive').toBeTruthy();
  const sent = await project.owner.post(`${sessionBase}/commands`).send({
    operation: 'send', commandId: 'index-new-send', expectedEpoch: current!.epoch, text: 'Reply with INDEX_NEW_OK and nothing else.',
  });
  expect(sent.status).toBe(200);
  let done = current;
  const turnBefore = (current!.view as { turn?: { id?: string } }).turn?.id ?? null;
  for (let i = 0; i < 300; i += 1) {
    const row = await project.owner.get(`${sessionBase}?timeline=1&settings=1&permissions=1`);
    const snapshot = row.body.data.snapshot as Record<string, unknown> | null;
    const view = snapshot?.view as { turn?: { id?: string; status?: string } } | undefined;
    if (view?.turn?.id !== turnBefore && view?.turn?.status && ['completed', 'failed'].includes(view.turn.status)) { done = snapshot; break; }
    await sleep(400);
  }
  const doneMessages = ((done!.view as { messages?: Array<{ role: string; text: string }> }).messages ?? []);
  const newText = doneMessages.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
  const oldAfter = doneMessages.filter((message) => message.role === 'assistant' && message.text.includes('INDEX_OLD_OK')).length;
  const nativeAfter = await nativeMessages(oldThread, password);
  const nativeOld = nativeAfter.filter((row) => row.type === 'assistant' && JSON.stringify(row).includes('INDEX_OLD_OK')).length;
  out.newSend = {
    turn: (done!.view as { turn?: { status?: string } }).turn?.status ?? null,
    newText: newText.includes('INDEX_NEW_OK') ? 'INDEX_NEW_OK' : newText.slice(0, 40),
    oldInView: oldAfter, oldNative: nativeOld, sameThread: done!.threadId === oldThread,
  };
  expect(out.newSend).toMatchObject({ turn: 'completed', newText: 'INDEX_NEW_OK', oldInView: 1, oldNative: 1, sameThread: true });

  console.log(JSON.stringify({ event: 'real-opencode-index', version: '2.4.1', threadId: oldThread, outcome: out }));
}, 300_000);
