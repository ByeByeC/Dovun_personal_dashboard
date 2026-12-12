import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import supertest from 'supertest';
import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { ownerActor } from './application/security.js';
import { createWorkRequest } from './application/work-requests.js';
import { dropHarnessCacheForTest, syncHarness } from './application/harness-sessions.js';
import { processWorkDispatch, runWorkDispatchOnce } from './application/work-dispatch.js';
import { HARNESS_FEATURE } from './node-agent/harness-protocol.js';

const api = (path: string) => `/api/v1${path}`;
const now = () => new Date().toISOString();
let nodeId = '';
let projectId = '';
let conversationId = '';
let messageId = '';
let requestId = '';
let connectionId = '';

async function target() {
  nodeId = `activity-node-${randomUUID()}`;
  projectId = `activity-project-${randomUUID()}`;
  const timestamp = now();
  await prisma.agentNode.create({ data: {
    id: nodeId, name: 'Activity computer', tokenHash: `token-${nodeId}`, status: 'active', platform: 'darwin',
    version: 'test', capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: timestamp,
    createdAt: timestamp, updatedAt: timestamp,
  } });
  await prisma.project.create({ data: { id: projectId, name: 'Activity project', createdAt: timestamp, updatedAt: timestamp } });
  await prisma.projectLocation.create({ data: {
    projectId, nodeId, path: `/tmp/${projectId}`, status: 'verified', createdAt: timestamp, updatedAt: timestamp,
  } });
  conversationId = `activity-conversation-${randomUUID()}`;
  messageId = `activity-message-${randomUUID()}`;
  await prisma.conversation.create({ data: { id: conversationId, identityId: 'work', createdAt: timestamp, updatedAt: timestamp } });
  await prisma.message.create({ data: { id: messageId, conversationId, role: 'user', content: '请执行活动任务', createdAt: timestamp } });
  const request = await createWorkRequest(ownerActor, {
    requestId: `activity-${randomUUID()}`,
    source: { kind: 'conversation', conversationId, messageId },
    brief: { instruction: '请执行活动任务', scope: '', acceptance: '' },
    target: { nodeId, locationId: (await prisma.projectLocation.findFirstOrThrow({ where: { projectId } })).id, harness: 'codex' },
    tracking: 'activity',
  });
  requestId = request.id;
}

async function ready(sessionId: string) {
  const session = await prisma.harnessSession.findUniqueOrThrow({ where: { id: sessionId } });
  const node = await prisma.agentNode.findUniqueOrThrow({ where: { id: session.nodeId } });
  await syncHarness(node, sessionId, {
    type: 'snapshot', threadId: `thread-${sessionId}`, epoch: 1, seq: 1,
    view: { messages: [], turn: null, approvals: [], error: null },
  });
}

async function firstSend() {
  const plan = await ownerRequest(app).post(api(`/work-activities/${requestId}/plans`)).send({ action: 'first_send' });
  expect(plan.status).toBe(200);
  const planId = plan.body.data.planId as string;
  expect(await prisma.harnessDispatch.count({ where: { workRequestId: requestId } })).toBe(0);
  const authorized = await ownerRequest(app).post(api(`/work-activities/plans/${planId}/authorize`)).send({ planHash: plan.body.data.planHash });
  expect(authorized.status).toBe(200);
  const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: requestId }, orderBy: { createdAt: 'desc' } });
  await ready(intent.sessionId!);
  expect(await processWorkDispatch(intent.id)).toBe('sent');
  expect(await prisma.workAttempt.count({ where: { requestId } })).toBe(1);
  return { planId, intent };
}

beforeEach(async () => {
  dropHarnessCacheForTest();
  await target();
});

afterEach(async () => {
  await prisma.workAttemptFinalResult.deleteMany({});
  await prisma.workAttemptEvidence.deleteMany({});
  await prisma.workAttempt.deleteMany({});
  await prisma.harnessDispatch.deleteMany({});
  await prisma.harnessDispatchPlan.deleteMany({});
  for (;;) {
    const linked = await prisma.workRequest.count({ where: { previousRequestId: { not: null } } });
    if (!linked) break;
    await prisma.workRequest.deleteMany({ where: { previousRequestId: { not: null } } });
  }
  await prisma.workRequest.deleteMany({});
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId } });
  await prisma.projectLocation.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.agentNode.deleteMany({ where: { id: nodeId } });
  if (connectionId) { await prisma.connection.deleteMany({ where: { id: connectionId } }); connectionId = ''; }
  await prisma.message.deleteMany({ where: { id: messageId } });
  await prisma.conversation.deleteMany({ where: { id: conversationId } });
});

describe('work activity send contract', () => {
  it('plans a first send without creating a request, outbox, session or command, then sends once on authorize', async () => {
    const plan = await ownerRequest(app).post(api(`/work-activities/${requestId}/plans`)).send({ action: 'first_send' });
    expect(plan.status).toBe(200);
    expect(plan.body.data).toMatchObject({ activityRequestId: requestId, action: 'first_send', status: 'pending', sessionId: null });
    expect(await prisma.harnessDispatchPlan.count()).toBe(1);
    expect(await prisma.harnessDispatch.count()).toBe(0);
    expect(await prisma.harnessSession.count()).toBe(0);
    expect(await prisma.harnessCommand.count()).toBe(0);

    const replayPlan = await ownerRequest(app).post(api(`/work-activities/${requestId}/plans`)).send({ action: 'first_send' });
    expect(replayPlan.body.data.planId).toBe(plan.body.data.planId);

    const authorized = await ownerRequest(app).post(api(`/work-activities/plans/${plan.body.data.planId}/authorize`)).send({ planHash: plan.body.data.planHash });
    expect(authorized.status).toBe(200);
    expect(authorized.body.data.workRequestId).toBe(requestId);
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: requestId } });
    await ready(intent.sessionId!);
    expect(await processWorkDispatch(intent.id)).toBe('sent');
    expect(await prisma.workAttempt.count({ where: { requestId } })).toBe(1);
    expect(await prisma.harnessDispatch.count({ where: { workRequestId: requestId } })).toBe(1);

    const replayAuth = await ownerRequest(app).post(api(`/work-activities/plans/${plan.body.data.planId}/authorize`)).send({ planHash: plan.body.data.planHash });
    expect(replayAuth.status).toBe(200);
    expect(replayAuth.body.data.workRequestId).toBe(requestId);
    expect(await prisma.harnessDispatch.count({ where: { workRequestId: requestId } })).toBe(1);
  });

  it('reruns explicitly in the original authorized session with a new attempt and receipt', async () => {
    const first = await firstSend();
    const firstOutbox = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: first.intent.id } });
    const plan = await ownerRequest(app).post(api(`/work-activities/${requestId}/plans`)).send({ action: 'continue' });
    expect(plan.status).toBe(200);
    expect(plan.body.data).toMatchObject({ action: 'continue', sessionId: firstOutbox.sessionId, status: 'pending' });
    const authorized = await ownerRequest(app).post(api(`/work-activities/plans/${plan.body.data.planId}/authorize`)).send({ planHash: plan.body.data.planHash });
    expect(authorized.status).toBe(200);
    const outboxes = await prisma.harnessDispatch.findMany({ where: { workRequestId: requestId }, orderBy: { createdAt: 'asc' } });
    expect(outboxes).toHaveLength(2);
    expect(outboxes[1]).toMatchObject({ sessionId: firstOutbox.sessionId, pinnedSession: true });
    expect(outboxes[1]!.sendCommandId).not.toBe(outboxes[0]!.sendCommandId);
    expect(['sent', 'skipped']).toContain(await processWorkDispatch(outboxes[1]!.id));
    expect(await prisma.workAttempt.count({ where: { requestId } })).toBe(2);
  });

  it('creates a rework child in the same activity group with an independent attempt', async () => {
    await firstSend();
    const plan = await ownerRequest(app).post(api(`/work-activities/${requestId}/plans`)).send({ action: 'rework' });
    expect(plan.status).toBe(200);
    expect(plan.body.data).toMatchObject({ action: 'rework', previousRequestId: requestId, status: 'pending' });
    const authorized = await ownerRequest(app).post(api(`/work-activities/plans/${plan.body.data.planId}/authorize`)).send({ planHash: plan.body.data.planHash });
    expect(authorized.status).toBe(200);
    const childId = authorized.body.data.workRequestId as string;
    expect(childId).not.toBe(requestId);
    const child = await prisma.workRequest.findUniqueOrThrow({ where: { id: childId } });
    const original = await prisma.workRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(child).toMatchObject({ tracking: 'activity', groupId: original.groupId, previousRequestId: requestId });
    expect(await prisma.harnessDispatch.count({ where: { workRequestId: childId } })).toBe(1);
    expect(await prisma.workAttempt.count({ where: { requestId: childId } })).toBe(0);
    expect(await prisma.workAttempt.count({ where: { requestId } })).toBe(1);
  });

  it('does not send on view and rejects a connection or a bad confirmation', async () => {
    const plan = await ownerRequest(app).post(api(`/work-activities/${requestId}/plans`)).send({ action: 'first_send' });
    const view = await ownerRequest(app).get(api(`/work-activities/plans/${plan.body.data.planId}`));
    expect(view.status).toBe(200);
    expect(await prisma.harnessDispatch.count()).toBe(0);
    const bad = await ownerRequest(app).post(api(`/work-activities/plans/${plan.body.data.planId}/authorize`)).send({ planHash: '0'.repeat(64) });
    expect(bad.status).toBe(409);
    const connection = await ownerRequest(app).post(api('/connections')).send({ name: 'activity-conn', host: 'codex', topicIds: [], includeInbox: true });
    connectionId = connection.body.data.id as string;
    const token = connection.body.data.token as string;
    const denied = await supertest(app).post(api(`/work-activities/${requestId}/plans`)).set('Authorization', `Bearer ${token}`).send({ action: 'first_send' });
    expect(denied.status).toBe(403);
  });
});
