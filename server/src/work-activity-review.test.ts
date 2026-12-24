import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandService } from './application/commands.js';
import { OrchestrationService } from './application/orchestration/service.js';
import { internalActor, ownerActor, type Actor } from './application/security.js';
import { recordWorkActivityReview, workActivityCompletionService, type WorkActivityResultEvidence } from './application/work-activity-review.js';
import { prisma } from './infrastructure/prisma.js';

const now = () => new Date().toISOString();

async function fixture() {
  const actor = { ...ownerActor, id: randomUUID() };
  const { workspaceId } = await prisma.syncWorkspace.upsert({
    where: { id: 'workspace' }, update: {},
    create: { id: 'workspace', workspaceId: randomUUID(), createdAt: now() },
  });
  const task = await prisma.task.create({ data: { title: 'Review source', revision: 5 } });
  const child = await prisma.task.create({ data: { title: 'Child', revision: 3, parentId: task.id } });
  const session = await prisma.harnessSession.create({
    data: {
      nodeId: randomUUID(), locationId: randomUUID(), projectName: 'Fixture', startCommandId: randomUUID(),
      threadId: randomUUID(), epoch: 2, status: 'ready', createdAt: now(), updatedAt: now(),
    },
  });
  const requestData = {
    ownerId: actor.id, tracking: 'activity', groupId: randomUUID(),
    requestHash: 'fixture', sourceKind: 'task', sourceTaskId: task.id, sourceSnapshotJson: '{}',
    briefJson: '{}', briefHash: 'fixture', targetJson: '{}', targetNodeId: session.nodeId,
    targetLocationId: session.locationId, targetHarness: 'codex', createdAt: now(),
  };
  const activity = await prisma.workRequest.create({ data: { ...requestData, requestId: randomUUID() } });
  async function addAttempt(requestId: string, sequence: number) {
    const commandId = randomUUID();
    await prisma.harnessCommand.create({
      data: {
        sessionId: session.id, commandId, status: 'accepted', dispatchedAt: now(),
        payload: JSON.stringify({ commandId, expectedEpoch: 2, operation: 'send', text: 'Fixture prompt' }),
        createdAt: now(), expiresAt: '2025-01-01T00:00:00.000Z',
      },
    });
    return prisma.workAttempt.create({
      data: { requestId, sequence, sessionId: session.id, commandId, nativeThreadId: session.threadId, nativeTurnId: randomUUID(), createdAt: now() },
    });
  }
  const attempt = await addAttempt(activity.id, 1);
  const input = { activityId: activity.id, attemptId: attempt.id, operationId: randomUUID(), resultId: randomUUID(), decision: 'accept' } as const;
  const identity = {
    workspaceId, ownerId: actor.id, attemptId: attempt.id, sessionId: session.id,
    commandId: attempt.commandId!, nativeThreadId: attempt.nativeThreadId!, nativeTurnId: attempt.nativeTurnId!, epoch: 2,
  };
  // Stage C has no production result adapter. These fixtures model independent durable
  // command and result facts so the review writer's checks can run in isolation.
  const evidence: WorkActivityResultEvidence = {
    execution: identity, result: { ...identity, resultId: input.resultId, status: 'completed' },
    output: { messageId: randomUUID(), contentHash: createHash('sha256').update('Synthetic final response').digest('hex') },
  };
  const read = vi.fn(async () => evidence);
  const review = (overrides: Record<string, unknown> = {}) => recordWorkActivityReview(actor, workspaceId, { ...input, ...overrides }, read);
  const reviews = () => prisma.workActivityReview.findMany({ where: { requestId: activity.id } });
  const commands = () => prisma.harnessCommand.findMany({ where: { sessionId: session.id }, orderBy: { commandId: 'asc' } });
  return { actor, task, child, session, activity, requestData, attempt, addAttempt, input, workspaceId, evidence, read, review, reviews, commands };
}

afterEach(() => vi.unstubAllEnvs());

async function completionFixture(approval: 'owner_confirmation' | 'proposal' = 'owner_confirmation') {
  const f = await fixture();
  const input = {
    ...f.input,
    completeTask: {
      taskId: f.task.id, expectedTaskRevision: f.task.revision,
      completeChildren: true, expectedChildRevisions: { [f.child.id]: f.child.revision },
    },
  };
  const completion = workActivityCompletionService(f.workspaceId, f.read, approval);
  const changes = () => prisma.changeRecord.findMany({ where: { actorId: f.actor.id } });
  const tasks = () => prisma.task.findMany({ where: { id: { in: [f.task.id, f.child.id] } }, orderBy: { revision: 'desc' } });
  async function assertUnchanged() {
    expect(await tasks()).toEqual([f.task, f.child]);
    expect(await f.reviews()).toEqual([]);
    expect(await changes()).toEqual([]);
  }
  return { ...f, input, completion, tasks, changes, assertUnchanged };
}

describe('work activity human review', () => {
  it('appends a verified decision without changing the source parent, child or execution', async () => {
    const f = await fixture();
    const commands = await f.commands();
    expect(await f.reviews()).toEqual([]);
    const accepted = await f.review();
    expect(accepted).toMatchObject({
      replayed: false,
      review: {
        workspaceId: f.workspaceId, actorId: f.actor.id, operationId: f.input.operationId,
        resultId: f.input.resultId, requestId: f.activity.id, attemptId: f.attempt.id,
        decision: 'accept', comment: '', createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
    });
    expect(await f.reviews()).toEqual([accepted.review]);
    expect(await f.commands()).toEqual(commands);
    for (const task of [f.task, f.child]) {
      expect(await prisma.task.findUnique({ where: { id: task.id } })).toEqual(task);
    }
  });

  it('requires a rejection reason, preserves it and leaves rework to another request', async () => {
    const f = await fixture();
    const commands = await f.commands();
    await expect(f.review({ decision: 'reject', comment: ' \t\n ' })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    expect(f.read).not.toHaveBeenCalled();
    const rejected = await f.review({ decision: 'reject', comment: '  缺少回归证据  ' });
    expect(rejected.review).toMatchObject({ decision: 'reject', comment: '缺少回归证据' });
    expect(await f.review({ decision: 'reject', comment: '缺少回归证据' })).toEqual({ ...rejected, replayed: true });
    expect(await prisma.workAttempt.count({ where: { requestId: f.activity.id } })).toBe(1);
    expect(await prisma.workRequest.count({ where: { ownerId: f.actor.id } })).toBe(1);
    expect(await f.commands()).toEqual(commands);
    expect(await prisma.task.findUnique({ where: { id: f.task.id } })).toEqual(f.task);
  });

  it('checks owner and exact workspace before loading result evidence or returning a replay', async () => {
    const f = await fixture();
    await f.review();
    f.read.mockClear();
    for (const actor of [internalActor, { ...f.actor, kind: 'connection' } satisfies Actor]) {
      await expect(recordWorkActivityReview(actor, f.workspaceId, f.input, f.read)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(recordWorkActivityReview({ ...f.actor, id: randomUUID() }, f.workspaceId, f.input, f.read))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
    await expect(recordWorkActivityReview(f.actor, randomUUID(), f.input, f.read)).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' });
    vi.stubEnv('DOVUN_SYNC_URL', 'https://review-fixture.invalid');
    vi.stubEnv('DOVUN_SYNC_TOKEN', 'fixture-token-for-local-gate-only');
    await expect(f.review()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_LOCAL_ONLY' });
    vi.unstubAllEnvs();
    // The Hub is the authority for the workspace it runs, so this layer no longer refuses it. Its
    // activity writes stay closed one layer up, at the write routes; a repeated decision replays the
    // first receipt without reading evidence again.
    vi.stubEnv('DOVUN_SERVER_MODE', '1');
    expect(await f.review()).toMatchObject({ replayed: true });
    expect(f.read).not.toHaveBeenCalled();
    expect(await f.reviews()).toHaveLength(1);
  });

  it('drops evidence returned after local authority changes', async () => {
    const f = await fixture();
    f.read.mockImplementationOnce(async () => {
      vi.stubEnv('DOVUN_SYNC_URL', 'https://review-fixture.invalid');
      vi.stubEnv('DOVUN_SYNC_TOKEN', 'fixture-token-for-local-gate-only');
      return f.evidence;
    });
    await expect(f.review()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_LOCAL_ONLY' });
    expect(await f.reviews()).toEqual([]);
  });

  it('excludes direct requests, different groups and legacy group IDs shared across sources', async () => {
    const f = await fixture();
    const cases = [
      { tracking: 'direct' },
      { groupId: randomUUID() },
      { sourceTaskId: randomUUID() },
      { sourceKind: 'conversation', sourceTaskId: null, sourceConversationId: randomUUID(), sourceMessageId: randomUUID() },
      { ownerId: randomUUID() },
    ];
    for (const data of cases) {
      const request = await prisma.workRequest.create({ data: { ...f.requestData, requestId: randomUUID(), ...data } });
      const attempt = await f.addAttempt(request.id, 1);
      await expect(f.review({ attemptId: attempt.id })).rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
      if (data.tracking === 'direct') {
        await expect(f.review({ activityId: request.id, attemptId: attempt.id })).rejects.toMatchObject({ code: 'WORK_ACTIVITY_NOT_FOUND' });
      }
    }
    expect(f.read).not.toHaveBeenCalled();
    expect(await f.reviews()).toEqual([]);
  });

  it('rejects completion claims without independent proof, including a legacy native turn link', async () => {
    const f = await fixture();
    const missing = vi.fn(async () => null);
    await expect(recordWorkActivityReview(f.actor, f.workspaceId, f.input, missing))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' });
    expect(missing).toHaveBeenCalledOnce();
    await prisma.workAttempt.update({ where: { id: f.attempt.id }, data: { nativeTurnId: null } });
    await expect(f.review()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' });
    expect(f.read).not.toHaveBeenCalled();
    expect(await f.reviews()).toEqual([]);
  });

  it('rejects non-completions, different result IDs and any other command, turn, epoch or workspace', async () => {
    const f = await fixture();
    const proofs: WorkActivityResultEvidence[] = [
      ...(['accepted', 'running', 'expired', 'unknown', 'failed', 'interrupted'] as const)
        .map((status) => ({ ...f.evidence, result: { ...f.evidence.result, status } })),
      ...[
        { commandId: randomUUID() }, { sessionId: randomUUID() }, { attemptId: randomUUID() }, { epoch: 1 },
        { nativeTurnId: randomUUID() }, { nativeThreadId: randomUUID() }, { workspaceId: randomUUID() }, { ownerId: randomUUID() },
      ].map((patch) => ({ ...f.evidence, execution: { ...f.evidence.execution, ...patch }, result: { ...f.evidence.result, ...patch } })),
      { ...f.evidence, result: { ...f.evidence.result, nativeTurnId: randomUUID() } },
      { ...f.evidence, result: { ...f.evidence.result, resultId: randomUUID() } },
      { ...f.evidence, output: { ...f.evidence.output, contentHash: '' } },
    ];
    for (const proof of proofs) {
      f.read.mockResolvedValueOnce(proof);
      await expect(f.review()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' });
    }
    expect(await f.reviews()).toEqual([]);
    const binding = { sessionId: f.session.id, commandId: f.attempt.commandId! };
    await prisma.harnessCommand.update({ where: { sessionId_commandId: binding }, data: { status: 'expired' } });
    await expect(f.review()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' });
    expect(f.read).toHaveBeenCalledTimes(proofs.length);
  });

  it('serializes replay and opposing decisions while preserving the first receipt', async () => {
    const f = await fixture();
    const accepted = f.review();
    const replay = f.review();
    const altered = expect(f.review({ decision: 'reject', comment: '改了意见' })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    const separate = expect(f.review({ operationId: randomUUID(), decision: 'reject', comment: '另一操作' }))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_ALREADY_REVIEWED' });
    const [first, second] = await Promise.all([accepted, replay, altered, separate]);
    expect(first.replayed).toBe(false);
    expect(second).toEqual({ ...first, replayed: true });
    expect(f.read).toHaveBeenCalledOnce();
    expect(await f.reviews()).toEqual([first.review]);
    await expect(f.review({ resultId: randomUUID() })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
  });

  it('keeps committed opinions readable and blocks late decisions on superseded attempts and briefs', async () => {
    const f = await fixture();
    const original = await f.review();
    const later = await f.addAttempt(f.activity.id, 2);
    await expect(f.review({ operationId: randomUUID() })).rejects.toMatchObject({ code: 'WORK_ACTIVITY_ATTEMPT_STALE' });
    await expect(f.review({ operationId: randomUUID(), attemptId: later.id }))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' });
    const newBrief = await prisma.workRequest.create({
      data: { ...f.requestData, requestId: randomUUID(), previousRequestId: f.activity.id },
    });
    await expect(f.review({ operationId: randomUUID(), attemptId: later.id }))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_ATTEMPT_STALE' });
    expect(newBrief.createdAt).toBe(f.activity.createdAt);
    expect(await f.review()).toEqual({ ...original, replayed: true });
    expect(await f.reviews()).toEqual([original.review]);
    const freshAttempt = await f.addAttempt(newBrief.id, 1);
    const resultId = randomUUID();
    const execution = {
      ...f.evidence.execution, attemptId: freshAttempt.id,
      commandId: freshAttempt.commandId!, nativeTurnId: freshAttempt.nativeTurnId!,
    };
    f.read.mockResolvedValueOnce({ execution, result: { ...execution, resultId, status: 'completed' }, output: { ...f.evidence.output, messageId: randomUUID() } });
    const newReview = await f.review({ resultId, operationId: randomUUID(), attemptId: freshAttempt.id });
    expect(newReview.review).toMatchObject({ requestId: newBrief.id, resultId, decision: 'accept' });
    expect(await f.reviews()).toEqual([original.review]);
    expect(f.read).toHaveBeenCalledTimes(3);
  });

  it('retains an older opinion with no verified result without replacing it', async () => {
    const f = await fixture();
    const oldReview = await prisma.workActivityReview.create({
      data: {
        requestId: f.activity.id, attemptId: f.attempt.id, actorId: f.actor.id,
        decision: 'reject', comment: '旧意见', createdAt: now(),
      },
    });
    await expect(f.review()).rejects.toMatchObject({ code: 'WORK_ACTIVITY_ALREADY_REVIEWED' });
    expect(f.read).not.toHaveBeenCalled();
    expect(await f.reviews()).toEqual([oldReview]);
  });

  it('keeps completion out of the default writer and can retry after a failed review insert', async () => {
    const f = await fixture();
    await expect(f.review({ completeTask: true, expectedTaskRevision: f.task.revision }))
      .rejects.toMatchObject({ name: 'ZodError' });
    expect(f.read).not.toHaveBeenCalled();
    const commands = await f.commands();
    await prisma.$executeRaw`CREATE TRIGGER fixture_reject_review BEFORE INSERT ON work_activity_reviews
      BEGIN SELECT RAISE(ABORT, 'fixture rejects review insert'); END`;
    try {
      await expect(f.review()).rejects.toThrow();
      expect(await f.reviews()).toEqual([]);
      expect(await f.commands()).toEqual(commands);
      expect(await prisma.task.findUnique({ where: { id: f.task.id } })).toEqual(f.task);
      expect(await prisma.task.findUnique({ where: { id: f.child.id } })).toEqual(f.child);
    } finally {
      await prisma.$executeRaw`DROP TRIGGER fixture_reject_review`;
    }
    await expect(f.review()).resolves.toMatchObject({ replayed: false });
  });

  it('preserves the original orchestration acceptance and rejection task behavior', async () => {
    const orchestration = new OrchestrationService();
    const projectId = randomUUID();
    for (const decision of ['accept', 'reject'] as const) {
      const task = await prisma.task.create({ data: { title: 'Legacy orchestration source', status: 'doing', revision: 4 } });
      const round = await prisma.orchestration.create({
        data: {
          taskId: task.id, status: 'awaiting_acceptance', round: 1, projectId,
          integrationBranch: 'legacy-review', createdAt: now(), updatedAt: now(),
        },
      });
      if (decision === 'accept') {
        expect(await orchestration.accept(round.id, { comment: '旧验收' })).toMatchObject({ status: 'accepted', acceptanceNote: '旧验收' });
        expect(await prisma.task.findUnique({ where: { id: task.id } })).toMatchObject({ status: 'done', revision: 5 });
      } else {
        expect(await orchestration.reject(round.id, { reason: '旧打回' })).toMatchObject({ status: 'rejected', rejectionReason: '旧打回' });
        expect(await prisma.task.findUnique({ where: { id: task.id } })).toEqual(task);
      }
    }
  });
});

describe('work activity review with explicit task completion', () => {
  it('requires the exact task impact preview and commits the review and task family once', async () => {
    const f = await completionFixture();
    const commands = await f.commands();
    await expect(f.completion.confirm(f.actor, f.input)).rejects.toMatchObject({ code: 'PREVIEW_REQUIRED' });
    const preview = await f.completion.preview(f.actor, f.input);
    expect(preview).toMatchObject({
      requiresConfirmation: true,
      preview: [{
        detail: {
          kind: 'task.update', targetId: f.task.id,
          review: { activityId: f.activity.id, attemptId: f.attempt.id, resultId: f.input.resultId },
          affectedTasks: expect.arrayContaining([{ id: f.task.id, title: f.task.title, status: 'todo', revision: 5, topicId: null },
            { id: f.child.id, title: f.child.title, status: 'todo', revision: 3, topicId: null }]),
        },
      }],
    });
    await f.assertUnchanged();
    await expect(f.completion.confirm(f.actor, { ...f.input, resultId: randomUUID() }, preview.previewToken))
      .rejects.toMatchObject({ code: 'PREVIEW_EXPIRED' });
    const first = await f.completion.confirm(f.actor, f.input, preview.previewToken);
    expect(first).toMatchObject({ status: 'applied', results: [{ review: { decision: 'accept', resultId: f.input.resultId }, task: { id: f.task.id, status: 'done' } }] });
    expect(await f.completion.confirm(f.actor, f.input)).toEqual(first);
    await expect(f.completion.confirm(f.actor, { ...f.input, comment: 'another decision' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(f.review()).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(await f.tasks()).toMatchObject([{ status: 'done', revision: 6 }, { status: 'done', revision: 4 }]);
    expect(await f.reviews()).toHaveLength(1);
    expect(await f.changes()).toMatchObject([{ requestId: f.input.operationId }]);
    expect(await f.commands()).toEqual(commands);
  });

  it('requires a live exact task source and rejects task references and review rejection', async () => {
    const f = await completionFixture();
    await expect(f.completion.preview(f.actor, { ...f.input, decision: 'reject', comment: 'reason' }))
      .rejects.toMatchObject({ name: 'ZodError' });
    await expect(f.completion.preview(f.actor, { ...f.input, completeTask: { ...f.input.completeTask, taskId: f.child.id } }))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_TASK_SOURCE_MISMATCH' });
    await prisma.workRequest.update({
      where: { id: f.activity.id },
      data: { sourceKind: 'conversation', sourceTaskId: null, sourceConversationId: randomUUID(), sourceMessageId: randomUUID(), briefJson: JSON.stringify({ attachments: [{ type: 'task', id: f.task.id }] }) },
    });
    await expect(f.completion.preview(f.actor, f.input)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_TASK_SOURCE_MISMATCH' });
    await f.assertUnchanged();
  });

  it('fails closed when the owner, workspace, child visibility or authority changes', async () => {
    const f = await completionFixture();
    const topic = await prisma.topic.create({ data: { name: 'Child visibility' } });
    await prisma.task.update({ where: { id: f.child.id }, data: { topicId: topic.id } });
    const preview = await f.completion.preview(f.actor, f.input);
    const noChildScope: Actor = { ...f.actor, topicIds: [] };
    await expect(f.completion.confirm(noChildScope, f.input, preview.previewToken)).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(f.completion.confirm({ ...f.actor, revision: f.actor.revision + 1 }, f.input, preview.previewToken))
      .rejects.toMatchObject({ code: 'PREVIEW_EXPIRED' });
    await expect(f.completion.confirm({ ...f.actor, kind: 'connection' }, f.input, preview.previewToken))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(workActivityCompletionService(randomUUID(), f.read, 'owner_confirmation').confirm(f.actor, f.input, preview.previewToken))
      .rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' });
    vi.stubEnv('DOVUN_SYNC_URL', 'https://review-fixture.invalid');
    vi.stubEnv('DOVUN_SYNC_TOKEN', 'fixture-token-for-local-gate-only');
    await expect(f.completion.confirm(f.actor, f.input, preview.previewToken)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_LOCAL_ONLY' });
    expect(await f.tasks()).toMatchObject([{ status: 'todo', revision: 5 }, { status: 'todo', revision: 3 }]);
    expect(await f.reviews()).toEqual([]);
  });

  it.each(['parent-revision', 'child-revision', 'added-child', 'deleted-child', 'moved-child', 'deleted-source'] as const)(
    'rechecks the source family at commit after %s',
    async (change) => {
      const f = await completionFixture();
      const { previewToken } = await f.completion.preview(f.actor, f.input);
      if (change === 'parent-revision') await prisma.task.update({ where: { id: f.task.id }, data: { revision: { increment: 1 }, title: 'Replanned' } });
      if (change === 'child-revision') await prisma.task.update({ where: { id: f.child.id }, data: { revision: { increment: 1 } } });
      if (change === 'added-child') await prisma.task.create({ data: { title: 'New child', parentId: f.task.id } });
      if (change === 'deleted-child') await prisma.task.update({ where: { id: f.child.id }, data: { deletedAt: now() } });
      if (change === 'moved-child') await prisma.task.update({ where: { id: f.child.id }, data: { parentId: null } });
      if (change === 'deleted-source') await prisma.task.update({ where: { id: f.task.id }, data: { deletedAt: now() } });
      const changed = await f.tasks();
      await expect(f.completion.confirm(f.actor, f.input, previewToken))
        .rejects.toMatchObject({ code: change === 'deleted-source' ? 'TASK_NOT_EDITABLE' : 'VERSION_CONFLICT' });
      expect(await f.reviews()).toEqual([]);
      expect(await f.tasks()).toEqual(changed);
      expect(await f.changes()).toEqual([]);
    },
  );

  it('includes a source subtask’s existing parent in the confirmed task read set', async () => {
    const f = await completionFixture();
    await prisma.workRequest.update({ where: { id: f.activity.id }, data: { sourceTaskId: f.child.id } });
    const input = {
      ...f.input,
      completeTask: { taskId: f.child.id, expectedTaskRevision: f.child.revision, completeChildren: false, expectedChildRevisions: {} },
    };
    const { previewToken } = await f.completion.preview(f.actor, input);
    await prisma.task.update({ where: { id: f.task.id }, data: { revision: { increment: 1 }, title: 'Parent replanned' } });
    await expect(f.completion.confirm(f.actor, input, previewToken)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await f.tasks()).toMatchObject([{ status: 'todo', revision: 6 }, { status: 'todo', revision: 3 }]);
    expect(await f.changes()).toEqual([]);
    expect(await f.reviews()).toEqual([]);
  });

  it('keeps a required proposal pending until the original owner approves, with atomic replay', async () => {
    const f = await completionFixture('proposal');
    const { previewToken } = await f.completion.preview(f.actor, f.input);
    const pending = await f.completion.confirm(f.actor, f.input, previewToken);
    expect(pending.status).toBe('pending_approval');
    await f.assertUnchanged();
    const approval = { expectedRevision: pending.proposalRevision, requestId: randomUUID() };
    await expect(f.completion.approve({ ...f.actor, id: randomUUID() }, pending.proposalId, approval))
      .rejects.toMatchObject({ code: 'COMMAND_SCOPE_DENIED' });
    await expect(f.completion.approve({ ...f.actor, revision: f.actor.revision + 1 }, pending.proposalId, approval))
      .rejects.toMatchObject({ code: 'SCOPE_CHANGED' });
    const applied = await f.completion.approve(f.actor, pending.proposalId, approval);
    expect(applied).toMatchObject({ status: 'applied', results: [{ review: { resultId: f.input.resultId, actorId: f.actor.id } }] });
    expect(await f.completion.approve(f.actor, pending.proposalId, approval)).toEqual(applied);
    expect(await f.completion.confirm(f.actor, f.input)).toEqual(pending);
    expect(await f.tasks()).toMatchObject([{ status: 'done', revision: 6 }, { status: 'done', revision: 4 }]);
    expect(await f.reviews()).toHaveLength(1);
    expect(await f.changes()).toMatchObject([{ proposalId: pending.proposalId, approvedByActorId: f.actor.id }]);
  });

  it('preserves a rejected proposal and prevents generic commands or another approval policy from applying it', async () => {
    const f = await completionFixture('proposal');
    const preview = await f.completion.preview(f.actor, f.input);
    const ordinary = new CommandService();
    await expect(ordinary.preview(f.actor, { commands: preview.commands })).rejects.toMatchObject({ code: 'UNKNOWN_COMMAND' });
    await expect(ordinary.submit(f.actor, { requestId: f.input.operationId, commands: preview.commands, previewToken: preview.previewToken }))
      .rejects.toMatchObject({ code: 'COMMAND_SCOPE_DENIED' });
    const direct = workActivityCompletionService(f.workspaceId, f.read, 'owner_confirmation');
    await expect(direct.confirm(f.actor, f.input, preview.previewToken)).rejects.toMatchObject({ code: 'PREVIEW_EXPIRED' });
    const { proposalId, proposalRevision } = await f.completion.confirm(f.actor, f.input, preview.previewToken);
    const approval = { expectedRevision: proposalRevision, requestId: randomUUID() };
    await expect(ordinary.approve(f.actor, proposalId, approval)).rejects.toMatchObject({ code: 'COMMAND_SCOPE_DENIED' });
    await expect(ordinary.edit(f.actor, proposalId, { expectedRevision: proposalRevision, commands: preview.commands }))
      .rejects.toMatchObject({ code: 'COMMAND_SCOPE_DENIED' });
    await expect(f.review()).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    f.read.mockClear();
    await expect(f.completion.reject(f.actor, proposalId, { expectedRevision: proposalRevision, reason: 'Do not complete' }))
      .resolves.toMatchObject({ status: 'rejected', revision: proposalRevision + 1 });
    await expect(f.completion.approve(f.actor, proposalId, { ...approval, expectedRevision: proposalRevision + 1 }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(direct.confirm(f.actor, f.input)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(f.read).not.toHaveBeenCalled();
    await f.assertUnchanged();
  });

  it('revalidates result, attempt and family during delayed approval', async () => {
    const f = await completionFixture('proposal');
    const { previewToken } = await f.completion.preview(f.actor, f.input);
    const { proposalId, proposalRevision } = await f.completion.confirm(f.actor, f.input, previewToken);
    const approval = { expectedRevision: proposalRevision, requestId: randomUUID() };
    f.read.mockResolvedValueOnce({ ...f.evidence, result: { ...f.evidence.result, status: 'unknown' } });
    await expect(f.completion.approve(f.actor, proposalId, approval)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_RESULT_UNVERIFIED' });
    await prisma.task.update({ where: { id: f.child.id }, data: { revision: { increment: 1 } } });
    await expect(f.completion.approve(f.actor, proposalId, approval)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await f.addAttempt(f.activity.id, 2);
    await expect(f.completion.approve(f.actor, proposalId, approval)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_ATTEMPT_STALE' });
    expect(await prisma.proposal.findUnique({ where: { id: proposalId } })).toMatchObject({ status: 'pending', revision: proposalRevision });
    expect(await f.tasks()).toMatchObject([{ status: 'todo', revision: 5 }, { status: 'todo', revision: 4 }]);
    expect(await f.reviews()).toEqual([]);
    expect(await f.changes()).toEqual([]);
  });

  it('requires a new confirmation if the final output changed under the same observed result ID', async () => {
    const f = await completionFixture('proposal');
    const { previewToken } = await f.completion.preview(f.actor, f.input);
    const { proposalId, proposalRevision } = await f.completion.confirm(f.actor, f.input, previewToken);
    f.read.mockResolvedValue({
      ...f.evidence, output: { ...f.evidence.output, contentHash: createHash('sha256').update('Changed synthetic final output').digest('hex') },
    });
    await expect(f.completion.approve(f.actor, proposalId, { expectedRevision: proposalRevision, requestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await prisma.proposal.findUnique({ where: { id: proposalId } })).toMatchObject({ status: 'pending' });
    await f.assertUnchanged();
  });

  it('rolls back the task family and proposal when writing the review fails', async () => {
    const f = await completionFixture('proposal');
    const { previewToken } = await f.completion.preview(f.actor, f.input);
    const { proposalId, proposalRevision } = await f.completion.confirm(f.actor, f.input, previewToken);
    const approval = { expectedRevision: proposalRevision, requestId: randomUUID() };
    await prisma.$executeRaw`CREATE TRIGGER fixture_reject_completion BEFORE INSERT ON work_activity_reviews
      BEGIN SELECT RAISE(ABORT, 'fixture rejects review insert'); END`;
    try {
      await expect(f.completion.approve(f.actor, proposalId, approval)).rejects.toThrow();
      await f.assertUnchanged();
      expect(await prisma.proposal.findUnique({ where: { id: proposalId } })).toMatchObject({ status: 'pending', revision: proposalRevision });
    } finally {
      await prisma.$executeRaw`DROP TRIGGER fixture_reject_completion`;
    }
    await expect(f.completion.approve(f.actor, proposalId, approval)).resolves.toMatchObject({ status: 'applied' });
  });

  it('keeps ordinary owner proposals on the existing approve and decline paths', async () => {
    const f = await completionFixture();
    const ordinary = new CommandService();
    const commands = [{ kind: 'task.update', targetId: f.task.id, expectedRevision: f.task.revision, input: { title: 'Ordinary edit' } }];
    const rejected = await ordinary.submit(f.actor, { commands, requestId: randomUUID() }, { forceProposal: true });
    await expect(ordinary.reject(f.actor, rejected.proposalId, { expectedRevision: rejected.proposalRevision }))
      .resolves.toMatchObject({ status: 'rejected' });
    const accepted = await ordinary.submit(f.actor, { commands, requestId: randomUUID() }, { forceProposal: true });
    await expect(ordinary.approve(f.actor, accepted.proposalId, { expectedRevision: accepted.proposalRevision, requestId: randomUUID() }))
      .resolves.toMatchObject({ status: 'applied' });
    expect(await f.reviews()).toEqual([]);
  });
});
