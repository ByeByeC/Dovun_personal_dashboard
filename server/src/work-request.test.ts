import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import supertest from 'supertest';
import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { HARNESS_FEATURE, HARNESS_MESSAGE_ORIGIN_FEATURE } from './node-agent/harness-protocol.js';
import { receiptFromHarness, workBriefDigest, workDispatchText, type WorkReceipt } from './application/work-requests.js';
import { dropHarnessCacheForTest, syncHarness } from './application/harness-sessions.js';
import { relayPathAllowed } from './application/workspace-relay.js';
import { appKnowledge } from './agent/app-knowledge.js';

const api = (path: string) => `/api/v1${path}`;
const brief = { instruction: '实现一个可验证的测试功能', scope: '只改测试夹具', acceptance: '测试通过' };
const dispatchText = workDispatchText(brief);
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
    sessionId, commandId, payload: JSON.stringify({ commandId, operation: 'send', text: dispatchText, expectedEpoch: 1 }),
    status: 'queued', createdAt: now(), expiresAt: new Date(Date.now() + 30_000).toISOString(), ...overrides,
  } });
  return commandId;
}

type SnapshotInput = {
  epoch?: number; seq?: number; threadId?: string;
  messages?: Array<{ id: string; turnId: string; role: 'user' | 'assistant'; text: string; clientCommandId?: string; phase?: 'commentary' | 'partial_answer' | 'final_answer'; streaming?: boolean }>;
  turn?: { id: string; status: 'inProgress' | 'completed' | 'failed' | 'interrupted' | 'unknown' } | null;
  turns?: Array<{ id: string; status: 'inProgress' | 'completed' | 'failed' | 'interrupted' | 'unknown' }>;
};
async function syncSnapshot(sessionId: string, input: SnapshotInput = {}) {
  const node = await prisma.agentNode.findUniqueOrThrow({ where: { id: nodeId } });
  return syncHarness(node, sessionId, {
    type: 'snapshot', threadId: input.threadId ?? 'wr-thread', epoch: input.epoch ?? 1, seq: input.seq ?? 1,
    view: { messages: input.messages ?? [], turn: input.turn ?? null, approvals: [], error: null, ...(input.turns ? { turns: input.turns } : {}) },
  });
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
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE, harnessMessageOrigin: HARNESS_MESSAGE_ORIGIN_FEATURE }), lastSeenAt: timestamp, createdAt: timestamp, updatedAt: timestamp,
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
  await prisma.workAttemptFinalResult.deleteMany({});
  await prisma.workAttemptEvidence.deleteMany({});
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

  it('hides another owner work request from reads and attachments', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    await prisma.workRequest.update({ where: { id: created.body.data.id }, data: { ownerId: 'another-owner' } });
    const read = await ownerRequest(app).get(api(`/work-requests/${created.body.data.id}`));
    expect(read.status).toBe(404);
    const attach = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`))
      .send({ sessionId: await createSession() });
    expect(attach.status).toBe(404);
    expect(await prisma.workAttempt.count()).toBe(0);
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
    expect(attached.body.data.attempts[0].finalResult).toBeNull();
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

  it('exposes an immutable final native result and ignores intermediate or late snapshots', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    expect(created.status).toBe(200);
    const requestId = created.body.data.id as string;
    const session = await createSession();
    const commandId = await addCommand(session, { status: 'accepted' });
    const attached = await ownerRequest(app).post(api(`/work-requests/${requestId}/attempts`)).send({ sessionId: session, commandId });
    expect(attached.status).toBe(200);

    await syncSnapshot(session, { threadId: 'thread-final', seq: 1,
      messages: [
        { id: 'user-final', turnId: 'turn-final', role: 'user', text: dispatchText, clientCommandId: commandId },
        { id: 'assistant-stream', turnId: 'turn-final', role: 'assistant', text: '中间流', streaming: true, phase: 'commentary' },
      ],
      turn: { id: 'turn-final', status: 'inProgress' }, turns: [{ id: 'turn-final', status: 'inProgress' }] });
    const intermediate = await ownerRequest(app).get(api(`/work-requests/${requestId}/receipt`));
    expect(intermediate.body.data.attempts[0].finalResult).toBeNull();

    await syncSnapshot(session, { threadId: 'thread-final', seq: 2,
      messages: [
        { id: 'user-final', turnId: 'turn-final', role: 'user', text: dispatchText, clientCommandId: commandId },
        { id: 'assistant-final', turnId: 'turn-final', role: 'assistant', text: '最终交付内容', phase: 'final_answer' },
      ],
      turn: { id: 'turn-final', status: 'completed' }, turns: [{ id: 'turn-final', status: 'completed' }] });
    const final = await ownerRequest(app).get(api(`/work-requests/${requestId}/receipt`));
    const result = final.body.data.attempts[0].finalResult;
    expect(result).toMatchObject({
      commandId, nativeTurnId: 'turn-final', nativeMessageId: 'assistant-final', turnStatus: 'completed',
      text: '最终交付内容', source: 'snapshot',
    });
    expect(result.resultId).toMatch(/^[a-f0-9]{64}$/);
    expect(result.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.refs).toEqual([{ kind: 'native_message', id: 'assistant-final', contentHash: result.contentHash }]);
    expect(result.availability).toMatchObject({ stored: true, ownerOnly: true, sessionStatus: 'ready' });

    dropHarnessCacheForTest();
    const restarted = await ownerRequest(app).get(api(`/work-requests/${requestId}/receipt`));
    expect(restarted.body.data.attempts[0].finalResult).toMatchObject({ resultId: result.resultId, text: '最终交付内容' });

    await syncSnapshot(session, { threadId: 'thread-final', seq: 3,
      messages: [
        { id: 'user-final', turnId: 'turn-final', role: 'user', text: dispatchText, clientCommandId: commandId },
        { id: 'assistant-late', turnId: 'turn-final', role: 'assistant', text: '迟到的冲突内容', phase: 'final_answer' },
      ],
      turn: { id: 'turn-final', status: 'failed' }, turns: [{ id: 'turn-final', status: 'failed' }] });
    const later = await ownerRequest(app).get(api(`/work-requests/${requestId}/receipt`));
    expect(later.body.data.attempts[0].finalResult).toMatchObject({ resultId: result.resultId, text: '最终交付内容' });
  });

  it('does not create a final result from failed, interrupted or terminal-only turns', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession();
    const commandId = await addCommand(session, { status: 'accepted' });
    await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session, commandId });
    await syncSnapshot(session, { threadId: 'thread-no-final', seq: 1,
      messages: [{ id: 'user-no-final', turnId: 'turn-no-final', role: 'user', text: dispatchText, clientCommandId: commandId },
        { id: 'assistant-failed', turnId: 'turn-no-final', role: 'assistant', text: '失败说明', phase: 'final_answer' }],
      turn: { id: 'turn-no-final', status: 'failed' }, turns: [{ id: 'turn-no-final', status: 'failed' }] });
    let read = await ownerRequest(app).get(api(`/work-requests/${created.body.data.id}/receipt`));
    expect(read.body.data.attempts[0].finalResult).toBeNull();
    await syncSnapshot(session, { threadId: 'thread-no-final', seq: 2,
      messages: [{ id: 'user-no-final', turnId: 'turn-no-final', role: 'user', text: dispatchText, clientCommandId: commandId }],
      turn: { id: 'turn-no-final', status: 'completed' }, turns: [{ id: 'turn-no-final', status: 'completed' }] });
    read = await ownerRequest(app).get(api(`/work-requests/${created.body.data.id}/receipt`));
    expect(read.body.data.attempts[0].finalResult).toBeNull();
  });

  it('keeps final results separate for two executions in one session', async () => {
    const first = await ownerRequest(app).post(api('/work-requests')).send(body());
    const second = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession();
    const commandA = await addCommand(session, { status: 'accepted' });
    const commandB = await addCommand(session, { status: 'accepted' });
    expect((await ownerRequest(app).post(api(`/work-requests/${first.body.data.id}/attempts`)).send({ sessionId: session, commandId: commandA })).status).toBe(200);
    expect((await ownerRequest(app).post(api(`/work-requests/${second.body.data.id}/attempts`)).send({ sessionId: session, commandId: commandB })).status).toBe(200);
    await syncSnapshot(session, { threadId: 'thread-two', seq: 1,
      messages: [
        { id: 'user-a', turnId: 'turn-a', role: 'user', text: dispatchText, clientCommandId: commandA },
        { id: 'assistant-a', turnId: 'turn-a', role: 'assistant', text: 'A 的最终结果', phase: 'final_answer' },
        { id: 'user-b', turnId: 'turn-b', role: 'user', text: dispatchText, clientCommandId: commandB },
        { id: 'assistant-b', turnId: 'turn-b', role: 'assistant', text: 'B 的最终结果', phase: 'final_answer' },
      ],
      turn: { id: 'turn-b', status: 'completed' },
      turns: [{ id: 'turn-a', status: 'completed' }, { id: 'turn-b', status: 'completed' }] });
    const one = await ownerRequest(app).get(api(`/work-requests/${first.body.data.id}/receipt`));
    const two = await ownerRequest(app).get(api(`/work-requests/${second.body.data.id}/receipt`));
    expect(one.body.data.attempts[0].finalResult).toMatchObject({ nativeTurnId: 'turn-a', text: 'A 的最终结果' });
    expect(two.body.data.attempts[0].finalResult).toMatchObject({ nativeTurnId: 'turn-b', text: 'B 的最终结果' });
  });

  it('rejects a session whose workspace is not the frozen target', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession({ locationId: 'another-location', cwd: '/tmp/another-project' });
    const rejected = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session });
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('HARNESS_CWD_MISMATCH');
  });

  it('keeps interleaved commands in one session on their own native turns', async () => {
    const first = await ownerRequest(app).post(api('/work-requests')).send(body());
    const second = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession();
    const commandA = await addCommand(session);
    const commandB = await addCommand(session);
    const messages = [
      { id: 'message-a', turnId: 'turn-a', role: 'user' as const, text: dispatchText, clientCommandId: commandA },
      { id: 'message-b', turnId: 'turn-b', role: 'user' as const, text: dispatchText, clientCommandId: commandB },
    ];
    await syncSnapshot(session, { threadId: 'thread-shared', seq: 1, messages,
      turns: [{ id: 'turn-a', status: 'completed' }, { id: 'turn-b', status: 'inProgress' }],
      turn: { id: 'turn-b', status: 'inProgress' } });

    // Command A's turn already finished before it was attached; it must not borrow B's current turn.
    const attachedA = await ownerRequest(app).post(api(`/work-requests/${first.body.data.id}/attempts`)).send({ sessionId: session, commandId: commandA });
    expect(attachedA.status).toBe(200);
    expect(attachedA.body.data.receipt).toMatchObject({ status: 'completed', turnId: 'turn-a', turnStatus: 'completed' });
    expect(attachedA.body.data.attempts[0]).toMatchObject({ nativeTurnId: 'turn-a' });

    const attachedB = await ownerRequest(app).post(api(`/work-requests/${second.body.data.id}/attempts`)).send({ sessionId: session, commandId: commandB });
    expect(attachedB.body.data.receipt).toMatchObject({ status: 'running', turnId: 'turn-b', turnStatus: 'inProgress' });

    await syncSnapshot(session, { threadId: 'thread-shared', seq: 2, messages,
      turns: [{ id: 'turn-a', status: 'completed' }, { id: 'turn-b', status: 'completed' }],
      turn: { id: 'turn-b', status: 'completed' } });
    const finalA = await ownerRequest(app).get(api(`/work-requests/${first.body.data.id}/receipt`));
    const finalB = await ownerRequest(app).get(api(`/work-requests/${second.body.data.id}/receipt`));
    expect(finalA.body.data.receipt).toMatchObject({ status: 'completed', turnId: 'turn-a' });
    expect(finalB.body.data.receipt).toMatchObject({ status: 'completed', turnId: 'turn-b' });

    // A late non-terminal snapshot cannot reopen the finished turn A.
    await syncSnapshot(session, { threadId: 'thread-shared', seq: 3, messages,
      turns: [{ id: 'turn-a', status: 'inProgress' }, { id: 'turn-b', status: 'completed' }],
      turn: { id: 'turn-b', status: 'completed' } });
    const late = await ownerRequest(app).get(api(`/work-requests/${first.body.data.id}/receipt`));
    expect(late.body.data.receipt).toMatchObject({ status: 'completed', turnId: 'turn-a', turnStatus: 'completed' });
  });

  it('reads the terminal result after the in-memory projection is gone', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession();
    const commandId = await addCommand(session);
    await syncSnapshot(session, { threadId: 'thread-restart', seq: 1 }); // establishes the session
    await syncSnapshot(session, { threadId: 'thread-restart', seq: 2,
      messages: [{ id: 'message-restart', turnId: 'turn-restart', role: 'user', text: dispatchText, clientCommandId: commandId }],
      turns: [{ id: 'turn-restart', status: 'completed' }], turn: { id: 'turn-restart', status: 'completed' } });
    const attached = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session, commandId });
    expect(attached.body.data.receipt.status).toBe('completed');
    const attemptId = attached.body.data.attempts[0].id as string;
    const createdAt = attached.body.data.attempts[0].createdAt as string;
    const evidenceAt = attached.body.data.attempts[0].evidence.observedAt as string;

    dropHarnessCacheForTest();
    const afterRestart = await ownerRequest(app).get(api(`/work-requests/${created.body.data.id}/receipt`));
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.body.data.receipt).toMatchObject({ status: 'completed', commandId, turnStatus: 'completed' });
    expect(afterRestart.body.data.attempts[0]).toMatchObject({ id: attemptId, createdAt, nativeTurnId: 'turn-restart' });
    expect(afterRestart.body.data.attempts[0].evidence).toMatchObject({ turnStatus: 'completed', observedAt: evidenceAt });
  });

  it('does not use an unmatched current turn as evidence', async () => {
    const first = await ownerRequest(app).post(api('/work-requests')).send(body());
    const second = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession();
    const commandA = await addCommand(session, { status: 'accepted' });
    const commandB = await addCommand(session);
    const attachedA = await ownerRequest(app).post(api(`/work-requests/${first.body.data.id}/attempts`)).send({ sessionId: session, commandId: commandA });
    expect(attachedA.body.data.receipt.status).toBe('accepted');

    // The session's current turn belongs to command B only.
    await syncSnapshot(session, { threadId: 'thread-unmatched', seq: 1,
      messages: [{ id: 'message-b', turnId: 'turn-b', role: 'user', text: dispatchText, clientCommandId: commandB }],
      turns: [{ id: 'turn-b', status: 'completed' }], turn: { id: 'turn-b', status: 'completed' } });
    const stillAccepted = await ownerRequest(app).get(api(`/work-requests/${first.body.data.id}/receipt`));
    expect(stillAccepted.body.data.receipt).toMatchObject({ status: 'accepted' });
    expect(stillAccepted.body.data.receipt.turnId).toBeUndefined();

    await syncSnapshot(session, { threadId: 'thread-unmatched', seq: 2,
      messages: [
        { id: 'message-b', turnId: 'turn-b', role: 'user', text: dispatchText, clientCommandId: commandB },
        { id: 'message-a', turnId: 'turn-a', role: 'user', text: dispatchText, clientCommandId: commandA },
      ],
      turns: [{ id: 'turn-b', status: 'completed' }, { id: 'turn-a', status: 'completed' }], turn: { id: 'turn-a', status: 'completed' } });
    const completed = await ownerRequest(app).get(api(`/work-requests/${first.body.data.id}/receipt`));
    expect(completed.body.data.receipt).toMatchObject({ status: 'completed', turnId: 'turn-a' });
    expect((await ownerRequest(app).post(api(`/work-requests/${second.body.data.id}/attempts`)).send({ sessionId: session, commandId: commandB })).body.data.receipt).toMatchObject({ status: 'completed', turnId: 'turn-b' });
  });

  it('binds the actual harness, directory and pairing instead of trusting stored ids', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    const requestPath = api(`/work-requests/${created.body.data.id}/attempts`);

    const otherHarness = await createSession({ harness: 'claude' });
    const harnessRejected = await ownerRequest(app).post(requestPath).send({ sessionId: otherHarness });
    expect(harnessRejected.status).toBe(409);
    expect(harnessRejected.body.code).toBe('HARNESS_KIND_MISMATCH');

    const session = await createSession();
    await prisma.projectLocation.update({ where: { id: locationId }, data: { path: '/tmp/work-request-moved' } });
    const moved = await ownerRequest(app).post(requestPath).send({ sessionId: session });
    expect(moved.status).toBe(409);
    expect(moved.body.code).toBe('LOCATION_CHANGED');
    await prisma.projectLocation.update({ where: { id: locationId }, data: { path: '/tmp/work-request-project' } });

    await prisma.agentNode.update({ where: { id: nodeId }, data: { pairingRevision: 2 } });
    const paired = await ownerRequest(app).post(requestPath).send({ sessionId: session });
    expect(paired.status).toBe(409);
    expect(paired.body.code).toBe('PAIRING_CHANGED');
    await prisma.agentNode.update({ where: { id: nodeId }, data: { pairingRevision: 1 } });

    await prisma.agentNode.update({ where: { id: nodeId }, data: { status: 'revoked' } });
    const retired = await ownerRequest(app).post(requestPath).send({ sessionId: session });
    expect(retired.status).toBe(409);
    expect(retired.body.code).toBe('TARGET_RETIRED');
    await prisma.agentNode.update({ where: { id: nodeId }, data: { status: 'active' } });
  });

  it('accepts an old location id as an alias only when project and path still match', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession({ locationId: 'old-location-id' });
    const attached = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session });
    expect(attached.status).toBe(200);
    expect(attached.body.data.receipt.status).toBe('waiting_device');
  });

  it('binds a selected harness folder and rejects it after the folder path changes', async () => {
    const directoryId = `wr-directory-${randomUUID()}`;
    await prisma.harnessDirectory.create({ data: { id: directoryId, nodeId, path: '/tmp/work-request-folder', name: '文件夹目标' } });
    try {
      const created = await ownerRequest(app).post(api('/work-requests'))
        .send(body({ target: { nodeId, locationId: directoryId, harness: 'codex' } }));
      expect(created.status).toBe(200);
      expect(created.body.data.target).toMatchObject({ kind: 'directory', path: '/tmp/work-request-folder' });
      const session = await createSession({ locationId: directoryId, cwd: '/tmp/work-request-folder' });
      const attached = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session });
      expect(attached.status).toBe(200);
      await prisma.harnessDirectory.update({ where: { id: directoryId }, data: { path: '/tmp/changed-folder' } });
      const second = await createSession({ locationId: directoryId, cwd: '/tmp/changed-folder' });
      const changed = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: second });
      expect(changed.status).toBe(409);
      expect(changed.body.code).toBe('LOCATION_CHANGED');
    } finally {
      await prisma.harnessDirectory.deleteMany({ where: { id: directoryId } });
    }
  });

  it('exposes only owner work-record reads through the bound-workspace relay', () => {
    expect(relayPathAllowed('/api/v1/work-requests', 'GET')).toBe(true);
    expect(relayPathAllowed('/api/v1/work-requests/abc/receipt', 'GET')).toBe(true);
    expect(relayPathAllowed('/api/v1/work-requests', 'POST')).toBe(false);
    expect(relayPathAllowed('/api/v1/work-requests/abc/attempts', 'POST')).toBe(false);
  });

  it('rejects commands that are not a send produced from the frozen brief', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession();
    const mismatchId = `cmd-${randomUUID()}`;
    await prisma.harnessCommand.create({ data: {
      sessionId: session, commandId: mismatchId, payload: JSON.stringify({ commandId: mismatchId, operation: 'send', text: '执行别的事情', expectedEpoch: 1 }),
      status: 'accepted', createdAt: now(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
    } });
    const mismatch = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session, commandId: mismatchId });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('COMMAND_MISMATCH');

    const startId = `cmd-${randomUUID()}`;
    await prisma.harnessCommand.create({ data: {
      sessionId: session, commandId: startId, payload: JSON.stringify({ commandId: startId, operation: 'start', cwd: '/tmp/work-request-project' }),
      status: 'accepted', createdAt: now(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
    } });
    const start = await ownerRequest(app).post(api(`/work-requests/${created.body.data.id}/attempts`)).send({ sessionId: session, commandId: startId });
    expect(start.status).toBe(409);
    expect(start.body.code).toBe('COMMAND_TYPE_MISMATCH');
  });

  it('rejects a tampered brief hash and an attachment retired after the dispatch', async () => {
    const created = await ownerRequest(app).post(api('/work-requests')).send(body());
    const session = await createSession();
    const row = await prisma.workRequest.findUniqueOrThrow({ where: { id: created.body.data.id } });
    await prisma.workRequest.update({ where: { id: row.id }, data: { briefJson: JSON.stringify({ ...JSON.parse(row.briefJson), instruction: '被改过的交代' }) } });
    const tampered = await ownerRequest(app).post(api(`/work-requests/${row.id}/attempts`)).send({ sessionId: session });
    expect(tampered.status).toBe(409);
    expect(tampered.body.code).toBe('BRIEF_INVALID');

    const memory = await prisma.memory.create({ data: {
      id: `wr-memory-${randomUUID()}`, identityId: 'work', topicId, kind: 'fact', title: '会被撤回的记忆',
      content: '绑定前复核附件', status: 'active', revision: 1, evidence: '[]', importance: 3,
      labels: '[]', origin: 'manual', createdAt: now(), updatedAt: now(),
    } });
    const withAttachment = await ownerRequest(app).post(api('/work-requests'))
      .send(body({ brief: { instruction: '使用附件', scope: '', acceptance: '', memoryIds: [memory.id] } }));
    expect(withAttachment.status).toBe(200);
    await prisma.memory.update({ where: { id: memory.id }, data: { status: 'retired' } });
    const retired = await ownerRequest(app).post(api(`/work-requests/${withAttachment.body.data.id}/attempts`)).send({ sessionId: session });
    expect(retired.status).toBe(409);
    expect(retired.body.code).toBe('ATTACHMENT_RETIRED');
  });

  it('refuses an assistant message as a trusted user turn and an oversized dispatch text', async () => {
    const conversationId = `wr-conversation-${randomUUID()}`;
    const messageId = `wr-message-${randomUUID()}`;
    await prisma.conversation.create({ data: { id: conversationId, createdAt: now(), updatedAt: now() } });
    await prisma.message.create({ data: { id: messageId, conversationId, role: 'assistant', content: '助手自己说的话', createdAt: now() } });
    try {
      const rejected = await ownerRequest(app).post(api('/work-requests')).send(body({
        source: { kind: 'conversation', conversationId, messageId },
      }));
      expect(rejected.status).toBe(409);
      expect(rejected.body.code).toBe('SOURCE_NOT_USER');
      const oversized = await ownerRequest(app).post(api('/work-requests'))
        .send(body({ brief: { instruction: 'x'.repeat(24_001), scope: '', acceptance: '' } }));
      expect(oversized.status).toBe(409);
      expect(oversized.body.code).toBe('BRIEF_TOO_LONG');
    } finally {
      await prisma.message.deleteMany({ where: { id: messageId } });
      await prisma.conversation.deleteMany({ where: { id: conversationId } });
    }
  });

  it('projects every native turn state only from this attempt evidence', () => {
    const session = { id: 's', epoch: 2, status: 'ready', error: null, updatedAt: '2026-01-01T00:00:00.000Z', threadId: 't' };
    const command = { commandId: 'c', status: 'accepted', error: null, createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:01:00.000Z', dispatchedAt: null };
    const evidence = (status: string, epoch = 2) => ({
      epoch, seq: 1, nativeThreadId: 't', nativeTurnId: 'turn', turnStatus: status,
      observedAt: '2026-01-01T00:00:10.000Z', source: 'snapshot',
    });
    expect(receiptFromHarness(command, session, evidence('inProgress'), true).status).toBe('running');
    // Without live projection a non-terminal observation is only accepted, not guessed.
    expect(receiptFromHarness(command, session, evidence('inProgress'), false).status).toBe('accepted');
    expect(receiptFromHarness(command, session, evidence('completed'), false).status).toBe('completed');
    expect(receiptFromHarness(command, session, evidence('failed'), false).status).toBe('failed');
    expect(receiptFromHarness(command, session, evidence('interrupted'), false).status).toBe('interrupted');
    expect(receiptFromHarness(command, session, evidence('unknown'), true).status).toBe('unknown');
    // A native unknown verdict is a settled result and survives a restart without live projection.
    expect(receiptFromHarness(command, session, evidence('unknown'), false).status).toBe('unknown');
    expect(receiptFromHarness({ ...command, status: 'expired' }, session, evidence('completed'), false).status).toBe('expired');
    const expiredAt = '2026-01-01T00:00:00.000Z';
    expect(receiptFromHarness({ ...command, status: 'queued', expiresAt: expiredAt }, session, null, false).status).toBe('expired');
    expect(receiptFromHarness({ ...command, status: 'dispatched', expiresAt: expiredAt }, session, null, false).status).toBe('unknown');
    // An old-epoch terminal result stays readable; an old-epoch running frame does not.
    expect(receiptFromHarness(command, session, evidence('completed', 1), false).status).toBe('completed');
    expect(receiptFromHarness(command, session, evidence('inProgress', 1), true).status).toBe('accepted');
    const old = receiptFromHarness(command, session, evidence('inProgress', 1), true);
    expect(old.turnStatus).toBeUndefined();
    const duplicate = receiptFromHarness(command, session, evidence('completed'), false);
    expect(duplicate).toEqual(receiptFromHarness(command, session, evidence('completed'), false));
    const failed = receiptFromHarness({ ...command, status: 'rejected', error: '拒绝' }, session, null, false);
    expect(failed).toMatchObject({ status: 'failed', error: '拒绝' });
    // A lost server receipt stays unknown, but a terminal native result found by the original
    // command id resolves that same attempt instead of being discarded.
    expect(receiptFromHarness({ ...command, status: 'unknown' }, session, evidence('completed'), false).status).toBe('completed');
    expect(receiptFromHarness(null, null, null, false).status).toBe('unknown');
  });

  it('labels completed as unaccepted, never as human acceptance', () => {
    const receipt = receiptFromHarness(
      { commandId: 'c', status: 'accepted', error: null, createdAt: now(), expiresAt: now(), dispatchedAt: null },
      { id: 's', epoch: 1, status: 'ready', error: null, updatedAt: now(), threadId: null },
      { epoch: 1, seq: 1, nativeThreadId: null, nativeTurnId: 'turn', turnStatus: 'completed', observedAt: now(), source: 'snapshot' },
      false,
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
    const assistant = appKnowledge.find((entry) => entry.id === 'assistant');
    expect(assistant?.content).toContain('点「交给 Harness」确认派发');
    expect(assistant?.content).toContain('系统不会自动重发');
  });

  it('documents paired Harness discovery and the personal confirmation boundary', () => {
    const settings = appKnowledge.find((entry) => entry.id === 'settings');
    const runs = appKnowledge.find((entry) => entry.id === 'runs');
    expect(settings?.content).toContain('只需要目标工作区的服务器地址和一次性执行端令牌');
    expect(settings?.content).toContain('本机副本同步仍独立控制');
    expect(settings?.content).not.toContain('管理共享目录');
    expect(runs?.content).toContain('原生项目会自动出现');
    expect(runs?.content).toContain('不改变任何 Harness 的原生权限');
    expect(runs?.content).not.toContain('信任并添加');
    const personal = appKnowledge.find((entry) => entry.id === 'personal');
    expect(personal?.content).toContain('先在输入工具「引用电脑项目」里');
    expect(personal?.content).toContain('批准卡写明电脑、项目、完整路径和上报该路径的 Harness');
    expect(personal?.content).toContain('一条个人时间线只有一份当前授权');
    expect(personal?.content).toContain('预览只使用仍上报该授权路径的 Harness');
    expect(personal?.content).toContain('确认前不创建工作请求、执行会话或发送命令');
    expect(personal?.content).toContain('加载更多原生项目');
    expect(personal?.content).toContain('当前授权路径仍有 Harness 上报时仍可授权和交办');
    expect(personal?.content).toContain('授权本身不读取 Git 分支或文件内容');
  });
});
