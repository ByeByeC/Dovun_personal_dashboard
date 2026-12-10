import { createHash, randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import express, { type ErrorRequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identityMiddleware, internalActor, ownerActor, type Actor } from './application/security.js';
import { createWorkActivity, listWorkActivities, promoteWorkActivity, readWorkActivity } from './application/work-activities.js';
import { attachWorkAttempt, createWorkRequest, workBriefDigest } from './application/work-requests.js';
import { prisma } from './infrastructure/prisma.js';
import { HARNESS_FEATURE } from './node-agent/harness-protocol.js';
import { workRequestsRouter } from './routes/work-requests.js';

const now = () => new Date().toISOString();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
let actor: Actor;
let topicId: string;
let taskId: string;
let nodeId: string;
let locationId: string;

function request(overrides: Record<string, unknown> = {}) {
  return {
    requestId: randomUUID(),
    source: { kind: 'task', taskId },
    brief: { instruction: '整理验收结果', scope: '源任务', acceptance: '留一条记录' },
    target: { nodeId, locationId, harness: 'codex' },
    ...overrides,
  };
}

async function conversationSource(role: 'user' | 'assistant' = 'user') {
  const conversation = await prisma.conversation.create({ data: {} });
  const message = await prisma.message.create({ data: {
    conversationId: conversation.id, role, content: '请处理这一项', createdAt: now(),
  } });
  return { kind: 'conversation', conversationId: conversation.id, messageId: message.id } as const;
}

beforeEach(async () => {
  actor = { ...ownerActor, id: randomUUID() };
  const topic = await prisma.topic.create({ data: { name: '活动测试清单' } });
  topicId = topic.id;
  const task = await prisma.task.create({ data: { topicId, title: '活动测试任务' } });
  taskId = task.id;

  nodeId = randomUUID();
  locationId = randomUUID();
  const timestamp = now();
  await prisma.agentNode.create({ data: {
    id: nodeId, name: '合成电脑', tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: 'test',
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: timestamp,
    createdAt: timestamp, updatedAt: timestamp,
  } });
  const project = await prisma.project.create({ data: { name: '活动测试项目', createdAt: timestamp, updatedAt: timestamp } });
  await prisma.projectLocation.create({ data: {
    id: locationId, projectId: project.id, nodeId, path: '/tmp/work-activity-fixture', status: 'verified',
    verifiedAt: timestamp, createdAt: timestamp, updatedAt: timestamp,
  } });
});

afterEach(() => vi.unstubAllEnvs());

describe('work activities', () => {
  it('creates from a saved task, freezes its version and retains history after deletion', async () => {
    const payload = request();
    await expect(createWorkActivity(actor, { ...payload, briefHash: '0'.repeat(64) }))
      .rejects.toMatchObject({ code: 'BRIEF_HASH_MISMATCH' });
    const first = await createWorkActivity(actor, { ...payload, briefHash: workBriefDigest(payload.brief) });
    expect(first).toMatchObject({ sourceAvailable: true, sourceTaskId: taskId, replayed: false });
    expect(first.requests).toMatchObject([{
      tracking: 'activity', source: { revision: 1, title: '活动测试任务' },
      brief: payload.brief, attempts: [],
    }]);
    expect(await prisma.task.findUnique({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision: 1 });

    await prisma.task.update({ where: { id: taskId }, data: { title: '后来改名', revision: 2 } });
    const replay = await createWorkActivity(actor, payload);
    expect(replay).toMatchObject({ id: first.id, replayed: true, requests: first.requests });
    await expect(createWorkActivity(actor, { ...payload, brief: { instruction: '另一条交代' } }))
      .rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });

    await prisma.task.delete({ where: { id: taskId } });
    expect(await readWorkActivity(actor, first.id)).toMatchObject({ sourceAvailable: false, requests: first.requests });
    expect(await listWorkActivities(actor, { sourceTaskId: taskId })).toMatchObject({
      items: [{ id: first.id, sourceAvailable: false }],
    });
    await expect(createWorkActivity(actor, request())).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
  });

  it('rejects drafts, non-user messages, cross-chat IDs and archived task sources', async () => {
    const original = await conversationSource();
    const another = await conversationSource();
    const assistant = await conversationSource('assistant');
    for (const source of [
      { kind: 'task', taskId: randomUUID() },
      { ...original, messageId: randomUUID() },
      { ...original, messageId: another.messageId },
      assistant,
    ]) {
      await expect(createWorkActivity(actor, request({ source }))).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
    }
    await prisma.topic.update({ where: { id: topicId }, data: { archivedAt: now() } });
    await expect(createWorkActivity(actor, request())).rejects.toMatchObject({ code: 'SOURCE_ARCHIVED' });
    expect(await prisma.workRequest.count({ where: { ownerId: actor.id } })).toBe(0);
  });

  it('uses the exact saved chat message and its page scope, even if the conversation is later removed', async () => {
    const source = await conversationSource();
    const memory = await prisma.memory.create({ data: {
      topicId, identityId: 'work', kind: 'fact', title: '清单内附件', content: '合成内容', status: 'active',
      revision: 1, evidence: '[]', importance: 3, labels: '[]', origin: 'manual', createdAt: now(), updatedAt: now(),
    } });
    await prisma.agentRun.create({ data: {
      conversationId: source.conversationId, sourceUserMessageId: source.messageId, requestKey: randomUUID(), requestHash: 'hash',
      state: 'completed', contextJson: JSON.stringify({ schemaVersion: 3, scope: { kind: 'topic', topicId } }),
      modelMessagesJson: '[]', cursorJson: '{}', createdAt: now(), updatedAt: now(),
    } });
    const brief = { instruction: '处理聊天记录', memoryIds: [memory.id] };
    await expect(createWorkActivity(actor, request({ source: await conversationSource(), brief })))
      .rejects.toMatchObject({ code: 'SOURCE_SCOPE_MISMATCH' });
    const payload = request({ source, brief });
    const activity = await createWorkActivity(actor, payload);
    expect(activity.sourceTaskId).toBeNull();
    expect(activity.requests).toMatchObject([{
      source: { ...source, role: 'user', contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      brief: { attachments: [{ id: memory.id, revision: 1 }] },
    }]);
    expect((await listWorkActivities(actor, { sourceTaskId: taskId })).items).toEqual([]);
    expect((await listWorkActivities(actor, { sourceConversationId: source.conversationId, sourceMessageId: source.messageId })).items)
      .toMatchObject([{ id: activity.id }]);
    await prisma.conversation.delete({ where: { id: source.conversationId } });
    expect(await createWorkActivity(actor, payload)).toMatchObject({
      id: activity.id, replayed: true, sourceAvailable: false, requests: activity.requests,
    });
    await expect(createWorkActivity(actor, { ...payload, requestId: randomUUID() })).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
  });

  it('promotes the original group once while preserving hashes, attempts and direct POST replay', async () => {
    const payload = request();
    const first = await createWorkRequest(actor, payload);
    const followUp = await createWorkRequest(actor, request({ previousRequestId: first.id }));
    const session = await prisma.harnessSession.create({ data: {
      id: randomUUID(), nodeId, harness: 'codex', activeNodeId: nodeId, locationId, projectName: '活动测试项目',
      startCommandId: randomUUID(), cwd: '/tmp/work-activity-fixture', status: 'creating', createdAt: now(), updatedAt: now(),
    } });
    const command = await prisma.harnessCommand.create({ data: {
      sessionId: session.id, commandId: randomUUID(), payload: '{}', status: 'accepted', createdAt: now(), expiresAt: now(),
    } });
    const attachment = { sessionId: session.id, commandId: command.commandId };
    await attachWorkAttempt(actor, first.id, attachment);
    const before = await prisma.workRequest.findUniqueOrThrow({ where: { id: first.id }, include: { attempts: true } });
    const counts = await Promise.all([prisma.harnessSession.count(), prisma.harnessCommand.count(), prisma.workActivityReview.count()]);

    expect((await listWorkActivities(actor)).items).toEqual([]);
    await expect(readWorkActivity(actor, first.id)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    const [promoted, replay] = await Promise.all([
      promoteWorkActivity(actor, followUp.id), promoteWorkActivity(actor, first.id),
    ]);
    expect(promoted).toMatchObject({ id: first.id, replayed: false, createdAt: before.createdAt, groupId: first.groupId });
    expect(replay).toMatchObject({ id: first.id, replayed: true });
    expect(promoted.requests.map((row) => row.id)).toEqual([first.id, followUp.id]);
    expect(promoted.requests[0].attempts).toMatchObject([{ id: before.attempts[0].id, ...attachment }]);
    expect(promoted.requests[0].attempts[0]).not.toHaveProperty('receipt');
    expect((await listWorkActivities(actor)).items).toHaveLength(1);
    expect(await createWorkRequest(actor, payload)).toMatchObject({ id: first.id, replayed: true, requestHash: before.requestHash });
    expect(await attachWorkAttempt(actor, first.id, attachment)).toMatchObject({ attemptReplayed: true });
    await expect(attachWorkAttempt(actor, followUp.id, { sessionId: session.id }))
      .rejects.toMatchObject({ code: 'ACTIVITY_ATTEMPT_REQUIRES_DISPATCH' });
    expect(await prisma.workRequest.findUniqueOrThrow({ where: { id: first.id }, include: { attempts: true } }))
      .toEqual({ ...before, tracking: 'activity' });
    expect(await Promise.all([prisma.harnessSession.count(), prisma.harnessCommand.count(), prisma.workActivityReview.count()])).toEqual(counts);
    expect(await prisma.task.findUnique({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision: 1 });
  });

  it('keeps owner and exact source boundaries even for pre-existing mixed-source groups', async () => {
    const source = await conversationSource();
    const otherOwner = { ...actor, id: randomUUID() };
    const root = await createWorkRequest(actor, request());
    await expect(createWorkRequest(actor, request({ source, previousRequestId: root.id })))
      .rejects.toMatchObject({ code: 'WORK_SOURCE_MISMATCH' });
    const chat = await createWorkRequest(actor, request({ source }));
    const foreign = await createWorkRequest(otherOwner, request());
    // Reproduce rows that stage 2 could already have persisted.
    await prisma.workRequest.update({ where: { id: chat.id }, data: { groupId: root.groupId, previousRequestId: root.id } });
    await prisma.workRequest.update({ where: { id: foreign.id }, data: { groupId: root.groupId } });

    await expect(promoteWorkActivity(actor, foreign.id)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    const activity = await promoteWorkActivity(actor, root.id);
    expect(activity.requests).toMatchObject([{ id: root.id }]);
    await expect(readWorkActivity(actor, chat.id)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    const chatActivity = await promoteWorkActivity(actor, chat.id);
    expect(chatActivity.requests).toMatchObject([{ id: chat.id, previousRequestId: null }]);
    expect((await listWorkActivities(actor)).items).toHaveLength(2);
    expect((await listWorkActivities(otherOwner)).items).toEqual([]);
    await expect(listWorkActivities(internalActor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('pages groups by a stable creation tuple, including ties and interleaved request versions', async () => {
    const root = await createWorkRequest(actor, request());
    const version = await createWorkRequest(actor, request({ previousRequestId: root.id }));
    const second = await createWorkActivity(actor, request());
    const last = await createWorkActivity(actor, request());
    await promoteWorkActivity(actor, root.id);
    await prisma.workRequest.updateMany({
      where: { id: { in: [root.id, second.id, last.id] } },
      data: { createdAt: '2026-01-01T00:00:00.000Z' },
    });
    await prisma.workRequest.update({
      where: { id: version.id }, data: { createdAt: '2026-01-02T00:00:00.000Z' },
    });
    const firstPage = await listWorkActivities(actor, { sourceTaskId: taskId, limit: 1 });
    const secondPage = await listWorkActivities(actor, { sourceTaskId: taskId, limit: 1, cursor: firstPage.nextCursor });
    const lastPage = await listWorkActivities(actor, { sourceTaskId: taskId, limit: 1, cursor: secondPage.nextCursor });
    expect(lastPage.nextCursor).toBeNull();
    expect([firstPage, secondPage, lastPage].flatMap(({ items }) => items.map(({ id }) => id)))
      .toEqual([root.id, second.id, last.id].sort().reverse());
    await expect(listWorkActivities(actor, { cursor: firstPage.nextCursor })).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
  });
});

const routerApp = express();
routerApp.use('/api/v1', identityMiddleware, workRequestsRouter);
const renderError: ErrorRequestHandler = (error, _req, res, _next) => {
  res.status(error.status ?? error.statusCode ?? 500).json({ code: error.code });
};
routerApp.use(renderError);

// Exercise the actual router and identity middleware without any listener.
function queryActivities(headers: IncomingMessage['headers'] = {}, input?: { path: string; body: unknown }) {
  return new Promise<{ status: number; body: unknown }>((resolve) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = input ? 'POST' : 'GET';
    req.url = input?.path ?? '/api/v1/work-activities';
    req.headers = { host: 'localhost', ...headers };
    if (input) Object.assign(req, { body: input.body });
    const res = new ServerResponse(req);
    res.end = ((body: string) => {
      socket.destroy();
      resolve({ status: res.statusCode, body: JSON.parse(body) as unknown });
      return res;
    }) as typeof res.end;
    routerApp(req, res);
  });
}

it('mounts the ordinary API behind authenticated owner identity and refuses bound desktops', async () => {
  const sessionToken = randomUUID();
  const tokenHash = digest(sessionToken);
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  await prisma.localSession.create({ data: { id: randomUUID(), tokenHash, csrfHash: digest(digest(`csrf:${sessionToken}`)), expiresAt, createdAt: now() } });
  const connectionToken = randomUUID();
  await prisma.connection.create({ data: {
    tokenHash: digest(connectionToken), name: '活动测试连接', host: 'codex', topicIds: '[]',
    includeInbox: true, autoActions: '[]', status: 'active', createdAt: now(), updatedAt: now(),
  } });

  expect(await queryActivities()).toMatchObject({ status: 401, body: { code: 'AUTH_REQUIRED' } });
  expect(await queryActivities({ authorization: `Bearer ${connectionToken}` })).toMatchObject({
    status: 403, body: { code: 'FORBIDDEN' },
  });
  const cookie = `dovun_session=${sessionToken}`;
  const auth = { cookie, 'x-csrf-token': digest(`csrf:${sessionToken}`) };
  expect(await queryActivities({ cookie })).toMatchObject({ status: 200, body: { data: { items: [], nextCursor: null } } });
  const create = { path: '/api/v1/work-activities', body: request() };
  expect(await queryActivities({ cookie }, create)).toMatchObject({ status: 403, body: { code: 'CSRF_REQUIRED' } });
  expect(await queryActivities(auth, create)).toMatchObject({ status: 200, body: { data: { sourceTaskId: taskId } } });
  const original = await createWorkRequest(ownerActor, request());
  const promote = { path: `/api/v1/work-activities/${original.id}/promote`, body: {} };
  expect(await queryActivities(auth, promote)).toMatchObject({ status: 200, body: { data: { id: original.id, replayed: false } } });
  vi.stubEnv('DOVUN_SYNC_URL', 'http://127.0.0.1:1');
  vi.stubEnv('DOVUN_SYNC_TOKEN', 'synthetic-unused-replica-token');
  expect(await queryActivities({ cookie })).toMatchObject({ status: 409, body: { code: 'WORK_ACTIVITY_LOCAL_ONLY' } });
  expect(await queryActivities(auth, { ...create, body: request() })).toMatchObject({
    status: 409, body: { code: 'WORK_ACTIVITY_LOCAL_ONLY' },
  });
});
