import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { leaseHarness, queueHarnessCommand, syncHarness } from './application/harness-sessions.js';
import { ownerActor, type Actor } from './application/security.js';
import { workActivityCancellationService, type WorkActivityTurnEvidence } from './application/work-activity-cancellation.js';
import { prisma } from './infrastructure/prisma.js';
import { HARNESS_FEATURE, type HarnessTurn } from './node-agent/harness-protocol.js';

const now = () => new Date().toISOString();

async function fixture() {
  const actor = { ...ownerActor, id: randomUUID() };
  const { workspaceId } = await prisma.syncWorkspace.upsert({
    where: { id: 'workspace' }, update: {},
    create: { id: 'workspace', workspaceId: randomUUID(), createdAt: now() },
  });
  const task = await prisma.task.create({ data: { title: 'Cancellation source', revision: 8, status: 'doing' } });
  const node = await prisma.agentNode.create({
    data: { name: 'Synthetic executor', tokenHash: randomUUID(), capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }),
      createdAt: now(), updatedAt: now(), lastSeenAt: now() },
  });
  const locationId = randomUUID();
  const requestData = {
    ownerId: actor.id, tracking: 'activity', groupId: randomUUID(), requestHash: 'fixture',
    sourceKind: 'task', sourceTaskId: task.id, sourceSnapshotJson: '{}', briefJson: '{}', briefHash: 'fixture',
    targetNodeId: node.id, targetLocationId: locationId, targetHarness: 'codex', createdAt: now(),
    targetJson: JSON.stringify({ version: 1, nodeId: node.id, locationId, harness: 'codex', pairingRevision: node.pairingRevision }),
  };
  const activity = await prisma.workRequest.create({ data: { ...requestData, requestId: randomUUID() } });
  const session = await prisma.harnessSession.create({
    data: {
      nodeId: node.id, activeNodeId: node.id, locationId, projectName: 'Fixture', startCommandId: randomUUID(),
      threadId: randomUUID(), epoch: 2, status: 'ready', createdAt: now(), updatedAt: now(),
    },
  });
  const commandId = randomUUID();
  const original = await prisma.harnessCommand.create({
    data: {
      sessionId: session.id, commandId, status: 'accepted',
      payload: JSON.stringify({ commandId, expectedEpoch: 2, operation: 'send', text: 'Fixture prompt' }),
      createdAt: now(), expiresAt: now(),
    },
  });
  const attempt = await prisma.workAttempt.create({
    data: {
      requestId: activity.id, sequence: 1, sessionId: session.id, commandId, nativeThreadId: session.threadId,
      nativeTurnId: randomUUID(), createdAt: now(),
    },
  });
  const execution = {
    workspaceId, ownerId: actor.id, attemptId: attempt.id, sessionId: session.id, commandId,
    nativeThreadId: session.threadId!, nativeTurnId: attempt.nativeTurnId!, epoch: 2,
  };
  let observation: WorkActivityTurnEvidence | null = { execution, status: 'inProgress' };
  let seq = 0;
  const publishTurn = async (turn: HarnessTurn, epoch = execution.epoch) =>
    syncHarness(node, session.id, {
      type: 'snapshot', threadId: execution.nativeThreadId, epoch, seq: ++seq,
      view: { messages: [{ id: 'original-user', turnId: execution.nativeTurnId, role: 'user', text: 'Fixture prompt', clientCommandId: commandId }],
        turn, approvals: [], error: null },
    });
  await publishTurn({ id: execution.nativeTurnId, status: 'inProgress' });
  // The callback stands in for C's authenticated command-bound turn observation.
  // The native queue and its receipt persistence below are the existing implementations.
  const evidence = vi.fn(async () => observation);
  const service = workActivityCancellationService(evidence);
  const input = { activityId: activity.id, attemptId: attempt.id, operationId: randomUUID() };
  const cancel = () => service.request(actor, workspaceId, input);
  const read = () => service.read(actor, workspaceId, input);
  const controls = () => prisma.harnessCommand.findMany({ where: { sessionId: session.id, commandId: { not: commandId } } });
  const operations = () => prisma.requestReceipt.findMany({ where: { actorId: actor.id } });
  const lease = () => leaseHarness(node.id, node.tokenHash);
  const ack = (id: string, status: 'accepted' | 'rejected' | 'unknown' | 'expired') =>
    syncHarness(node, session.id, { type: 'receipt', commandId: id, status });
  const retry = () => prisma.workAttempt.create({ data: { requestId: activity.id, sequence: 2, createdAt: now() } });
  return {
    actor, workspaceId, task, node, activity, requestData, session, original, attempt, execution, input,
    publishTurn, evidence, service, cancel, read, controls, operations, lease, ack, retry,
    observe: (value: WorkActivityTurnEvidence | null) => { observation = value; },
  };
}

afterEach(() => vi.unstubAllEnvs());

describe('explicit work activity cancellation', () => {
  it('queues the exact native interrupt once and preserves the task, attempt, reviews and artifacts', async () => {
    const f = await fixture();
    const earlierReview = await prisma.workActivityReview.create({
      data: { requestId: f.activity.id, attemptId: f.attempt.id, actorId: f.actor.id, decision: 'reject', comment: 'Historical fixture', createdAt: now() },
    });
    const earlierArtifact = await prisma.workArtifactReference.create({
      data: { requestId: f.activity.id, attemptId: f.attempt.id, kind: 'svg', name: 'diagram.svg', referenceJson: '{}', contentHash: 'fixture', createdAt: now() },
    });
    const [first, duplicate] = await Promise.all([f.cancel(), f.cancel()]);
    expect(first).toEqual({ ...f.input, commandId: expect.stringMatching(/^activity-cancel-[a-f0-9]{64}$/), status: 'requesting' });
    expect(duplicate).toEqual(first);
    const newOperation = { ...f.input, operationId: randomUUID() };
    expect(await f.service.request(f.actor, f.workspaceId, newOperation)).toEqual({ ...first, operationId: newOperation.operationId });
    const [queued] = await f.controls();
    expect(await f.controls()).toHaveLength(1);
    expect(JSON.parse(queued.payload)).toEqual({ commandId: first.commandId, operation: 'interrupt', expectedEpoch: 2, turnId: f.execution.nativeTurnId });
    expect(await f.operations()).toHaveLength(2);
    expect(await f.read()).toEqual(first);
    expect(await prisma.task.findUnique({ where: { id: f.task.id } })).toEqual(f.task);
    expect(await prisma.workAttempt.findMany({ where: { requestId: f.activity.id } })).toEqual([f.attempt]);
    expect(await prisma.workActivityReview.findMany({ where: { attemptId: f.attempt.id } })).toEqual([earlierReview]);
    expect(await prisma.workArtifactReference.findMany({ where: { attemptId: f.attempt.id } })).toEqual([earlierArtifact]);
    expect(await prisma.harnessCommand.findUnique({ where: { sessionId_commandId: { sessionId: f.session.id, commandId: f.original.commandId } } })).toEqual(f.original);
  });

  it('rejects wrong owner authority, workspace, group and reused operation content before queueing', async () => {
    const f = await fixture();
    await expect(f.service.request({ ...f.actor, kind: 'connection' } satisfies Actor, f.workspaceId, f.input))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.service.request(f.actor, randomUUID(), f.input)).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' });
    await expect(f.service.request({ ...f.actor, id: randomUUID() }, f.workspaceId, f.input))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    const other = await prisma.workRequest.create({ data: { ...f.requestData, requestId: randomUUID(), sourceTaskId: randomUUID() } });
    await expect(f.service.request(f.actor, f.workspaceId, { ...f.input, activityId: other.id }))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    await expect(f.service.request(f.actor, f.workspaceId, { ...f.input, turnId: f.execution.nativeTurnId }))
      .rejects.toMatchObject({ name: 'ZodError' });
    expect(await f.controls()).toEqual([]);
    expect(f.evidence).not.toHaveBeenCalled();
    await f.cancel();
    await expect(f.service.request(f.actor, f.workspaceId, { ...f.input, activityId: other.id }))
      .rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    vi.stubEnv('DOVUN_SYNC_URL', 'https://cancel-fixture.invalid');
    vi.stubEnv('DOVUN_SYNC_TOKEN', 'fixture-token-for-local-gate-only');
    await expect(f.read()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_LOCAL_ONLY' });
    expect(await f.controls()).toHaveLength(1);
  });

  it('leaves an unverified original turn, terminal turn or old attempt alone', async () => {
    const f = await fixture();
    const foreign = [
      null,
      { execution: f.execution, status: 'unknown' as const },
      ...[
        { epoch: 1 }, { commandId: randomUUID() }, { nativeTurnId: randomUUID() }, { nativeThreadId: randomUUID() },
        { sessionId: randomUUID() }, { attemptId: randomUUID() },
      ].map((bad) => ({ execution: { ...f.execution, ...bad }, status: 'inProgress' as const })),
    ];
    for (const evidence of foreign) {
      f.observe(evidence);
      await expect(f.cancel()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_TURN_UNVERIFIED' });
    }
    for (const status of ['completed', 'interrupted', 'failed'] as const) {
      f.observe({ execution: f.execution, status });
      await expect(f.cancel()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_TURN_NOT_RUNNING' });
    }
    f.observe({ execution: f.execution, status: 'inProgress' });
    await f.retry();
    await expect(f.cancel()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_ATTEMPT_STALE' });
    expect(await f.controls()).toEqual([]);
    expect(await f.operations()).toEqual([]);
  });

  it.each(['ended', 'later-turn', 'epoch-changed', 'pairing-changed', 'uncertain'] as const)(
    'lets a current native check veto stale running evidence after %s',
    async (scenario) => {
      const f = await fixture();
      if (scenario === 'ended') await f.publishTurn({ id: f.execution.nativeTurnId, status: 'completed' });
      if (scenario === 'later-turn') await f.publishTurn({ id: randomUUID(), status: 'inProgress' });
      if (scenario === 'epoch-changed') await f.publishTurn({ id: f.execution.nativeTurnId, status: 'inProgress' }, 3);
      if (scenario === 'pairing-changed') await prisma.agentNode.update({ where: { id: f.node.id }, data: { pairingRevision: { increment: 1 } } });
      if (scenario === 'uncertain') await f.publishTurn({ id: f.execution.nativeTurnId, status: 'unknown' });
      await expect(f.cancel()).rejects.toMatchObject({ code: scenario === 'ended' ? 'WORK_ACTIVITY_TURN_NOT_RUNNING' : 'WORK_ACTIVITY_TURN_UNVERIFIED' });
      expect(await f.controls()).toEqual([]);
      expect(await f.operations()).toEqual([]);
    },
  );

  it('distinguishes native acknowledgement, interruption of unknown cause and confirmed cancellation', async () => {
    const f = await fixture();
    const { commandId } = await f.cancel();
    expect((await f.lease())?.commands.map(({ command }) => command.commandId)).toEqual([commandId]);
    await f.ack(commandId, 'accepted');
    expect(await f.read()).toMatchObject({ status: 'requesting' });
    await f.publishTurn({ id: f.execution.nativeTurnId, status: 'interrupted' });
    expect(await f.read()).toMatchObject({ status: 'unknown' });
    f.observe({ execution: f.execution, status: 'interrupted', interruptedByCommandId: randomUUID() });
    expect(await f.read()).toMatchObject({ status: 'interrupted' });
    f.observe({ execution: f.execution, status: 'interrupted', interruptedByCommandId: commandId });
    expect(await f.read()).toMatchObject({ status: 'cancelled' });
    await f.retry();
    expect(await f.cancel()).toMatchObject({ commandId, status: 'cancelled' });
    expect(await f.controls()).toHaveLength(1);
  });

  it('keeps an ambiguous delivery unknown and lets the same native turn complete naturally', async () => {
    const f = await fixture();
    const { commandId } = await f.cancel();
    await f.lease();
    await f.ack(commandId, 'unknown');
    expect(await f.read()).toMatchObject({ status: 'unknown' });
    f.observe({ execution: { ...f.execution, nativeTurnId: randomUUID() }, status: 'completed' });
    expect(await f.cancel()).toMatchObject({ commandId, status: 'unknown' });
    f.observe({ execution: f.execution, status: 'completed' });
    expect(await f.read()).toMatchObject({ status: 'completed' });
    await expect(f.service.request(f.actor, f.workspaceId, { ...f.input, operationId: randomUUID() }))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_TURN_NOT_RUNNING' });
    expect(await f.controls()).toHaveLength(1);
  });

  it('keeps a replay unknown when its native command is missing without restoring or replacing it', async () => {
    const f = await fixture();
    const { commandId } = await f.cancel();
    await prisma.harnessCommand.delete({ where: { sessionId_commandId: { sessionId: f.session.id, commandId } } });
    expect(await f.read()).toMatchObject({ status: 'unknown' });
    expect(await f.cancel()).toMatchObject({ commandId, status: 'unknown' });
    expect(await f.controls()).toEqual([]);
    expect(await f.operations()).toHaveLength(1);
  });

  it('reports rejection and an unleased timeout without updating the native row on read', async () => {
    const f = await fixture();
    const { commandId } = await f.cancel();
    const where = { sessionId_commandId: { sessionId: f.session.id, commandId } };
    await prisma.harnessCommand.update({ where, data: { expiresAt: '2025-01-01T00:00:00.000Z' } });
    expect(await f.read()).toMatchObject({ status: 'not_applied' });
    expect(await prisma.harnessCommand.findUnique({ where })).toMatchObject({ status: 'queued' });
    await prisma.harnessCommand.update({ where, data: { expiresAt: '2099-01-01T00:00:00.000Z' } });
    await f.lease();
    await f.ack(commandId, 'rejected');
    expect(await f.read()).toMatchObject({ status: 'not_applied' });
    expect(await f.controls()).toHaveLength(1);
  });

  it('rolls the real queued interrupt back if the operation receipt cannot be committed', async () => {
    const f = await fixture();
    await prisma.$executeRaw`CREATE TRIGGER fixture_reject_cancel_receipt BEFORE INSERT ON RequestReceipt
      BEGIN SELECT RAISE(ABORT, 'fixture rejects operation receipt'); END`;
    try {
      await expect(f.cancel()).rejects.toThrow();
      expect(await f.controls()).toEqual([]);
      expect(await f.operations()).toEqual([]);
      await expect(f.read()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_CANCEL_NOT_FOUND' });
    } finally {
      await prisma.$executeRaw`DROP TRIGGER fixture_reject_cancel_receipt`;
    }
    expect(await f.cancel()).toMatchObject({ status: 'requesting' });
    expect(await f.controls()).toHaveLength(1);
  });

  it('keeps the existing direct Harness command entry and receipt replay', async () => {
    const f = await fixture();
    const command = { commandId: randomUUID(), operation: 'interrupt', expectedEpoch: 2, turnId: f.execution.nativeTurnId };
    const first = await queueHarnessCommand(f.session.id, command);
    expect(first).toMatchObject({ status: 'queued', commandId: command.commandId });
    expect(await queueHarnessCommand(f.session.id, command)).toEqual(first);
    expect(await f.operations()).toEqual([]);
    expect(await f.controls()).toHaveLength(1);
  });
});
