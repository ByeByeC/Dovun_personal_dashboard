import { PrismaClient } from '@prisma/client';
import express, { type NextFunction, type Request as ExpressRequest, type Response as ExpressResponse } from 'express';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { app } from './app.js';
import { migrateDatabase } from './db-migrate.js';
import { pairSyncDevice } from './application/sync-log.js';
import { ownerActor, requireOwner } from './application/security.js';
import { isReplicaRequest } from './application/replica-identity.js';
import { activeSyncBinding, workRecordBinding } from './application/sync-replica.js';
import { acceptReplicaRelay } from './application/workspace-relay.js';
import type { DomainError } from './domain/task.js';

type Workspace = { db: PrismaClient; dataDir: string; hub: boolean };
const workspace = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  return new AsyncLocalStorage<Workspace>();
});

vi.mock('./infrastructure/prisma.js', async (original) => {
  const actual = await original<typeof import('./infrastructure/prisma.js')>();
  const scoped = (fallback: PrismaClient) => new Proxy(fallback, {
    get(_target, property) {
      const db = workspace.getStore()?.db ?? fallback;
      const value = Reflect.get(db, property);
      return typeof value === 'function' ? value.bind(db) : value;
    },
  });
  return { ...actual, prisma: scoped(actual.prisma), personalStore: scoped(actual.personalStore) };
});

vi.mock('./application/desktop-paths.js', async (original) => {
  const actual = await original<typeof import('./application/desktop-paths.js')>();
  return {
    ...actual,
    isServerMode: () => workspace.getStore()?.hub === true,
    desktopDataDir: () => workspace.getStore()?.dataDir ?? actual.desktopDataDir(),
  };
});

// Mount the future local-history route ahead of the activity ID route without
// depending on the activity branch or importing its history adapter.
vi.mock('./routes/work-activities.js', async (original) => {
  const { Router } = await import('express');
  const { ownerMiddleware } = await import('./application/security.js');
  const { workRecordRoute } = await import('./routes/work-record-route.js');
  const { prisma } = await import('./infrastructure/prisma.js');
  const { workActivitiesRouter } = await original<typeof import('./routes/work-activities.js')>();
  const fixtureRouter = Router();
  fixtureRouter.get('/legacy-history', ownerMiddleware, workRecordRoute(async () => ({
    requests: await prisma.workRequest.findMany({ select: { id: true } }),
  })));
  fixtureRouter.use(workActivitiesRouter);
  return { workActivitiesRouter: fixtureRouter };
});

const hubUrl = 'https://work-hub.example.test';
const requests = '/api/v1/work-requests';
const activities = '/api/v1/work-activities';
const legacyHistory = activities + '/legacy-history';
const relay = '/api/v1/sync/relay';
const sync = '/api/v1/sync';
const scope = 'x-dovun-workspace-id';
const sameRequest = 'shared-request';
const sameActivity = 'shared-activity';
const localOnly = 'local-frozen-history';
const timestamp = '2025-01-01T00:00:00.000Z';
const workspaceId = (fixture: Workspace) => fixture.hub ? 'hub-scope' : 'desktop-scope';
const session = (fixture: Workspace) => `${workspaceId(fixture)}-owner-cookie`;
const connection = (fixture: Workspace) => `${workspaceId(fixture)}-connection-token`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const owner = (fixture: Workspace) => ({ cookie: `dovun_session=${session(fixture)}`, 'x-csrf-token': digest(`csrf:${session(fixture)}`) });
let root: string;
let desktop: Workspace;
let hub: Workspace;
let deviceToken: string;
let bindingFile: string;

function request(fixture: Workspace, path: string, method = 'GET', headers: Record<string, string> = owner(fixture), body?: unknown, handler = app) {
  return workspace.run(fixture, () => new Promise<{ response: Response; json: any; replica: boolean }>((resolve, reject) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = path;
    req.headers = { host: fixture.hub ? new URL(hubUrl).host : 'localhost', ...headers };
    if (body !== undefined) {
      const bytes = Buffer.from(JSON.stringify(body));
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(bytes.length);
      req.push(bytes);
    }
    req.push(null);
    const res = new ServerResponse(req);
    res.end = ((chunk?: Buffer | string) => {
      const raw = chunk?.toString();
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(res.getHeaders())) {
        if (value !== undefined) responseHeaders.set(name, String(value));
      }
      socket.destroy();
      const response = new Response(raw, { status: res.statusCode, headers: responseHeaders });
      resolve({ response, json: raw ? JSON.parse(raw) : undefined, replica: isReplicaRequest(req as ExpressRequest) });
      return res;
    }) as typeof res.end;
    handler(req as ExpressRequest, res as ExpressResponse, (error) => {
      if (error) reject(error);
      else { res.statusCode = 404; res.end(); }
    });
  }));
}

async function seed(fixture: Workspace) {
  const { db } = fixture;
  const marker = workspaceId(fixture);
  const token = session(fixture);
  await db.syncWorkspace.create({ data: { id: 'workspace', workspaceId: marker, createdAt: timestamp } });
  await db.localSession.create({ data: { id: 'owner-session', tokenHash: digest(token), csrfHash: digest(digest(`csrf:${token}`)), expiresAt: '2099-01-01T00:00:00Z', createdAt: timestamp } });
  await db.connection.create({ data: { id: 'fixture-connection', name: marker, host: 'codex', tokenHash: digest(connection(fixture)), createdAt: timestamp, updatedAt: timestamp } });
  const records = [[sameRequest, 'direct'], [sameActivity, 'activity']];
  if (!fixture.hub) records.push([localOnly, 'activity']);
  await db.workRequest.createMany({ data: records.map(([id, tracking]) => ({
    id, tracking, ownerId: ownerActor.id, requestId: `${marker}-${id}`, requestHash: digest(id),
    sourceKind: 'task', sourceTaskId: `${marker}-task`, sourceSnapshotJson: JSON.stringify({ kind: 'task', title: marker }),
    briefJson: JSON.stringify({ instruction: marker, attachments: [], capturedAt: timestamp }), briefHash: digest(marker),
    targetNodeId: 'fixture-node', targetLocationId: 'fixture-location', targetHarness: 'codex', targetJson: '{}',
    groupId: `${marker}-${id}`, createdAt: timestamp,
  })) });
  const sessionId = `${marker}-harness`;
  const commandId = `${marker}-command`;
  await db.harnessSession.create({ data: {
    id: sessionId, startCommandId: `${marker}-start`, nodeId: 'fixture-node', locationId: 'fixture-location',
    projectName: marker, status: 'ready', createdAt: timestamp, updatedAt: timestamp,
  } });
  await db.harnessCommand.create({ data: { sessionId, commandId, status: 'accepted', payload: '{}', createdAt: timestamp, expiresAt: '2099-01-01T00:00:00Z' } });
  await db.workAttempt.create({ data: { id: `${marker}-attempt`, requestId: sameRequest, sequence: 1, sessionId, commandId, createdAt: timestamp } });
}

async function bind(overrides: Record<string, unknown> = {}) {
  await writeFile(bindingFile, JSON.stringify({ url: hubUrl, token: deviceToken, workspaceId: workspaceId(hub), ...overrides }));
}

const unexpected: string[] = [];
const fetchHub = vi.fn(async (input: URL | string | Request, init: RequestInit) => {
  const target = new URL(input instanceof Request ? input.url : input);
  const pairingRead = [sync + '/pull', sync + '/identity'].includes(target.pathname);
  if (target.origin !== hubUrl || (!target.pathname.startsWith(relay + '/') && !pairingRead)) {
    unexpected.push(target.origin + target.pathname);
    throw new Error('unexpected fixture fetch');
  }
  const headers = Object.fromEntries(new Headers(init.headers));
  return (await request(hub, target.pathname + target.search, init.method, headers)).response;
});

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'dovun-work-record-relay-'));
  const dataDir = join(root, 'desktop');
  const hubDir = join(root, 'hub');
  await mkdir(dataDir);
  await mkdir(hubDir);
  const desktopUrl = `file:${join(dataDir, 'fixture.db')}`;
  await migrateDatabase(desktopUrl);
  await copyFile(join(dataDir, 'fixture.db'), join(hubDir, 'fixture.db'));
  desktop = { db: new PrismaClient({ datasourceUrl: desktopUrl }), dataDir, hub: false };
  hub = { db: new PrismaClient({ datasourceUrl: `file:${join(hubDir, 'fixture.db')}` }), dataDir: hubDir, hub: true };
  bindingFile = join(dataDir, 'sync-device.json');
  await seed(desktop);
  await seed(hub);
  deviceToken = (await workspace.run(hub, () => pairSyncDevice('synthetic desktop'))).token;
}, 25_000);

beforeEach(async () => {
  await rm(bindingFile, { force: true, recursive: true });
  await desktop.db.syncState.deleteMany();
  vi.stubEnv('DOVUN_SYNC_URL', '');
  vi.stubEnv('DOVUN_SYNC_TOKEN', '');
  vi.stubEnv('CLIENT_ORIGIN', 'http://localhost:5176');
  vi.stubEnv('DOVUN_PUBLIC_URL', hubUrl);
  fetchHub.mockClear();
  vi.stubGlobal('fetch', fetchHub);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(unexpected.splice(0)).toEqual([]);
});

afterAll(async () => {
  await desktop?.db.$disconnect();
  await hub?.db.$disconnect();
  if (root) await rm(root, { recursive: true, force: true });
});

it('reads all five owner resources from their authoritative fixture, with equivalent GET and HEAD routing', async () => {
  const cases = [
    [requests + '?tracking=direct&limit=1', 'desktop-scope-shared-request', 'hub-scope-shared-request'],
    [`${requests}/${sameRequest}`, 'desktop-scope-shared-request', 'hub-scope-shared-request'],
    [`${requests}/${sameRequest}/receipt`, 'desktop-scope-attempt', 'hub-scope-attempt'],
    [activities + '?limit=20', 'desktop-scope-shared-activity', 'hub-scope-shared-activity'],
    [`${activities}/${sameActivity}`, 'desktop-scope-shared-activity', 'hub-scope-shared-activity'],
  ];
  for (const [path, localMarker] of cases) {
    const local = await request(desktop, path, 'GET', { ...owner(desktop), [scope]: workspaceId(desktop) });
    expect(local.response.status).toBe(200);
    expect(JSON.stringify(local.json)).toContain(localMarker);
  }
  expect((await request(desktop, `${activities}/${localOnly}`)).response.status).toBe(200);
  expect(fetchHub).not.toHaveBeenCalled();
  await bind();
  for (const [path, localMarker, hubMarker] of cases) {
    const paired = await request(desktop, path, 'GET', { ...owner(desktop), [scope]: workspaceId(hub), 'x-request-id': 'fixture-correlation' });
    const direct = await request(hub, path);
    expect(direct.response.status).toBe(200);
    expect(paired.response.status).toBe(200);
    expect(paired.json).toEqual(direct.json);
    expect(JSON.stringify(paired.json)).toContain(hubMarker);
    expect(JSON.stringify(paired.json)).not.toContain(localMarker);
    const [target, init] = fetchHub.mock.lastCall!;
    expect(String(target)).toBe(hubUrl + relay + path);
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      authorization: `Bearer ${deviceToken}`, [scope]: workspaceId(hub), 'x-request-id': 'fixture-correlation',
    });
    expect(init.redirect).toBe('error');
    expect(init.body).toBeUndefined();
    const head = await request(desktop, path, 'HEAD');
    expect(head.response.status).toBe(200);
    expect(await head.response.text()).toBe('');
    expect(head.response.headers.get('cache-control')).toBe('no-store');
    expect(fetchHub.mock.lastCall?.[1].method).toBe('HEAD');
  }
  const missing = await request(desktop, `${activities}/${localOnly}`);
  expect(missing.response.status).toBe(404);
  expect(missing.json.code).toBe('WORK_ACTIVITY_NOT_FOUND');
});

it('rejects unavailable and malformed bindings without returning historical local records', async () => {
  await bind();
  fetchHub.mockRejectedValueOnce(new Error('fixture network is offline'));
  const offline = await request(desktop, `${requests}/${sameRequest}`);
  expect(offline.response.status).toBe(502);
  expect(offline.json).toMatchObject({ code: 'SYNC_UNAVAILABLE', data: null });
  expect(offline.response.headers.get('x-dovun-offline')).toBeNull();
  fetchHub.mockResolvedValueOnce(new Response('<html>old Hub</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
  expect((await request(desktop, activities)).json.code).toBe('SYNC_UNAVAILABLE');
  fetchHub.mockResolvedValueOnce(Response.json({ message: 'not a work record' }));
  expect((await request(desktop, activities)).json.code).toBe('SYNC_UNAVAILABLE');
  fetchHub.mockClear();
  for (const invalid of ['{', '{}', 'null']) {
    await writeFile(bindingFile, invalid);
    const result = await request(desktop, `${requests}/${sameRequest}`);
    expect(result.response.status).toBe(409);
    expect(result.json.data).toBeNull();
  }
  await bind({ workspaceId: undefined });
  expect((await request(desktop, requests)).json.code).toBe('WORKSPACE_CHANGED');
  await bind({ url: 'http://work-hub.example.test' });
  expect((await request(desktop, requests)).json.code).toBe('WORK_BINDING_INVALID');
  await rm(bindingFile);
  vi.stubEnv('DOVUN_SYNC_TOKEN', deviceToken);
  expect((await request(desktop, requests)).json.code).toBe('WORK_BINDING_INVALID');
  vi.stubEnv('DOVUN_SYNC_TOKEN', '');
  await desktop.db.syncState.create({ data: { id: 'local', baselineReady: true, updatedAt: timestamp } });
  try {
    expect((await request(desktop, requests)).json.code).toBe('WORK_BINDING_INVALID');
    expect((await request(desktop, requests, 'POST', owner(desktop), {})).json.code).toBe('WORK_BINDING_INVALID');
  } finally {
    await desktop.db.syncState.delete({ where: { id: 'local' } });
  }
  expect(fetchHub).not.toHaveBeenCalled();
});

it('persists first pairing before synchronization and stays closed after losing its file', async () => {
  const path = requests + '/' + sameRequest;
  expect(await desktop.db.syncState.count()).toBe(0);
  expect(JSON.stringify((await request(desktop, path)).json)).toContain('desktop-scope-shared-request');

  const pair = () => request(desktop, sync + '/bind', 'POST', owner(desktop), { url: hubUrl, token: deviceToken });
  expect((await pair()).json).toEqual({ data: { url: hubUrl }, error: null });
  expect((await stat(bindingFile)).mode & 0o777).toBe(0o600);
  expect(fetchHub.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([sync + '/pull', sync + '/identity']);
  expect(JSON.stringify((await request(desktop, path)).json)).toContain('hub-scope-shared-request');
  await rm(bindingFile);
  fetchHub.mockClear();

  // Reopen the same SQLite file through a new client to verify durable authority.
  const reopened = { ...desktop, db: new PrismaClient({ datasourceUrl: 'file:' + join(desktop.dataDir, 'fixture.db') }) };
  try {
    const lost = await request(reopened, path);
    expect(lost.response.status).toBe(409);
    expect(lost.json).toMatchObject({ code: 'WORK_BINDING_INVALID', data: null });
    expect(await reopened.db.syncState.findUnique({ where: { id: 'local' } })).toMatchObject({ baselineReady: false, appliedHubSeq: 0 });
    expect((await request(reopened, legacyHistory, 'HEAD')).response.status).toBe(409);
    expect(fetchHub).not.toHaveBeenCalled();
  } finally {
    await reopened.db.$disconnect();
  }

  expect((await pair()).response.status).toBe(200);
  expect(JSON.stringify((await request(desktop, path)).json)).toContain('hub-scope-shared-request');

  const alternate = await workspace.run(hub, () => pairSyncDevice('synthetic replacement'));
  const state = await desktop.db.syncState.update({ where: { id: 'local' }, data: { baselineReady: true, appliedHubSeq: 37 } });
  const replacement = await request(desktop, sync + '/bind', 'POST', owner(desktop), { url: hubUrl, token: alternate.token });
  expect(replacement.json.code).toBe('SYNC_ALREADY_BOUND');
  expect(await desktop.db.syncState.findUnique({ where: { id: 'local' } })).toEqual(state);
  expect(JSON.stringify((await request(desktop, path)).json)).toContain('hub-scope-shared-request');
});

it('fails closed during pairing, after rejected credentials, and after a partial write failure', async () => {
  const pair = (token: string) => request(desktop, sync + '/bind', 'POST', owner(desktop), { url: hubUrl, token });
  fetchHub.mockImplementationOnce(async () => {
    await expect(workRecordBinding()).rejects.toMatchObject({ code: 'WORK_BINDING_INVALID' });
    return Response.json({ data: null }, { status: 401 });
  });
  expect((await pair('invalid-synthetic-device-token')).json.code).toBe('SYNC_AUTH_FAILED');
  await expect(stat(bindingFile)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await request(desktop, requests)).json.code).toBe('WORK_BINDING_INVALID');

  await mkdir(bindingFile);
  expect((await pair(deviceToken)).response.status).toBe(500);
  await rm(bindingFile, { recursive: true });
  expect((await request(desktop, requests)).json.code).toBe('WORK_BINDING_INVALID');
  expect((await request(desktop, legacyHistory)).json.code).toBe('WORK_BINDING_INVALID');
  expect((await pair(deviceToken)).response.status).toBe(200);
  expect(JSON.stringify((await request(desktop, requests)).json)).toContain('hub-scope-shared-request');
});

it('keeps the legacy-history GET and HEAD local to a never-paired desktop owner', async () => {
  const path = legacyHistory.toUpperCase() + '/?limit=1';
  const pair = { authorization: 'Bearer ' + deviceToken, [scope]: workspaceId(hub) };
  const local = await request(desktop, path);
  expect(local.response.status).toBe(200);
  expect(local.json.data.requests).toContainEqual({ id: localOnly });
  expect((await request(desktop, path, 'HEAD')).response.status).toBe(200);
  expect((await request(desktop, path, 'GET', {})).response.status).toBe(401);
  expect((await request(desktop, path, 'GET', { authorization: 'Bearer ' + connection(desktop) })).response.status).toBe(403);
  await bind();
  for (const method of ['GET', 'HEAD']) {
    expect((await request(desktop, path, method)).response.status).toBe(403);
    expect((await request(hub, path, method)).response.status).toBe(403);
    expect((await request(hub, relay + path, method, pair)).response.status).toBe(403);
  }
  expect((await request(hub, relay + legacyHistory, 'POST', pair, {})).json.code).toBe('SCOPE_DENIED');
  expect(fetchHub).not.toHaveBeenCalled();
});

it('checks original owner identity, audits connections, and validates the paired Hub scope independently', async () => {
  const path = `${requests}/${sameRequest}/receipt`;
  await bind();
  expect((await request(desktop, path, 'GET', {})).response.status).toBe(401);
  expect((await request(desktop, path, 'GET', { ...owner(desktop), host: 'work-other.example.test' })).json.code).toBe('HOST_DENIED');
  expect((await request(desktop, path, 'GET', { ...owner(desktop), origin: 'https://work-other.example.test' })).json.code).toBe('ORIGIN_DENIED');
  for (const expected of [workspaceId(desktop), `${workspaceId(hub)}, ${workspaceId(hub)}`, '']) {
    expect((await request(desktop, path, 'GET', { ...owner(desktop), [scope]: expected })).json.code).toBe('WORKSPACE_CHANGED');
  }
  expect((await request(desktop, path, 'GET', { authorization: `Bearer ${connection(desktop)}` })).response.status).toBe(401);
  expect((await desktop.db.connection.findUniqueOrThrow({ where: { id: 'fixture-connection' } })).lastUsedAt).toBeTruthy();
  expect((await request(desktop, path, 'GET', { authorization: `Node ${deviceToken}` })).response.status).toBe(401);
  expect(fetchHub).not.toHaveBeenCalled();

  const pair = { authorization: `Bearer ${deviceToken}`, [scope]: workspaceId(hub) };
  const paired = await request(hub, relay + path, 'GET', pair);
  expect(paired.response.status).toBe(200);
  expect(paired.replica).toBe(true);
  const direct = await request(hub, path, 'GET', { ...owner(hub), 'x-dovun-replica': '1' });
  expect(direct.response.status).toBe(200);
  expect(direct.replica).toBe(false);
  expect((await request(hub, path, 'GET', pair)).response.status).toBe(401);
  expect((await request(hub, relay + path, 'GET', { authorization: pair.authorization })).json.code).toBe('WORKSPACE_CHANGED');
  expect((await request(hub, relay + path, 'GET', { ...pair, [scope]: workspaceId(desktop) })).json.code).toBe('WORKSPACE_CHANGED');
  expect((await request(hub, relay + path, 'GET', { ...pair, host: 'work-other.example.test' })).json.code).toBe('HOST_DENIED');
  expect((await request(hub, relay + path, 'GET', { ...pair, authorization: `Bearer ${connection(hub)}` })).response.status).toBe(401);
  expect((await request(hub, relay + path, 'GET', { ...owner(hub), [scope]: workspaceId(hub), 'x-dovun-replica': '1' })).response.status).toBe(401);
  expect((await request(hub, path, 'GET', { authorization: `Bearer ${connection(hub)}` })).response.status).toBe(403);
  expect((await hub.db.connection.findUniqueOrThrow({ where: { id: 'fixture-connection' } })).lastUsedAt).toBeTruthy();
  await bind({ workspaceId: workspaceId(desktop) });
  expect((await request(desktop, path)).json.code).toBe('WORKSPACE_CHANGED');
  await bind({ token: 'invalid-synthetic-device-token' });
  expect((await request(desktop, path)).json.code).toBe('SYNC_AUTH_FAILED');
});

it('preserves authenticated replica provenance through the Hub owner check on the chat path', async () => {
  const chat = express();
  chat.use(acceptReplicaRelay);
  // Stop at the identity boundary without entering the real chat or dispatch service.
  chat.post('/api/chat', async (req, res) => {
    const { actor } = await requireOwner(req);
    res.json({ actor: actor.kind, bound: Boolean(activeSyncBinding()), replica: isReplicaRequest(req) });
  });
  chat.use((error: DomainError, _req: ExpressRequest, res: ExpressResponse, _next: NextFunction) => {
    res.status(error.status).json({ code: error.code });
  });
  const pair = { authorization: 'Bearer ' + deviceToken, [scope]: workspaceId(hub) };
  const forwarded = await request(hub, relay + '/api/chat', 'POST', pair, undefined, chat);
  expect(forwarded.json).toEqual({ actor: 'user', bound: false, replica: true });
  const direct = await request(hub, '/api/chat', 'POST', { ...owner(hub), 'x-dovun-replica': '1' }, undefined, chat);
  expect(direct.json).toEqual({ actor: 'user', bound: false, replica: false });
  const wrongScope = await request(hub, relay + '/api/chat', 'POST', { ...pair, [scope]: workspaceId(desktop) }, undefined, chat);
  expect(wrongScope.json.code).toBe('WORKSPACE_CHANGED');
  expect(wrongScope.replica).toBe(false);
});

it('keeps the bound and device relay paths read-only and creates no local work or cache state', async () => {
  const snapshot = async (db: PrismaClient) => Promise.all([
    db.workRequest.findMany({ orderBy: { id: 'asc' }, include: { attempts: true, reviews: true, artifacts: true } }),
    db.harnessCommand.count(), db.harnessSession.count(), db.syncOutbox.count(), db.syncWorkspace.findMany(),
  ]);
  const before = await snapshot(desktop.db);
  const hubBefore = await snapshot(hub.db);
  await bind();
  const filesBefore = (await readdir(desktop.dataDir)).sort();
  expect((await request(desktop, requests)).response.status).toBe(200);
  fetchHub.mockClear();
  const mutations = [requests, requests + '/send', `${requests}/${sameRequest}/attempts`, activities, `${activities}/${sameRequest}/promote`];
  for (const path of mutations) {
    expect((await request(desktop, path, 'POST', owner(desktop), {})).json.code).toBe('WORK_RECORDS_READ_ONLY');
    expect((await request(hub, relay + path, 'POST', { authorization: `Bearer ${deviceToken}`, [scope]: workspaceId(hub) }, {})).json.code).toBe('SCOPE_DENIED');
  }
  expect((await request(desktop, requests, 'POST', { cookie: owner(desktop).cookie }, {})).json.code).toBe('CSRF_REQUIRED');
  expect((await request(hub, activities, 'POST', owner(hub), {})).json.code).toBe('WORK_ACTIVITY_LOCAL_ONLY');
  for (const [method, path] of [
    ['DELETE', `${requests}/${sameRequest}`], ['PATCH', `${activities}/${sameActivity}`],
    ['GET', `${requests}/${sameRequest}/attempts`], ['GET', `${activities}/${sameActivity}/receipt`],
    ['GET', `${requests}/${sameRequest}%2Freceipt`], ['GET', `${requests}/../work-activities`],
    ['GET', `/api/v1/../v1/work-requests`],
  ]) {
    const paired = await request(hub, relay + path, method, { authorization: `Bearer ${deviceToken}`, [scope]: workspaceId(hub) });
    expect(paired.json.code).toBe('SCOPE_DENIED');
    expect((await request(desktop, path, method)).response.status).toBeGreaterThanOrEqual(400);
  }
  expect(fetchHub).not.toHaveBeenCalled();
  expect(await snapshot(desktop.db)).toEqual(before);
  expect(await snapshot(hub.db)).toEqual(hubBefore);
  expect((await readdir(desktop.dataDir)).sort()).toEqual(filesBefore);
});

it('does not create a workspace during a scoped work read', async () => {
  await hub.db.syncWorkspace.delete({ where: { id: 'workspace' } });
  try {
    const scopeHeader = { [scope]: workspaceId(hub) };
    const paired = await request(hub, relay + requests, 'GET', { ...scopeHeader, authorization: `Bearer ${deviceToken}` });
    expect(paired.json.code).toBe('WORKSPACE_CHANGED');
    const direct = await request(hub, requests, 'GET', { ...owner(hub), ...scopeHeader });
    expect(direct.json.code).toBe('WORKSPACE_CHANGED');
    expect(await hub.db.syncWorkspace.count()).toBe(0);
  } finally {
    await hub.db.syncWorkspace.create({ data: { id: 'workspace', workspaceId: workspaceId(hub), createdAt: timestamp } });
  }
});
