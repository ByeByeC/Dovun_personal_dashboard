import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import supertest from 'supertest';
import { WebSocket } from 'ws';
import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest, { ownerSession } from './test-auth.js';
import { NodeAgent } from './node-agent/agent.js';
import { harnessRelayOpen } from './application/harness-relay.js';
import { notifyHarnessNode } from './application/harness-wake.js';
import { HARNESS_FEATURE, HARNESS_PERMISSIONS_FEATURE, HARNESS_RELAY_FEATURE } from './node-agent/harness-protocol.js';
import { NODE_PROTOCOL_VERSION } from './node-agent/protocol.js';

const base = '/api/v1/harness-sessions';
const nodeIds: string[] = [];
const agents: NodeAgent[] = [];
const sockets: WebSocket[] = [];
let server: Server;
let origin: string;
let port: number;
let folder: string;
const savedEnv = { DOVUN_SYNC_URL: process.env.DOVUN_SYNC_URL, DOVUN_SYNC_TOKEN: process.env.DOVUN_SYNC_TOKEN };

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-harness-relay-'));
  vi.stubEnv('CODEX_HOME', join(folder, 'codex-home'));
  vi.stubEnv('DOVUN_CODEX_BIN', fileURLToPath(new URL('../test/stub-harness-codex.mjs', import.meta.url)));
  // Capability negotiation must never probe an installed provider.
  for (const key of ['DOVUN_CLAUDE_BIN', 'DOVUN_GH_BIN', 'DOVUN_ZCODE_BIN', 'DOVUN_GROK_BIN',
    'DOVUN_KIMI_BIN', 'DOVUN_DSH_BIN', 'OPENCODE_BIN']) vi.stubEnv(key, join(folder, 'disabled'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  port = address.port;
  origin = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  for (const socket of sockets) socket.close();
  await Promise.all(agents.map((agent) => agent.shutdown('signal').catch(() => undefined)));
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { in: nodeIds } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
  for (const key of ['DOVUN_SYNC_URL', 'DOVUN_SYNC_TOKEN'] as const) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (folder) await rm(folder, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function data<T = any>(result: { status: number; body: { data: T; error: unknown } }) {
  if (result.status !== 200) throw new Error(`HTTP ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body.data;
}
function leaseBody(extra: Record<string, unknown> = {}) {
  return { capabilities: { protocol: NODE_PROTOCOL_VERSION, version: 'test', platform: 'test', providers: [], ...extra }, activeJobIds: [], max: 1 };
}
function nodeHeaders(token: string, relay = false) {
  return {
    Authorization: `Node ${token}`,
    'X-Dovun-Node-Features': HARNESS_FEATURE,
    ...(relay ? { 'X-Dovun-Harness-Relay': HARNESS_RELAY_FEATURE } : {}),
  };
}
async function until(check: () => Promise<boolean>, label: string) {
  const end = Date.now() + 8_000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(label);
}
function openSocket(path: string, headers: Record<string, string>) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  sockets.push(socket);
  const frames: Array<{ v: number; sessionId: string; kind: string; body: any }> = [];
  socket.on('message', (raw) => { try { frames.push(JSON.parse(String(raw))); } catch { /* malformed frames fail their own assertion */ } });
  return { socket, frames };
}
function onceOpen(socket: WebSocket) {
  return new Promise<void>((resolve, reject) => {
    if (socket.readyState === WebSocket.OPEN) { resolve(); return; }
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
}
async function frame(frames: Array<{ kind: string; body: any; sessionId: string }>, kind: string, where: (body: any) => boolean = () => true) {
  const end = Date.now() + 4_000;
  while (Date.now() < end) {
    const found = frames.find((item) => item.kind === kind && where(item.body));
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`missing ${kind}: ${JSON.stringify(frames)}`);
}
function rawUpgrade(path: string, headers: Record<string, string>) {
  return new Promise<string>((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path, method: 'GET',
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13', ...headers },
    });
    const finish = (value: string) => { req.destroy(); resolve(value); };
    req.on('upgrade', (response) => finish(`101 ${JSON.stringify(response.headers)}`));
    req.on('response', (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => finish(`HTTP ${response.statusCode} ${Buffer.concat(chunks).toString('utf8')}`));
    });
    req.on('error', reject);
    req.end();
  });
}

it('negotiates the socket, keeps one command, and restores /lease after the socket closes', async () => {
  const owner = ownerRequest(app);
  const first = data(await owner.post('/api/nodes').send({ name: 'Relay computer' }));
  const other = data(await owner.post('/api/nodes').send({ name: 'Other relay computer' }));
  nodeIds.push(first.node.id, other.node.id);
  const headers = nodeHeaders(first.token, true);
  data(await supertest(app).post('/api/v1/node/lease').set(headers).send(leaseBody({ harnessSessions: HARNESS_FEATURE })));
  const sessionId = `relay-${first.node.id}`;
  const now = new Date().toISOString();
  await prisma.harnessSession.create({ data: {
    id: sessionId, nodeId: first.node.id, harness: 'codex', activeNodeId: first.node.id, locationId: 'relay-location',
    projectName: 'Relay', startCommandId: `start-${sessionId}`, cwd: '/tmp/relay', status: 'creating', createdAt: now, updatedAt: now,
  } });
  const view = { messages: [], turn: null, approvals: [], error: null };
  data(await supertest(app).post(`/api/v1/node/harness-sessions/${sessionId}/sync`).set('Authorization', `Node ${first.token}`)
    .send({ type: 'snapshot', threadId: 'thread-a', epoch: 1, seq: 5, view }));
  const detail = data(await owner.get(`${base}/${sessionId}`));
  expect(detail.relayAvailable).toBe(true);
  const listed = data(await owner.get(base));
  expect(listed.sessions.find((item: { id: string }) => item.id === sessionId)).not.toHaveProperty('relayAvailable');

  const plain = data(await supertest(app).post('/api/v1/node/lease').set(nodeHeaders(first.token)).send(leaseBody({ harnessSessions: HARNESS_FEATURE })));
  expect(plain.accepts).not.toContain(HARNESS_RELAY_FEATURE);
  expect(plain.harness.sessionId).toBe(sessionId);
  expect(plain.jobs).toEqual([]);

  const auth = await ownerSession(app);
  const nodeSocket = openSocket('/api/v1/node/harness-relay', { Authorization: `Node ${first.token}` });
  const otherSocket = openSocket('/api/v1/node/harness-relay', { Authorization: `Node ${other.token}` });
  await onceOpen(nodeSocket.socket);
  await onceOpen(otherSocket.socket);
  const live = data(await supertest(app).post('/api/v1/node/lease').set(headers).send(leaseBody({ harnessSessions: HARNESS_FEATURE })));
  expect(live.accepts).toContain(HARNESS_RELAY_FEATURE);
  expect(live.jobs).toEqual([]);
  expect(live).not.toHaveProperty('harness');
  expect(live).not.toHaveProperty('harnesses');

  const page = openSocket(`${base}/${sessionId}/relay?timeline=1&settings=1&workspace=1&permissions=1&advancedPermissions=1&modelSelection=1`, { Cookie: auth.cookie });
  await onceOpen(page.socket);
  const command = { operation: 'send', commandId: 'relay-send', expectedEpoch: 1, text: 'hello relay' };
  page.socket.send(JSON.stringify({ v: 1, sessionId, kind: 'command', body: command }));
  const firstReply = await frame(page.frames, 'command', (body) => body.receipt?.commandId === 'relay-send');
  page.socket.send(JSON.stringify({ v: 1, sessionId, kind: 'command', body: command }));
  const secondReply = await frame(page.frames, 'command', (body) => body.receipt?.commandId === 'relay-send' && body !== firstReply.body);
  expect(secondReply.body.receipt.commandId).toBe(firstReply.body.receipt.commandId);
  expect(secondReply.body.receipt.createdAt).toBe(firstReply.body.receipt.createdAt);
  expect(await prisma.harnessCommand.count({ where: { sessionId, commandId: 'relay-send' } })).toBe(1);
  const delivered = await frame(nodeSocket.frames, 'lease', (body) => body.commands?.some((item: { command: { commandId: string } }) => item.command.commandId === 'relay-send'));
  expect(delivered.sessionId).toBe(sessionId);
  expect(otherSocket.frames.filter((item) => item.kind === 'lease')).toEqual([]);

  page.socket.send(JSON.stringify({ v: 1, sessionId, kind: 'receipt-query', body: { commandId: 'relay-send' } }));
  const queried = await frame(page.frames, 'receipt-query');
  expect(queried.body.receipt.commandId).toBe('relay-send');

  nodeSocket.socket.close();
  await until(async () => !harnessRelayOpen(first.node.id), 'socket stayed open');
  const restored = data(await supertest(app).post('/api/v1/node/lease').set(headers).send(leaseBody({ harnessSessions: HARNESS_FEATURE })));
  expect(restored.harness.sessionId).toBe(sessionId);
});

it('asks for a fresh snapshot across a sequence hole and keeps a thread conflict on the sync reply', async () => {
  const owner = ownerRequest(app);
  const created = data(await owner.post('/api/nodes').send({ name: 'Cursor computer' }));
  nodeIds.push(created.node.id);
  const headers = nodeHeaders(created.token, true);
  data(await supertest(app).post('/api/v1/node/lease').set(headers).send(leaseBody({ harnessSessions: HARNESS_FEATURE })));
  const sessionId = `hole-${created.node.id}`;
  const now = new Date().toISOString();
  await prisma.harnessSession.create({ data: {
    id: sessionId, nodeId: created.node.id, harness: 'codex', activeNodeId: created.node.id, locationId: 'hole-location',
    projectName: 'Hole', startCommandId: `start-${sessionId}`, threadId: 'thread-a', epoch: 1, status: 'ready', createdAt: now, updatedAt: now,
  } });
  const view = { messages: [], turn: null, approvals: [], error: null };
  data(await supertest(app).post(`/api/v1/node/harness-sessions/${sessionId}/sync`).set('Authorization', `Node ${created.token}`)
    .send({ type: 'snapshot', threadId: 'thread-a', epoch: 1, seq: 5, view }));
  const auth = await ownerSession(app);
  const page = openSocket(`${base}/${sessionId}/relay?timeline=1`, { Cookie: auth.cookie });
  const nodeSocket = openSocket('/api/v1/node/harness-relay', { Authorization: `Node ${created.token}` });
  await onceOpen(page.socket);
  await onceOpen(nodeSocket.socket);
  page.socket.send(JSON.stringify({ v: 1, sessionId, kind: 'resume', body: { epoch: 1, seq: 0 } }));
  // Consecutive frames on a page are processed in order. This response proves
  // the resume handler has subscribed before the executor publishes anything.
  page.socket.send(JSON.stringify({ v: 1, sessionId, kind: 'receipt-query', body: { commandId: 'missing' } }));
  expect((await frame(page.frames, 'receipt-query')).body.error.code).toBe('HARNESS_COMMAND_NOT_FOUND');
  await frame(nodeSocket.frames, 'lease', body => body.snapshotRequested);
  expect(page.frames.filter(item => item.kind === 'stream')).toEqual([]);

  // A gap in the executor's batch invalidates the whole batch. Do not expose
  // even the contiguous prefix or advance the cursor until a snapshot arrives.
  const delta = (seq: number, text: string) => ({ seq, event: { kind: 'delta', turnId: 't1', id: 'm1', delta: text } });
  nodeSocket.socket.send(JSON.stringify({
    v: 1, sessionId, kind: 'sync',
    body: { type: 'events', epoch: 1, events: [delta(6, 'partial'), delta(8, 'after gap')] },
  }));
  await frame(nodeSocket.frames, 'sync', body => body.snapshotRequested);
  expect(data(await owner.get(`${base}/${sessionId}?timeline=1`)).snapshot).toMatchObject({ epoch: 1, seq: 5, view });
  expect(page.frames.filter((item) => item.kind === 'stream' && item.body?.type === 'event')).toEqual([]);
  nodeSocket.socket.send(JSON.stringify({
    v: 1, sessionId, kind: 'sync',
    body: { type: 'snapshot', threadId: 'thread-a', epoch: 2, seq: 1, view },
  }));
  const snapshot = await frame(page.frames, 'stream', (body) => body.type === 'snapshot' && body.epoch === 2);
  expect(snapshot.body.seq).toBe(1);
  expect(page.frames.filter((item) => item.kind === 'stream' && item.body?.type === 'event')).toEqual([]);

  // A late frame from the old epoch, even with a higher seq, cannot replace
  // the new snapshot. Repeated frames in the current epoch apply only once.
  for (const body of [
    { type: 'events', epoch: 1, events: [delta(9, 'late')] },
    { type: 'unavailable', epoch: 1, error: 'old connection closed' },
    { type: 'events', epoch: 2, events: [delta(2, 'current')] },
    { type: 'events', epoch: 2, events: [delta(2, 'duplicate'), delta(3, ' result')] },
  ]) nodeSocket.socket.send(JSON.stringify({ v: 1, sessionId, kind: 'sync', body }));
  await frame(page.frames, 'stream', body => body.type === 'event' && body.seq === 3);
  expect(page.frames.filter(item => item.kind === 'stream').map(item => item.body)).toMatchObject([
    { type: 'snapshot', epoch: 2, seq: 1 }, { type: 'event', epoch: 2, ...delta(2, 'current') },
    { type: 'event', epoch: 2, ...delta(3, ' result') },
  ]);
  expect(data(await owner.get(`${base}/${sessionId}?timeline=1`)).snapshot).toMatchObject({
    threadId: 'thread-a', epoch: 2, seq: 3, view: { messages: [{ id: 'm1', turnId: 't1', text: 'current result' }] },
  });
  nodeSocket.socket.send(JSON.stringify({
    v: 1, sessionId, kind: 'sync',
    body: { type: 'snapshot', threadId: 'thread-b', epoch: 3, seq: 1, view },
  }));
  const rejected = await frame(nodeSocket.frames, 'sync', (body) => body.error?.status === 409);
  expect(rejected.body.error.code).toBe('HARNESS_THREAD_CONFLICT');
  expect(page.frames.some((item) => item.kind === 'stream' && item.body?.threadId === 'thread-b')).toBe(false);
});

it('rejects replica credentials off the one session bridge and does not echo them', async () => {
  const owner = ownerRequest(app);
  const paired = data(await owner.post('/api/v1/sync/devices').send({ name: 'relay replica' }));
  const token = paired.token as string;
  const denied = await rawUpgrade('/api/v1/node/harness-relay', { Authorization: `Bearer ${token}` });
  expect(denied).toContain('403');
  expect(denied).toContain('同步凭据不能访问这个入口');
  expect(denied).not.toContain(token);
  const unknown = await rawUpgrade('/api/v1/node/not-a-relay', { Authorization: `Bearer ${token}` });
  expect(unknown).not.toContain(token);
  const pageSource = await readFile(new URL('../../client/src/lib/harness-relay.ts', import.meta.url), 'utf8');
  const screenSource = await readFile(new URL('../../client/src/components/workspace/HarnessSessions.tsx', import.meta.url), 'utf8');
  expect(pageSource + screenSource).not.toContain('Bearer');
  expect(pageSource + screenSource).not.toContain(token);

  const created = data(await owner.post('/api/nodes').send({ name: 'Bridge computer' }));
  nodeIds.push(created.node.id);
  data(await supertest(app).post('/api/v1/node/lease').set(nodeHeaders(created.token, true)).send(leaseBody({ harnessSessions: HARNESS_FEATURE })));
  const sessionId = `bridge-${created.node.id}`;
  const now = new Date().toISOString();
  await prisma.harnessSession.create({ data: {
    id: sessionId, nodeId: created.node.id, harness: 'codex', activeNodeId: created.node.id, locationId: 'bridge-location',
    projectName: 'Bridge', startCommandId: `start-${sessionId}`, threadId: 'thread-bridge', epoch: 1, status: 'ready', createdAt: now, updatedAt: now,
  } });
  data(await supertest(app).post(`/api/v1/node/harness-sessions/${sessionId}/sync`).set('Authorization', `Node ${created.token}`)
    .send({ type: 'snapshot', threadId: 'thread-bridge', epoch: 1, seq: 1, view: { messages: [], turn: null, approvals: [], error: null } }));
  process.env.DOVUN_SYNC_URL = origin;
  process.env.DOVUN_SYNC_TOKEN = token;
  try {
    const auth = await ownerSession(app);
    const bridged = openSocket(`${base}/${sessionId}/relay?timeline=1`, { Cookie: auth.cookie });
    await onceOpen(bridged.socket);
    bridged.socket.send(JSON.stringify({ v: 1, sessionId, kind: 'resume', body: {} }));
    const streamed = await frame(bridged.frames, 'stream');
    expect(JSON.stringify(streamed)).not.toContain(token);
    expect(JSON.stringify(streamed)).not.toContain('Bearer');
    const nodeDenied = await rawUpgrade('/api/v1/node/harness-relay', { Authorization: `Bearer ${token}` });
    expect(nodeDenied).toContain('403');
  } finally {
    if (savedEnv.DOVUN_SYNC_URL === undefined) delete process.env.DOVUN_SYNC_URL;
    else process.env.DOVUN_SYNC_URL = savedEnv.DOVUN_SYNC_URL;
    if (savedEnv.DOVUN_SYNC_TOKEN === undefined) delete process.env.DOVUN_SYNC_TOKEN;
    else process.env.DOVUN_SYNC_TOKEN = savedEnv.DOVUN_SYNC_TOKEN;
  }
});

it('closes the local page socket when the replica bridge cannot reach the hub', async () => {
  const auth = await ownerSession(app);
  process.env.DOVUN_SYNC_URL = 'http://127.0.0.1:1';
  process.env.DOVUN_SYNC_TOKEN = 'relay-bridge-down-token-0001';
  try {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${base}/missing/relay`, { headers: { Cookie: auth.cookie } });
    sockets.push(socket);
    let opened = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('bridge socket stayed open')), 4_000);
      socket.once('open', () => { opened = true; });
      socket.once('close', () => { clearTimeout(timer); resolve(); });
      socket.once('error', () => undefined);
    });
    expect(opened).toBe(true);
  } finally {
    if (savedEnv.DOVUN_SYNC_URL === undefined) delete process.env.DOVUN_SYNC_URL;
    else process.env.DOVUN_SYNC_URL = savedEnv.DOVUN_SYNC_URL;
    if (savedEnv.DOVUN_SYNC_TOKEN === undefined) delete process.env.DOVUN_SYNC_TOKEN;
    else process.env.DOVUN_SYNC_TOKEN = savedEnv.DOVUN_SYNC_TOKEN;
  }
});

it('keeps an old executor on /lease when the server offered the socket and the client ignored it', async () => {
  vi.stubEnv('HARNESS_TEST_CALLS', join(folder, 'http-calls'));
  vi.stubEnv('HARNESS_TEST_HISTORY', join(folder, 'http-history.json'));
  const owner = ownerRequest(app);
  const created = data(await owner.post('/api/nodes').send({ name: 'HTTP computer' }));
  nodeIds.push(created.node.id);
  const root = join(folder, 'http-root');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(root);
  const project = await prisma.project.create({ data: { name: 'HTTP project', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId: created.node.id, path: root, status: 'verified', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } });
  const seen: Array<Record<string, any>> = [];
  const http: typeof fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (typeof url !== 'string' || !url.endsWith('/lease') || !response.ok) return response;
    const body = await response.json();
    body.data.accepts = (body.data.accepts ?? []).filter((feature: string) => feature !== HARNESS_RELAY_FEATURE);
    seen.push(body.data);
    return Response.json(body);
  };
  const agent = new NodeAgent({ server: origin, token: created.token, roots: [root], dataDir: join(folder, 'http-node') }, http);
  agents.push(agent);
  const poll = async (check: () => Promise<boolean>) => {
    const end = Date.now() + 8_000;
    while (Date.now() < end) {
      await agent.pollOnce();
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error('HTTP executor timed out');
  };
  const leased = (lease: Record<string, any> | undefined) => [lease?.harness, ...(Array.isArray(lease?.harnesses) ? lease.harnesses : [])].filter(Boolean);
  try {
    await poll(async () => data(await owner.get(base)).nodes.some((item: { id: string; supportsHarness: boolean }) => item.id === created.node.id && item.supportsHarness));
    const started = data(await owner.post(base).send({ commandId: 'http-start', nodeId: created.node.id, locationId: location.id }));
    await poll(async () => data(await owner.get(`${base}/${started.sessionId}/commands/http-start`)).status === 'accepted');
    data(await owner.post(`${base}/${started.sessionId}/commands`).send({ operation: 'send', commandId: 'http-send', expectedEpoch: (await data(await owner.get(`${base}/${started.sessionId}`))).snapshot.epoch, text: 'stay on lease' }));
    await poll(async () => seen.some((lease) => leased(lease).some((item) => item.commands?.some((command: { command: { commandId: string } }) => command.command.commandId === 'http-send'))));
    expect(harnessRelayOpen(created.node.id)).toBe(false);
    expect(seen.at(-1)?.accepts).not.toContain(HARNESS_RELAY_FEATURE);
    expect(leased(seen.at(-1)).some((item) => item.sessionId === started.sessionId)).toBe(true);
  } finally {
    await agent.shutdown('signal');
    await prisma.projectLocation.deleteMany({ where: { projectId: project.id } });
    await prisma.project.delete({ where: { id: project.id } }).catch(() => undefined);
  }
}, 40_000);

it('delivers a socket command once, rejects an unsupported permission, and resumes with a snapshot request', async () => {
  vi.stubEnv('HARNESS_TEST_CALLS', join(folder, 'socket-calls'));
  vi.stubEnv('HARNESS_TEST_HISTORY', join(folder, 'socket-history.json'));
  const owner = ownerRequest(app);
  const created = data(await owner.post('/api/nodes').send({ name: 'Socket computer' }));
  nodeIds.push(created.node.id);
  const root = join(folder, 'socket-root');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(root);
  const project = await prisma.project.create({ data: { name: 'Socket project', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId: created.node.id, path: root, status: 'verified', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } });
  await writeFile(process.env.HARNESS_TEST_CALLS!, '');
  let drop = true;
  const sendReceipts: string[] = [];
  let snapshots = 0;
  const dropSync = (sessionId: string, body: unknown) => {
    const payload = body as { type?: string; commandId?: string } | null;
    if (payload?.type === 'snapshot') snapshots += 1;
    if (payload?.type === 'receipt' && payload.commandId === 'socket-send') {
      sendReceipts.push(sessionId);
      if (drop) {
        drop = false;
        return true;
      }
    }
    return false;
  };
  const config = { server: origin, token: created.token, roots: [root], dataDir: join(folder, 'socket-node') };
  let agent = new NodeAgent(config, fetch, { dropSync });
  agents.push(agent);
  const poll = async (current: NodeAgent, check: () => Promise<boolean>) => {
    const end = Date.now() + 8_000;
    while (Date.now() < end) {
      await current.pollOnce();
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error('socket executor timed out');
  };
  try {
    await poll(agent, async () => data(await owner.get(base)).nodes.some((item: { id: string; supportsHarness: boolean }) => item.id === created.node.id && item.supportsHarness));
    const started = data(await owner.post(base).send({ commandId: 'socket-start', nodeId: created.node.id, locationId: location.id }));
    const url = `${base}/${started.sessionId}`;
    const receipt = async (id: string) => data(await owner.get(`${url}/commands/${id}`));
    const detail = async () => data(await owner.get(`${url}?timeline=1`));
    await poll(agent, async () => (await receipt('socket-start')).status === 'accepted' && Boolean((await detail()).snapshot));
    const before = (await readFile(process.env.HARNESS_TEST_CALLS!, 'utf8')).match(/^turn\/start$/gm)?.length ?? 0;
    const { epoch, seq, threadId } = (await detail()).snapshot;
    data(await owner.post(`${url}/commands`).send({ operation: 'send', commandId: 'socket-send', expectedEpoch: epoch, text: 'once' }));
    await poll(agent, async () => (await receipt('socket-send')).status === 'accepted');
    expect(sendReceipts.length).toBeGreaterThanOrEqual(2);
    expect(new Set(sendReceipts)).toEqual(new Set([started.sessionId]));
    // The original HTTP command was accepted, but a reconnected page only
    // knows its commandId and cursor. Reconcile over the socket without sending.
    const auth = await ownerSession(app);
    const page = openSocket(`${url}/relay?timeline=1`, { Cookie: auth.cookie });
    await onceOpen(page.socket);
    const resume = { v: 1, sessionId: started.sessionId, kind: 'resume', body: { epoch, seq } };
    const query = { v: 1, sessionId: started.sessionId, kind: 'receipt-query', body: { commandId: 'socket-send' } };
    page.socket.send(JSON.stringify(resume));
    page.socket.send(JSON.stringify(query));
    const reconciled = await frame(page.frames, 'receipt-query');
    expect(reconciled.sessionId).toBe(started.sessionId);
    expect(reconciled.body.receipt).toEqual(await receipt('socket-send'));
    expect(reconciled.body.receipt).toMatchObject({ commandId: 'socket-send', status: 'accepted' });
    expect((await detail()).snapshot.threadId).toBe(threadId);
    const after = (await readFile(process.env.HARNESS_TEST_CALLS!, 'utf8')).match(/^turn\/start$/gm)?.length ?? 0;
    expect(after - before).toBe(1);

    await poll(agent, async () => (await prisma.agentNode.findUnique({ where: { id: created.node.id } }))!.capabilitiesJson.includes(HARNESS_PERMISSIONS_FEATURE));
    const permission = { operation: 'choosePermission', commandId: 'socket-permission', expectedEpoch: epoch, requestId: 'ask-1', optionId: 'allow-1' };
    await prisma.harnessCommand.create({ data: {
      sessionId: started.sessionId, commandId: permission.commandId, payload: JSON.stringify(permission), status: 'queued',
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
    } });
    notifyHarnessNode(created.node.id);
    await poll(agent, async () => (await receipt('socket-permission')).status === 'rejected');
    expect((await receipt('socket-permission')).error).toContain('本机不支持这个会话操作');

    const marked = snapshots;
    await agent.shutdown('signal');
    agent = new NodeAgent(config, fetch, { dropSync });
    agents.push(agent);
    await poll(agent, async () => snapshots > marked);
    const restored = await frame(page.frames, 'stream', body => body.type === 'snapshot' && body.epoch > epoch);
    expect(restored.body.threadId).toBe(threadId);
    expect(restored.body.view.messages.filter((item: { role: string }) => item.role === 'user')).toMatchObject([
      { text: 'once', clientCommandId: 'socket-send' },
    ]);
    expect((await readFile(process.env.HARNESS_TEST_CALLS!, 'utf8')).match(/^turn\/start$/gm)).toHaveLength(before + 1);
    expect(await prisma.harnessCommand.count({ where: { sessionId: started.sessionId, commandId: 'socket-send' } })).toBe(1);
  } finally {
    await prisma.projectLocation.deleteMany({ where: { projectId: project.id } });
    await prisma.project.delete({ where: { id: project.id } }).catch(() => undefined);
  }
}, 40_000);

it('closes the HTTP server while a node socket is still open', async () => {
  const owner = ownerRequest(app);
  const created = data(await owner.post('/api/nodes').send({ name: 'Close computer' }));
  nodeIds.push(created.node.id);
  const extra = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => extra.once('listening', resolve));
  const extraPort = (extra.address() as AddressInfo).port;
  const socket = new WebSocket(`ws://127.0.0.1:${extraPort}/api/v1/node/harness-relay`, {
    headers: { Authorization: `Node ${created.token}` },
  });
  try {
    await onceOpen(socket);
    const started = Date.now();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server.close hung')), 2_000);
      extra.close((error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      });
    });
    expect(Date.now() - started).toBeLessThan(1_500);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('client socket stayed open')), 1_000);
      if (socket.readyState === WebSocket.CLOSED) { clearTimeout(timer); resolve(); return; }
      socket.once('close', () => { clearTimeout(timer); resolve(); });
    });
  } finally {
    socket.terminate();
    if (extra.listening) await new Promise<void>((resolve) => extra.close(() => resolve()));
  }
});
