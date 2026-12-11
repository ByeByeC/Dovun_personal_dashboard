import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { leaseHarness, syncHarness } from './application/harness-sessions.js';
import { ownerActor } from './application/security.js';
import { readWorkActivity } from './application/work-activities.js';
import { workActivityArtifactService } from './application/work-activity-artifacts.js';
import { workActivityCancellationService } from './application/work-activity-cancellation.js';
import { workActivityCoreEvidence } from './application/work-activity-core-evidence.js';
import { recordWorkActivityReview } from './application/work-activity-review.js';
import { prisma } from './infrastructure/prisma.js';
import { HARNESS_FEATURE } from './node-agent/harness-protocol.js';

const now = () => new Date().toISOString();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type InsertedFinal = {
  attemptId: string; sessionId: string; commandId: string; epoch: number;
  nativeThreadId: string | null; nativeTurnId: string; nativeMessageId: string;
  phase: string | null; turnStatus: string; text: string; source: string; observedAt: string; contentHash?: string;
};
let createdEvidenceTable = false;
let createdDispatchTable = false;
let createdFinalTable = false;

beforeAll(async () => {
  // Synthetic C read columns for the standalone worktree. If C's actual
  // migrations are present in the fixture database, use those tables directly.
  const tables = await prisma.$queryRaw<Array<{ name: string }>>`SELECT name FROM sqlite_master WHERE type = 'table'`;
  createdEvidenceTable = !tables.some(({ name }) => name === 'work_attempt_evidence');
  createdDispatchTable = !tables.some(({ name }) => name === 'harness_dispatches');
  createdFinalTable = !tables.some(({ name }) => name === 'work_attempt_final_results');
  if (createdEvidenceTable) {
    await prisma.$executeRaw`CREATE TABLE work_attempt_evidence (
      id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, session_id TEXT NOT NULL, command_id TEXT NOT NULL,
      epoch INTEGER NOT NULL, seq INTEGER, native_thread_id TEXT, native_turn_id TEXT NOT NULL, turn_status TEXT NOT NULL,
      observed_at TEXT NOT NULL, source TEXT NOT NULL, UNIQUE (attempt_id, epoch, native_turn_id, turn_status)
    )`;
  }
  if (createdDispatchTable) {
    await prisma.$executeRaw`CREATE TABLE harness_dispatches (
      id TEXT PRIMARY KEY, work_request_id TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, workspace_id TEXT,
      session_id TEXT, send_command_id TEXT NOT NULL, authorized_at TEXT, authorization_id TEXT,
      request_hash TEXT NOT NULL, brief_hash TEXT NOT NULL, target_json TEXT NOT NULL, conversation_id TEXT NOT NULL,
      source_message_id TEXT NOT NULL, start_command_id TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`;
  }
  if (createdFinalTable) {
    await prisma.$executeRaw`CREATE TABLE work_attempt_final_results (
      id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, command_id TEXT NOT NULL,
      epoch INTEGER NOT NULL, native_thread_id TEXT, native_turn_id TEXT NOT NULL, native_message_id TEXT NOT NULL,
      phase TEXT, turn_status TEXT NOT NULL, text TEXT NOT NULL, content_hash TEXT NOT NULL, source TEXT NOT NULL,
      observed_at TEXT NOT NULL, created_at TEXT NOT NULL
    )`;
  }
});

afterAll(async () => {
  if (createdFinalTable) await prisma.$executeRaw`DROP TABLE work_attempt_final_results`;
  if (createdEvidenceTable) await prisma.$executeRaw`DROP TABLE work_attempt_evidence`;
  if (createdDispatchTable) await prisma.$executeRaw`DROP TABLE harness_dispatches`;
});
afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const actor = { ...ownerActor, id: randomUUID() };
  const { workspaceId } = await prisma.syncWorkspace.upsert({
    where: { id: 'workspace' }, update: {},
    create: { id: 'workspace', workspaceId: randomUUID(), createdAt: now() },
  });
  const node = await prisma.agentNode.create({
    data: { name: 'Fixture executor', tokenHash: randomUUID(), capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }),
      createdAt: now(), updatedAt: now(), lastSeenAt: now() },
  });
  const locationId = randomUUID();
  const sourceTaskId = randomUUID();
  const targetJson = JSON.stringify({ version: 1, nodeId: node.id, locationId, harness: 'codex', pairingRevision: node.pairingRevision });
  const requestData = {
    ownerId: actor.id, tracking: 'activity', groupId: randomUUID(), requestHash: hash('request'),
    sourceKind: 'task', sourceTaskId, sourceRevision: 4,
    sourceSnapshotJson: JSON.stringify({
      kind: 'task', taskId: sourceTaskId, topicId: null, revision: 4, title: 'Fixture task',
      status: 'doing', dueDate: null, description: '', resultSummary: '', capturedAt: now(),
    }),
    briefJson: JSON.stringify({
      version: 1, instruction: 'Synthetic instruction', scope: '', acceptance: '', attachments: [], truncated: false, capturedAt: now(),
    }),
    briefHash: hash('brief'), targetNodeId: node.id, targetLocationId: locationId, targetHarness: 'codex', targetJson,
    createdAt: now(),
  };
  const activity = await prisma.workRequest.create({ data: { ...requestData, requestId: randomUUID() } });
  const session = await prisma.harnessSession.create({
    data: {
      nodeId: node.id, activeNodeId: node.id, locationId, projectName: 'Fixture', startCommandId: randomUUID(),
      threadId: randomUUID(), epoch: 2, status: 'ready', createdAt: now(), updatedAt: now(),
    },
  });
  const commandId = randomUUID();
  await prisma.harnessCommand.create({
    data: {
      sessionId: session.id, commandId, status: 'accepted',
      payload: JSON.stringify({ commandId, expectedEpoch: 2, operation: 'send', text: 'Synthetic instruction' }),
      createdAt: now(), expiresAt: now(),
    },
  });
  const attempt = await prisma.workAttempt.create({
    data: {
      requestId: activity.id, sequence: 1, sessionId: session.id, commandId, nativeThreadId: session.threadId,
      nativeTurnId: randomUUID(), createdAt: now(),
    },
  });
  const scope = { workspaceId, ownerId: actor.id, attemptId: attempt.id, sessionId: session.id, commandId };
  const execution = { ...scope, nativeThreadId: session.threadId!, nativeTurnId: attempt.nativeTurnId!, epoch: 2 };
  const dispatchId = randomUUID();
  const authorizedAt = now();
  await prisma.$executeRaw`
    INSERT INTO harness_dispatches (
      id, work_request_id, owner_id, workspace_id, session_id, send_command_id, authorized_at, authorization_id,
      request_hash, brief_hash, target_json, conversation_id, source_message_id, start_command_id, state, created_at, updated_at
    ) VALUES (
      ${dispatchId}, ${activity.id}, ${actor.id}, ${workspaceId}, ${session.id}, ${commandId}, ${authorizedAt}, ${randomUUID()},
      ${activity.requestHash}, ${activity.briefHash}, ${targetJson}, '', '', ${session.startCommandId}, 'sent', ${authorizedAt}, ${authorizedAt}
    )`;
  const adapter = workActivityCoreEvidence(actor, workspaceId, activity.id);
  async function observe(status: string, patch: Partial<typeof execution> = {}) {
    const { attemptId, sessionId, commandId, nativeThreadId, nativeTurnId, epoch } = { ...execution, ...patch };
    const observedAt = now();
    await prisma.$executeRaw`
      INSERT INTO work_attempt_evidence(id, attempt_id, session_id, command_id, epoch, seq, native_thread_id, native_turn_id, turn_status, observed_at, source)
      VALUES (${randomUUID()}, ${attemptId}, ${sessionId}, ${commandId}, ${epoch}, 1, ${nativeThreadId}, ${nativeTurnId}, ${status}, ${observedAt}, 'events')
    `;
    return { observedAt, resultId: hash([attemptId, epoch, nativeTurnId, status].join('\0')) };
  }
  async function insertFinal(patch: Partial<InsertedFinal> = {}) {
    const merged: InsertedFinal = {
      attemptId: attempt.id, sessionId: session.id, commandId, epoch: 2,
      nativeThreadId: session.threadId, nativeTurnId: attempt.nativeTurnId!,
      nativeMessageId: randomUUID(), phase: 'final_answer', turnStatus: 'completed',
      text: 'Synthetic final response', source: 'snapshot', observedAt: now(), ...patch,
    };
    const contentHash = patch.contentHash ?? hash(merged.text);
    const observedAt = merged.observedAt;
    await prisma.$executeRaw`
      INSERT INTO work_attempt_final_results (
        id, attempt_id, session_id, command_id, epoch, native_thread_id, native_turn_id, native_message_id,
        phase, turn_status, text, content_hash, source, observed_at, created_at
      ) VALUES (
        ${randomUUID()}, ${merged.attemptId}, ${merged.sessionId}, ${merged.commandId},
        ${merged.epoch}, ${merged.nativeThreadId}, ${merged.nativeTurnId},
        ${merged.nativeMessageId}, ${merged.phase}, ${merged.turnStatus},
        ${merged.text}, ${contentHash}, ${merged.source}, ${observedAt}, ${observedAt}
      )
    `;
    return {
      ...merged, contentHash,
      resultId: hash([merged.attemptId, merged.commandId, String(merged.epoch), merged.nativeTurnId, merged.nativeMessageId, contentHash].join('\0')),
    };
  }
  const deleteFinal = () => prisma.$executeRaw`DELETE FROM work_attempt_final_results WHERE attempt_id = ${attempt.id}`;
  const read = () => prisma.$transaction((tx) => adapter.observe(tx, attempt.id));
  return {
    actor, workspaceId, node, requestData, activity, session, attempt, dispatchId, scope, execution, adapter,
    observe, insertFinal, deleteFinal, read,
  };
}

describe('frozen C evidence and activity capabilities', () => {
  it('exposes the frozen final result on the owner entry and submits the existing review path', async () => {
    const f = await fixture();
    await f.observe('completed');
    const final = await f.insertFinal();
    expect(await prisma.$transaction((tx) => f.adapter.readResult(tx, f.scope))).toMatchObject({
      execution: f.execution,
      result: { resultId: final.resultId, status: 'completed' },
      output: { messageId: final.nativeMessageId, contentHash: final.contentHash },
    });
    const detail = await readWorkActivity(f.actor, f.activity.id);
    expect(detail.requests[0].attempts[0]).toMatchObject({
      id: f.attempt.id,
      finalResult: {
        resultId: final.resultId, text: final.text, contentHash: final.contentHash,
        nativeMessageId: final.nativeMessageId, turnStatus: 'completed',
        availability: { stored: true, ownerOnly: true },
      },
    });
    const review = await recordWorkActivityReview(f.actor, f.workspaceId, {
      activityId: f.activity.id, attemptId: f.attempt.id, resultId: final.resultId,
      operationId: randomUUID(), decision: 'accept',
    }, f.adapter.readResult);
    expect(review.review).toMatchObject({ resultId: final.resultId, decision: 'accept' });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(1);
  });

  it('keeps a completed attempt without a frozen final message pending and refuses review', async () => {
    const f = await fixture();
    await f.observe('completed');
    expect(await prisma.$transaction((tx) => f.adapter.readResult(tx, f.scope))).toBeNull();
    const detail = await readWorkActivity(f.actor, f.activity.id);
    expect(detail.requests[0].attempts[0]).toMatchObject({ id: f.attempt.id, finalResult: null });
    await expect(recordWorkActivityReview(f.actor, f.workspaceId, {
      activityId: f.activity.id, attemptId: f.attempt.id, resultId: hash('no final'),
      operationId: randomUUID(), decision: 'accept',
    }, f.adapter.readResult)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' });
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(0);
  });

  it('reads the exact persisted terminal identity after the session has advanced and leaves review and artifact unavailable', async () => {
    const f = await fixture();
    const { resultId, observedAt } = await f.observe('completed');
    await prisma.harnessSession.update({ where: { id: f.session.id }, data: { epoch: 3 } });
    await f.observe('inProgress', { epoch: 3, nativeTurnId: randomUUID() });
    expect(await f.read()).toEqual({
      status: 'observed', execution: f.execution,
      request: {
        id: f.activity.id, groupId: f.activity.groupId, sourceKind: 'task', sourceRevision: 4,
        sourceTaskId: f.activity.sourceTaskId, sourceConversationId: null, sourceMessageId: null,
      },
      observation: { turnStatus: 'completed', resultId, source: 'events', observedAt },
    });
    expect(await prisma.$transaction((tx) => f.adapter.readTurn(tx, f.execution)))
      .toEqual({ execution: f.execution, status: 'completed' });
    const input = { activityId: f.activity.id, attemptId: f.attempt.id, resultId };
    await expect(recordWorkActivityReview(f.actor, f.workspaceId, { ...input, operationId: randomUUID(), decision: 'accept' }, f.adapter.readResult))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' });
    const readSvg = vi.fn();
    const artifacts = workActivityArtifactService({ readEvidence: f.adapter.readArtifact, readSvg });
    await expect(artifacts.record(f.actor, f.workspaceId, { ...input, nativeId: hash('not a manifest entry') }))
      .resolves.toEqual({ status: 'unavailable', reason: 'unverified' });
    expect(readSvg).not.toHaveBeenCalled();
    expect(await prisma.workActivityReview.count({ where: { attemptId: f.attempt.id } })).toBe(0);
    expect(await prisma.workArtifactReference.count({ where: { attemptId: f.attempt.id } })).toBe(0);
  });

  it('does not promote running or unknown observations to final IDs or authorize cancellation from persisted running alone', async () => {
    const f = await fixture();
    await f.observe('inProgress');
    expect(await f.read()).toMatchObject({ observation: { turnStatus: 'inProgress', resultId: null } });
    const cancellation = workActivityCancellationService(f.adapter.readTurn);
    await expect(cancellation.request(f.actor, f.workspaceId, { activityId: f.activity.id, attemptId: f.attempt.id, operationId: randomUUID() }))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_TURN_UNVERIFIED' });
    await f.observe('unknown');
    expect(await f.read()).toMatchObject({ observation: { turnStatus: 'unknown', resultId: null } });
    expect(await prisma.$transaction((tx) => f.adapter.readResult(tx, f.scope))).toBeNull();
    expect(await prisma.harnessCommand.count({ where: { sessionId: f.session.id } })).toBe(1);
  });

  it('rejects unrelated and contradictory native statuses and mismatched work or workspace authority', async () => {
    const f = await fixture();
    await f.observe('completed', { nativeTurnId: randomUUID() });
    await f.observe('completed', { epoch: 3 });
    await f.observe('completed', { nativeThreadId: randomUUID(), epoch: 4 });
    expect(await f.read()).toEqual({ status: 'unavailable', reason: 'unverified' });
    await f.observe('completed');
    await expect(prisma.$transaction((tx) => workActivityCoreEvidence(f.actor, randomUUID(), f.activity.id).observe(tx, f.attempt.id)))
      .rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' });
    const foreign = await prisma.workRequest.create({ data: { ...f.requestData, sourceTaskId: randomUUID(), requestId: randomUUID() } });
    await expect(prisma.$transaction((tx) => workActivityCoreEvidence(f.actor, f.workspaceId, foreign.id).observe(tx, f.attempt.id)))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    await prisma.$executeRaw`UPDATE harness_dispatches SET workspace_id = ${randomUUID()} WHERE id = ${f.dispatchId}`;
    expect(await f.read()).toEqual({ status: 'unavailable', reason: 'unverified' });
    await prisma.$executeRaw`UPDATE harness_dispatches SET workspace_id = ${f.workspaceId} WHERE id = ${f.dispatchId}`;
    await f.observe('failed');
    expect(await f.read()).toEqual({ status: 'unavailable', reason: 'unverified' });
  });

  it('requires the authorized original dispatch and current trusted pairing', async () => {
    const f = await fixture();
    await f.observe('completed');
    await prisma.$executeRaw`UPDATE harness_dispatches SET authorized_at = NULL WHERE id = ${f.dispatchId}`;
    expect(await f.read()).toEqual({ status: 'unavailable', reason: 'unverified' });
    await prisma.$executeRaw`UPDATE harness_dispatches SET authorized_at = ${now()} WHERE id = ${f.dispatchId}`;
    await prisma.agentNode.update({ where: { id: f.node.id }, data: { pairingRevision: { increment: 1 } } });
    expect(await f.read()).toEqual({ status: 'unavailable', reason: 'unverified' });
  });

  it('requires the frozen final row to match the observed attempt, command, thread, turn and epoch', async () => {
    const f = await fixture();
    await f.observe('completed');
    const wrongRows: Array<Partial<InsertedFinal>> = [
      { sessionId: randomUUID() }, { commandId: randomUUID() }, { nativeThreadId: randomUUID() }, { nativeThreadId: null },
      { nativeTurnId: randomUUID() }, { epoch: 3 }, { turnStatus: 'failed' },
      { text: '', contentHash: hash('') }, { contentHash: 'not-a-hash' },
    ];
    for (const patch of wrongRows) {
      await f.insertFinal(patch);
      expect(await prisma.$transaction((tx) => f.adapter.readResult(tx, f.scope))).toBeNull();
      await f.deleteFinal();
    }
    const final = await f.insertFinal();
    expect(await prisma.$transaction((tx) => f.adapter.readResult(tx, f.scope)))
      .toMatchObject({ result: { resultId: final.resultId }, output: { messageId: final.nativeMessageId } });
  });

  it('requires the authenticated native manifest entry for artifact provenance', async () => {
    const f = await fixture();
    await f.observe('completed');
    const final = await f.insertFinal();
    const nativeId = hash('synthetic SVG reference');
    expect(await prisma.$transaction((tx) => f.adapter.readArtifact(tx, f.scope, nativeId))).toBeNull();
    const entry = {
      nativeId, kind: 'svg', resultId: final.resultId, turnId: f.execution.nativeTurnId,
      messageId: final.nativeMessageId, contentHash: hash('synthetic SVG bytes'),
    };
    const readArtifactEntry = vi.fn(async () => entry);
    const adapter = workActivityCoreEvidence(f.actor, f.workspaceId, f.activity.id, { readArtifactEntry });
    expect(await prisma.$transaction((tx) => adapter.readArtifact(tx, f.scope, nativeId)))
      .toMatchObject({ resultMessageId: final.nativeMessageId, artifact: entry });
    for (const patch of [{ resultId: hash('another result') }, { turnId: randomUUID() }, { messageId: randomUUID() }]) {
      readArtifactEntry.mockResolvedValueOnce({ ...entry, ...patch });
      expect(await prisma.$transaction((tx) => adapter.readArtifact(tx, f.scope, nativeId))).toBeNull();
    }
    expect(await prisma.$transaction((tx) => adapter.readArtifact(tx, f.scope, hash('other asset')))).toBeNull();
  });

  it('can read the same interrupted turn after an accepted interrupt without manufacturing cancellation attribution', async () => {
    const f = await fixture();
    await f.observe('inProgress');
    await syncHarness(f.node, f.session.id, {
      type: 'snapshot', epoch: f.execution.epoch, threadId: f.execution.nativeThreadId, seq: 1,
      view: { messages: [{ id: 'synthetic-user', role: 'user', turnId: f.execution.nativeTurnId, text: 'Fixture', clientCommandId: f.execution.commandId }],
        turn: { status: 'inProgress', id: f.execution.nativeTurnId }, approvals: [], error: null },
    });
    const live = workActivityCoreEvidence(f.actor, f.workspaceId, f.activity.id, {
      readLiveTurn: async () => ({ execution: f.execution, status: 'inProgress' }),
    });
    const input = { activityId: f.activity.id, attemptId: f.attempt.id, operationId: randomUUID() };
    const { commandId } = await workActivityCancellationService(live.readTurn).request(f.actor, f.workspaceId, input);
    await leaseHarness(f.node.id, f.node.tokenHash);
    await syncHarness(f.node, f.session.id, { type: 'receipt', commandId, status: 'accepted' });
    await f.observe('interrupted');
    await expect(workActivityCancellationService(f.adapter.readTurn).read(f.actor, f.workspaceId, input))
      .resolves.toMatchObject({ status: 'interrupted', commandId });
  });

  it('reports the standalone worktree unavailable without changing evidence when C tables are missing', async () => {
    const f = await fixture();
    await f.observe('completed');
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`ALTER TABLE work_attempt_evidence RENAME TO fixture_hidden_work_evidence`;
      try {
        expect(await f.adapter.observe(tx, f.attempt.id)).toEqual({ status: 'unavailable', reason: 'core_unavailable' });
      } finally {
        await tx.$executeRaw`ALTER TABLE fixture_hidden_work_evidence RENAME TO work_attempt_evidence`;
      }
    });
    expect(await f.read()).toMatchObject({ observation: { turnStatus: 'completed' } });
  });

  it('treats a pre-authorization dispatch schema as unavailable even when the older C tables exist', async () => {
    const f = await fixture();
    await f.observe('completed');
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`ALTER TABLE harness_dispatches RENAME COLUMN workspace_id TO fixture_hidden_workspace`;
      try {
        expect(await f.adapter.observe(tx, f.attempt.id)).toEqual({ status: 'unavailable', reason: 'core_unavailable' });
      } finally {
        await tx.$executeRaw`ALTER TABLE harness_dispatches RENAME COLUMN fixture_hidden_workspace TO workspace_id`;
      }
    });
  });
});
