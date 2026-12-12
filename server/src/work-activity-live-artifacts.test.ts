import { createHash, randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type ErrorRequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordWorkAttemptEvidence } from './application/work-attempt-evidence.js';
import { requestHarnessSnapshot, syncHarness } from './application/harness-sessions.js';
import { finalResultId, recordWorkAttemptFinalResults } from './application/work-final-results.js';
import { workActivityCoreEvidence } from './application/work-activity-core-evidence.js';
import { readLiveActivityArtifact } from './application/work-activity-live-artifacts.js';
import { identityMiddleware, ownerActor } from './application/security.js';
import { prisma } from './infrastructure/prisma.js';
import { nativeArtifactId, readHarnessArtifacts } from './node-agent/harness-artifacts.js';
import { HARNESS_FEATURE, HARNESS_SVG_LIMIT, type HarnessArtifact, type HarnessMessage, type HarnessSnapshot } from './node-agent/harness-protocol.js';
import { createWorkActivitiesRouter } from './routes/work-activities.js';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg>';
const now = () => new Date().toISOString();
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const scratch: string[] = [];

let snapshot: HarnessSnapshot | null = null;
const routerApp = express();
routerApp.use('/api/v1/work-activities', identityMiddleware, createWorkActivitiesRouter({ snapshotProvider: async () => snapshot }));
const renderError: ErrorRequestHandler = (error, _req, res, _next) => {
  res.status(error.name === 'ZodError' ? 400 : error.status ?? error.statusCode ?? 500).json({ code: error.code });
};
routerApp.use(renderError);

function get(headers: IncomingMessage['headers'], path: string) {
  return new Promise<{ status: number; body: any }>((resolve) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = 'GET';
    req.url = path;
    req.headers = { host: 'localhost', ...headers };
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
let cookie: string;

beforeEach(async () => {
  actor = ownerActor;
  const workspace = await prisma.syncWorkspace.upsert({
    where: { id: 'workspace' }, update: {},
    create: { id: 'workspace', workspaceId: randomUUID(), createdAt: now() },
  });
  workspaceId = workspace.workspaceId;
  const sessionToken = randomUUID();
  await prisma.localSession.create({ data: {
    id: randomUUID(), tokenHash: hash(sessionToken), csrfHash: hash(hash(`csrf:${sessionToken}`)),
    expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: now(),
  } });
  cookie = `dovun_session=${sessionToken}`;
});
afterEach(async () => {
  snapshot = null;
  for (const root of scratch.splice(0)) await rm(root, { recursive: true, force: true });
  await prisma.workArtifactReference.deleteMany({ where: { request: { ownerId: ownerActor.id } } });
  await prisma.workActivityReview.deleteMany({ where: { request: { ownerId: ownerActor.id } } });
  await prisma.workAttemptFinalResult.deleteMany({ where: { attempt: { request: { ownerId: ownerActor.id } } } });
  await prisma.workAttemptEvidence.deleteMany({ where: { attempt: { request: { ownerId: ownerActor.id } } } });
  await prisma.harnessDispatch.deleteMany({ where: { request: { ownerId: ownerActor.id } } });
  await prisma.workAttempt.deleteMany({ where: { request: { ownerId: ownerActor.id } } });
  await prisma.workRequest.deleteMany({ where: { ownerId: ownerActor.id } });
  const nodes = await prisma.agentNode.findMany({ where: { name: 'Live artifact node' }, select: { id: true } });
  const nodeIds = nodes.map(({ id }) => id);
  const sessions = await prisma.harnessSession.findMany({ where: { nodeId: { in: nodeIds } }, select: { id: true } });
  const sessionIds = sessions.map(({ id }) => id);
  await prisma.harnessCommand.deleteMany({ where: { sessionId: { in: sessionIds } } });
  await prisma.harnessSession.deleteMany({ where: { id: { in: sessionIds } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.project.deleteMany({ where: { name: 'Live artifact project' } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
});

async function fixture(options: { final?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dovun-live-artifact-'));
  scratch.push(root);
  const cwd = join(root, 'project');
  await mkdir(cwd);
  const file = join(cwd, 'diagram.svg');
  await writeFile(file, svg);

  const task = await prisma.task.create({ data: { title: 'Live artifact task' } });
  const node = await prisma.agentNode.create({ data: {
    name: 'Live artifact node', tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: 'test',
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: now(), createdAt: now(), updatedAt: now(),
  } });
  const project = await prisma.project.create({ data: { name: 'Live artifact project', createdAt: now(), updatedAt: now() } });
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId: node.id, path: cwd, status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now(),
  } });
  const targetJson = JSON.stringify({
    version: 1, kind: 'project', nodeId: node.id, locationId: location.id, pairingRevision: node.pairingRevision,
    projectId: project.id, harness: 'codex', path: cwd,
  });
  const activity = await prisma.workRequest.create({ data: {
    ownerId: actor.id, tracking: 'activity', groupId: randomUUID(), requestHash: hash('request'),
    sourceKind: 'task', sourceTaskId: task.id, sourceRevision: 1, sourceSnapshotJson: '{}', briefJson: '{}', briefHash: hash('brief'),
    targetNodeId: node.id, targetLocationId: location.id, targetHarness: 'codex', targetJson, createdAt: now(), requestId: randomUUID(),
  } });
  const session = await prisma.harnessSession.create({ data: {
    nodeId: node.id, activeNodeId: node.id, locationId: location.id, cwd, projectName: 'Live artifact',
    harness: 'codex', startCommandId: randomUUID(), threadId: randomUUID(), epoch: 2, status: 'ready', createdAt: now(), updatedAt: now(),
  } });
  const commandId = randomUUID();
  await prisma.harnessCommand.create({ data: {
    sessionId: session.id, commandId, status: 'accepted',
    payload: JSON.stringify({ commandId, expectedEpoch: 2, operation: 'send', text: 'Live artifact prompt' }),
    createdAt: now(), expiresAt: now(),
  } });
  const user: HarnessMessage = { id: randomUUID(), turnId: randomUUID(), role: 'user', text: 'Live artifact prompt', clientCommandId: commandId };
  const assistant: HarnessMessage = { id: randomUUID(), turnId: user.turnId, role: 'assistant', text: '[diagram](diagram.svg)', phase: 'final_answer' };
  const attempt = await prisma.workAttempt.create({ data: {
    requestId: activity.id, sequence: 1, sessionId: session.id, commandId, nativeThreadId: session.threadId,
    nativeTurnId: user.turnId, createdAt: now(),
  } });
  await prisma.$executeRaw`
    INSERT INTO harness_dispatches (
      id, work_request_id, owner_id, workspace_id, session_id, send_command_id, authorized_at, authorization_id,
      request_hash, brief_hash, target_json, conversation_id, source_message_id, start_command_id, state, created_at, updated_at
    ) VALUES (
      ${randomUUID()}, ${activity.id}, ${actor.id}, ${workspaceId}, ${session.id}, ${commandId}, ${now()}, ${randomUUID()},
      ${activity.requestHash}, ${activity.briefHash}, ${targetJson}, '', '', ${session.startCommandId}, 'sent', ${now()}, ${now()}
    )`;
  await recordWorkAttemptEvidence(session.id, 2, 1, 'snapshot', [{
    commandId, nativeThreadId: session.threadId, nativeTurnId: user.turnId, turnStatus: 'completed',
  }]);
  let resultId = hash('no final');
  if (options.final !== false) {
    await recordWorkAttemptFinalResults(session.id, 2, 'snapshot', {
      threadId: session.threadId!, messages: [user, assistant],
      turn: { id: user.turnId, status: 'completed' }, turns: [{ id: user.turnId, status: 'completed' }],
    });
    const final = await prisma.workAttemptFinalResult.findUniqueOrThrow({ where: { attemptId: attempt.id } });
    resultId = finalResultId(final);
  }
  let artifacts = await readHarnessArtifacts(assistant, cwd, [cwd]);
  const makeSnapshot = (entries: HarnessArtifact[] = artifacts, message = assistant): HarnessSnapshot => ({
    type: 'snapshot', threadId: session.threadId!, epoch: 2, seq: 1,
    view: {
      messages: [user, message], turn: { id: user.turnId, status: 'completed' },
      turns: [{ id: user.turnId, status: 'completed' }], approvals: [], error: null, artifacts: entries,
    },
  });
  snapshot = makeSnapshot();
  const path = (nativeIdValue: string, result = resultId) =>
    `/api/v1/work-activities/${activity.id}/attempts/${attempt.id}/artifacts/${nativeIdValue}?resultId=${result}`;
  return {
    root, cwd, file, task, node, project, location, activity, session, commandId, user, assistant, attempt, path,
    resultId, get nativeId() { return artifacts[0]?.id; }, artifacts,
    refreshArtifacts: async (entries?: HarnessArtifact[], message?: HarnessMessage) => {
      artifacts = entries ?? await readHarnessArtifacts(message ?? assistant, cwd, [cwd]);
      snapshot = makeSnapshot(artifacts, message ?? assistant);
      return artifacts;
    },
    clearSnapshot: () => { snapshot = null; },
  };
}

describe('authenticated harness snapshot read', () => {
  it('waits for a fresh node snapshot and returns the cached or null value on timeout', async () => {
    const node = await prisma.agentNode.create({ data: {
      name: 'Live artifact node', tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: 'test',
      capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: now(), createdAt: now(), updatedAt: now(),
    } });
    const session = await prisma.harnessSession.create({ data: {
      nodeId: node.id, activeNodeId: node.id, locationId: randomUUID(), projectName: 'Live artifact',
      harness: 'codex', startCommandId: randomUUID(), threadId: randomUUID(), epoch: 2, status: 'ready', createdAt: now(), updatedAt: now(),
    } });
    expect(await requestHarnessSnapshot(session.id, 30)).toBeNull();
    const pending = requestHarnessSnapshot(session.id, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await syncHarness(node, session.id, {
      type: 'snapshot', epoch: 2, threadId: session.threadId!, seq: 1,
      view: { messages: [], turn: null, approvals: [], error: null },
    });
    await expect(pending).resolves.toMatchObject({ type: 'snapshot', epoch: 2, threadId: session.threadId });
    await expect(requestHarnessSnapshot(session.id, 20)).resolves.toMatchObject({ type: 'snapshot', epoch: 2 });
    await expect(requestHarnessSnapshot(session.id, 20, { requireFresh: true })).resolves.toBeNull();
  });
});

describe('live work activity artifact read entry', () => {
  it('returns controlled SVG bytes for the exact final message and turn', async () => {
    const f = await fixture();
    const response = await get({ cookie }, f.path(f.nativeId));
    expect(response).toMatchObject({
      status: 200,
      body: { data: { status: 'available', encoding: 'base64',
        artifact: { nativeId: f.nativeId, kind: 'svg', name: 'diagram.svg', contentHash: hash(svg) } } },
    });
    expect(Buffer.from(response.body.data.content, 'base64').toString('utf8')).toBe(svg);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).toMatchObject({ status: 'todo', revision: 1 });
    expect(await prisma.workActivityReview.count({ where: { requestId: f.activity.id } })).toBe(0);
    expect(await prisma.workArtifactReference.count({ where: { requestId: f.activity.id } })).toBe(0);
  });

  it('rejects file change, revoked roots, disconnect, unsafe paths, oversized bytes and cross-turn artifacts', async () => {
    const f = await fixture();
    const originalId = f.nativeId;
    await writeFile(f.file, `${svg}\n<!-- changed -->`);
    await f.refreshArtifacts();
    expect(await get({ cookie }, f.path(f.nativeId)))
      .toMatchObject({ status: 200, body: { data: { status: 'available' } } });
    // The old native ID no longer finds the changed file.
    const oldId = nativeArtifactId(f.assistant.id, 'diagram.svg', svg);
    expect(await get({ cookie }, f.path(oldId)))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'changed' } } });

    await f.refreshArtifacts([]);
    expect(await get({ cookie }, f.path(originalId)))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'permission_revoked' } } });

    f.clearSnapshot();
    expect(await get({ cookie }, f.path(originalId)))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'read_failed' } } });

    const unsafe = { ...f.artifacts[0], href: '../outside.svg' };
    unsafe.id = nativeArtifactId(unsafe.messageId, unsafe.href, unsafe.source);
    await f.refreshArtifacts([unsafe]);
    expect(await get({ cookie }, f.path(unsafe.id)))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'unsupported' } } });

    const otherTurn = { ...f.artifacts[0], turnId: randomUUID() };
    otherTurn.id = nativeArtifactId(otherTurn.messageId, otherTurn.href, otherTurn.source);
    await f.refreshArtifacts([otherTurn]);
    expect(await get({ cookie }, f.path(otherTurn.id)))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'unverified' } } });

    const oversized = { ...f.artifacts[0], source: `<svg>${'x'.repeat(HARNESS_SVG_LIMIT)}</svg>` };
    oversized.id = nativeArtifactId(oversized.messageId, oversized.href, oversized.source);
    await f.refreshArtifacts([oversized]);
    expect(await get({ cookie }, f.path(oversized.id)))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'unsupported' } } });
  });

  it('requires the formal final result, exact result ID and owner scope', async () => {
    const missing = await fixture({ final: false });
    expect(await get({ cookie }, missing.path(missing.nativeId)))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'unverified' } } });

    const f = await fixture();
    expect(await get({ cookie }, f.path(f.nativeId, hash('wrong result'))))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'unverified' } } });

    const other = { ...ownerActor, id: randomUUID() };
    const adapter = workActivityCoreEvidence(other, workspaceId, f.activity.id);
    await expect(readLiveActivityArtifact(other, workspaceId, {
      activityId: f.activity.id, attemptId: f.attempt.id, resultId: f.resultId, nativeId: f.nativeId,
    })).rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    await expect(prisma.$transaction((tx) => adapter.readResult(tx, {
      workspaceId, ownerId: other.id, attemptId: f.attempt.id, sessionId: f.session.id, commandId: f.commandId,
    }))).rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    expect(await prisma.workArtifactReference.count({ where: { requestId: f.activity.id } })).toBe(0);
  });

  it('does not expose a stale or malformed native reference', async () => {
    const f = await fixture();
    const nativeId = f.nativeId;
    await unlink(f.file);
    await f.refreshArtifacts([]);
    expect(await get({ cookie }, f.path(nativeId)))
      .toMatchObject({ status: 200, body: { data: { status: 'unavailable', reason: 'permission_revoked' } } });
    expect(await get({ cookie }, f.path('not-a-hash')))
      .toMatchObject({ status: 400 });
  });
});
