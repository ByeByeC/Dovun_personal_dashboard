import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { digest, exportPublic, generateIdentity } from './mobile-access/handshake.js';
import { MAX_MOBILE_FRAME_BYTES, mobileResponseSchema } from './mobile-access/protocol.js';
import { TrustStore, type Device } from './mobile-access/trust-store.js';

vi.mock('dotenv', () => ({ default: { config() {} } }));
vi.mock('dotenv/config', () => ({}));

const address = '/api/v1/desktop/mobile-access';
const stamp = '2026-12-01T00:00:00.000Z';
const token = () => randomBytes(32).toString('hex');
const device: Device = { id: token(), browser: '', revision: 1, lists: ['A'], lastSeen: 0 };
const allowed = Array.from({ length: 10 }, (_, i) => 'A' + i);
let data: string;
let server: Server;
let prisma: typeof import('./infrastructure/prisma.js')['prisma'];
let runtime: typeof import('./mobile-access/runtime.js');
let mobile: typeof import('./mobile-access/desktop-read.js');
let register: typeof import('./application/security.js')['registerDesktopLogin'];

beforeAll(async () => {
  data = mkdtempSync(join(tmpdir(), 'dovun-access-'));
  const env = {
    HOME: data, APPDATA: data, LOCALAPPDATA: data, USERPROFILE: data,
    DOVUN_DATA_DIR: data, DATABASE_URL: 'file:' + join(data, 'mobile.db').replaceAll('\\', '/'),
    CHECKPOINT_DISABLE: '1', KNOWLEDGE_STORAGE_ROOT: join(data, 'blobs'),
    DOVUN_PACKAGED: '1', DOVUN_SERVER_MODE: '0', DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '',
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  execFileSync(process.execPath, ['--import', loader, fileURLToPath(new URL('./db-migrate.ts', import.meta.url))], {
    cwd: data, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    timeout: 60_000, stdio: 'pipe',
  });
  ({ prisma } = await import('./infrastructure/prisma.js'));
  mobile = await import('./mobile-access/desktop-read.js');
  runtime = await import('./mobile-access/runtime.js');
  ({ registerDesktopLogin: register } = await import('./application/security.js'));
  const { markReplicaRequest } = await import('./application/replica-identity.js');
  const { syncWorkspaceIdentity } = await import('./application/sync-log.js');
  const { app } = await import('./app.js');
  const host = express();
  // Exercise the router's own replica check even though the relay allowlist also blocks this route.
  host.use('/test-verified-replica', (req, _res, next) => { markReplicaRequest(req); next(); }, app);
  host.use(app);
  server = createServer(host);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw Error('Loopback test server unavailable');
  vi.stubEnv('DOVUN_MOBILE_WEB_URL', 'http://127.0.0.1:' + bound.port + '/mobile.html');
  const trust = await TrustStore.load(data, await digest((await syncWorkspaceIdentity()).workspaceId));
  device.browser = await exportPublic((await generateIdentity(false)).publicKey);
  trust.commit({ enabled: true, devices: [device] });

  await prisma.topic.createMany({ data: [
    { id: 'A', name: '授权清单', description: 'private metadata' },
    { id: 'B', name: 'private list' },
    { id: 'archived', name: 'private archive', archivedAt: stamp },
  ] });
  await prisma.task.createMany({ data: [
    ...allowed.map((id, i) => ({
      id, topicId: 'A', title: 'shared ' + id, description: 'private description',
      resultSummary: 'private result', status: i ? 'todo' as const : 'done' as const,
    })),
    { id: 'deleted', topicId: 'A', title: 'shared private deleted', deletedAt: stamp },
    { id: 'B1', topicId: 'B', title: 'shared private task' },
    { id: 'C1', topicId: 'archived', title: 'shared private archived' },
    { id: 'inbox-item', title: 'shared private inbox' },
  ] });
  await prisma.material.create({ data: {
    id: 'doc', kind: 'document', title: 'private document', taskId: 'A0', topicId: 'A',
    createdAt: stamp, updatedAt: stamp,
    versions: { create: { revision: 1, content: 'private body', contentHash: token(), createdAt: stamp } },
    taskLinks: { create: { taskId: 'A0', manual: true, createdBy: 'local-owner', createdAt: stamp } },
  } });
}, 90_000);

afterAll(async () => {
  runtime?.stopMobileAccess();
  if (server?.listening) {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
  await prisma?.$disconnect();
  vi.unstubAllEnvs();
  if (data) rmSync(data, { recursive: true, force: true });
});

async function request(frame: Record<string, unknown>, lists = device.lists) {
  const requestId = randomUUID();
  const result = await mobile.readMobileFrame(JSON.stringify({ v: 1, requestId, ...frame }), { ...device, lists });
  const parsed = mobileResponseSchema.parse(result);
  expect(Buffer.byteLength(JSON.stringify(parsed))).toBeLessThanOrEqual(MAX_MOBILE_FRAME_BYTES);
  if (parsed.requestId !== null) expect(parsed.requestId).toBe(requestId);
  return parsed;
}

describe('mobile read-only projection', () => {
  it('projects only the selected schedule and ignores changes outside a subscription', async () => {
    const schedule = { dueDate: '2026-12-26', scheduledStart: '2026-12-26T23:35', scheduledEnd: '2026-12-27T00:30' };
    expect(await mobile.listFingerprint('B', device)).toBeNull();
    const before = await mobile.listFingerprint('A', device);
    await prisma.task.update({ where: { id: 'B1' }, data: schedule });
    expect(await mobile.listFingerprint('A', device)).toBe(before);
    await prisma.task.update({ where: { id: 'A1' }, data: schedule });
    expect(await mobile.listFingerprint('A', device)).not.toBe(before);
    expect(await request({ op: 'task.read', taskId: 'A1' })).toMatchObject({ task: schedule });
    const page = await request({ op: 'tasks.list', listId: 'A', query: 'A1' });
    expect(page).toMatchObject({ tasks: [{ id: 'A1', ...schedule }] });
    expect(JSON.stringify(page)).not.toContain('private');
  });

  it('restricts direct lookup to live granted tasks and exposes no linked material or extra task fields', async () => {
    const reply = await request({ op: 'task.read', taskId: 'A0' });
    expect(reply).toEqual({
      v: 1, requestId: expect.any(String), op: 'task.result',
      task: { id: 'A0', listId: 'A', title: 'shared A0', completed: true, revision: 1 },
    });
    for (const taskId of ['deleted', 'B1', 'inbox-item', 'C1', 'doc', 'unknown']) {
      expect(await request({ op: 'task.read', taskId }, ['A', 'archived'])).toMatchObject({ op: 'error', code: 'NOT_ALLOWED' });
    }
    expect(await mobile.validLists(['A', 'B', 'inbox'])).toBe(true);
    expect(await mobile.validLists(['A', 'archived'])).toBe(false);
    expect(await mobile.validLists(['unknown'])).toBe(false);
  });

  it('keeps list, search and cursor results inside the grant, including an empty page', async () => {
    const list = { op: 'tasks.list', listId: 'A', query: 'shared' };
    const result = await request(list);
    if (result.op !== 'tasks.page') throw Error('Missing page');
    expect(result.tasks.map(row => row.id)).toEqual(allowed.slice(0, 8));
    expect(result.next).toBe('A7');
    expect(JSON.stringify(result)).not.toContain('private');
    const next = await request({ ...list, afterId: result.next });
    if (next.op !== 'tasks.page') throw Error('Missing second page');
    expect(next.tasks.map(row => row.id)).toEqual(['A8', 'A9']);
    expect(next.next).toBeNull();
    for (const extra of [{ query: 'private' }, { afterId: 'B1' }]) {
      expect(await request({ ...list, ...extra })).toMatchObject({ op: 'tasks.page', tasks: [], next: null });
    }
    for (const listId of ['B', 'inbox', 'archived', 'unknown']) {
      for (const params of [{}, { query: 'shared' }, { afterId: 'A1' }]) {
        expect(await request({ op: 'tasks.list', listId, ...params }, ['A', 'archived']))
          .toMatchObject({ op: 'error', code: 'NOT_ALLOWED' });
      }
    }
  });

  it('requires a separate grant for inbox and filters archived topics even with stale permissions', async () => {
    expect(await request({ op: 'tasks.list', listId: 'inbox' }, ['inbox']))
      .toMatchObject({ op: 'tasks.page', name: '', tasks: [{ id: 'inbox-item', listId: 'inbox' }] });
    expect(await request({ op: 'task.read', taskId: 'inbox-item' }, ['inbox'])).toMatchObject({ op: 'task.result' });
    expect(await request({ op: 'task.read', taskId: 'A0' }, ['inbox'])).toMatchObject({ code: 'NOT_ALLOWED' });
    expect(await request({ op: 'tasks.list', listId: 'B', query: 'shared' }, ['B'])).toMatchObject({ tasks: [{ id: 'B1' }] });
  });

  it('paginates by encoded frame size as well as row count without skipping or repeating ids', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => 'encoded-' + i);
    // JSON expands each control character to six bytes.
    await prisma.task.createMany({ data: ids.map(id => ({ id, topicId: 'B', title: '\u0001'.repeat(495) + 'large' })) });
    const list = { op: 'tasks.list', listId: 'B', query: 'large' };
    const first = await request(list, ['B']);
    if (first.op !== 'tasks.page' || !first.next) throw Error('Expected byte-limited first page');
    expect(first.tasks.length).toBeLessThan(8);
    expect(first.next).toBe(first.tasks.at(-1)?.id);
    const second = await request({ ...list, afterId: first.next }, ['B']);
    if (second.op !== 'tasks.page') throw Error('Expected second page');
    expect(second.next).toBeNull();
    expect([...first.tasks, ...second.tasks].map(task => task.id)).toEqual(ids);
  });

  it('denies subscriptions, writes and receipt reads even within the granted list', async () => {
    const before = await prisma.task.findMany({ orderBy: { id: 'asc' } });
    for (const listId of ['A', 'B']) {
      for (const frame of [
        { op: 'tasks.subscribe', listId, after: 0 },
        { op: 'task.submit', command: { action: 'create', listId, title: 'must not exist' } },
        { op: 'task.submit', command: { action: 'complete', taskId: listId + '1', expectedRevision: 1 } },
        { op: 'receipt.read', submissionId: randomUUID() },
      ]) expect(await request(frame)).toMatchObject({ op: 'error', code: 'NOT_ALLOWED' });
    }
    expect(await prisma.task.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('rejects unsupported clients, extra identity fields, owner commands and oversized messages', async () => {
    for (const frame of [
      { op: 'task.read', taskId: 'B1', lists: ['B'] },
      { op: 'tasks.list', listId: 'B', owner: true },
      { op: 'tasks.list', listId: 'A', query: 'x'.repeat(101) },
      { op: 'approve' }, { op: 'mcp' }, { op: 'node.lease' }, { op: 'sync.pull' }, { op: 'document.read', id: 'doc' },
    ]) expect(await request(frame)).toMatchObject({ op: 'error', code: 'INVALID_FRAME', requestId: null });
    for (const v of [0, 2]) expect(await request({ v, op: 'task.read', taskId: 'A0' })).toMatchObject({ code: 'UNSUPPORTED_VERSION' });
    expect(await mobile.readMobileFrame('中'.repeat(6000), device)).toMatchObject({ code: 'FRAME_TOO_LARGE' });
    expect(await mobile.readMobileFrame('{', device)).toMatchObject({ code: 'INVALID_FRAME' });
  });
});

describe('mobile credentials are not workspace credentials', () => {
  it('refuses the registered device ID and browser public key as session, MCP, replica and executor credentials', async () => {
    for (const value of [device.id, device.browser]) {
      const api = supertest(server);
      const bearer = 'Bearer ' + value;
      for (const path of ['/api/tasks', '/api/v1/identity', '/api/v1/connections', '/api/v1/sync/pull', address]) {
        expect((await api.get(path).set('Authorization', bearer)).status).toBe(401);
      }
      for (const path of ['/mcp', '/api/v1/sync/push', '/api/v1/sync/devices', address]) {
        expect((await api.post(path).set('Authorization', bearer).send({ op: 'enable' })).status).toBe(401);
      }
      expect((await api.post('/api/v1/node/lease').set('Authorization', 'Node ' + value).send({})).status).toBe(401);
      expect((await api.get(address).set('Cookie', 'dovun_session=' + value)).status).toBe(401);
      for (const field of ['ownerKey', 'bootstrapToken']) {
        expect((await api.post('/api/v1/auth/session').send({ [field]: value })).status).toBe(401);
      }
    }
  });

  it('protects both management operations from unauthenticated clients, connections and trusted replicas', async () => {
    const api = supertest(server);
    const connection = token();
    await prisma.connection.create({ data: {
      name: 'integration test', host: 'test', tokenHash: createHash('sha256').update(connection).digest('hex'),
      createdAt: stamp, updatedAt: stamp, includeInbox: true,
    } });
    const auth = { Authorization: 'Bearer ' + connection };
    expect((await api.get('/api/v1/identity').set(auth)).body.data.actor.kind).toBe('connection');
    for (const method of ['get', 'post'] as const) {
      expect((await api[method](address)).status).toBe(401);
      expect((await api[method](address).set(auth)).status).toBe(403);
      expect((await api[method]('/api/v1/sync/relay' + address)).status).toBe(403);
      expect((await api[method]('/test-verified-replica' + address)).status).toBe(403);
    }
    const bootstrapToken = token();
    expect(register(bootstrapToken)).toBe(true);
    const login = await api.post('/api/v1/auth/session').send({ bootstrapToken });
    expect(login.status).toBe(200);
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    const status = await api.get(address).set('Cookie', cookie);
    expect(status.status).toBe(200);
    expect(status.headers['cache-control']).toBe('no-store');
    expect(status.body.data.enabled).toBe(true);
    expect(status.body.data.devices.length).toBe(1);
    expect((await api.post(address).set('Cookie', cookie).send({ op: 'pause' })).status).toBe(403);
    const post = (body: object) => api.post(address).set('Cookie', cookie).set('X-CSRF-Token', login.body.data.csrfToken).send(body);
    expect((await api.post(address).set('Cookie', cookie).send({ op: 'reconnect' })).status).toBe(403);
    expect((await post({ op: 'pause' })).status).toBe(200);
    expect((await post({ op: 'reconnect' })).status).toBe(409);
    expect((await api.get(address).set('Cookie', cookie)).body.data.enabled).toBe(false);
    for (const lists of [['archived'], ['unknown'], ['A', 'B']]) {
      expect((await post({ op: 'restrict', id: device.id, lists })).status).toBe(409);
    }
  });
});
