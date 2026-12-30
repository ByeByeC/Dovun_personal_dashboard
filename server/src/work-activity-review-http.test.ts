import { createHash, randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import express, { type ErrorRequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordWorkAttemptEvidence } from './application/work-attempt-evidence.js';
import { recordWorkAttemptFinalResults, finalResultId } from './application/work-final-results.js';
import { createWorkActivity } from './application/work-activities.js';
import { workActivityCoreEvidence } from './application/work-activity-core-evidence.js';
import { recordWorkActivityReview } from './application/work-activity-review.js';
import { dropHarnessCacheForTest, syncHarness } from './application/harness-sessions.js';
import { waitingWork } from './application/work-attention.js';
import { identityMiddleware, ownerActor } from './application/security.js';
import { prisma } from './infrastructure/prisma.js';
import { HARNESS_FEATURE } from './node-agent/harness-protocol.js';
import { workRequestsRouter } from './routes/work-requests.js';

const now = () => new Date().toISOString();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

const routerApp = express();
routerApp.use('/api/v1', identityMiddleware, workRequestsRouter);
const renderError: ErrorRequestHandler = (error, _req, res, _next) => {
  res.status(error.status ?? error.statusCode ?? 500).json({ code: error.code });
};
routerApp.use(renderError);

function call(headers: IncomingMessage['headers'], input: { path: string; body?: unknown }) {
  return new Promise<{ status: number; body: any }>((resolve) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = 'POST';
    req.url = input.path;
    req.headers = { host: 'localhost', ...headers };
    Object.assign(req, { body: input.body });
    const res = new ServerResponse(req);
    res.end = ((body: string) => {
      socket.destroy();
      resolve({ status: res.statusCode, body: JSON.parse(body) as any });
      return res;
    }) as typeof res.end;
    routerApp(req, res);
  });
}

let actor: typeof ownerActor;
let workspaceId: string;
let taskId: string;
let revision: number;
let cookie: string;
let csrf: string;
const created = {
  topics: [] as string[], tasks: [] as string[], nodes: [] as string[], projects: [] as string[],
  locations: [] as string[], sessions: [] as string[], commands: [] as string[], localSessions: [] as string[],
};

beforeEach(async () => {
  dropHarnessCacheForTest();
  for (const list of Object.values(created)) list.length = 0;
  actor = ownerActor;
  const workspace = await prisma.syncWorkspace.upsert({
    where: { id: 'workspace' }, update: {},
    create: { id: 'workspace', workspaceId: randomUUID(), createdAt: now() },
  });
  workspaceId = workspace.workspaceId;
  const topic = await prisma.topic.create({ data: { name: 'Review HTTP' } });
  created.topics.push(topic.id);
  const task = await prisma.task.create({ data: { topicId: topic.id, title: 'Review HTTP task' } });
  taskId = task.id;
  created.tasks.push(task.id);
  revision = task.revision;
  const sessionToken = randomUUID();
  const localSession = await prisma.localSession.create({ data: {
    id: randomUUID(), tokenHash: digest(sessionToken), csrfHash: digest(digest(`csrf:${sessionToken}`)),
    expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: now(),
  } });
  created.localSessions.push(localSession.id);
  cookie = `dovun_session=${sessionToken}`;
  csrf = digest(`csrf:${sessionToken}`);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  const requests = await prisma.workRequest.findMany({ where: { ownerId: ownerActor.id }, select: { id: true } });
  const requestIds = requests.map(({ id }) => id);
  const attempts = requestIds.length
    ? await prisma.workAttempt.findMany({ where: { requestId: { in: requestIds } }, select: { id: true } })
    : [];
  const attemptIds = attempts.map(({ id }) => id);
  if (attemptIds.length) {
    await prisma.workArtifactReference.deleteMany({ where: { attemptId: { in: attemptIds } } });
    await prisma.workActivityReview.deleteMany({ where: { attemptId: { in: attemptIds } } });
    await prisma.workAttemptFinalResult.deleteMany({ where: { attemptId: { in: attemptIds } } });
    await prisma.workAttemptEvidence.deleteMany({ where: { attemptId: { in: attemptIds } } });
  }
  if (requestIds.length) await prisma.harnessDispatch.deleteMany({ where: { workRequestId: { in: requestIds } } });
  if (attemptIds.length) await prisma.workAttempt.deleteMany({ where: { id: { in: attemptIds } } });
  if (requestIds.length) await prisma.workRequest.deleteMany({ where: { id: { in: requestIds } } });
  await prisma.proposal.deleteMany({ where: { actorId: ownerActor.id } });
  await prisma.requestReceipt.deleteMany({ where: { actorId: ownerActor.id } });
  if (created.commands.length) await prisma.harnessCommand.deleteMany({ where: { commandId: { in: created.commands } } });
  if (created.sessions.length) await prisma.harnessSession.deleteMany({ where: { id: { in: created.sessions } } });
  if (created.tasks.length) await prisma.task.deleteMany({ where: { id: { in: created.tasks } } });
  if (created.topics.length) await prisma.topic.deleteMany({ where: { id: { in: created.topics } } });
  if (created.locations.length) await prisma.projectLocation.deleteMany({ where: { id: { in: created.locations } } });
  if (created.projects.length) await prisma.project.deleteMany({ where: { id: { in: created.projects } } });
  if (created.nodes.length) await prisma.agentNode.deleteMany({ where: { id: { in: created.nodes } } });
  if (created.localSessions.length) await prisma.localSession.deleteMany({ where: { id: { in: created.localSessions } } });
});

async function fixture(options: { final?: boolean; running?: boolean } = {}) {
  const node = await prisma.agentNode.create({
    data: {
      name: 'Review HTTP node', tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: 'test',
      capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: now(), createdAt: now(), updatedAt: now(),
    },
  });
  created.nodes.push(node.id);
  const project = await prisma.project.create({ data: { name: 'Review HTTP project', createdAt: now(), updatedAt: now() } });
  created.projects.push(project.id);
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId: node.id, path: '/tmp/work-activity-review-http', status: 'verified',
    verifiedAt: now(), createdAt: now(), updatedAt: now(),
  } });
  created.locations.push(location.id);
  const activity = await createWorkActivity(actor, {
    requestId: randomUUID(),
    source: { kind: 'task', taskId },
    brief: { instruction: 'Review HTTP instruction', scope: 'scope', acceptance: 'acceptance' },
    target: { nodeId: node.id, locationId: location.id, harness: 'codex' },
  });
  const session = await prisma.harnessSession.create({ data: {
    nodeId: node.id, activeNodeId: node.id, locationId: location.id, projectName: 'Review HTTP',
    startCommandId: randomUUID(), threadId: randomUUID(), epoch: 2, status: 'ready', createdAt: now(), updatedAt: now(),
  } });
  created.sessions.push(session.id);
  const commandId = randomUUID();
  created.commands.push(commandId);
  await prisma.harnessCommand.create({ data: {
    sessionId: session.id, commandId, status: 'accepted',
    payload: JSON.stringify({ commandId, expectedEpoch: 2, operation: 'send', text: 'Review HTTP instruction' }),
    createdAt: now(), expiresAt: now(),
  } });
  const nativeTurnId = randomUUID();
  const attempt = await prisma.workAttempt.create({ data: {
    requestId: activity.id, sequence: 1, sessionId: session.id, commandId,
    nativeThreadId: session.threadId, nativeTurnId, createdAt: now(),
  } });
  const stored = await prisma.workRequest.findUniqueOrThrow({ where: { id: activity.id } });
  const dispatchId = randomUUID();
  await prisma.$executeRaw`
    INSERT INTO harness_dispatches (
      id, work_request_id, owner_id, workspace_id, session_id, send_command_id, authorized_at, authorization_id,
      request_hash, brief_hash, target_json, conversation_id, source_message_id, start_command_id, state, created_at, updated_at
    ) VALUES (
      ${dispatchId}, ${activity.id}, ${actor.id}, ${workspaceId}, ${session.id}, ${commandId}, ${now()}, ${randomUUID()},
      ${stored.requestHash}, ${stored.briefHash}, ${stored.targetJson}, '', '', ${session.startCommandId}, 'sent', ${now()}, ${now()}
    )`;
  await recordWorkAttemptEvidence(session.id, 2, 1, 'snapshot', [{
    commandId, nativeThreadId: session.threadId, nativeTurnId,
    turnStatus: options.running ? 'inProgress' : 'completed',
  }]);
  let resultId: string | null = null;
  if (!options.running && options.final !== false) {
    await recordWorkAttemptFinalResults(session.id, 2, 'snapshot', {
      threadId: session.threadId!, messages: [
        { id: randomUUID(), turnId: nativeTurnId, role: 'user', text: 'Review HTTP instruction', clientCommandId: commandId },
        { id: randomUUID(), turnId: nativeTurnId, role: 'assistant', text: 'Review HTTP final result', phase: 'final_answer' },
      ], turn: { id: nativeTurnId, status: 'completed' }, turns: [{ id: nativeTurnId, status: 'completed' }],
    });
    const final = await prisma.workAttemptFinalResult.findUniqueOrThrow({ where: { attemptId: attempt.id } });
    resultId = finalResultId(final);
  }
  return { node, location, activity, session, commandId, attempt, resultId, nativeTurnId };
}

const review = (attemptId: string, resultId: string, overrides: Record<string, unknown> = {}) => ({
  activityId: '', attemptId, resultId, operationId: randomUUID(), decision: 'accept', comment: '', ...overrides,
});

describe('work activity owner review over the ordinary Express entry', () => {
  it('requires CSRF, writes only the decision by default, and rejects a different owner', async () => {
    const f = await fixture();
    const body = { ...review(f.attempt.id, f.resultId!), activityId: f.activity.id };
    const pending = async () => (await waitingWork(ownerActor, {})).items.filter(item => item.target.id === f.activity.id);
    expect(await pending()).toMatchObject([{ reason: 'review', target: { kind: 'activity', id: f.activity.id } }]);
    expect(await call({ cookie }, { path: `/api/v1/work-activities/${f.activity.id}/reviews`, body }))
      .toMatchObject({ status: 403, body: { code: 'CSRF_REQUIRED' } });
    const accepted = await call({ cookie, 'x-csrf-token': csrf }, { path: `/api/v1/work-activities/${f.activity.id}/reviews`, body });
    expect(accepted).toMatchObject({ status: 200, body: { data: { review: { resultId: f.resultId, decision: 'accept' } } } });
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(1);
    expect(await pending()).toEqual([]);

    const other = { ...ownerActor, id: randomUUID() };
    const adapter = workActivityCoreEvidence(other, workspaceId, f.activity.id);
    await expect(recordWorkActivityReview(other, workspaceId, { ...body, operationId: randomUUID() }, adapter.readResult))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
  });

  it('refuses a completed attempt without a frozen final result and a mismatched result ID', async () => {
    const missing = await fixture({ final: false });
    const missingBody = { ...review(missing.attempt.id, digest('missing final')), activityId: missing.activity.id };
    expect(await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${missing.activity.id}/reviews`, body: missingBody,
    })).toMatchObject({ status: 409, body: { code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' } });

    const mismatched = await fixture();
    const wrong = { ...review(mismatched.attempt.id, digest('wrong result')), activityId: mismatched.activity.id };
    expect(await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${mismatched.activity.id}/reviews`, body: wrong,
    })).toMatchObject({ status: 409, body: { code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' } });
    expect(await prisma.workActivityReview.count({ where: { attemptId: { in: [missing.attempt.id, mismatched.attempt.id] } } })).toBe(0);
  });

  it('refuses a superseded attempt and repeats or conflicts by operation ID as before', async () => {
    const f = await fixture();
    const body = { ...review(f.attempt.id, f.resultId!), activityId: f.activity.id };
    const path = `/api/v1/work-activities/${f.activity.id}/reviews`;
    const first = await call({ cookie, 'x-csrf-token': csrf }, { path, body });
    expect(first.status).toBe(200);
    expect(await call({ cookie, 'x-csrf-token': csrf }, { path, body })).toMatchObject({
      status: 200, body: { data: { replayed: true, review: { id: first.body.data.review.id } } },
    });
    expect(await call({ cookie, 'x-csrf-token': csrf }, { path, body: { ...body, operationId: randomUUID() } }))
      .toMatchObject({ status: 409, body: { code: 'WORK_ACTIVITY_ALREADY_REVIEWED' } });

    const stale = await fixture();
    const secondCommand = randomUUID();
    created.commands.push(secondCommand);
    await prisma.harnessCommand.create({ data: {
      sessionId: stale.session.id, commandId: secondCommand, status: 'accepted',
      payload: JSON.stringify({ commandId: secondCommand, expectedEpoch: 2, operation: 'send', text: 'next' }),
      createdAt: now(), expiresAt: now(),
    } });
    await prisma.workAttempt.create({ data: {
      requestId: stale.activity.id, sequence: 2, sessionId: stale.session.id, commandId: secondCommand,
      nativeThreadId: stale.session.threadId, nativeTurnId: randomUUID(), createdAt: now(),
    } });
    expect(await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${stale.activity.id}/reviews`,
      body: { ...review(stale.attempt.id, stale.resultId!), activityId: stale.activity.id },
    })).toMatchObject({ status: 409, body: { code: 'WORK_ACTIVITY_ATTEMPT_STALE' } });
  });

  it('requires a reason to reject and still leaves the task untouched', async () => {
    const f = await fixture();
    const path = `/api/v1/work-activities/${f.activity.id}/reviews`;
    const body = { ...review(f.attempt.id, f.resultId!, { decision: 'reject' }), activityId: f.activity.id };
    expect(await call({ cookie, 'x-csrf-token': csrf }, { path, body }))
      .toMatchObject({ status: 400, body: { code: 'REASON_REQUIRED' } });
    expect(await call({ cookie, 'x-csrf-token': csrf }, { path, body: { ...body, comment: '需要返工' } }))
      .toMatchObject({ status: 200, body: { data: { review: { decision: 'reject', comment: '需要返工' } } } });
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision });
  });

  it('previews and applies explicit completion with owner confirmation', async () => {
    const f = await fixture();
    const completion = {
      ...review(f.attempt.id, f.resultId!), activityId: f.activity.id,
      completeTask: { taskId, expectedTaskRevision: revision, completeChildren: false, expectedChildRevisions: {} },
    };
    const preview = await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/preview`, body: completion,
    });
    expect(preview).toMatchObject({ status: 200, body: { data: { previewToken: expect.any(String) } } });
    const confirmed = await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/confirm`,
      body: { ...completion, previewToken: preview.body.data.previewToken },
    });
    expect(confirmed).toMatchObject({ status: 200, body: { data: { status: 'applied' } } });
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } }))
      .toMatchObject({ status: 'done', revision: revision + 1 });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(1);
  });

  it('keeps a proposal pending until approval', async () => {
    const f = await fixture();
    const completion = {
      ...review(f.attempt.id, f.resultId!), activityId: f.activity.id,
      completeTask: { taskId, expectedTaskRevision: revision, completeChildren: false, expectedChildRevisions: {} },
    };
    const preview = await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/preview`, body: { ...completion, approval: 'proposal' },
    });
    const pending = await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/confirm`,
      body: { ...completion, approval: 'proposal', previewToken: preview.body.data.previewToken },
    });
    expect(pending).toMatchObject({ status: 200, body: { data: { status: 'pending_approval' } } });
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(0);
    const approved = await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/proposals/${pending.body.data.proposalId}/approve`,
      body: { expectedRevision: pending.body.data.proposalRevision, requestId: randomUUID() },
    });
    expect(approved).toMatchObject({ status: 200, body: { data: { status: 'applied' } } });
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } }))
      .toMatchObject({ status: 'done', revision: revision + 1 });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(1);
  });

  it('rejects a completion proposal without writing the task or a review', async () => {
    const f = await fixture();
    const completion = {
      ...review(f.attempt.id, f.resultId!), activityId: f.activity.id,
      completeTask: { taskId, expectedTaskRevision: revision, completeChildren: false, expectedChildRevisions: {} },
    };
    const preview = await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/preview`, body: { ...completion, approval: 'proposal' },
    });
    const pending = await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/confirm`,
      body: { ...completion, approval: 'proposal', previewToken: preview.body.data.previewToken },
    });
    expect(await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/proposals/${pending.body.data.proposalId}/reject`,
      body: { expectedRevision: pending.body.data.proposalRevision, reason: '暂不完成' },
    })).toMatchObject({ status: 200, body: { data: { status: 'rejected' } } });
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(0);
  });

  it('refuses a stale task version at preview and leaves task and reviews untouched', async () => {
    const f = await fixture();
    const completion = {
      ...review(f.attempt.id, f.resultId!), activityId: f.activity.id,
      completeTask: { taskId, expectedTaskRevision: revision + 5, completeChildren: false, expectedChildRevisions: {} },
    };
    expect(await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/completion/preview`, body: completion,
    })).toMatchObject({ status: 409, body: { code: 'VERSION_CONFLICT' } });
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(0);
  });

  it('cancels from a live running snapshot and recognizes natural completion and unknown without resend', async () => {
    const f = await fixture({ running: true });
    const snapshot = (status: 'inProgress' | 'completed' | 'unknown') => syncHarness(f.node, f.session.id, {
      type: 'snapshot', epoch: 2, threadId: f.session.threadId!, seq: 5,
      view: {
        messages: [{ id: randomUUID(), role: 'user', turnId: f.nativeTurnId, text: 'Review HTTP instruction', clientCommandId: f.commandId }],
        turn: { id: f.nativeTurnId, status }, approvals: [], error: null,
      },
    });
    await snapshot('inProgress');
    const path = `/api/v1/work-activities/${f.activity.id}/cancel`;
    const body = { activityId: f.activity.id, attemptId: f.attempt.id, operationId: randomUUID() };
    const first = await call({ cookie, 'x-csrf-token': csrf }, { path, body });
    expect(first).toMatchObject({ status: 200, body: { data: { status: 'requesting' } } });
    const commands = await prisma.harnessCommand.count({ where: { sessionId: f.session.id } });
    expect(commands).toBe(2);

    const replay = await call({ cookie, 'x-csrf-token': csrf }, { path, body });
    expect(replay).toMatchObject({ status: 200, body: { data: { status: 'requesting', commandId: first.body.data.commandId } } });
    expect(await prisma.harnessCommand.count({ where: { sessionId: f.session.id } })).toBe(commands);

    await snapshot('completed');
    expect(await call({ cookie, 'x-csrf-token': csrf }, {
      path, body: { ...body, operationId: randomUUID() },
    })).toMatchObject({ status: 409, body: { code: 'WORK_ACTIVITY_TURN_NOT_RUNNING' } });
    expect(await prisma.harnessCommand.count({ where: { sessionId: f.session.id } })).toBe(commands);

    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(0);

    const unknownFixture = await fixture({ running: true });
    await syncHarness(unknownFixture.node, unknownFixture.session.id, {
      type: 'snapshot', epoch: 2, threadId: unknownFixture.session.threadId!, seq: 5,
      view: {
        messages: [{ id: randomUUID(), role: 'user', turnId: unknownFixture.nativeTurnId, text: 'Review HTTP instruction', clientCommandId: unknownFixture.commandId }],
        turn: { id: unknownFixture.nativeTurnId, status: 'unknown' }, approvals: [], error: null,
      },
    });
    const unknownPath = `/api/v1/work-activities/${unknownFixture.activity.id}/cancel`;
    const unknownBody = { activityId: unknownFixture.activity.id, attemptId: unknownFixture.attempt.id, operationId: randomUUID() };
    expect(await call({ cookie, 'x-csrf-token': csrf }, { path: unknownPath, body: unknownBody }))
      .toMatchObject({ status: 409, body: { code: 'WORK_ACTIVITY_TURN_UNVERIFIED' } });
    expect(await prisma.harnessCommand.count({ where: { sessionId: unknownFixture.session.id } })).toBe(1);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'todo', revision });
    expect(await prisma.workActivityReview.count({ where: { attemptId: unknownFixture.attempt.id } })).toBe(0);
  });

  it('refuses cancellation when the persisted running observation has no live attribution', async () => {
    const f = await fixture({ running: true });
    const before = await prisma.harnessCommand.count({ where: { sessionId: f.session.id } });
    expect(await call({ cookie, 'x-csrf-token': csrf }, {
      path: `/api/v1/work-activities/${f.activity.id}/cancel`,
      body: { activityId: f.activity.id, attemptId: f.attempt.id, operationId: randomUUID() },
    })).toMatchObject({ status: 409, body: { code: 'WORK_ACTIVITY_TURN_UNVERIFIED' } });
    expect(await prisma.harnessCommand.count({ where: { sessionId: f.session.id } })).toBe(before);
  });
});
