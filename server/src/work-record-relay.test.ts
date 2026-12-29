import { PrismaClient } from '@prisma/client';
import express, { type NextFunction, type Request as ExpressRequest, type Response as ExpressResponse } from 'express';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { assertPrivateFile } from '../test/private-file.mjs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { app } from './app.js';
import { executeBuiltinTool } from './agent/builtin-tools.js';
import { migrateDatabase } from './db-migrate.js';
import { pairSyncDevice } from './application/sync-log.js';
import { identityMiddleware, ownerActor, requireOwner } from './application/security.js';
import { isReplicaRequest } from './application/replica-identity.js';
import { activeSyncBinding, workRecordBinding } from './application/sync-replica.js';
import { acceptReplicaRelay, relayBoundWorkspace } from './application/workspace-relay.js';
import { processWorkDispatch } from './application/work-dispatch.js';
import { dispatchCommandIds } from './application/work-dispatch-ids.js';
import { reserveWorkAttempt } from './application/work-requests.js';
import { HARNESS_FEATURE } from './node-agent/harness-protocol.js';
import { workActivitiesRouter } from './routes/work-activities.js';
import { workRequestsRouter } from './routes/work-requests.js';
import { workDispatchPlansRouter } from './routes/work-dispatch-plans.js';
import { hubPersonalDeliveries } from './routes/hub-personal-deliveries.js';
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

const hubUrl = 'https://work-hub.example.test';
const requests = '/api/v1/work-requests';
const activities = '/api/v1/work-activities';
const plans = '/api/v1/work-dispatch-plans';
const relay = '/api/v1/sync/relay';
const sync = '/api/v1/sync';
const scope = 'x-dovun-workspace-id';
const sameRequest = 'shared-request';
const sameActivity = 'shared-activity';
const legacyHistory = activities + '/' + sameActivity + '/legacy-history';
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
  await writeFile(bindingFile, JSON.stringify({ url: hubUrl, token: deviceToken, workspaceId: workspaceId(hub), ...overrides }), { mode: 0o600 });
}

async function promoteFixture(tag: string) {
  const db = desktop.db;
  const conversationId = tag + '-conversation';
  const sourceUserMessageId = tag + '-user';
  const assistantMessageId = tag + '-assistant';
  const instruction = `请在 ${tag}-node 交给 codex 执行`;
  const createdAt = new Date().toISOString();
  const topic = await db.topic.create({ data: { name: tag + '-scope' } });
  const task = await db.task.create({ data: { title: tag + '-task-attachment', topicId: topic.id, status: 'doing', revision: 7 } });
  const nodeId = tag + '-node';
  const token = tag + '-synthetic-node-credential';
  await db.agentNode.create({ data: {
    id: nodeId, name: tag, tokenHash: digest(token), status: 'active', platform: 'darwin', version: 'fixture',
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: createdAt, createdAt, updatedAt: createdAt,
  } });
  const project = await db.project.create({ data: { name: tag, createdAt, updatedAt: createdAt } });
  const location = await db.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: join(desktop.dataDir, tag), status: 'verified', verifiedAt: createdAt, createdAt, updatedAt: createdAt,
  } });
  await db.conversation.create({ data: { id: conversationId, identityId: 'work', createdAt, updatedAt: createdAt } });
  await db.message.createMany({ data: [
    { id: sourceUserMessageId, conversationId, role: 'user', content: instruction, createdAt },
    { id: assistantMessageId, conversationId, role: 'assistant', content: '', createdAt },
    { id: tag + '-other-user', conversationId, role: 'user', content: '另一个没有选中清单的消息', createdAt },
  ] });
  const run = await db.agentRun.create({ data: {
    conversationId, sourceUserMessageId, requestKey: tag + '-run', requestHash: tag, state: 'completed',
    contextJson: JSON.stringify({ schemaVersion: 2, page: 'chat', scope: { kind: 'topic', topicId: topic.id },
      taskId: null, materialId: null, selectedTaskIds: [task.id], taskFilter: null,
      timeZone: 'Asia/Shanghai', referencedApprovalId: null, identityId: 'work' }),
    modelMessagesJson: '[]', cursorJson: '{}', createdAt, updatedAt: createdAt,
  } });
  return {
    task, location, createdAt, run, assistantMessageId,
    otherSource: { kind: 'conversation', conversationId, messageId: tag + '-other-user' },
    input: {
      requestId: tag + '-record',
      source: { kind: 'conversation', conversationId, messageId: sourceUserMessageId },
      brief: { instruction, taskIds: [task.id] },
      target: { nodeId, locationId: location.id, harness: 'codex' },
    },
  };
}

function proposeFixture(fixture: Awaited<ReturnType<typeof promoteFixture>>, taskIds = [fixture.task.id]) {
  return workspace.run(desktop, () => executeBuiltinTool({
    name: 'dispatch_harness',
    args: { ...fixture.input.target, taskIds },
    run: {
      id: fixture.run.id, leaseToken: 'synthetic-run-lease', conversationId: fixture.run.conversationId,
      sourceUserMessageId: fixture.run.sourceUserMessageId, assistantMessageId: fixture.assistantMessageId,
    },
    context: {
      schemaVersion: 2, page: 'chat', scope: { kind: 'topic', topicId: fixture.task.topicId! },
      taskId: fixture.task.id, materialId: null, selectedTaskIds: [fixture.task.id], taskFilter: null,
      timeZone: 'Asia/Shanghai', referencedApprovalId: null, identityId: 'work', timeZoneSource: 'default',
    },
    toolCallId: 'propose-' + fixture.run.id,
  }));
}

async function planFixture(fixture: Awaited<ReturnType<typeof promoteFixture>>) {
  const proposal = await proposeFixture(fixture);
  expect(proposal).toMatchObject({ success: true, data: { status: 'pending_authorization' } });
  const { planId } = proposal.part as { planId: string };
  return desktop.db.harnessDispatchPlan.findUniqueOrThrow({ where: { id: planId } });
}

function dispatchCounts(db: PrismaClient) {
  return Promise.all([db.workRequest.count(), db.harnessDispatch.count(), db.harnessSession.count(), db.harnessCommand.count(), db.workAttempt.count()]);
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
  // Like the real fetch, a forwarded confirmation keeps its JSON body.
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
  return (await request(hub, target.pathname + target.search, init.method, headers, body)).response;
});

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'dovun-work-record-relay-'));
  const dataDir = join(root, 'desktop');
  const hubDir = join(root, 'hub');
  await mkdir(dataDir, { mode: 0o700 });
  await mkdir(hubDir, { mode: 0o700 });
  const desktopUrl = `file:${join(dataDir, 'fixture.db')}`;
  await migrateDatabase(desktopUrl);
  await copyFile(join(dataDir, 'fixture.db'), join(hubDir, 'fixture.db'));
  desktop = { db: new PrismaClient({ datasourceUrl: desktopUrl }), dataDir, hub: false };
  hub = { db: new PrismaClient({ datasourceUrl: `file:${join(hubDir, 'fixture.db')}` }), dataDir: hubDir, hub: true };
  for (const fixture of [desktop, hub]) {
    const databases = await fixture.db.$queryRawUnsafe<Array<{ name: string; file: string }>>('PRAGMA database_list');
    expect(databases.find(entry => entry.name === 'main')?.file).toBe(await realpath(join(fixture.dataDir, 'fixture.db')));
  }
  bindingFile = join(dataDir, 'sync-device.json');
  await seed(desktop);
  await seed(hub);
  deviceToken = (await workspace.run(hub, () => pairSyncDevice('synthetic desktop'))).token;
}, 25_000);

beforeEach(async () => {
  // Each case starts from the fixed seed plus its own fixtures. Earlier cases leave
  // conversations, runs and promoted work records behind; those would change pagination
  // and require an import proof on the next pairing, so remove only non-seed business history.
  for (const fixture of [desktop, hub]) {
    const db = fixture.db;
    const seeded = fixture.hub ? [sameRequest, sameActivity] : [sameRequest, sameActivity, localOnly];
    const marker = workspaceId(fixture);
    await db.workArtifactReference.deleteMany({ where: { requestId: { notIn: seeded } } });
    await db.workActivityReview.deleteMany({ where: { requestId: { notIn: seeded } } });
    await db.workAttemptFinalResult.deleteMany({ where: { attempt: { requestId: { notIn: seeded } } } });
    await db.workAttemptEvidence.deleteMany({ where: { attempt: { requestId: { notIn: seeded } } } });
    await db.workAttempt.deleteMany({ where: { requestId: { notIn: seeded } } });
    await db.harnessDispatch.deleteMany({ where: { workRequestId: { notIn: seeded } } });
    await db.workRequest.deleteMany({ where: { id: { notIn: seeded } } });
    await db.harnessCommand.deleteMany({ where: { sessionId: { not: marker + '-harness' } } });
    await db.harnessSession.deleteMany({ where: { id: { not: marker + '-harness' } } });
    await db.agentRunEvent.deleteMany({});
    await db.agentRun.deleteMany({});
    await db.message.deleteMany({});
    await db.conversation.deleteMany({});
  }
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

it('plan-acceptance: owner confirms one frozen plan and promotes its original reserved attempt', async () => {
  const { db } = desktop;
  const fixture = await promoteFixture('authorization');
  const auth = owner(desktop);
  const handlers = (app.router.stack as Array<{ handle: unknown }>).map(layer => layer.handle);
  expect(handlers.filter(handler => handler === workDispatchPlansRouter)).toHaveLength(1);
  expect(handlers.filter(handler => handler === workRequestsRouter)).toHaveLength(1);
  expect(workRequestsRouter.stack.filter(layer => layer.handle === workActivitiesRouter)).toHaveLength(1);
  expect(handlers.indexOf(identityMiddleware)).toBeLessThan(handlers.indexOf(workDispatchPlansRouter));
  const before = await dispatchCounts(db);
  expect(await proposeFixture(fixture, ['not-selected'])).toMatchObject({ success: false, code: 'ATTACHMENT_NOT_ALLOWED' });
  const plan = await planFixture(fixture);
  const path = plans + '/' + plan.id;
  const authorize = path + '/authorize';
  const confirmation = { conversationId: plan.conversationId, planHash: plan.planHash };
  const previewPath = path + '?conversationId=' + plan.conversationId;
  const message = await db.message.findUniqueOrThrow({ where: { id: fixture.assistantMessageId } });
  expect(JSON.parse(message.partsJson!)).toMatchObject([{ type: 'harness_dispatch', planId: plan.id, status: 'pending_authorization' }]);
  const pending = await request(desktop, previewPath);
  expect(pending.json.data).toMatchObject({ status: 'pending', workRequestId: null });
  expect(pending.response.headers.get('cache-control')).toBe('no-store');
  expect((await request(desktop, authorize, 'POST', {}, {})).response.status).toBe(401);
  expect((await request(desktop, authorize, 'POST', { cookie: auth.cookie }, {})).json.code).toBe('CSRF_REQUIRED');
  expect((await request(desktop, authorize, 'POST', { ...auth, [scope]: workspaceId(hub) }, confirmation)).json.code).toBe('WORKSPACE_CHANGED');
  expect((await request(desktop, authorize, 'POST', auth, { nodeId: 'other-target' })).response.status).toBe(400);
  expect(await dispatchCounts(db)).toEqual(before);

  await db.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: 'changed-desktop-scope' } });
  expect((await request(desktop, authorize, 'POST', auth, confirmation)).json.code).toBe('DISPATCH_PLAN_NOT_FOUND');
  await db.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: workspaceId(desktop) } });
  await db.agentRun.update({ where: { id: fixture.run.id }, data: { contextJson: JSON.stringify({ ...JSON.parse(fixture.run.contextJson), selectedTaskIds: [] }) } });
  expect((await request(desktop, authorize, 'POST', auth, confirmation)).json.code).toBe('ATTACHMENT_NOT_ALLOWED');
  await db.agentRun.update({ where: { id: fixture.run.id }, data: { contextJson: fixture.run.contextJson } });
  const userTurn = { id: fixture.run.sourceUserMessageId };
  await db.message.update({ where: userTurn, data: { content: 'changed-after-proposal' } });
  expect((await request(desktop, authorize, 'POST', auth, confirmation)).json.code).toBe('DISPATCH_PLAN_CHANGED');
  await db.message.update({ where: userTurn, data: { content: fixture.input.brief.instruction } });
  await db.projectLocation.update({ where: { id: fixture.location.id }, data: { path: join(desktop.dataDir, 'moved') } });
  expect((await request(desktop, authorize, 'POST', auth, confirmation)).json.code).toBe('DISPATCH_PLAN_CHANGED');
  await db.projectLocation.update({ where: { id: fixture.location.id }, data: { path: fixture.location.path } });
  expect(await dispatchCounts(db)).toEqual(before);
  expect((await db.harnessDispatchPlan.findUniqueOrThrow({ where: { id: plan.id } })).usedAt).toBeNull();

  const confirmed = await request(desktop, authorize, 'POST', auth, confirmation);
  expect(confirmed.response.status).toBe(200);
  expect(confirmed.response.headers.get('cache-control')).toBe('no-store');
  expect(confirmed.json.data).toMatchObject({ planId: plan.id, requestId: plan.operationId, receipt: { status: 'received' } });
  const id = confirmed.json.data.workRequestId;
  const record = await db.workRequest.findUniqueOrThrow({ where: { id } });
  const pendingIntent = await db.harnessDispatch.findFirstOrThrow({ where: { workRequestId: id } });
  expect(await workspace.run(desktop, () => processWorkDispatch(pendingIntent.id))).toBe('waiting');
  const intent = await db.harnessDispatch.findUniqueOrThrow({ where: { id: pendingIntent.id } });
  expect(intent).toMatchObject({ authorizationId: plan.id, requestHash: record.requestHash, workspaceId: plan.workspaceId, authorizedAt: expect.any(String) });
  expect((await db.harnessDispatchPlan.findUniqueOrThrow({ where: { id: plan.id } })).usedAt).toBe(intent.authorizedAt);
  expect((await request(desktop, authorize, 'POST', auth, confirmation)).json.data).toMatchObject({ workRequestId: id });
  expect((await request(desktop, previewPath)).json.data).toMatchObject({ status: 'used', workRequestId: id });
  const duplicate = await planFixture(fixture);
  expect((await request(desktop, plans + '/' + duplicate.id + '?conversationId=' + duplicate.conversationId)).json.data).toMatchObject({ status: 'pending', workRequestId: null });
  expect((await request(desktop, plans + '/' + duplicate.id + '/authorize', 'POST', auth, { conversationId: duplicate.conversationId, planHash: duplicate.planHash })).json.code).toBe('REQUEST_CONFLICT');
  expect(await dispatchCounts(db)).toEqual([before[0] + 1, before[1] + 1, before[2] + 1, before[3] + 1, before[4]]);
  expect(await db.harnessCommand.count({ where: { commandId: intent.sendCommandId } })).toBe(0);
  expect(intent.sessionId).toBeTruthy();
  const attempt = await workspace.run(desktop, () => reserveWorkAttempt(ownerActor, id, { sessionId: intent.sessionId!, commandId: intent.sendCommandId }));
  // A stored synthetic result exercises its projected ID without creating a send command.
  await db.workAttemptEvidence.create({ data: {
    attemptId: attempt.id, sessionId: intent.sessionId!, commandId: intent.sendCommandId, epoch: 1, seq: 1,
    nativeTurnId: 'synthetic-result-turn', turnStatus: 'completed', source: 'snapshot', observedAt: timestamp,
  } });
  const receiptPath = requests + '/' + id + '/receipt';
  const beforeReceipt = await request(desktop, receiptPath);
  expect(beforeReceipt.json.data.attempts[0].evidence.resultId).toMatch(/^[0-9a-f]{64}$/);
  expect(beforeReceipt.json.data.receipt.status).toBe('waiting_device');
  const promote = activities + '/' + id + '/promote';
  const promoted = await request(desktop, promote, 'POST', auth, {});
  expect(promoted.response.status).toBe(200);
  expect(promoted.json.data.requests).toMatchObject([{
    id, requestHash: record.requestHash, sourceMessageId: record.sourceMessageId,
    attempts: [{ id: attempt.id, sessionId: intent.sessionId, commandId: intent.sendCommandId }],
  }]);
  expect((await request(desktop, promote, 'POST', auth, {})).json.data.replayed).toBe(true);
  const afterReceipt = await request(desktop, receiptPath);
  expect(afterReceipt.response.headers.get('cache-control')).toBe('no-store');
  expect(afterReceipt.json.data).toEqual({ ...beforeReceipt.json.data, tracking: 'activity' });
  expect(await db.workRequest.findUnique({ where: { id } })).toEqual({ ...record, tracking: 'activity' });
  expect(await db.task.findUnique({ where: { id: fixture.task.id } })).toEqual(fixture.task);
  expect(await db.harnessDispatch.findFirst({ where: { workRequestId: id } })).toEqual(intent);
  expect(await dispatchCounts(db)).toEqual([before[0] + 1, before[1] + 1, before[2] + 1, before[3] + 1, before[4] + 1]);
  expect(fetchHub).not.toHaveBeenCalled();
});

it('plan-acceptance: legacy intents and bound workspaces fail before enqueue', async () => {
  const { db } = desktop;
  const auth = owner(desktop);
  const fixture = await promoteFixture('legacy-authorization');
  const plan = await planFixture(fixture);
  const path = plans + '/' + plan.id;
  const confirmation = { conversationId: plan.conversationId, planHash: plan.planHash };
  const local = await request(desktop, requests, 'POST', auth, fixture.input);
  expect(local.response.status).toBe(200);
  const record = await db.workRequest.findUniqueOrThrow({ where: { id: local.json.data.id } });
  const legacy = await db.harnessDispatch.create({ data: {
    workRequestId: record.id, ownerId: record.ownerId, conversationId: fixture.run.conversationId,
    sourceMessageId: fixture.run.sourceUserMessageId, targetJson: record.targetJson, briefHash: record.briefHash,
    ...dispatchCommandIds(record.id), createdAt: timestamp, updatedAt: timestamp,
  } });
  expect(legacy.authorizedAt).toBeNull();
  const before = await dispatchCounts(db);
  const beforeHub = await dispatchCounts(hub.db);
  expect(await workspace.run(desktop, () => processWorkDispatch(legacy.id))).toBe('failed');
  expect(await db.harnessDispatch.findUnique({ where: { id: legacy.id } })).toMatchObject({ lastError: 'DISPATCH_AUTHORIZATION_MISSING' });
  expect(await dispatchCounts(db)).toEqual(before);

  await bind();
  expect((await request(desktop, path + '/authorize', 'POST', auth, confirmation)).json.code).toBe('WORKSPACE_BOUND');
  expect((await request(hub, path + '/authorize', 'POST', owner(hub), confirmation)).json.code).toBe('WORKSPACE_BOUND');
  expect((await request(hub, relay + path + '/authorize', 'POST', { authorization: 'Bearer ' + deviceToken, [scope]: workspaceId(hub) }, {})).json.code).toBe('SCOPE_DENIED');
  await db.syncState.create({ data: { id: 'local', updatedAt: timestamp } });
  await rm(bindingFile);
  expect((await request(desktop, path + '/authorize', 'POST', auth, confirmation)).json.code).toBe('WORK_BINDING_INVALID');
  expect(await dispatchCounts(db)).toEqual(before);
  expect(await dispatchCounts(hub.db)).toEqual(beforeHub);
  expect((await db.harnessDispatchPlan.findUniqueOrThrow({ where: { id: plan.id } })).usedAt).toBeNull();
  expect(fetchHub).not.toHaveBeenCalled();
});

it('c-activity: promotes the exact frozen request and preserves its reserved attempt without queueing', async () => {
  const { db } = desktop;
  const { task, location, createdAt, otherSource, input } = await promoteFixture('promote-only');
  const auth = owner(desktop);
  const counts = () => Promise.all([db.harnessCommand.count(), db.harnessSession.count(), db.harnessDispatch.count()]);
  const created = await request(desktop, requests, 'POST', auth, input);
  expect(created.response.status).toBe(200);
  const before = await db.workRequest.findUniqueOrThrow({ where: { id: created.json.data.id } });
  expect(before.tracking).toBe('direct');
  expect(created.json.data.brief.attachments).toMatchObject([{ id: task.id, revision: task.revision }]);
  const otherRework = await request(desktop, requests, 'POST', auth, {
    ...input, requestId: 'different-source-rework', source: otherSource, previousRequestId: before.id,
  });
  expect(otherRework.json.code).toBe('WORK_SOURCE_MISMATCH');

  // Ready is seeded on the isolated database. This test invokes no dispatcher or runner.
  const { startCommandId, sendCommandId } = dispatchCommandIds(before.id);
  const harness = await db.harnessSession.create({ data: {
    nodeId: location.nodeId, activeNodeId: location.nodeId, locationId: location.id, harness: 'codex',
    projectName: 'promote-only', cwd: location.path, threadId: 'fixture-native-thread', startCommandId,
    status: 'ready', epoch: 1, createdAt, updatedAt: createdAt,
  } });
  const reserve = () => workspace.run(desktop, () => reserveWorkAttempt(ownerActor, before.id, {
    sessionId: harness.id, commandId: sendCommandId,
  }));
  const attempt = await reserve();
  expect(attempt.replayed).toBe(false);
  const storedAttempt = await db.workAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
  const beforeCounts = await counts();
  expect(await db.harnessCommand.count({ where: { sessionId: harness.id } })).toBe(0);
  expect((await request(desktop, activities + '/' + before.id)).response.status).toBe(404);

  const promotePath = activities + '/' + before.id + '/promote';
  expect((await request(desktop, promotePath, 'POST', { cookie: auth.cookie }, {})).json.code).toBe('CSRF_REQUIRED');
  const promoted = await request(desktop, promotePath, 'POST', auth, {});
  expect(promoted.response.status).toBe(200);
  expect(promoted.json.data).toMatchObject({
    id: before.id, replayed: false, sourceMessageId: input.source.messageId,
    requests: [{ id: before.id, requestHash: before.requestHash, attempts: [{ id: attempt.id, sessionId: harness.id, commandId: sendCommandId }] }],
  });
  expect(await db.workRequest.findUnique({ where: { id: before.id } })).toEqual({ ...before, tracking: 'activity' });
  expect((await request(desktop, promotePath, 'POST', auth, {})).json.data.replayed).toBe(true);
  expect((await request(desktop, requests, 'POST', auth, input)).json.data).toMatchObject({ id: before.id, replayed: true });
  expect(await reserve()).toEqual({ id: attempt.id, replayed: true });
  expect((await request(desktop, requests + '/' + before.id + '/attempts', 'POST', auth, { sessionId: harness.id })).json.code)
    .toBe('ACTIVITY_ATTEMPT_REQUIRES_DISPATCH');
  const receipt = await request(desktop, requests + '/' + before.id + '/receipt');
  const activity = await request(desktop, activities + '/' + before.id);
  expect(receipt.json.data.attempts).toMatchObject([{ id: attempt.id, sessionId: harness.id, commandId: sendCommandId }]);
  expect(activity.json.data.requests[0].attempts).toEqual(promoted.json.data.requests[0].attempts);
  expect(await db.workAttempt.findMany({ where: { requestId: before.id } })).toEqual([storedAttempt]);

  const natural = { ...input, requestId: 'natural-activity' };
  expect((await request(desktop, activities, 'POST', auth, { ...natural, source: otherSource })).json.code).toBe('SOURCE_SCOPE_MISMATCH');
  const naturalActivity = await request(desktop, activities, 'POST', auth, natural);
  expect(naturalActivity.response.status).toBe(200);
  expect(naturalActivity.json.data.requests).toMatchObject([{ sourceMessageId: input.source.messageId, attempts: [] }]);
  expect(await db.task.findUnique({ where: { id: task.id } })).toEqual(task);
  expect(await counts()).toEqual(beforeCounts);

  await bind();
  expect((await request(desktop, promotePath, 'POST', auth, {})).json.code).toBe('WORK_RECORDS_READ_ONLY');
  expect((await request(desktop, activities + '/' + before.id)).response.status).toBe(404);
  expect((await request(desktop, activities + '/' + sameActivity)).json.data.groupId).toBe('hub-scope-shared-activity');
  expect((await request(desktop, activities + '/' + sameActivity, 'GET', { ...auth, [scope]: workspaceId(desktop) })).json.code).toBe('WORKSPACE_CHANGED');
  expect((await request(hub, relay + promotePath, 'POST', { authorization: 'Bearer ' + deviceToken, [scope]: workspaceId(hub) }, {})).json.code)
    .toBe('SCOPE_DENIED');
  expect(await counts()).toEqual(beforeCounts);
});

it('combination: reads all five resources through the real mounted router and both owner paths', async () => {
  const handlers = (app.router.stack as Array<{ handle: unknown }>).map((layer) => layer.handle);
  expect(handlers.filter((handler) => handler === workRequestsRouter)).toHaveLength(1);
  expect(handlers.filter((handler) => handler === workActivitiesRouter)).toHaveLength(0);
  expect(workRequestsRouter.stack.filter((layer) => layer.handle === workActivitiesRouter)).toHaveLength(1);
  expect(handlers.filter((handler) => handler === hubPersonalDeliveries)).toHaveLength(1);
  expect(handlers.indexOf(hubPersonalDeliveries)).toBeLessThan(handlers.indexOf(acceptReplicaRelay));
  expect(handlers.indexOf(acceptReplicaRelay)).toBeLessThan(handlers.indexOf(relayBoundWorkspace));
  expect(handlers.indexOf(relayBoundWorkspace)).toBeLessThan(handlers.indexOf(identityMiddleware));
  expect(handlers.indexOf(identityMiddleware)).toBeLessThan(handlers.indexOf(workRequestsRouter));
  const cases = [
    [requests + '?tracking=direct&limit=1', 'desktop-scope-shared-request', 'hub-scope-shared-request'],
    [`${requests}/${sameRequest}`, 'desktop-scope-shared-request', 'hub-scope-shared-request'],
    [`${requests}/${sameRequest}/receipt`, 'desktop-scope-attempt', 'hub-scope-attempt'],
    [activities + '?limit=20', 'desktop-scope-shared-activity', 'hub-scope-shared-activity'],
    [`${activities}/${sameActivity}`, 'desktop-scope-shared-activity', 'hub-scope-shared-activity'],
  ];
  for (const [path, localMarker] of cases) {
    const desktopRead = { cookie: owner(desktop).cookie, [scope]: workspaceId(desktop) };
    const local = await request(desktop, path, 'GET', desktopRead);
    expect(local.response.status).toBe(200);
    expect(JSON.stringify(local.json)).toContain(localMarker);
    expect((await request(desktop, path, 'HEAD', desktopRead)).response.status).toBe(200);
  }
  expect((await request(desktop, `${activities}/${localOnly}`)).response.status).toBe(200);
  expect(fetchHub).not.toHaveBeenCalled();
  await bind();
  for (const [path, localMarker, hubMarker] of cases) {
    const paired = await request(desktop, path, 'GET', { cookie: owner(desktop).cookie, [scope]: workspaceId(hub), 'x-request-id': 'fixture-correlation' });
    const direct = await request(hub, path, 'GET', { cookie: owner(hub).cookie, [scope]: workspaceId(hub) });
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
    expect((await request(hub, path, 'HEAD', { cookie: owner(hub).cookie })).response.status).toBe(200);
  }
  const missing = await request(desktop, `${activities}/${localOnly}`);
  expect(missing.response.status).toBe(404);
  expect(missing.json.code).toBe('WORK_ACTIVITY_NOT_FOUND');
});

it('combination: preserves both pagination contracts on the authoritative side', async () => {
  const olderDirect = 'older-direct';
  const olderActivity = 'older-activity';
  try {
    for (const fixture of [desktop, hub]) {
      for (const [id, from] of [[olderDirect, sameRequest], [olderActivity, sameActivity]]) {
        const row = await fixture.db.workRequest.findUniqueOrThrow({ where: { id: from } });
        const marker = workspaceId(fixture) + '-' + id;
        await fixture.db.workRequest.create({ data: { ...row, id, requestId: marker, groupId: marker, createdAt: '2024-12-31T00:00:00.000Z' } });
      }
    }
    const localQuery = 'sourceTaskId=desktop-scope-task&limit=1';
    const local = await request(desktop, activities + '?' + localQuery);
    expect(local.json.data.items).toMatchObject([{ groupId: 'desktop-scope-shared-activity' }]);
    expect(local.json.data.nextCursor).toEqual(expect.any(String));
    await bind();

    const hubScope = { cookie: owner(desktop).cookie, [scope]: workspaceId(hub) };
    const hubQuery = 'sourceTaskId=hub-scope-task&limit=1';
    for (const [family, firstId, secondId, filter] of [
      [requests, sameRequest, olderDirect, '&tracking=direct'],
      [activities, sameActivity, olderActivity, ''],
    ]) {
      const firstPath = family + '?' + hubQuery + filter;
      const first = await request(desktop, firstPath, 'GET', hubScope);
      expect(first.response.status).toBe(200);
      expect(first.json).toEqual((await request(hub, firstPath)).json);
      expect(first.json.data.items).toMatchObject([{ id: firstId, groupId: 'hub-scope-' + firstId }]);
      const cursor = first.json.data.nextCursor;
      expect(cursor).toEqual(expect.any(String));
      const secondPath = firstPath + '&cursor=' + encodeURIComponent(cursor);
      const second = await request(desktop, secondPath, 'GET', hubScope);
      expect(second.response.status).toBe(200);
      expect(second.json).toEqual((await request(hub, secondPath)).json);
      expect(second.json.data).toMatchObject({ items: [{ id: secondId, groupId: 'hub-scope-' + secondId }], nextCursor: null });
      expect((await request(desktop, secondPath, 'GET', { ...hubScope, [scope]: workspaceId(desktop) })).json.code).toBe('WORKSPACE_CHANGED');
    }
    const crossFilter = activities + '?' + hubQuery + '&cursor=' + encodeURIComponent(local.json.data.nextCursor);
    expect((await request(desktop, crossFilter, 'GET', hubScope)).json.code).toBe('INVALID_CURSOR');
  } finally {
    for (const { db } of [desktop, hub]) {
      await db.workRequest.deleteMany({ where: { id: { in: [olderDirect, olderActivity] } } });
    }
  }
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

it('combination: persists first pairing and keeps authority through file loss, rebind and offline failure', async () => {
  const path = requests + '/' + sameRequest;
  const queries = [requests, path, path + '/receipt', activities, activities + '/' + sameActivity];
  expect(await desktop.db.syncState.count()).toBe(0);
  expect(JSON.stringify((await request(desktop, path)).json)).toContain('desktop-scope-shared-request');

  const credentials = { url: hubUrl, token: deviceToken };
  const denied = await request(desktop, sync + '/bind', 'POST', { cookie: owner(desktop).cookie }, credentials);
  expect(denied.json.code).toBe('CSRF_REQUIRED');
  expect(await desktop.db.syncState.count()).toBe(0);
  expect(fetchHub).not.toHaveBeenCalled();
  const pair = () => request(desktop, sync + '/bind', 'POST', owner(desktop), credentials);
  expect((await pair()).json).toEqual({ data: { url: hubUrl }, error: null });
  assertPrivateFile(bindingFile);
  expect(fetchHub.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([sync + '/pull', sync + '/identity', relay + '/api/v1/work-dispatch-authority/desktop-trust']);
  expect(JSON.stringify((await request(desktop, path)).json)).toContain('hub-scope-shared-request');
  await rm(bindingFile);
  fetchHub.mockClear();

  // Reopen the same SQLite file through a new client to verify durable authority.
  const reopened = { ...desktop, db: new PrismaClient({ datasourceUrl: 'file:' + join(desktop.dataDir, 'fixture.db') }) };
  try {
    for (const query of queries) {
      const lost = await request(reopened, query);
      expect(lost.response.status).toBe(409);
      expect(lost.json).toMatchObject({ code: 'WORK_BINDING_INVALID', data: null });
    }
    expect(await reopened.db.syncState.findUnique({ where: { id: 'local' } })).toMatchObject({ baselineReady: false, appliedHubSeq: 0 });
    expect((await request(reopened, legacyHistory, 'HEAD')).response.status).toBe(409);
    expect(fetchHub).not.toHaveBeenCalled();
  } finally {
    await reopened.db.$disconnect();
  }

  expect((await pair()).response.status).toBe(200);
  expect(JSON.stringify((await request(desktop, path)).json)).toContain('hub-scope-shared-request');
  const paired = await request(hub, relay + path, 'GET', { authorization: 'Bearer ' + deviceToken, [scope]: workspaceId(hub) });
  expect(paired.replica).toBe(true);

  const alternate = await workspace.run(hub, () => pairSyncDevice('synthetic replacement'));
  const state = await desktop.db.syncState.update({ where: { id: 'local' }, data: { baselineReady: true, appliedHubSeq: 37 } });
  const replacement = await request(desktop, sync + '/bind', 'POST', owner(desktop), { url: hubUrl, token: alternate.token });
  expect(replacement.json.code).toBe('SYNC_ALREADY_BOUND');
  expect(await desktop.db.syncState.findUnique({ where: { id: 'local' } })).toEqual(state);
  for (const query of queries) {
    const authoritative = await request(hub, query);
    expect(authoritative.response.status).toBe(200);
    expect((await request(desktop, query)).json).toEqual(authoritative.json);
    fetchHub.mockRejectedValueOnce(new Error('fixture network is offline'));
    const offline = await request(desktop, query);
    expect(offline.response.status).toBe(502);
    expect(offline.json).toMatchObject({ code: 'SYNC_UNAVAILABLE', data: null });
    expect(offline.response.headers.get('x-dovun-offline')).toBeNull();
  }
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

it('combination: real activity legacy-history reads stored history only for a local owner', async () => {
  const path = activities.toUpperCase() + '/' + sameActivity + '/LEGACY-HISTORY/';
  const pair = { authorization: 'Bearer ' + deviceToken, [scope]: workspaceId(hub) };
  const taskId = (fixture: Workspace) => workspaceId(fixture) + '-task';
  const readRows = (fixture: Workspace) => fixture.db.$transaction([
    fixture.db.task.findUnique({ where: { id: taskId(fixture) } }),
    fixture.db.handoff.findMany({ where: { taskId: taskId(fixture) }, include: { runs: true } }),
    fixture.db.orchestration.findMany({ where: { taskId: taskId(fixture) } }),
    fixture.db.workRequest.findUnique({ where: { id: sameActivity } }),
  ]);
  try {
    for (const fixture of [desktop, hub]) {
      await fixture.db.task.create({ data: { id: taskId(fixture), title: workspaceId(fixture) + '-source' } });
      await fixture.db.handoff.create({ data: {
        id: 'old-handoff', taskId: taskId(fixture), provider: 'codex', mode: 'local', status: 'running',
        instruction: workspaceId(fixture) + '-brief', inputSnapshot: '{}', inputHash: 'fixture',
        createdAt: timestamp, updatedAt: timestamp,
        runs: { create: { id: 'old-run', mode: 'local', provider: 'codex', status: 'running', createdAt: timestamp, updatedAt: timestamp } },
      } });
      await fixture.db.orchestration.create({ data: {
        id: 'old-round', taskId: taskId(fixture), round: 1, projectId: 'fixture', integrationBranch: 'fixture/legacy',
        status: 'accepted', acceptanceNote: workspaceId(fixture) + '-accepted', createdAt: timestamp, updatedAt: timestamp,
      } });
    }
    const before = await Promise.all([readRows(desktop), readRows(hub)]);
    const local = await request(desktop, path, 'GET', { cookie: owner(desktop).cookie });
    expect(local.response.status).toBe(200);
    expect(local.json.data).toMatchObject({
      rounds: [{ id: 'old-round', originKind: 'orchestration', acceptanceNote: 'desktop-scope-accepted' }],
      legacy: [{ id: 'old-handoff', originKind: 'handoff', runs: [{ id: 'old-run', originKind: 'run', status: 'running' }] }],
    });
    const original = await request(desktop, '/api/tasks/' + taskId(desktop) + '/ai-history');
    expect(original.json.data).toEqual(local.json.data);
    const head = await request(desktop, path, 'HEAD', { cookie: owner(desktop).cookie });
    expect(head.response.status).toBe(200);
    expect(await head.response.text()).toBe('');
    expect(head.response.headers.get('cache-control')).toBe('no-store');
    expect((await request(desktop, path + '?limit=1')).response.status).toBe(400);
    expect((await request(desktop, activities + '/' + sameRequest + '/legacy-history')).response.status).toBe(404);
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
    expect(await Promise.all([readRows(desktop), readRows(hub)])).toEqual(before);
  } finally {
    for (const { db, ...fixture } of [desktop, hub]) {
      await db.run.deleteMany({ where: { id: 'old-run' } });
      await db.handoff.deleteMany({ where: { id: 'old-handoff' } });
      await db.orchestration.deleteMany({ where: { id: 'old-round' } });
      await db.task.deleteMany({ where: { id: taskId({ db, ...fixture }) } });
    }
  }
});

it('combination: checks original owner identity, trusted provenance and Hub scope', async () => {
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
  expect((await request(desktop, requests, 'POST', { cookie: owner(desktop).cookie }, {})).json.code).toBe('CSRF_REQUIRED');
  expect((await request(desktop, requests, 'POST', owner(desktop), {})).json.code).toBe('WORK_RECORDS_READ_ONLY');
  expect((await request(hub, relay + requests, 'POST', pair, {})).json.code).toBe('SCOPE_DENIED');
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
  expect((await request(desktop, requests)).response.status).toBe(200);
  // Delivery reads follow the workspace authority like every other work record.
  const inbox = requests + '/inbox/deliveries';
  expect((await request(desktop, inbox)).json).toEqual((await request(hub, inbox)).json);
  const filesBefore = (await readdir(desktop.dataDir)).sort();
  fetchHub.mockClear();
  const pair = { authorization: `Bearer ${deviceToken}`, [scope]: workspaceId(hub) };
  const mutations = [requests, requests + '/send', `${requests}/${sameRequest}/attempts`, activities, `${activities}/${sameRequest}/promote`];
  for (const path of mutations) {
    expect((await request(desktop, path, 'POST', owner(desktop), {})).json.code).toBe('WORK_RECORDS_READ_ONLY');
    expect((await request(hub, relay + path, 'POST', pair, {})).json.code).toBe('SCOPE_DENIED');
  }
  // Personal delivery writes have their own surface. The sync credential alone is refused there too.
  for (const path of [requests + '/personal/1/authorize', requests + '/' + sameRequest + '/respond']) {
    expect((await request(hub, relay + path, 'POST', pair, {})).json.code).toBe('HUB_OWNER_CONFIRMATION_REQUIRED');
  }
  expect((await request(desktop, requests, 'POST', { cookie: owner(desktop).cookie }, {})).json.code).toBe('CSRF_REQUIRED');
  expect((await request(hub, activities, 'POST', owner(hub), {})).json.code).toBe('WORK_ACTIVITY_LOCAL_ONLY');
  for (const [method, path] of [
    ['DELETE', `${requests}/${sameRequest}`], ['PATCH', `${activities}/${sameActivity}`],
    ['GET', `${requests}/${sameRequest}/attempts`], ['GET', `${activities}/${sameActivity}/receipt`],
    ['GET', `${requests}/${sameRequest}%2Freceipt`], ['GET', `${requests}/../work-activities`],
    ['GET', `/api/v1/../v1/work-requests`],
  ]) {
    const paired = await request(hub, relay + path, method, pair);
    expect(paired.json.code).toBe('SCOPE_DENIED');
    expect((await request(desktop, path, method)).response.status).toBeGreaterThanOrEqual(400);
  }
  expect(fetchHub).not.toHaveBeenCalled();
  expect(await snapshot(desktop.db)).toEqual(before);
  expect(await snapshot(hub.db)).toEqual(hubBefore);
  expect((await readdir(desktop.dataDir)).sort()).toEqual(filesBefore);
});

it('relays a personal delivery follow-up only with the desktop owner session, a signed proof and an approved trust', async () => {
  const requestId = 'personal-delivery';
  const marker = workspaceId(hub);
  const target = JSON.stringify({ nodeName: 'Mac', path: '/Users/synthetic/project' });
  await hub.db.workRequest.create({ data: {
    id: requestId, tracking: 'direct', ownerId: ownerActor.id, requestId: 'personal-operation', requestHash: digest(requestId),
    sourceKind: 'personal', sourceSnapshotJson: JSON.stringify({ kind: 'personal', seq: 3 }),
    briefJson: JSON.stringify({ instruction: '整理分支', attachments: [], capturedAt: timestamp }), briefHash: digest('personal-brief'),
    targetNodeId: 'fixture-node', targetLocationId: 'fixture-location', targetHarness: 'codex', targetJson: target,
    groupId: 'personal-group', createdAt: timestamp,
  } });
  const dispatch = await hub.db.harnessDispatch.create({ data: {
    workRequestId: requestId, ownerId: ownerActor.id, conversationId: '', sourceMessageId: '', targetJson: target,
    briefHash: digest('personal-brief'), requestHash: digest(requestId), workspaceId: marker, authorizedAt: timestamp,
    startCommandId: 'personal-start', sendCommandId: 'personal-send', state: 'failed', lastError: 'NODE_OFFLINE',
    createdAt: timestamp, updatedAt: timestamp,
  } });
  const local = () => Promise.all([desktop.db.workRequest.count(), desktop.db.harnessDispatch.count(), desktop.db.harnessCommand.count()]);
  const localBefore = await local();
  const path = `${requests}/${requestId}/respond`;
  let proof: Record<string, string> = {};
  const recorded = async () => JSON.parse((await hub.db.harnessDispatch.findUniqueOrThrow({ where: { id: dispatch.id } })).responseJson ?? 'null');
  const trustRequested = () => JSON.parse(readFileSync(bindingFile, 'utf8')).ownerTrustRequested === true;
  try {
    await bind();
    const view = await request(desktop, `${requests}/${requestId}/delivery`);
    expect(view.response.status).toBe(200);
    expect(view.json.data).toMatchObject({ phase: 'failed', actions: ['close'], worker: { node: 'Mac', harness: 'codex' } });
    const body = { dispatchId: view.json.data.dispatchId, revision: view.json.data.revision, action: 'close' };
    const pair = { authorization: `Bearer ${deviceToken}`, [scope]: marker };

    // Neither the sync credential nor a Hub owner session standing in for this desktop is enough.
    expect((await request(hub, relay + path, 'POST', pair, body)).json.code).toBe('HUB_OWNER_CONFIRMATION_REQUIRED');
    expect((await request(hub, path, 'POST', pair, body)).response.status).toBe(401);
    // An id made only of dots is not a delivery and never reaches the application function.
    expect((await request(hub, relay + `${requests}/../respond`, 'POST', pair, body)).json.code).not.toBe('HUB_OWNER_CONFIRMATION_REQUIRED');
    // A bound desktop proves its own owner session before it signs anything.
    expect((await request(desktop, path, 'POST', { [scope]: marker }, body)).json.code).toBe('AUTH_REQUIRED');
    expect((await request(desktop, path, 'POST', { cookie: owner(desktop).cookie, [scope]: marker }, body)).json.code).toBe('CSRF_REQUIRED');
    expect((await request(desktop, path, 'POST', { ...owner(desktop), [scope]: workspaceId(desktop) }, body)).json.code).toBe('WORKSPACE_CHANGED');
    fetchHub.mockClear();

    // The signed proof reaches the Hub, but nobody has approved this desktop yet.
    const refused = await request(desktop, path, 'POST', { ...owner(desktop), [scope]: marker }, body);
    expect(refused.json.code).toBe('HUB_OWNER_TRUST_REQUIRED');
    expect(refused.response.status).toBe(403);
    expect(fetchHub.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      relay + '/api/v1/work-dispatch-authority/desktop-trust', relay + path,
    ]);
    const forwarded = Object.fromEntries(new Headers(fetchHub.mock.calls[1]![1]!.headers));
    expect(forwarded).toMatchObject({ authorization: `Bearer ${deviceToken}`, [scope]: marker });
    expect(trustRequested()).toBe(false);
    expect(await recorded()).toBeNull();
    proof = Object.fromEntries(Object.entries(forwarded).filter(([name]) => name.startsWith('x-dovun-owner-proof-')));

    // Another paired device is not trusted for this key, even when it presents the same proof.
    const alternate = await workspace.run(hub, () => pairSyncDevice('synthetic replacement'));
    expect((await request(hub, relay + path, 'POST', { ...pair, ...proof, authorization: `Bearer ${alternate.token}` }, body)).json.code)
      .toBe('HUB_OWNER_TRUST_REQUIRED');
    expect(await recorded()).toBeNull();

    // Only the Hub's own owner session approves this exact device and key.
    const pending = await hub.db.desktopDispatchTrust.findFirstOrThrow({ where: { workspaceId: marker, state: 'pending', publicKey: proof['x-dovun-owner-proof-key']! } });
    const approve = (who: Workspace) => request(hub, `/api/v1/work-dispatch-authority/desktop-trusts/${pending.id}/approve`, 'POST', owner(who), { workspaceId: marker });
    expect((await approve(desktop)).response.status).toBe(401);
    expect((await approve(hub)).json.data.state).toBe('active');
    // Trust does not replace the signature: a changed signature is not the desktop's confirmation.
    const signature = proof['x-dovun-owner-proof-signature']!;
    const tampered = { ...proof, 'x-dovun-owner-proof-signature': (signature.startsWith('A') ? 'B' : 'A') + signature.slice(1) };
    expect((await request(hub, relay + path, 'POST', { ...pair, ...tampered }, body)).json.code).toBe('DESKTOP_OWNER_PROOF_INVALID');
    expect(await recorded()).toBeNull();

    // With trust in place the same confirmation from the desktop is accepted and recorded on the Hub only.
    const accepted = await request(desktop, path, 'POST', { ...owner(desktop), [scope]: marker }, body);
    expect(accepted.response.status).toBe(200);
    expect(accepted.json.data).toMatchObject({ replayed: false, delivery: { phase: 'closed', actions: [] } });
    expect(await recorded()).toMatchObject({ action: 'close' });
    expect(trustRequested()).toBe(true);
    expect(await local()).toEqual(localBefore);
    // Sending the same confirmation again is a harmless replay.
    expect((await request(desktop, path, 'POST', { ...owner(desktop), [scope]: marker }, body)).json.data.replayed).toBe(true);
  } finally {
    await hub.db.desktopDispatchTrust.deleteMany({ where: { workspaceId: marker, publicKey: proof['x-dovun-owner-proof-key'] } });
    await hub.db.harnessDispatch.deleteMany({ where: { workRequestId: requestId } });
    await hub.db.workRequest.deleteMany({ where: { id: requestId } });
  }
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
