import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import supertest from 'supertest';
import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { HARNESS_FEATURE } from './node-agent/harness-protocol.js';
import { receiptFromHarness, workBriefDigest, type WorkReceipt } from './application/work-requests.js';
import { appKnowledge } from './agent/app-knowledge.js';

const api = (path: string) => `/api/v1${path}`;
let topicId = '';
let taskId = '';
let nodeId = '';
let projectId = '';
let locationId = '';
let connectionId = '';
const sessionIds: string[] = [];
const now = () => new Date().toISOString();
let sequence = 0;
const requestId = () => `wr-${Date.now()}-${++sequence}`;

function body(overrides: Record<string, unknown> = {}) {
  return {
    requestId: requestId(),
    source: { kind: 'task', taskId },
    brief: { instruction: '实现一个可验证的测试功能', scope: '只改测试夹具', acceptance: '测试通过' },
    target: { nodeId, locationId, harness: 'codex' },
    ...overrides,
  };
}

async function createSession(overrides: Record<string, unknown> = {}) {
  const id = `wr-session-${randomUUID()}`;
  sessionIds.push(id);
  await prisma.harnessSession.create({ data: {
    id, nodeId, harness: 'codex', activeNodeId: nodeId, locationId, projectName: '工作请求测试项目',
    startCommandId: `start-${id}`, cwd: '/tmp/work-request-project', status: 'creating',
    createdAt: now(), updatedAt: now(), ...overrides,
  } as never });
  return id;
}

async function addCommand(sessionId: string, overrides: Record<string, unknown> = {}) {
  const commandId = `cmd-${randomUUID()}`;
  await prisma.harnessCommand.create({ data: {
    sessionId, commandId, payload: JSON.stringify({ commandId, operation: 'send', text: '执行', expectedEpoch: 1 }),
    status: 'queued', createdAt: now(), expiresAt: new Date(Date.now() + 30_000).toISOString(), ...overrides,
  } });
  return commandId;
}

beforeEach(async () => {
  const topic = await ownerRequest(app).post('/api/topics').send({ name: `工作请求-${randomUUID()}` });
  expect(topic.status).toBe(200);
  topicId = topic.body.data.id;
  const task = await ownerRequest(app).post('/api/tasks').send({ topicId, title: '原始任务标题', description: '原始任务说明' });
  expect(task.status).toBe(200);
  taskId = task.body.data.id;

  nodeId = `wr-node-${randomUUID()}`;
  projectId = `wr-project-${randomUUID()}`;
  locationId = `wr-location-${randomUUID()}`;
  const timestamp = now();
  await prisma.agentNode.create({ data: {
    id: nodeId, name: '工作请求测试电脑', tokenHash: `token-${nodeId}`, status: 'active', platform: 'darwin', version: 'test',
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: timestamp, createdAt: timestamp, updatedAt: timestamp,
  } });
  await prisma.project.create({ data: { id: projectId, name: '工作请求测试项目', createdAt: timestamp, updatedAt: timestamp } });
  await prisma.projectLocation.create({ data: {
    id: locationId, projectId, nodeId, path: '/tmp/work-request-project', status: 'verified', verifiedAt: timestamp,
    createdAt: timestamp, updatedAt: timestamp,
  } });
});

afterEach(async () => {
  await prisma.workArtifactReference.deleteMany({});
  await prisma.workActivityReview.deleteMany({});
  await prisma.workAttempt.deleteMany({});
  // A rework chain references an earlier request; remove the newest links before the roots.
  for (;;) {
    const linked = await prisma.workRequest.count({ where: { previousRequestId: { not: null } } });
    if (!linked) break;
    await prisma.workRequest.deleteMany({ where: { previousRequestId: { not: null } } });
  }
  await prisma.workRequest.deleteMany({});
  if (sessionIds.length) {
    await prisma.harnessCommand.deleteMany({ where: { sessionId: { in: sessionIds } } });
    await prisma.harnessSession.deleteMany({ where: { id: { in: sessionIds } } });
    sessionIds.length = 0;
  }
  await prisma.memory.deleteMany({ where: { topicId } });
  await prisma.projectLocation.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.agentNode.deleteMany({ where: { id: nodeId } });
  if (connectionId) {
    await prisma.requestReceipt.deleteMany({ where: { actorId: `connection:${connectionId}` } });
    await prisma.proposal.deleteMany({ where: { actorId: `connection:${connectionId}` } });
    await prisma.connection.deleteMany({ where: { id: connectionId } }); connectionId = '';
  }
  await prisma.task.deleteMany({ where: { topicId } });
  await prisma.topic.deleteMany({ where: { id: topicId } });
});

describe('work request creation and frozen briefs', () => {
  it('creates an owner-only direct request without creating an activity or task change', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ tracking: 'direct', previousRequestId: null, review: null });
    expect(created.body.data.receipt.status).toBe('received');
    expect(created.body.data.brief).toMatchObject({ instruction: '实现一个可验证的测试功能', scope: '只改测试夹具', acceptance: '测试通过' });
    expect(created.body.data.brief.attachments).toEqual([]);
    expect(created.body.data.source).toMatchObject({ kind: 'task', taskId, revision: 1, title: '原始任务标题' });
    expect(created.body.data.source.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(created.body.data.target).toMatchObject({ kind: 'project', nodeId, locationId, path: '/tmp/work-request-project', harness: 'codex' });

    const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(task.status).toBe('todo');
    expect(task.revision).toBe(1);
    expect(await prisma.workRequest.count()).toBe(1);
    expect(await prisma.workActivityReview.count()).toBe(0);
    // A direct record is not a visible activity and has no task/list row of its own.
    expect(await prisma.task.count({ where: { topicId } })).toBe(1);
  });

  it('freezes a chat message and resolves explicit attachments from the saved page topic', async () => {
    const conversationId = `wr-conversation-${randomUUID()}`;
    const messageId = `wr-message-${randomUUID()}`;
    const runId = `wr-run-${randomUUID()}`;
    const memory = await prisma.memory.create({ data: {
      id: `wr-memory-${randomUUID()}`, identityId: 'work', topicId, kind: 'fact', title: '聊天附件记忆',
      content: '从当前清单选择的记忆', status: 'active', revision: 1, evidence: '[]', importance: 3,
      labels: '[]', origin: 'manual', createdAt: now(), updatedAt: now(),
    } });
    try {
      await prisma.conversation.create({ data: { id: conversationId, createdAt: now(), updatedAt: now() } });
      await prisma.message.create({ data: { id: messageId, conversationId, role: 'user', content: '请把这件事交给电脑执行', createdAt: now() } });
      await prisma.agentRun.create({ data: {
        id: runId, conversationId, sourceUserMessageId: messageId, requestKey: `wr-request-${randomUUID()}`, requestHash: 'hash',
        state: 'completed', contextJson: JSON.stringify({ schemaVersion: 3, scope: { kind: 'topic', topicId } }),
        modelMessagesJson: '[]', cursorJson: '{}', createdAt: now(), updatedAt: now(),
      } });
      const created = await ownerRequest(app).post(api('/work-requests')).send(body({
        source: { kind: 'conversation', conversationId, messageId },
        brief: { instruction: '按聊天里的要求执行', scope: '当前清单', acceptance: '结果可核对', memoryIds: [memory.id] },
      }));
      expect(created.status).toBe(200);
      expect(created.body.data.source).toMatchObject({ kind: 'conversation', conversationId, messageId, role: 'user' });
      expect(created.body.data.source.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(created.body.data.brief.attachments).toHaveLength(1);
      expect(created.body.data.sourceTaskId).toBeNull();
    } finally {
      await prisma.workRequest.deleteMany({ where: { sourceMessageId: messageId } });
      await prisma.agentRun.deleteMany({ where: { id: runId } });
      await prisma.message.deleteMany({ where: { id: messageId } });
      await prisma.conversation.deleteMany({ where: { id: conversationId } });
    }
  });

  it('keeps permanent task deletion working after a dispatch record', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    const trashed = await ownerRequest(app).delete(`/api/tasks/${taskId}`);
    expect(trashed.status).toBe(200);
    const deleted = await ownerRequest(app).delete(`/api/trash/tasks/${taskId}/permanent`);
    expect(deleted.status).toBe(200);
    expect(await prisma.task.findUnique({ where: { id: taskId } })).toBeNull();
    const kept = await ownerRequest(app).get(api(`/work-requests/${created.body.data.id}`));
    expect(kept.status).toBe(200);
    expect(kept.body.data.source).toMatchObject({ taskId, title: '原始任务标题' });
    expect(await prisma.workRequest.count()).toBe(1);
  });

  it('replays an identical requestId and rejects different content under the same id', async () => {
    const payload = body();
    const first = await ownerRequest(app).post(api('/work-requests')).send(payload);
    expect(first.status).toBe(200);
    const replay = await ownerRequest(app).post(api('/work-requests')).send(payload);
    expect(replay.status).toBe(200);
    expect(replay.body.data.id).toBe(first.body.data.id);
    expect(replay.body.data.replayed).toBe(true);
    expect(await prisma.workRequest.count()).toBe(1);

    const conflict = await ownerRequest(app).post(api('/work-requests'))
      .send({ ...payload, brief: { ...payload.brief, instruction: '换了内容' } });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('REQUEST_CONFLICT');
    expect(await prisma.workRequest.count()).toBe(1);
  });

  it('keeps the first frozen source when the task changes later', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    const originalHash = created.body.data.source.contentHash;

    const updated = await ownerRequest(app).patch(`/api/tasks/${taskId}`).send({ title: '后来改过的标题', description: '后来改过的说明' });
    expect(updated.status).toBe(200);
    expect(updated.body.data.revision).toBe(2);

    const read = await ownerRequest(app).get(api(`/work-requests/${created.body.data.id}`));
    expect(read.status).toBe(200);
    expect(read.body.data.source).toMatchObject({ revision: 1, title: '原始任务标题' });
    expect(read.body.data.source.contentHash).toBe(originalHash);
    expect(read.body.data.brief.instruction).toBe('实现一个可验证的测试功能');
    expect(read.body.data.briefHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects a mismatched client brief hash instead of trusting it', async () => {
    const brief = { instruction: '实现一个可验证的测试功能', scope: '只改测试夹具', acceptance: '测试通过' };
    const good = await ownerRequest(app).post(api('/work-requests')).send(body({ brief, briefHash: workBriefDigest(brief) }));
    expect(good.status).toBe(200);
    const bad = await ownerRequest(app).post(api('/work-requests'))
      .send(body({ requestId: requestId(), brief, briefHash: '0'.repeat(64) }));
    expect(bad.status).toBe(409);
    expect(bad.body.code).toBe('BRIEF_HASH_MISMATCH');
  });

  it('rejects secret fields and permission elevation before persisting anything', async () => {
    const secret = await ownerRequest(app).post(api('/work-requests'))
      .send(body({ brief: { instruction: 'x', scope: 'y', acceptance: 'z', apiKey: 'sk-test' } }));
    expect(secret.status).toBe(400);
    expect(secret.body.code).toBe('SECRET_FIELD');

    const elevated = await ownerRequest(app).post(api('/work-requests'))
      .send(body({ target: { nodeId, locationId, harness: 'codex', advancedPermissions: true } }));
    expect(elevated.status).toBe(400);
    expect(elevated.body.code).toBe('PERMISSION_ESCALATION');
    expect(await prisma.workRequest.count()).toBe(0);
  });

  it('rejects an attachment that was retired before the dispatch', async () => {
    const memory = await prisma.memory.create({ data: {
      id: `wr-memory-${randomUUID()}`, identityId: 'work', topicId, kind: 'fact', title: '会被撤回的记忆',
      content: '这条记忆不能进入已发出的交代', status: 'retired', revision: 1, evidence: '[]', importance: 3,
      labels: '[]', origin: 'manual', createdAt: now(), updatedAt: now(),
    } });
    const rejected = await ownerRequest(app).post(api('/work-requests'))
      .send(body({ brief: { instruction: '使用附件', scope: '', acceptance: '', memoryIds: [memory.id] } }));
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('SOURCE_UNAVAILABLE');
    expect(await prisma.workRequest.count()).toBe(0);
  });

  it('freezes only the requested attachments and does not copy an entire list', async () => {
    const memory = await prisma.memory.create({ data: {
      id: `wr-memory-${randomUUID()}`, identityId: 'work', topicId, kind: 'fact', title: '明确附件',
      content: '只有被明确选择的记忆进入交代', status: 'active', revision: 1, evidence: '[]', importance: 3,
      labels: '[]', origin: 'manual', createdAt: now(), updatedAt: now(),
    } });
    const created = await ownerRequest(app).post(api('/work-requests'))
      .send(body({ brief: { instruction: '使用附件', scope: '', acceptance: '', memoryIds: [memory.id] } }));
    expect(created.status).toBe(200);
    expect(created.body.data.brief.attachments).toHaveLength(1);
    expect(created.body.data.brief.attachments[0]).toMatchObject({ type: 'memory', id: memory.id, revision: 1 });
    expect(created.body.data.brief.attachments[0]).not.toHaveProperty('content');
  });

  it('creates a rework group member without overwriting the original request', async () => {
    const first = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(first.status).toBe(200);
    const updated = await ownerRequest(app).patch(`/api/tasks/${taskId}`).send({ title: '返工后的标题' });
    expect(updated.status).toBe(200);
    const second = await ownerRequest(app).post(api('/work-requests')).send(body({
      previousRequestId: first.body.data.id,
      brief: { instruction: '按意见返工', scope: '只改测试夹具', acceptance: '返工后测试通过' },
    }));
    expect(second.status).toBe(200);
    expect(second.body.data.groupId).toBe(first.body.data.groupId);
    expect(second.body.data.previousRequestId).toBe(first.body.data.id);
    expect(second.body.data.source.revision).toBe(2);
    const original = await ownerRequest(app).get(api(`/work-requests/${first.body.data.id}`));
    expect(original.body.data.source.revision).toBe(1);
    expect(original.body.data.brief.instruction).toBe('实现一个可验证的测试功能');
  });

  it('rejects a missing rework predecessor', async () => {
    const rejected = await ownerRequest(app).post(api('/work-requests'))
      .send(body({ previousRequestId: 'missing-request' }));
    expect(rejected.status).toBe(404);
    expect(rejected.body.code).toBe('PREVIOUS_REQUEST_NOT_FOUND');
  });

  it('rejects unverified locations, offline computers and unsupported harnesses', async () => {
    await prisma.projectLocation.update({ where: { id: locationId }, data: { status: 'pending' } });
    const unverified = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(unverified.status).toBe(409);
    expect(unverified.body.code).toBe('LOCATION_UNVERIFIED');
    await prisma.projectLocation.update({ where: { id: locationId }, data: { status: 'verified' } });

    await prisma.agentNode.update({ where: { id: nodeId }, data: { lastSeenAt: new Date(Date.now() - 10 * 60_000).toISOString() } });
    const offline = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(offline.status).toBe(409);
    expect(offline.body.code).toBe('NODE_OFFLINE');
    await prisma.agentNode.update({ where: { id: nodeId }, data: { lastSeenAt: now() } });

    const unsupported = await ownerRequest(app).post(api('/work-requests'))
      .send(body({ target: { nodeId, locationId, harness: 'claude' } }));
    expect(unsupported.status).toBe(409);
    expect(unsupported.body.code).toBe('HARNESS_UNSUPPORTED');

    await prisma.project.update({ where: { id: projectId }, data: { archivedAt: now() } });
    const archived = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(archived.status).toBe(409);
    expect(archived.body.code).toBe('PROJECT_ARCHIVED');
    await prisma.project.update({ where: { id: projectId }, data: { archivedAt: null } });
  });
});

describe('owner-only boundary and external MCP isolation', () => {
  it('rejects an external connection dispatching or reading a work request', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    const connection = await ownerRequest(app).post(api('/connections')).send({
      name: 'work-request-external', host: 'codex', topicIds: [topicId], includeInbox: true,
    });
    expect(connection.status).toBe(200);
    connectionId = connection.body.data.id;
    const token = connection.body.data.token as string;

    const dispatch = await supertest(app).post(api('/work-requests')).set('Authorization', `Bearer ${token}`).send(body());
    expect(dispatch.status).toBe(403);
    expect(dispatch.body.code).toBe('FORBIDDEN');

    const read = await supertest(app).get(api(`/work-requests/${created.body.data.id}`)).set('Authorization', `Bearer ${token}`);
    expect(read.status).toBe(403);
    expect(await prisma.workRequest.count()).toBe(1);
  });

  it('keeps external business approvals pending while a work request is recorded', async () => {
    const connection = await ownerRequest(app).post(api('/connections')).send({
      name: 'work-request-approval', host: 'codex', topicIds: [topicId], includeInbox: true, autoActions: [],
    });
    expect(connection.status).toBe(200);
    connectionId = connection.body.data.id;
    const token = connection.body.data.token as string;
    const submitted = await supertest(app).post(api('/commands')).set('Authorization', `Bearer ${token}`).send({
      requestId: `wr-external-${randomUUID()}`,
      commands: [{ kind: 'task.update', targetId: taskId, expectedRevision: 1, input: { title: '外部连接想改的标题' } }],
    });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.status).toBe('pending_approval');
    expect(submitted.body.data.proposalId).toBeTruthy();

    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(task.title).toBe('原始任务标题');
    expect(task.revision).toBe(1);
    const proposal = await prisma.proposal.findUniqueOrThrow({ where: { id: submitted.body.data.proposalId } });
    expect(proposal.result).toBeNull();
    expect(proposal.status).toBe('pending');
  });

  it('does not turn a completed Harness receipt into task completion or acceptance', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    const session = await createSession();
    const commandId = await addCommand(session, { status: 'accepted' });
    const attached = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session, commandId });
    expect(attached.status).toBe(200);
    expect(attached.body.data.receipt.status).toBe('accepted');
    expect(attached.body.data.review).toBeNull();

    const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(task.status).toBe('todo');
    expect(task.revision).toBe(1);
    expect(await prisma.workActivityReview.count()).toBe(0);
  });
});

describe('unified receipts projected from Harness facts', () => {
  it('moves through waiting, accepted, expired and unknown without writing a work status', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    const id = created.body.data.id as string;
    const session = await createSession();
    const commandId = await addCommand(session);

    const waiting = await ownerRequest(app).post(api(`/work-requests/${id}/attempts`)).send({ sessionId: session, commandId });
    expect(waiting.status).toBe(200);
    expect(waiting.body.data.receipt).toMatchObject({ status: 'waiting_device', commandId, commandStatus: 'queued' });

    const before = await prisma.workRequest.findUniqueOrThrow({ where: { id } });
    await prisma.harnessCommand.update({ where: { sessionId_commandId: { sessionId: session, commandId } }, data: { status: 'accepted' } });
    const accepted = await ownerRequest(app).get(api(`/work-requests/${id}/receipt`));
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.receipt).toMatchObject({ status: 'accepted', commandId });
    expect(accepted.body.data.receipt).not.toHaveProperty('taskStatus');

    await prisma.harnessCommand.update({ where: { sessionId_commandId: { sessionId: session, commandId } }, data: { status: 'expired', error: '过期' } });
    const expired = await ownerRequest(app).get(api(`/work-requests/${id}/receipt`));
    expect(expired.body.data.receipt).toMatchObject({ status: 'expired', commandId });
    const after = await prisma.workRequest.findUniqueOrThrow({ where: { id } });
    expect(after.briefJson).toBe(before.briefJson);
    expect(after.createdAt).toBe(before.createdAt);

    await prisma.harnessCommand.update({ where: { sessionId_commandId: { sessionId: session, commandId } }, data: { status: 'unknown', error: '断线' } });
    const unknown = await ownerRequest(app).get(api(`/work-requests/${id}/receipt`));
    expect(unknown.body.data.receipt.status).toBe('unknown');
  });

  it('is idempotent when the same command is attached twice and rejects cross-request reuse', async () => {
    const first = await ownerRequest(app).post(api('/work-requests')).send(body());
    const second = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession();
    const commandId = await addCommand(session);
    const one = await ownerRequest(app).post(api(`/work-requests/${first.body.data.id}/attempts`)).send({ sessionId: session, commandId });
    expect(one.status).toBe(200);
    const again = await ownerRequest(app).post(api(`/work-requests/${first.body.data.id}/attempts`)).send({ sessionId: session, commandId });
    expect(again.status).toBe(200);
    expect(again.body.data.attemptReplayed).toBe(true);
    expect(again.body.data.attempts).toHaveLength(1);
    const conflict = await ownerRequest(app).post(api(`/work-requests/${second.body.data.id}/attempts`)).send({ sessionId: session, commandId });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('ATTEMPT_CONFLICT');
    expect(await prisma.workAttempt.count()).toBe(1);
  });

  it('rejects a session that is not on the frozen target', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession({ locationId: 'another-location' });
    const rejected = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session });
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('HARNESS_TARGET_MISMATCH');
  });

  it('projects every Harness terminal state and ignores an old epoch', () => {
    const session = { id: 's', epoch: 2, status: 'ready', error: null, updatedAt: '2026-01-01T00:00:00.000Z', threadId: 't' };
    const command = { commandId: 'c', status: 'accepted', error: null, createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:01:00.000Z', dispatchedAt: null };
    const at = (status: string) => ({ epoch: 2, turn: { id: 'turn', status }, approvals: 0, queued: 0 });
    expect(receiptFromHarness(command, session, at('inProgress')).status).toBe('running');
    expect(receiptFromHarness(command, session, at('completed')).status).toBe('completed');
    expect(receiptFromHarness(command, session, at('failed')).status).toBe('failed');
    expect(receiptFromHarness(command, session, at('interrupted')).status).toBe('interrupted');
    expect(receiptFromHarness(command, session, at('unknown')).status).toBe('unknown');
    expect(receiptFromHarness({ ...command, status: 'expired' }, session, at('completed')).status).toBe('expired');
    const expiredAt = '2026-01-01T00:00:00.000Z';
    expect(receiptFromHarness({ ...command, status: 'queued', expiresAt: expiredAt }, session, null).status).toBe('expired');
    expect(receiptFromHarness({ ...command, status: 'dispatched', expiresAt: expiredAt }, session, null).status).toBe('unknown');
    const old = receiptFromHarness(command, session, { ...at('completed'), epoch: 1 });
    expect(old.status).toBe('accepted');
    expect(old.turnStatus).toBeUndefined();
    const duplicate = receiptFromHarness(command, session, at('completed'));
    expect(duplicate).toEqual(receiptFromHarness(command, session, at('completed')));
    const failed = receiptFromHarness({ ...command, status: 'rejected', error: '拒绝' }, session, null);
    expect(failed).toMatchObject({ status: 'failed', error: '拒绝' });
    expect(receiptFromHarness(null, null, null).status).toBe('unknown');
  });

  it('labels completed as unaccepted, never as human acceptance', () => {
    const receipt = receiptFromHarness(
      { commandId: 'c', status: 'accepted', error: null, createdAt: now(), expiresAt: now(), dispatchedAt: null },
      { id: 's', epoch: 1, status: 'ready', error: null, updatedAt: now(), threadId: null },
      { epoch: 1, turn: { id: 'turn', status: 'completed' }, approvals: 0, queued: 0 },
    );
    expect(receipt.status).toBe('completed');
    expect(receipt.label).toContain('未验收');
    expect(receipt.detail).toContain('不等于人工验收');
    expect(receipt).not.toHaveProperty('review');
  });
});

describe('app knowledge covers the visible receipt boundary', () => {
  it('documents that a receipt is not an activity or human acceptance', () => {
    const runs = appKnowledge.find((entry) => entry.id === 'runs');
    expect(runs).toBeTruthy();
    expect(runs!.content).toContain('工作请求');
    expect(runs!.content).toContain('受理');
    expect(runs!.content).toContain('人工验收');
    expect(runs!.content).toContain('不会自动');
  });
});
