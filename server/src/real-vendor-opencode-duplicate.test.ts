import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer, type ServerResponse } from 'node:http';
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
import { activeSyncBinding, readSyncBinding } from './application/sync-replica.js';

// Opt-in real OpenCode 2.4.1 probe for the remaining 6.5 duplicate/late-event boundary.
// One isolated OPENCODE_DB, a loopback HTTP proxy in front of the service, and the normal
// NodeAgent path. The proxy records every SSE frame the adapter receives and can duplicate a
// captured real frame immediately or late, hold a text frame until after the terminal frame, or
// drop the live connection so the adapter has to reconnect. A second native prompt POST with the
// same native prompt id exercises the vendor's own idempotency. A real older terminal frame can be
// injected during a new turn to record the replay-only boundary.
//
// Boundaries recorded in the report:
// - vendor natural: prompt-id idempotency, history paging, the native durable seq order;
// - real event, local replay: frames duplicated/reordered/injected by the proxy (not vendor-generated);
// - synthetic contract: separate unit suites, not repeated here.
const real = process.env.DOVUN_REAL_OPENCODE_DUPLICATE === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const SERVICE_PORT = 3515;
const PROXY_PORT = 4410;
type Frame = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Frame : {};

const children: ChildProcess[] = [];
let folder = '';
let origin = '';
let server: Server;
let service: ChildProcess | undefined;
let proxy: HttpServer | undefined;
let password = '';
const outputRoot = process.env.DOVUN_ITEM41_OUTPUT || '';

type SseRule = {
  type: string;
  sessionId: string;
  action: 'duplicate' | 'drop' | 'hold' | 'inject';
  copiesMs?: number[];
  releaseMs?: number;
  injectRaw?: string;
};
type SseRow = { at: number; nativeId: string; type: string; seq: number; session: string; injected: boolean; raw: string };
const rules: SseRule[] = [];
const sseLog: SseRow[] = [];
const held: Array<{ session: string; raw: string; releaseMs: number }> = [];
const requestLog: Array<{ at: number; method: string; path: string }> = [];
const streams: Array<{ at: number; index: number }> = [];

beforeAll(async () => {
  folder = outputRoot ? join(outputRoot, 'opencode-duplicate') : await mkdtemp(join(tmpdir(), 'dovun-opencode-duplicate-'));
  await mkdir(folder, { recursive: true });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  rules.length = 0;
  service?.kill('SIGTERM');
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  proxy?.closeAllConnections?.();
  await new Promise<void>((resolve) => proxy ? proxy.close(() => resolve()) : resolve());
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { startsWith: 'oc41-' } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { startsWith: 'oc41-' } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { startsWith: 'oc41-' } } });
  await prisma.project.deleteMany({ where: { id: { startsWith: 'oc41-' } } });
  await prisma.agentNode.deleteMany({ where: { id: { startsWith: 'oc41-' } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
}, 30_000);

async function startOpenCode(base: string) {
  const state = join(base, 'state');
  const data = join(base, 'data');
  await mkdir(state, { recursive: true });
  await mkdir(data, { recursive: true });
  service = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(SERVICE_PORT), '--print-logs'], {
    env: { ...process.env, OPENCODE_DB: join(data, 'opencode.db'), OPENCODE_STATE_DIR: state, OPENCODE_DATA_DIR: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = createWriteStream(join(base, 'serve.log'));
  service.stdout?.pipe(log);
  service.stderr?.pipe(log);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const logText = await readFile(join(base, 'serve.log'), 'utf8').catch(() => '');
    const found = /password\s+(\S+)/.exec(logText)?.[1];
    if (found) {
      const info = await fetch(`http://127.0.0.1:${SERVICE_PORT}/api/info`, {
        headers: { authorization: 'Basic ' + Buffer.from('opencode:' + found).toString('base64') },
      }).catch(() => null);
      if (info?.ok) return found;
    }
    await sleep(200);
  }
  throw new Error('OpenCode service did not start');
}

function arm(rule: SseRule) { rules.push(rule); }

/** Reverse proxy that keeps the SSE stream decoded into frames so a captured real frame can be
 *  written a second time (immediately or late), held past the terminal frame, or preceded by an
 *  older captured frame. Every written frame is recorded with its native event id and durable seq. */
function startProxy(upstreamPort: number) {
  proxy = createHttpServer((req, res) => {
    requestLog.push({ at: Date.now(), method: req.method ?? '', path: req.url ?? '' });
    if (outputRoot) appendFileSync(join(folder, 'proxy-requests.jsonl'), JSON.stringify({ at: Date.now(), method: req.method, path: req.url }) + '\n');
    const upstream = httpRequest({
      host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url,
      headers: { ...req.headers, host: `127.0.0.1:${upstreamPort}` },
    }, (response) => {
      const headers: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (value === undefined) continue;
        if (['transfer-encoding', 'connection', 'keep-alive'].includes(key.toLowerCase())) continue;
        headers[key] = value;
      }
      const eventStream = text(req.url).startsWith('/api/event') || String(req.headers.accept ?? '').includes('text/event-stream');
      if (!eventStream) {
        res.writeHead(response.statusCode ?? 200, headers);
        response.pipe(res);
        return;
      }
      res.writeHead(response.statusCode ?? 200, { ...headers, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      streams.push({ at: Date.now(), index: streams.length });
      if (outputRoot) appendFileSync(join(folder, 'sse-streams.jsonl'), JSON.stringify({ at: Date.now(), stream: streams.length }) + '\n');
      // The adapter reconnects after a drop; the abandoned upstream must stop feeding this dead
      // response, otherwise it would consume one-shot replay rules before the live stream sees them.
      res.on('close', () => { if (!response.destroyed) response.destroy(); upstream.destroy(); });
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary + 2);
          buffer = buffer.slice(boundary + 2);
          relay(raw, res);
          boundary = buffer.indexOf('\n\n');
        }
      });
      response.on('end', () => { if (!res.writableEnded && !res.destroyed) res.end(); });
    });
    upstream.on('error', () => { if (!res.writableEnded) res.destroy(); });
    req.pipe(upstream);
  });
  return new Promise<void>((resolve, reject) => {
    proxy!.once('error', reject);
    proxy!.listen(PROXY_PORT, '127.0.0.1', () => resolve());
  });
}

function parseFrame(raw: string) {
  const dataLine = raw.split('\n').find((line) => line.startsWith('data:'));
  if (!dataLine) return null;
  try { return JSON.parse(dataLine.slice(5).trim()) as Frame; } catch { return null; }
}

function relay(raw: string, res: ServerResponse) {
  const event = parseFrame(raw);
  if (!event) { write(raw, null, false); return; }
  const type = text(event.type);
  const sessionId = text(object(event.data).sessionID);
  const seq = Number(object(event.durable).seq);
  const meta = { nativeId: text(event.id), type, seq: Number.isFinite(seq) ? seq : 0, session: sessionId };

  // A held text frame is released only after the real terminal frame was forwarded.
  if (type === 'session.execution.succeeded' && held.some((item) => item.session === sessionId)) {
    write(raw, meta, false);
    const pending = held.filter((item) => item.session === sessionId);
    for (let i = held.length - 1; i >= 0; i -= 1) if (held[i].session === sessionId) held.splice(i, 1);
    const wait = pending.at(-1)?.releaseMs ?? 0;
    setTimeout(() => { for (const item of pending) write(item.raw, parseMeta(item.raw), true); }, wait).unref?.();
    return;
  }
  const index = rules.findIndex((rule) => rule.sessionId === sessionId && rule.type === type);
  const rule = index >= 0 ? rules[index] : null;
  if (rule) rules.splice(index, 1);
  if (outputRoot && rule) appendFileSync(join(folder, 'sse-actions.jsonl'), JSON.stringify({ at: Date.now(), action: rule.action, type, id: meta.nativeId }) + '\n');
  if (!rule) { write(raw, meta, false); return; }
  if (rule.action === 'drop') { write(raw, meta, false); res.destroy(); return; }
  if (rule.action === 'hold') { held.push({ session: sessionId, raw, releaseMs: rule.releaseMs ?? 0 }); return; }
  if (rule.action === 'inject' && rule.injectRaw) {
    const older = parseFrame(rule.injectRaw);
    write(rule.injectRaw, older ? metaOf(older) : null, true);
    write(raw, meta, false);
    return;
  }
  write(raw, meta, false);
  for (const delay of rule.copiesMs ?? [0]) {
    setTimeout(() => write(raw, meta, true), delay).unref?.();
  }

  function metaOf(frame: Frame) {
    const seqValue = Number(object(frame.durable).seq);
    return { nativeId: text(frame.id), type: text(frame.type), seq: Number.isFinite(seqValue) ? seqValue : 0, session: text(object(frame.data).sessionID) };
  }
  function parseMeta(value: string) {
    const frame = parseFrame(value);
    return frame ? metaOf(frame) : null;
  }
  function write(payload: string, row: { nativeId: string; type: string; seq: number; session: string } | null, injected: boolean) {
    if (res.writableEnded || res.destroyed) return;
    if (row) {
      sseLog.push({ at: Date.now(), ...row, injected, raw: payload });
      if (outputRoot) appendFileSync(join(folder, 'sse-frames.jsonl'), JSON.stringify({ at: Date.now(), ...row, injected }) + '\n');
    }
    res.write(payload);
  }
}

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      ...process.env,
      DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'agent') }),
      OPENCODE_SERVICE_URL: `http://127.0.0.1:${PROXY_PORT}`, OPENCODE_PASSWORD: password,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[oc41] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'opencode')) return child;
    await sleep(100);
  }
  throw new Error('real OpenCode NodeAgent did not become ready');
}

async function nativeMessages(threadId: string, limit = 50) {
  const response = await fetch(`http://127.0.0.1:${SERVICE_PORT}/api/session/${encodeURIComponent(threadId)}/message?limit=${limit}`, {
    headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') },
  });
  const body = await response.text();
  expect(response.ok, body).toBe(true);
  return (JSON.parse(body) as { data?: Frame[] }).data ?? [];
}

/** Walk the native message cursor in small pages: the history read-back must return each native
 *  message exactly once and keep the durable order. */
async function pagedNativeMessages(threadId: string, pageSize = 2) {
  const rows: Frame[] = [];
  let cursor = '';
  for (let page = 0; page < 30; page += 1) {
    const url = `http://127.0.0.1:${SERVICE_PORT}/api/session/${encodeURIComponent(threadId)}/message?limit=${pageSize}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const response = await fetch(url, { headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') } });
    const body = await response.text();
    expect(response.ok, body).toBe(true);
    const payload = JSON.parse(body) as { data?: Frame[]; cursor?: Frame };
    rows.push(...(payload.data ?? []));
    cursor = text(object(payload.cursor).next);
    if (!cursor) break;
  }
  return rows;
}

async function openProject(label: string) {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: `oc41-${label}` });
  expect(paired.status).toBe(200);
  const rawId = paired.body.data.node.id as string;
  const nodeId = 'oc41-' + rawId;
  const token = paired.body.data.token as string;
  await prisma.agentNode.update({ where: { id: rawId }, data: { id: nodeId } });
  const root = join(folder, `oc41-${label}`);
  const rawCwd = join(root, 'project');
  await mkdir(rawCwd, { recursive: true });
  const cwd = await realpath(rawCwd);
  await writeFile(join(cwd, 'opencode.json'), JSON.stringify({
    '$schema': 'https://opencode.ai/config.json', model: 'opencode/deepseek-v4.1-flash', permission: { bash: 'allow' },
  }, null, 2) + '\n');
  const stamp = new Date().toISOString();
  const projectId = `oc41-project-${label}-${rawId}`;
  await prisma.project.create({ data: { id: projectId, name: `oc41 ${label}`, createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: { projectId, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp } });
  const spawn = () => spawnAgent(root, nodeId, token, cwd);
  await spawn();
  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'opencode', commandId: `oc41-${label}-start` });
  expect(created.status).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const receipt = (id: string) => owner.get(`${base}/commands/${id}`).then((response) => response.body.data);
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1`).then((response) => response.body.data.snapshot);
  const command = (body: Frame) => owner.post(`${base}/commands`).send(body);
  const waitReceipt = async (id: string, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    let last: Frame = {};
    while (Date.now() < deadline) {
      last = await receipt(id);
      if (last.status !== 'queued' && last.status !== 'dispatched') return last;
      await sleep(200);
    }
    return last;
  };
  const waitTurn = async (turnId: string, timeout = 150_000) => {
    const deadline = Date.now() + timeout;
    let row = await detail();
    while (Date.now() < deadline) {
      row = await detail();
      if (row.view.turn?.id === turnId && ['completed', 'failed', 'interrupted'].includes(row.view.turn?.status)) return row;
      await sleep(250);
    }
    return row;
  };
  const send = async (commandId: string, content: string) => {
    const current = await detail();
    const sent = await command({ operation: 'send', commandId, expectedEpoch: current.epoch, text: content });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const done = await waitTurn(commandId);
    expect(done.view.turn?.status, `turn ${commandId}`).toBe('completed');
    return { sent, receipt: await waitReceipt(commandId), done };
  };
  /** Open the owner event stream and take the first snapshot; this also makes the server re-read
   *  the native session so the returned view is not the cached one. */
  const freshSnapshot = async () => {
    const { cookie } = await ownerSession(app);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 20_000);
    try {
      const response = await fetch(`${origin}${base}/events?timeline=1&workspace=1&settings=1&permissions=1&after=0:0`, { headers: { Cookie: cookie }, signal: abort.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const line = raw.split('\n').find((row) => row.startsWith('data: '));
          if (line) {
            const parsed = JSON.parse(line.slice(6)) as { type?: string };
            if (parsed.type === 'snapshot' || parsed.type === 'caughtUp') { void reader.cancel().catch(() => undefined); return detail(); }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch { /* fall through to the cached detail */ } finally { clearTimeout(timer); abort.abort(); }
    return detail();
  };
  await waitReceipt(`oc41-${label}-start`, 60_000);
  let snapshot = await detail();
  for (let i = 0; i < 150 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot.epoch).toBeGreaterThan(0);
  return { label, nodeId, token, cwd, sessionId, base, owner, receipt, detail, command, send, waitReceipt, waitTurn, freshSnapshot, respawn: spawn, threadId: snapshot.threadId as string };
}

type DovunFrame = { type?: string; epoch?: number; seq?: number; event?: Frame; view?: Frame };
function collectDovun(base: string) {
  const frames: DovunFrame[] = [];
  const abort = new AbortController();
  void (async () => {
    try {
      const { cookie } = await ownerSession(app);
      const response = await fetch(`${origin}${base}/events?timeline=1&workspace=1&settings=1&permissions=1&after=0:0`, { headers: { Cookie: cookie }, signal: abort.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const line = raw.split('\n').find((row) => row.startsWith('data: '));
          if (line) { try { frames.push(JSON.parse(line.slice(6)) as DovunFrame); } catch { /* ignore */ } }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch { /* aborted at the end of the run */ }
  })();
  return { frames, stop: () => abort.abort() };
}

function assistantTexts(view: Frame) {
  const messages = (view.messages as Array<{ role?: string; text?: string }> | undefined) ?? [];
  return messages.filter((message) => message.role === 'assistant').map((message) => text(message.text));
}

function assistantRows(view: Frame[]) { return view.filter((row) => row.type === 'assistant'); }
function userRows(view: Frame[]) { return view.filter((row) => row.type === 'user'); }
/** Only the assistant text parts count; reasoning may quote an earlier answer token. */
function assistantText(row: Frame) {
  return ((row.content as Frame[] | undefined) ?? []).filter((part) => text(part.type) === 'text').map((part) => text(part.text)).join('\n');
}
function tokenCount(rows: Frame[], token: string) { return assistantRows(rows).filter((row) => assistantText(row).includes(token)).length; }

it.runIf(real)('real OpenCode dedups a duplicate prompt, replayed duplicate/late frames, a reconnect and a history re-read', async () => {
  password = await startOpenCode(folder);
  await startProxy(SERVICE_PORT);
  const project = await openProject('dup');
  const threadId = project.threadId;
  const out: Record<string, unknown> = {};
  // Prompt ids are idempotent on the vendor, so every run owns a fresh id prefix.
  const run = process.env.DOVUN_ITEM41_RUN || String(Date.now()).slice(-7);
  const id = (name: string) => `${run}-${name}`;

  // Isolation: this run owns its SQLite/data dir, and no sync binding exists in either direction.
  out.isolation = {
    database: process.env.DATABASE_URL ?? null,
    dataDir: process.env.DOVUN_DATA_DIR ?? null,
    syncBinding: activeSyncBinding(),
    storedBinding: readSyncBinding(),
  };
  expect(activeSyncBinding()).toBeNull();
  expect(readSyncBinding()).toBeNull();

  const collector = collectDovun(project.base);
  const framesBetween = (from: number, type: string) => sseLog.slice(from).filter((row) => row.type === type && row.session === threadId && !row.injected);

  // ---- A. vendor-native idempotency: a second prompt POST with the same native prompt id,
  //         issued while the accepted turn is still running.
  const markA = sseLog.length;
  const sendA = await project.command({ operation: 'send', commandId: id('dup'), expectedEpoch: (await project.detail()).epoch,
    text: 'Reply with DUP_SEND_OK and nothing else.' });
  expect(sendA.status, JSON.stringify(sendA.body)).toBe(200);
  const duplicate = await fetch(`http://127.0.0.1:${SERVICE_PORT}/api/session/${encodeURIComponent(threadId)}/prompt`, {
    method: 'POST',
    headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64'), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'msg_' + id('dup'), text: 'Reply with DUP_SEND_OK and nothing else.' }),
  });
  const duplicateStatus = duplicate.status;
  await duplicate.text();
  const doneA = await project.waitTurn(id('dup'));
  const receiptA = await project.waitReceipt(id('dup'));
  await sleep(2_000);
  const nativeA = await nativeMessages(threadId);
  out.duplicatePrompt = {
    receipt: receiptA.status,
    duplicatePostStatus: duplicateStatus,
    turn: doneA.view.turn?.status ?? null,
    productFinal: assistantTexts(doneA.view).filter((value) => value.includes('DUP_SEND_OK')).length,
    nativeEchoes: userRows(nativeA).filter((row) => row.id === 'msg_' + id('dup')).length,
    nativeFinal: tokenCount(nativeA, 'DUP_SEND_OK'),
    executionStarted: framesBetween(markA, 'session.execution.started').length,
    executionSucceeded: framesBetween(markA, 'session.execution.succeeded').length,
    nativeIds: [...framesBetween(markA, 'session.execution.started'), ...framesBetween(markA, 'session.execution.succeeded')]
      .map((row) => ({ type: row.type, id: row.nativeId, seq: row.seq })),
  };
  expect(out.duplicatePrompt).toMatchObject({ receipt: 'accepted', duplicatePostStatus: 200, turn: 'completed', productFinal: 1,
    nativeEchoes: 1, nativeFinal: 1, executionStarted: 1, executionSucceeded: 1 });
  const terminalRecord = framesBetween(markA, 'session.execution.succeeded').at(-1)!;

  // ---- B. real frames, locally replayed: duplicate text/terminal immediately and late.
  const markB = sseLog.length;
  arm({ type: 'session.text.ended', sessionId: threadId, action: 'duplicate', copiesMs: [0, 600] });
  arm({ type: 'session.execution.succeeded', sessionId: threadId, action: 'duplicate', copiesMs: [0, 1_200] });
  const beforeB = (await nativeMessages(threadId)).length;
  const sendB = await project.send(id('replay'), 'Reply with REPLAY_LATE_OK and nothing else.');
  await sleep(2_500);
  const afterB = await nativeMessages(threadId);
  const succeededB = sseLog.slice(markB).filter((row) => row.type === 'session.execution.succeeded' && row.session === threadId);
  out.replayedTerminal = {
    receipt: sendB.receipt.status,
    turn: sendB.done.view.turn?.status,
    productFinal: assistantTexts(sendB.done.view).filter((value) => value.includes('REPLAY_LATE_OK')).length,
    nativeFinal: tokenCount(afterB, 'REPLAY_LATE_OK'),
    nativeMessages: `${beforeB}->${afterB.length}`,
    executionStarted: framesBetween(markB, 'session.execution.started').length,
    succeededFrames: succeededB.length,
    replayedNativeIds: succeededB.map((row) => row.nativeId),
    // The same native id appears more than once only because the proxy wrote the captured frame again.
    duplicateNativeIds: [...new Set(succeededB.map((row) => row.nativeId))].filter((id) => succeededB.filter((row) => row.nativeId === id).length > 1),
  };
  expect(out.replayedTerminal).toMatchObject({ receipt: 'accepted', turn: 'completed', productFinal: 1, nativeFinal: 1,
    executionStarted: 1, succeededFrames: 3 });
  expect((out.replayedTerminal as { duplicateNativeIds: string[] }).duplicateNativeIds.length).toBeGreaterThan(0);

  // ---- C. real text frame held until after the real terminal frame (local replay reorder).
  const markC = sseLog.length;
  arm({ type: 'session.text.ended', sessionId: threadId, action: 'hold', releaseMs: 900 });
  const sendC = await project.send(id('late'), 'Reply with LATE_TEXT_OK and nothing else.');
  await sleep(2_500);
  const lateView = await project.detail();
  const lateMessages = ((lateView.view.messages as Array<{ role?: string; text?: string; streaming?: boolean }> | undefined) ?? []);
  out.lateTextAfterTerminal = {
    receipt: sendC.receipt.status,
    turn: lateView.view.turn?.status,
    rawTextVisible: assistantTexts(lateView.view).some((value) => value.includes('LATE_TEXT_OK')),
    stillStreaming: lateMessages.filter((message) => message.role === 'assistant' && text(message.text).includes('LATE_TEXT_OK')).map((message) => Boolean(message.streaming)),
    executionStarted: framesBetween(markC, 'session.execution.started').length,
    boundary: 'real text frame reordered by the local proxy; the vendor durable seq never sends text after terminal',
  };
  expect((out.lateTextAfterTerminal as { executionStarted: number }).executionStarted).toBe(1);

  // ---- D. real transport loss during the turn: the adapter must reconnect and adopt the same turn.
  const markD = sseLog.length;
  arm({ type: 'session.execution.started', sessionId: threadId, action: 'drop' });
  const streamsBefore = streams.length;
  const sendD = await project.send(id('reconnect'), 'Reply with RECONNECT_OK and nothing else.');
  await sleep(1_500);
  const nativeD = await nativeMessages(threadId);
  out.reconnect = {
    receipt: sendD.receipt.status,
    turn: sendD.done.view.turn?.status,
    productFinal: assistantTexts(sendD.done.view).filter((value) => value.includes('RECONNECT_OK')).length,
    nativeEchoes: userRows(nativeD).filter((row) => row.id === 'msg_' + id('reconnect')).length,
    nativeFinal: tokenCount(nativeD, 'RECONNECT_OK'),
    executionStarted: framesBetween(markD, 'session.execution.started').length,
    executionSucceeded: framesBetween(markD, 'session.execution.succeeded').length,
    newSseConnections: streams.length - streamsBefore,
    totalSseConnections: streams.length,
  };
  expect(out.reconnect).toMatchObject({ receipt: 'accepted', turn: 'completed', productFinal: 1, nativeEchoes: 1,
    nativeFinal: 1, executionStarted: 1, executionSucceeded: 1, newSseConnections: 1 });

  // ---- E. executor restart: the normal history read-back restores the same native thread once.
  const epochBeforeRestart = (await project.detail()).epoch as number;
  const running = children.at(-1)!;
  running.kill('SIGTERM');
  await new Promise<void>((resolve) => { running.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  await project.respawn();
  const history = await project.owner.post(`${project.base}/history`).send({});
  expect(history.status, JSON.stringify(history.body)).toBe(200);
  let restored = await project.freshSnapshot();
  for (let i = 0; i < 120 && !(restored?.view && Number(restored.epoch) > epochBeforeRestart); i += 1) { await sleep(300); restored = await project.freshSnapshot(); }
  const restoredTexts = assistantTexts(restored!.view);
  out.restartHistory = {
    status: history.status,
    threadId: restored!.threadId,
    sameThread: restored!.threadId === threadId,
    lateTextFinal: restoredTexts.filter((value) => value.includes('LATE_TEXT_OK')).length,
    replayTextCount: restoredTexts.filter((value) => value.includes('REPLAY_LATE_OK')).length,
    dupTextCount: restoredTexts.filter((value) => value.includes('DUP_SEND_OK')).length,
    reconnectTextCount: restoredTexts.filter((value) => value.includes('RECONNECT_OK')).length,
  };
  expect(out.restartHistory).toMatchObject({ status: 200, sameThread: true, lateTextFinal: 1, replayTextCount: 1,
    dupTextCount: 1, reconnectTextCount: 1 });
  const markE = sseLog.length;
  const sendE = await project.send(id('restart'), 'Reply with RESTART_OK and nothing else.');
  out.restartSend = {
    receipt: sendE.receipt.status,
    turn: sendE.done.view.turn?.status,
    productFinal: assistantTexts(sendE.done.view).filter((value) => value.includes('RESTART_OK')).length,
    executionStarted: framesBetween(markE, 'session.execution.started').length,
  };
  expect(out.restartSend).toMatchObject({ receipt: 'accepted', turn: 'completed', productFinal: 1, executionStarted: 1 });

  // ---- F. an older real terminal frame replayed while a new turn runs (synthetic boundary).
  const markF = sseLog.length;
  const injectEvent = parseFrame(terminalRecord.raw);
  expect(injectEvent).toBeTruthy();
  const injectRaw = 'data: ' + JSON.stringify(injectEvent) + '\n\n';
  out.injectFrame = { type: text(object(injectEvent).type), id: text(object(injectEvent).id), seq: Number(object(object(injectEvent).durable).seq), bytes: injectRaw.length };
  arm({ type: 'session.text.started', sessionId: threadId, action: 'inject', injectRaw });
  const sendF = await project.send(id('stale'), 'Reply with STALE_BOUNDARY_OK and nothing else.');
  await sleep(2_000);
  const afterF = await project.detail();
  const nativeF = await nativeMessages(threadId);
  out.staleTerminalDuringTurn = {
    receipt: sendF.receipt.status,
    executionStarted: framesBetween(markF, 'session.execution.started').length,
    nativeEchoes: userRows(nativeF).filter((row) => row.id === 'msg_' + id('stale')).length,
    nativeFinal: tokenCount(nativeF, 'STALE_BOUNDARY_OK'),
    productTurn: afterF.view.turn?.status ?? null,
    productFinal: assistantTexts(afterF.view).filter((value) => value.includes('STALE_BOUNDARY_OK')).length,
    boundary: 'real older terminal frame injected by the local proxy during a new turn; the durable seq guard ignores it',
  };
  expect((out.staleTerminalDuringTurn as { executionStarted: number }).executionStarted).toBe(1);
  expect((out.staleTerminalDuringTurn as { nativeEchoes: number }).nativeEchoes).toBe(1);
  expect((out.staleTerminalDuringTurn as { nativeFinal: number }).nativeFinal).toBe(1);
  // The replayed terminal must not end the running turn: the turn completes on its own final.
  expect(out.staleTerminalDuringTurn).toMatchObject({ productTurn: 'completed', productFinal: 1 });

  // A final history read-back restores the truth after the synthetic boundary.
  const finalView = await project.freshSnapshot();
  out.finalReadBack = {
    staleTextCount: assistantTexts(finalView!.view).filter((value) => value.includes('STALE_BOUNDARY_OK')).length,
    turn: finalView!.view.turn?.status ?? null,
  };

  // ---- native history paging: each native message exactly once, in durable order.
  const paged = await pagedNativeMessages(threadId);
  const ids = paged.map((row) => text(row.id));
  const created = paged.map((row) => Number(object(row.time).created));
  out.nativeHistory = {
    rows: paged.length,
    uniqueIds: new Set(ids).size,
    users: userRows(paged).length,
    assistants: assistantRows(paged).length,
    executions: sseLog.filter((row) => row.type === 'session.execution.started' && row.session === threadId && !row.injected).length,
    orderDescending: created.every((value, index) => index === 0 || created[index - 1] >= value),
    tokensOnce: ['DUP_SEND_OK', 'REPLAY_LATE_OK', 'LATE_TEXT_OK', 'RECONNECT_OK', 'RESTART_OK', 'STALE_BOUNDARY_OK']
      .map((token) => ({ token, rows: tokenCount(paged, token) })),
  };
  expect(out.nativeHistory).toMatchObject({ uniqueIds: paged.length, users: 6, assistants: 6, executions: 6, orderDescending: true });
  for (const item of (out.nativeHistory as { tokensOnce: Array<{ token: string; rows: number }> }).tokensOnce) expect(item.rows, item.token).toBe(1);

  // ---- product-level delivery: one completed turn per send; final message once per token.
  collector.stop();
  await sleep(500);
  const events = collector.frames.filter((frame) => frame.type === 'event');
  const turns = events.filter((frame) => object(frame.event).kind === 'turn').map((frame) => object(object(frame.event).turn));
  const messages = events.filter((frame) => object(frame.event).kind === 'message').map((frame) => object(object(frame.event).message));
  if (outputRoot) await writeFile(join(folder, 'dovun-events.jsonl'), events.map((frame) => JSON.stringify({ epoch: frame.epoch, seq: frame.seq, event: frame.event })).join('\n') + '\n');
  const commands = ['dup', 'replay', 'late', 'reconnect', 'restart', 'stale'].map(id);
  out.product = {
    started: commands.map((id) => ({ id, frames: turns.filter((turn) => text(turn.id) === id && text(turn.status) === 'inProgress').length })),
    completed: commands.map((id) => ({ id, frames: turns.filter((turn) => text(turn.id) === id && text(turn.status) === 'completed').length })),
    finalMessages: ['DUP_SEND_OK', 'REPLAY_LATE_OK', 'LATE_TEXT_OK', 'RECONNECT_OK', 'RESTART_OK', 'STALE_BOUNDARY_OK'].map((token) => ({
      token, messages: new Set(messages.filter((message) => text(message.role) === 'assistant' && text(message.text).includes(token)).map((message) => text(message.id))).size,
    })),
  };
  const product = out.product as { started: Array<{ id: string; frames: number }>; completed: Array<{ id: string; frames: number }>; finalMessages: Array<{ token: string; messages: number }> };
  // Duplicate and late terminal frames never produce a second completed turn.
  for (const item of product.completed) expect(item.frames, item.id).toBe(1);
  // Every send starts exactly once, including the replayed/held cases; the reconnect may re-emit
  // the same in-progress turn when it adopts the native one, which is still the same dispatch.
  for (const item of product.started.filter((entry) => entry.id !== id('reconnect'))) expect(item.frames, item.id).toBe(1);
  expect(product.started.find((entry) => entry.id === id('reconnect'))!.frames).toBeGreaterThanOrEqual(1);
  for (const item of product.finalMessages.filter((entry) => !['LATE_TEXT_OK', 'STALE_BOUNDARY_OK'].includes(entry.token))) {
    expect(item.messages, item.token).toBe(1);
  }

  // Provenance: the native ids that were replayed (duplicates appear only with injected: true).
  out.replayedProvenance = sseLog.filter((row) => row.injected).map((row) => ({ type: row.type, id: row.nativeId, seq: row.seq })).slice(0, 20);
  out.staleTimeline = events.flatMap((frame): Array<Record<string, unknown>> => {
    const event = object(frame.event);
    const kind = text(event.kind);
    const turn = object(event.turn);
    const message = object(event.message);
    if (kind === 'turn' && text(turn.id) === id('stale')) return [{ kind, status: text(turn.status) }];
    if (kind === 'message' && text(message.turnId) === id('stale')) return [{ kind, role: text(message.role), length: text(message.text).length, streaming: message.streaming ?? null }];
    if (kind === 'delta' && text(event.turnId) === id('stale')) return [{ kind, length: text(event.delta).length }];
    return [];
  });
  if (outputRoot) {
    await writeFile(join(folder, 'sse-frames.jsonl'), sseLog.map((row) => JSON.stringify({ at: row.at, type: row.type, id: row.nativeId, seq: row.seq, session: row.session, injected: row.injected })).join('\n') + '\n');
    await writeFile(join(folder, 'proxy-requests.jsonl'), requestLog.map((row) => JSON.stringify(row)).join('\n') + '\n');
  }

  console.log(JSON.stringify({ event: 'real-opencode-duplicate', version: '2.4.1', threadId, sessionId: project.sessionId, outcome: out }));
  expect(activeSyncBinding()).toBeNull();
  expect(readSyncBinding()).toBeNull();
}, 900_000);
