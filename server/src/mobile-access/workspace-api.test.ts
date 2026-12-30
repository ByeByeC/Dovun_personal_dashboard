import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { app } from '../app.js';
import { publishWorkspaceChange, workspaceEvents } from '../application/workspace-events.js';
import { syncWorkspaceIdentity } from '../application/sync-log.js';
import { prisma } from '../infrastructure/prisma.js';
import { workspaceApi } from './workspace-api.js';

const dir = mkdtempSync(join(tmpdir(), 'paired-workspace-'));
const origin = 'https://workspace.invalid';
const call = (url: string, init?: RequestInit, active = () => true) =>
  workspaceApi(new Request(new URL(url, origin), init), active);
const write = (url: string, value: unknown, method = 'POST') =>
  call(url, { method, body: JSON.stringify(value), headers: { 'content-type': 'application/json' } });
async function data(response: Response) {
  const payload = await response.json();
  expect(response.ok, payload?.error).toBe(true);
  return payload.data;
}

beforeAll(() => {
  vi.stubEnv('DOVUN_DATA_DIR', dir);
  vi.stubEnv('DOVUN_PACKAGED', '1');
  vi.stubEnv('DOVUN_SERVER_MODE', '0');
  vi.stubEnv('DOVUN_SYNC_URL', '');
  vi.stubEnv('DOVUN_SYNC_TOKEN', '');
  vi.stubEnv('DOVUN_MOBILE_PAUSE', '');
  vi.stubEnv('KNOWLEDGE_STORAGE_ROOT', join(dir, 'blobs'));
  vi.stubEnv('LIBRARY_UPLOAD_ROOT', join(dir, 'uploads'));
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

test('paired shell boots without creating an HTTP login or issuing an owner credential', async () => {
  const before = await prisma.localSession.count();
  const session = await call('/api/v1/auth/session');
  expect(session.headers.has('set-cookie')).toBe(false);
  expect(await data(session)).toMatchObject({
    authenticated: true, actor: { id: 'paired-workspace' }, csrfToken: 'paired-workspace',
  });
  expect(await data(await call('/api/v1/server/info'))).toMatchObject({ mode: 'local' });
  expect(await data(await call('/api/v1/sync/status'))).toMatchObject({
    workspaceId: (await syncWorkspaceIdentity()).workspaceId, mode: 'local', bound: false,
  });
  expect((await call('/api/v1/auth/session', { method: 'HEAD' })).body).toBeNull();
  expect(await prisma.localSession.count()).toBe(before);
  await request(app).get('/api/tasks').set('Cookie', 'dovun_session=paired-workspace')
    .set('X-CSRF-Token', 'paired-workspace').set('X-Dovun-Workspace', 'paired-workspace').expect(401);
});

test('paired discovery reads the current Mac and stops when the pairing is revoked', async () => {
  const timestamp = new Date().toISOString();
  const task = await prisma.task.create({ data: { title: '山海核对', createdAt: timestamp, updatedAt: timestamp } });
  const proposal = await prisma.proposal.create({ data: {
    actorId: 'local-owner', commands: JSON.stringify([{ kind: 'memory.create', input: { title: '山海确认' } }]),
    preview: '[]', preconditions: '{}', createdAt: timestamp, updatedAt: timestamp,
  } });
  const paths = ['/api/v1/assistant/workspace-search?q=' + encodeURIComponent('山海'),
    '/api/v1/assistant/attention', '/api/v1/work-requests/inbox/attention', '/api/v1/library/search?q=test'];
  try {
    expect((await data(await call(paths[0]))).task.items).toMatchObject([{ target: { kind: 'task', id: task.id } }]);
    expect(await data(await call(paths[1]))).toMatchObject({ total: 1, items: [{ target: { id: proposal.id } }] });
    expect(await data(await call(paths[2] + '?summary=1'))).toMatchObject({ total: 0, items: [] });
    expect(await data(await call(paths[3]))).toHaveProperty('items');
    for (const path of paths) expect((await call(path, {}, () => false)).status).toBe(403);
    expect((await prisma.proposal.findUniqueOrThrow({ where: { id: proposal.id } })).status).toBe('pending');
  } finally {
    await prisma.task.delete({ where: { id: task.id } });
    await prisma.proposal.delete({ where: { id: proposal.id } });
  }
});

test('connection settings expose health only and never issue a credential', async () => {
  const at = new Date().toISOString();
  const connection = await prisma.connection.create({ data: {
    name: 'Example', host: 'local', tokenHash: randomUUID(), createdAt: at, updatedAt: at,
  } });
  const list = await data(await call('/api/v1/connections'));
  expect(list).toContainEqual(expect.objectContaining({ id: connection.id, healthy: true }));
  const health = await data(await call('/api/v1/connections/' + connection.id + '/check'));
  expect(health).toMatchObject({ healthy: true });
  expect(JSON.stringify([list, health])).not.toContain(connection.tokenHash);
  for (const result of [...list, health]) {
    expect(result).not.toHaveProperty('token');
    expect(result).not.toHaveProperty('tokenHash');
    expect(result).not.toHaveProperty('configuration');
  }
  expect((await write('/api/v1/connections', { name: 'new', host: 'me' })).status).toBe(403);
  expect((await write('/api/v1/connections/' + connection.id + '/revoke', {})).status).toBe(403);
});

test('the original Web modules and settings read the desktop workspace concurrently', async () => {
  const paths = [
    '/api/tasks', '/api/plan/time-bands', '/api/topics', '/api/tags', '/api/conversations',
    '/api/v1/knowledge/brief/notes', '/api/v1/library/folders', '/api/v1/learning/maps',
    '/api/v1/harness-sessions', '/api/skills', '/api/projects', '/api/personal', '/api/changes',
    '/api/v1/proposals/count', '/api/agent/approvals', '/api/settings/mobile-navigation',
  ];
  await Promise.all(paths.map(async path => {
    const response = await call(path);
    expect(response.status, path).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toHaveProperty('data');
  }));
});

test('the original editors use the same task, image and document storage as the desktop', async () => {
  const topic = await data(await write('/api/topics', { name: '出门前' }));
  const task = await data(await write('/api/tasks', { topicId: topic.id, title: '带上相机' }));
  const updated = await data(await write('/api/tasks/' + task.id, { expectedRevision: task.revision, dueDate: '2026-12-29', priority: 'high' }, 'PATCH'));
  expect(updated).toMatchObject({ dueDate: '2026-12-29', priority: 'high' });
  expect(await prisma.task.findUnique({ where: { id: task.id } })).toMatchObject({
    topicId: topic.id, title: '带上相机', dueDate: '2026-12-29',
  });
  await prisma.task.update({ where: { id: task.id }, data: { title: '电脑已改' } });
  expect(await data(await call('/api/tasks/' + task.id))).toMatchObject({ title: '电脑已改' });
  // Larger than both Node's stream buffer and the mobile packet limit.
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(320 * 1024, 0x10), Buffer.from([0xff, 0xd9])]);
  const image = await data(await write('/api/tasks/' + task.id + '/images', {
    attachmentBase64: bytes.toString('base64'), mimeType: 'image/jpeg',
  }));
  const original = await call(image.url);
  expect(original.headers.get('content-type')).toContain('image/jpeg');
  expect(Buffer.from(await original.arrayBuffer()).equals(bytes)).toBe(true);
  const upload = await data(await write('/api/v1/library/uploads', {
    fileName: 'example.jpg', mimeType: 'image/jpeg', size: bytes.length, requestKey: randomUUID(),
  }));
  const result = await data(await call('/api/v1/library/uploads/' + upload.id + '/content', {
    method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes,
  }));
  expect(result).toMatchObject({ state: 'ready', actualSize: bytes.length });
});

test('revoking a grant during a streamed JSON upload prevents the write', async () => {
  let granted = true;
  let input!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { input = controller; } });
  const encoder = new TextEncoder();
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half' };
  const inFlight = call('/api/tasks', init, () => granted);
  input.enqueue(encoder.encode('{"title":'));
  await delay(20);
  granted = false;
  input.enqueue(encoder.encode('"连接已经撤销"}'));
  input.close();
  expect((await inFlight).status).toBe(403);
  expect(await prisma.task.count({ where: { title: '连接已经撤销' } })).toBe(0);
});

test('workspace events stream through the original router and close on disconnect', async () => {
  const previous = workspaceEvents.listenerCount('change');
  const abort = new AbortController();
  const response = await call('/api/v1/events', { signal: abort.signal });
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready');
  publishWorkspaceChange({ kind: 'workspace-test' });
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('workspace-test');
  abort.abort();
  for (let i = 0; i < 20 && workspaceEvents.listenerCount('change') !== previous; i++) await delay(5);
  expect(workspaceEvents.listenerCount('change')).toBe(previous);
});

test('business data is never forwarded to a server, arbitrary URL, device or credential API', async () => {
  for (const url of ['https://elsewhere.invalid/api/tasks', '/mcp', '/api/v1/sync/bind', '/api/v1/sync/devices',
    '/api/v1/sync/relay/api/tasks', '/api/v1/node/lease', '/api/nodes/example/token', '/api/v1/server/snapshot',
    '/api/v1/desktop/mobile-access', '/api/v1/desktop/sync/unbind', '/api/tasks/%2fprivate', '/api/tasks?cookie=invalid',
    '/api/settings/cli', '/api/v1/connections/example/config', '/api/v1/work-dispatch-authority/desktop-trusts/example/approve']) {
    expect((await call(url)).status).toBe(403);
    expect((await write(url, {})).status).toBe(403);
  }
  for (const url of ['/api/v1/auth/session', '/api/nodes', '/api/v1/connections']) {
    expect((await write(url, {})).status).toBe(403);
  }
  const response = await call('/api/topics', { headers: {
    'x-dovun-workspace-id': 'other', cookie: 'dovun_session=invalid', authorization: 'Bearer invalid',
    'x-forwarded-host': 'untrusted.invalid', 'x-csrf-token': 'invalid', origin: 'https://untrusted.invalid',
  } });
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('WORKSPACE_CHANGED');
});

test('inactive, paused, server-mode and rebound workspaces fail closed', async () => {
  expect((await call('/api/tasks', undefined, () => false)).status).toBe(403);
  vi.stubEnv('DOVUN_MOBILE_PAUSE', 'writes');
  expect((await write('/api/tasks', { title: '未获准' })).status).toBe(403);
  expect((await call('/api/tasks')).status).toBe(200);
  vi.stubEnv('DOVUN_MOBILE_PAUSE', '');
  vi.stubEnv('DOVUN_SERVER_MODE', '1');
  expect((await call('/api/tasks')).status).toBe(403);
  vi.stubEnv('DOVUN_SERVER_MODE', '0');
  const binding = join(dir, 'sync-device.json');
  writeFileSync(binding, '{}');
  try { expect((await call('/api/tasks')).status).toBe(403); }
  finally { rmSync(binding); }
  expect(await prisma.task.count({ where: { title: '未获准' } })).toBe(0);
});
