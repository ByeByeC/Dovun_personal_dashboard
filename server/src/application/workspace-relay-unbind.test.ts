import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import supertest from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { app } from '../app.js';
import { prisma } from '../infrastructure/prisma.js';
import { ownerSession } from '../test-auth.js';
import { useSharedTestServer } from '../test-loopback-registry.js';
import * as replica from './sync-replica.js';
import * as cache from './workspace-cache-access.js';

const wss = new WebSocketServer({ noServer: true });
const hub = createServer();
const sockets = new Set<WebSocket>();
let desktop: Server, dataDir: string, auth: { cookie: string; csrf: string };
const port = (server: Server) => (server.address() as AddressInfo).port;
const signal = () => ({ signal: AbortSignal.timeout(3000) });
function barrier() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'dovun-unbind-relay-'));
  vi.stubEnv('DOVUN_DATA_DIR', dataDir);
  vi.stubEnv('DOVUN_PACKAGED', '0');
  vi.stubEnv('DOVUN_SERVER_MODE', '0');
  vi.stubEnv('DOVUN_SYNC_URL', '');
  vi.stubEnv('DOVUN_SYNC_TOKEN', '');
  desktop = app.listen(0, '127.0.0.1');
  hub.listen(0, '127.0.0.1');
  await Promise.all([once(desktop, 'listening'), once(hub, 'listening')]);
  useSharedTestServer(app, desktop);
  auth = await ownerSession(app);
  vi.stubEnv('DOVUN_PACKAGED', '1');
});

async function bind() {
  await prisma.syncState.upsert({
    where: { id: 'local' }, create: { id: 'local', baselineReady: true, updatedAt: new Date().toISOString() }, update: {},
  });
  // Same synthetic credentials even on an immediate rebind.
  writeFileSync(replica.syncBindingPath(), JSON.stringify({
    url: 'http://127.0.0.1:' + port(hub), workspaceId: 'fixture-hub', token: 'fixture-desktop-sync-token',
  }), { mode: 0o600 });
}

beforeEach(async () => {
  // Vitest normally ignores file-based desktop bindings; use only this disposable directory.
  vi.spyOn(replica, 'activeSyncBinding').mockImplementation(replica.readSyncBinding);
  await bind();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const socket of sockets) socket.terminate();
  sockets.clear();
  for (const socket of wss.clients) socket.terminate();
  hub.removeAllListeners('upgrade');
  hub.removeAllListeners('request');
});
afterAll(async () => {
  vi.unstubAllEnvs();
  wss.close();
  await Promise.all([hub, desktop].map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  rmSync(dataDir, { recursive: true, force: true });
});

async function disconnect() {
  const unbindId = replica.desktopUnbindId(replica.readSyncBinding());
  const response = await supertest(desktop).post('/api/v1/desktop/sync/unbind')
    .set('Cookie', auth.cookie).set('x-csrf-token', auth.csrf).send({ unbindId, confirm: true });
  expect(response.status).toBe(200);
  expect(response.body.data.bound).toBe(false);
}
function bridge() {
  const socket = new WebSocket('ws://127.0.0.1:' + port(desktop) + '/api/v1/harness-sessions/session/relay',
    { headers: { Cookie: auth.cookie }, handshakeTimeout: 2000 });
  socket.on('error', () => {});
  sockets.add(socket);
  return socket;
}

it('closes both ends of a live Harness bridge on committed disconnect', async () => {
  hub.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req)));
  const connected = once(wss, 'connection', signal());
  const client = bridge();
  const [upstream] = await connected as [WebSocket];
  const request = once(upstream, 'message', signal());
  client.send('request');
  expect((await request)[0].toString()).toBe('request');
  const reply = once(client, 'message', signal());
  upstream.send('reply');
  expect((await reply)[0].toString()).toBe('reply');
  const closed = Promise.all([once(client, 'close', signal()), once(upstream, 'close', signal())]);
  await disconnect();
  await closed;
  expect(wss.clients.size).toBe(0);
});

it('drops a queued client command before an unfinished Hub upgrade can deliver it', async () => {
  const upgrading = once(hub, 'upgrade', signal());
  const client = bridge();
  const [, socket] = await upgrading as [unknown, Socket];
  try {
    const closed = once(client, 'close', signal());
    // A raw HTTP upgrade socket can remain half-open until our test server
    // closes its own writable end. EOF proves the desktop dropped its side.
    const upstreamClosed = once(socket, 'end', signal());
    socket.resume();
    client.send('pending');
    client.ping();
    await once(client, 'pong', signal());
    await disconnect();
    await Promise.all([closed, upstreamClosed]);
  } finally { socket.destroy(); }
});

it('cancels the live Hub event stream even if the desktop page stays open', async () => {
  const stopped = barrier();
  hub.on('request', (_req, res) => {
    res.once('close', stopped.release);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: first\n\n');
  });
  const req = get({ host: '127.0.0.1', port: port(desktop), path: '/api/v1/harness-sessions/session/events',
    headers: { Cookie: auth.cookie }, agent: false });
  try {
    const [res] = await once(req, 'response', signal());
    expect((await once(res, 'data', signal()))[0].toString()).toContain('first');
    res.on('error', () => {});
    await disconnect();
    await stopped.ready;
  } finally { req.destroy(); }
});

it.each(['/api/conversations', '/api/v1/work-requests'])('drops a late %s read even after rebinding the same Hub', async path => {
  const started = barrier(), finish = barrier();
  let inFlight: AbortSignal | null | undefined;
  vi.stubGlobal('fetch', async (_url: URL, init: RequestInit) => {
    inFlight = init.signal;
    started.release();
    await finish.ready;
    return Response.json({ data: ['old-response'] });
  });
  const request = supertest(desktop).get(path).set('Cookie', auth.cookie).then(response => response);
  await started.ready;
  let cancelledBeforeReply = false;
  try {
    await disconnect();
    cancelledBeforeReply = inFlight?.aborted === true;
    await bind();
  } finally { finish.release(); }
  const response = await request;
  expect(cancelledBeforeReply).toBe(true);
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('WORKSPACE_CHANGED');
  expect(response.text).not.toContain('old-response');
});

it('does not revive a cached Hub result when an old request fails after disconnect', async () => {
  const read = () => supertest(desktop).get('/api/conversations').set('Cookie', auth.cookie).then(response => response);
  const started = barrier(), finish = barrier();
  const upstream = vi.fn(async (): Promise<Response> => {
    started.release();
    await finish.ready;
    throw Error('Hub unavailable');
  }).mockResolvedValueOnce(Response.json({ data: ['cached-response'] }));
  vi.stubGlobal('fetch', upstream);
  const cached = await read();
  expect(cached.status).toBe(200);
  expect(cached.headers['x-dovun-offline-available']).toBe('1');
  const pending = read();
  await started.ready;
  try { await disconnect(); } finally { finish.release(); }
  const response = await pending;
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('WORKSPACE_CHANGED');
  expect(response.headers['x-dovun-offline']).toBeUndefined();
  expect(response.text).not.toContain('cached-response');
});

it('does not publish a delayed download or its filename to the next binding', async () => {
  const started = barrier(), finish = barrier();
  const original = cache.workspaceCachePath;
  let file = '';
  vi.spyOn(cache, 'workspaceCachePath').mockImplementationOnce(async (binding, key) => {
    file = await original(binding, key);
    started.release();
    await finish.ready;
    return file;
  });
  vi.stubGlobal('fetch', async () => new Response('old-download', {
    headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="old.txt"' },
  }));
  const download = supertest(desktop).get('/api/v1/knowledge/materials/fixture/versions/1/attachment')
    .set('Cookie', auth.cookie).then(response => response);
  await started.ready;
  try {
    await disconnect();
    await bind();
  } finally { finish.release(); }
  const response = await download;
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('WORKSPACE_CHANGED');
  expect(response.headers['content-disposition']).toBeUndefined();
  expect(existsSync(file)).toBe(false);
});

it('never submits a write if the desktop disconnects during the remote version lookup', async () => {
  vi.spyOn(replica, 'syncBoundReplicaNow').mockResolvedValue({ appliedHubSeq: 0 });
  const task = await prisma.task.create({ data: { title: 'isolated relay fixture' } });
  const remote = () => Response.json({ data: { ...task, tagIds: [] } });
  const upstream = vi.fn(async (_url: URL, init?: RequestInit) =>
    init?.method === 'POST' ? Response.json({ data: { accepted: true } }) : remote());
  vi.stubGlobal('fetch', upstream);
  const submit = () => supertest(desktop).post('/api/v1/handoffs')
    .set('Cookie', auth.cookie).set('x-csrf-token', auth.csrf)
    .send({ taskId: task.id, expectedTaskRevision: task.revision }).then(response => response);
  // The same request must reach the Hub when the binding is still active.
  expect((await submit()).status).toBe(200);
  expect(upstream.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST']);
  upstream.mockClear();
  const started = barrier(), finish = barrier();
  upstream.mockImplementationOnce(async () => {
    started.release();
    await finish.ready;
    return remote();
  });
  const request = submit();
  await started.ready;
  try { await disconnect(); } finally { finish.release(); }
  const response = await request;
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('WORKSPACE_CHANGED');
  expect(upstream).toHaveBeenCalledTimes(1);
});
