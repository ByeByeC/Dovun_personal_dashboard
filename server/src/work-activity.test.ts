import { createHash, randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import express, { type ErrorRequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identityMiddleware, internalActor, ownerActor, type Actor } from './application/security.js';
import { createWorkActivity, listWorkActivities, promoteWorkActivity, readWorkActivity, readWorkActivityLegacyHistory } from './application/work-activities.js';
import { attachWorkAttempt, createWorkRequest, workBriefDigest, workDispatchText } from './application/work-requests.js';
import { HandoffService } from './application/handoff.js';
import { RunService } from './application/runs.js';
import { readHarnessSession } from './application/harness-sessions.js';
import { taskActivity } from './application/task-activity.js';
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
    const commandId = randomUUID();
    const command = await prisma.harnessCommand.create({ data: {
      sessionId: session.id, commandId,
      payload: JSON.stringify({ commandId, operation: 'send', text: workDispatchText(payload.brief), expectedEpoch: session.epoch }),
      status: 'accepted', createdAt: now(), expiresAt: now(),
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
function queryActivities(headers: IncomingMessage['headers'] = {}, input?: { path: string; body?: unknown }) {
  return new Promise<{ status: number; body: unknown }>((resolve) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = input?.body === undefined ? 'GET' : 'POST';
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
  const history = { path: `/api/v1/work-activities/${original.id}/legacy-history` };
  expect(await queryActivities({ cookie }, history)).toMatchObject({ status: 200, body: { data: { rounds: [], legacy: [] } } });
  expect(await queryActivities({ authorization: `Bearer ${connectionToken}` }, history)).toMatchObject({ status: 403 });
  vi.stubEnv('DOVUN_SYNC_URL', 'http://127.0.0.1:1');
  vi.stubEnv('DOVUN_SYNC_TOKEN', 'synthetic-unused-replica-token');
  // Environment-only sync config has no verified workspace identity, so every work-record
  // entry fails closed until a real binding exists. A real binding allows reads only.
  expect(await queryActivities({ cookie })).toMatchObject({ status: 409, body: { code: 'WORK_BINDING_INVALID' } });
  expect(await queryActivities({ cookie }, history)).toMatchObject({ status: 409, body: { code: 'WORK_BINDING_INVALID' } });
  expect(await queryActivities(auth, { ...create, body: request() })).toMatchObject({
    status: 409, body: { code: 'WORK_BINDING_INVALID' },
  });
});


it('reads mixed history from old records without reconciling or writing them', async () => {
  const activity = await createWorkActivity(actor, request());
  const chat = await createWorkActivity(actor, request({ source: await conversationSource() }));
  const time = { createdAt: now(), updatedAt: now() };
  const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
  const ownHandoff = await prisma.handoff.create({ data: {
    taskId, provider: 'codex', mode: 'local', status: 'running', instruction: '旧交代',
    inputSnapshot: JSON.stringify({ task }), inputHash: 'handoff-hash', ...time,
  } });
  const oldRun = await prisma.run.create({ data: {
    handoffId: ownHandoff.id, mode: 'local', provider: 'codex', status: 'returned',
    resultJson: JSON.stringify({ summary: '旧运行结果' }), ...time,
  } });
  const active = await prisma.run.create({ data: {
    handoffId: ownHandoff.id, mode: 'local', provider: 'codex', status: 'running', continuationOf: oldRun.id, ...time,
  } });
  const artifact = await prisma.artifact.create({ data: {
    runId: oldRun.id, kind: 'text', name: '旧产物', hash: 'synthetic-hash', content: 'fixture-body', createdAt: now(),
  } });
  const review = await prisma.handoffReview.create({ data: {
    handoffId: ownHandoff.id, runId: oldRun.id, decision: 'reject', comment: '原打回说明', taskRevision: task.revision, createdAt: now(),
  } });
  const foreignTask = await prisma.task.create({ data: { title: '无关任务' } });
  const otherHandoff = await prisma.handoff.create({ data: {
    taskId: foreignTask.id, provider: 'codex', mode: 'manual', instruction: '无关交代',
    inputSnapshot: JSON.stringify({ task: foreignTask }), inputHash: 'unrelated-hash', ...time,
  } });
  const round = await prisma.orchestration.create({ data: {
    taskId, round: 1, projectId: 'fixture-project', integrationBranch: 'fixture/history', status: 'accepted', acceptanceNote: '原编排验收', ...time,
  } });
  const step = await prisma.orchestrationStep.create({ data: {
    orchestrationId: round.id, kind: 'develop', position: 1, resultCommit: 'old-commit', status: 'succeeded', ...time,
  } });
  const job = await prisma.nodeJob.create({ data: {
    nodeId, orchestrationId: round.id, stepId: step.id, dispatchKey: randomUUID(), kind: 'run',
    status: 'succeeded', payloadJson: '{}', ...time,
  } });
  const native = await prisma.harnessSession.create({ data: {
    id: randomUUID(), nodeId, harness: 'codex', locationId, projectName: '旧原生会话',
    startCommandId: randomUUID(), status: 'ready', threadId: 'legacy-thread', ...time,
  } });
  const change = await prisma.changeRecord.create({ data: {
    entityType: 'task', entityId: taskId, operation: 'update', source: 'user',
    beforeSnapshot: JSON.stringify({ ...task, title: '改名前任务' }), afterSnapshot: JSON.stringify(task), createdAt: now(),
  } });
  const stored = () => prisma.$transaction([
    prisma.task.findUnique({ where: { id: taskId } }),
    prisma.handoff.findUnique({ where: { id: ownHandoff.id }, include: { runs: { include: { events: true, artifacts: true } }, reviews: true } }),
    prisma.orchestration.findUnique({ where: { id: round.id }, include: { steps: true, events: true } }),
    prisma.nodeJob.findMany({ where: { orchestrationId: round.id } }),
    prisma.harnessSession.findUnique({ where: { id: native.id } }),
    prisma.harnessCommand.count(),
    prisma.workRequest.findMany({ where: { ownerId: actor.id }, include: { attempts: true, reviews: true, artifacts: true } }),
    prisma.changeRecord.count(),
  ]);
  const before = await stored();
  const reconcile = vi.spyOn(RunService.prototype, 'reconcile').mockRejectedValue(new Error('unexpected reconcile'));
  const getRun = vi.spyOn(RunService.prototype, 'get').mockRejectedValue(new Error('unexpected live run read'));
  try {
    const history = await readWorkActivityLegacyHistory(actor, activity.id);
    expect(history.rounds).toMatchObject([{
      id: round.id, originKind: 'orchestration', status: 'accepted', acceptanceNote: '原编排验收',
      steps: [{ id: step.id, resultCommit: 'old-commit', jobs: [{ id: job.id, status: 'succeeded' }] }],
    }]);
    expect(history.legacy).toHaveLength(1);
    expect(history.legacy[0]).toMatchObject({ id: ownHandoff.id, originKind: 'handoff' });
    expect(history.legacy[0].runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: oldRun.id, originKind: 'run', status: 'returned', summary: '旧运行结果' }),
      expect.objectContaining({ id: active.id, originKind: 'run', status: 'running', summary: null }),
    ]));
    expect(JSON.stringify(history)).not.toContain(otherHandoff.id);
    expect(JSON.stringify(history)).not.toContain(native.id);
    expect(history.legacy[0].runs.find((run) => run.id === active.id)).not.toHaveProperty('review');

    expect(await new HandoffService().get(actor, ownHandoff.id)).toMatchObject({ reviews: [review] });
    expect(await new RunService().artifacts(actor, oldRun.id)).toMatchObject([{ id: artifact.id, runId: oldRun.id }]);
    const session = await readHarnessSession(native.id);
    expect(session).toMatchObject({ id: native.id, status: 'ready', threadId: 'legacy-thread' });
    expect(session).not.toHaveProperty('review');
    expect(await taskActivity(actor, taskId)).toEqual(expect.arrayContaining([expect.objectContaining({ id: change.id })]));

    await expect(readWorkActivityLegacyHistory({ ...actor, id: randomUUID() }, activity.id)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    await expect(readWorkActivityLegacyHistory({ ...actor, topicIds: [] }, activity.id)).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(readWorkActivityLegacyHistory(actor, chat.id)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_SOURCE_UNAVAILABLE' });
    expect(await stored()).toEqual(before);
    expect(reconcile).not.toHaveBeenCalled();
    expect(getRun).not.toHaveBeenCalled();
  } finally {
    reconcile.mockRestore();
    getRun.mockRestore();
  }
  await prisma.task.update({ where: { id: taskId }, data: { deletedAt: now() } });
  await expect(readWorkActivityLegacyHistory(actor, activity.id)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_SOURCE_UNAVAILABLE' });
});
