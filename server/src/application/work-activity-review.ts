import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { CommandService, commandDigest, executeInTransaction, inspectCommandInTransaction, runSerializedCommand } from './commands.js';
import { assertOwner, assertTopicAccess, type Actor } from './security.js';
import {
  assertCurrentWorkActivityAttempt, assertWorkAuthority, assertWorkAuthorityScope, resolveWorkActivityAttempt,
  verifyWorkActivityResult, type ReadResultEvidence,
} from './work-activity-results.js';
import { prisma } from '../infrastructure/prisma.js';
import { editableTask, now } from './workspace-store.js';

export type { WorkActivityResultEvidence } from './work-activity-results.js';

const id = z.string().min(1).max(200).refine((value) => value.trim() === value);
const reviewInput = z.object({
  activityId: id,
  attemptId: id,
  resultId: id,
  operationId: id,
  decision: z.enum(['accept', 'reject']),
  comment: z.string().trim().max(2000).default(''),
}).strict();
const completionInput = reviewInput.extend({
  decision: z.literal('accept'),
  completeTask: z.object({
    taskId: id,
    expectedTaskRevision: z.number().int().positive(),
    completeChildren: z.boolean(),
    expectedChildRevisions: z.record(z.number().int().positive()),
  }).strict(),
});
const completionCommandInput = z.object({
  review: completionInput,
  approval: z.enum(['owner_confirmation', 'proposal']),
}).strict();
// The impact preview resolves the current task revisions itself; the confirmation then submits
// exactly the versions that preview showed.
const impactInput = z.object({
  activityId: id, attemptId: id, resultId: id, operationId: id, taskId: id,
  completeChildren: z.boolean().default(false),
}).strict();
type ReviewInput = z.infer<typeof reviewInput>;
type CompletionInput = z.infer<typeof completionInput>;

async function prepareReview(
  tx: Prisma.TransactionClient, actor: Actor, workspaceId: string,
  input: ReviewInput | CompletionInput, readResultEvidence: ReadResultEvidence,
) {
  const operationHash = commandDigest(input);
  const prior = await tx.workActivityReview.findUnique({
    where: { workspaceId_actorId_operationId: { workspaceId, actorId: actor.id, operationId: input.operationId } },
  });
  if (prior && prior.operationHash !== operationHash) {
    throw new DomainError('REQUEST_CONFLICT', '相同请求 ID 不能对应不同内容', 409);
  }
  const { activity, attempt } = await resolveWorkActivityAttempt(tx, actor, input);

  assertWorkAuthority();
  if (prior) return { prior, activity, attempt, operationHash };
  if (input.decision === 'reject' && !input.comment) throw new DomainError('REASON_REQUIRED', '打回必须填写理由', 400);

  await assertCurrentWorkActivityAttempt(tx, actor, activity, attempt);
  if (await tx.workActivityReview.findFirst({ where: { attemptId: attempt.id }, select: { id: true } })) {
    throw new DomainError('WORK_ACTIVITY_ALREADY_REVIEWED', '该工作尝试已有人工验收记录', 409);
  }
  const { output } = await verifyWorkActivityResult(tx, actor, workspaceId, attempt, input.resultId, readResultEvidence);
  return { prior, activity, attempt, operationHash, output };
}

async function appendReview(
  tx: Prisma.TransactionClient, actor: Actor, workspaceId: string, input: ReviewInput,
  prepared: Awaited<ReturnType<typeof prepareReview>>,
) {
  assertWorkAuthority();
  if (prepared.prior) return { review: prepared.prior, replayed: true };
  const { attempt, operationHash } = prepared;
  const review = await tx.workActivityReview.create({
    data: {
      workspaceId, operationId: input.operationId, operationHash, resultId: input.resultId,
      requestId: attempt.requestId, attemptId: attempt.id, decision: input.decision, comment: input.comment,
      actorId: actor.id, createdAt: now(),
    },
  });
  assertWorkAuthority();
  return { review, replayed: false };
}

// The internal services remain unwired until the durable result adapter exists.
export async function recordWorkActivityReview(
  actor: Actor, workspaceId: string, raw: unknown, readResultEvidence: ReadResultEvidence,
) {
  assertOwner(actor);
  assertWorkAuthority();
  const input = reviewInput.parse(raw);
  return runSerializedCommand(async (tx) => {
    await assertWorkAuthorityScope(tx, actor, workspaceId);
    if (await completionCommands(workspaceId, readResultEvidence).hasSubmission(tx, actor, input.operationId)) {
      throw new DomainError('REQUEST_CONFLICT', '相同请求 ID 不能对应不同内容', 409);
    }
    return appendReview(tx, actor, workspaceId, input, await prepareReview(tx, actor, workspaceId, input, readResultEvidence));
  });
}

async function taskCompletionCommand(
  tx: Prisma.TransactionClient, actor: Actor, input: CompletionInput,
  activity: Awaited<ReturnType<typeof prepareReview>>['activity'],
) {
  const { taskId, expectedTaskRevision, completeChildren, expectedChildRevisions } = input.completeTask;
  if (activity.sourceKind !== 'task' || activity.sourceTaskId !== taskId) {
    throw new DomainError('WORK_ACTIVITY_TASK_SOURCE_MISMATCH', '只能同时完成这项活动的原任务', 409);
  }
  const task = await editableTask(tx, taskId);
  assertTopicAccess(actor, task.topicId);
  if (task.status === 'done') throw new DomainError('TASK_NOT_EDITABLE', '原任务已完成', 409);
  if (task.revision !== expectedTaskRevision) throw new DomainError('VERSION_CONFLICT', '对象已有后续修改，请重新读取并确认');
  if (task.parentId) {
    const parent = await editableTask(tx, task.parentId);
    assertTopicAccess(actor, parent.topicId);
  }
  const children = await tx.task.findMany({
    where: { parentId: task.id, deletedAt: null },
    select: { id: true, revision: true, topicId: true, topic: { select: { archivedAt: true } } },
  });
  if (children.length !== Object.keys(expectedChildRevisions).length
      || children.some((child) => expectedChildRevisions[child.id] !== child.revision)) {
    throw new DomainError('VERSION_CONFLICT', '子任务集合或内容已变化，请重新查看并确认');
  }
  for (const child of children) {
    assertTopicAccess(actor, child.topicId);
    if (child.topic?.archivedAt) throw new DomainError('TOPIC_ARCHIVED', '已归档清单不能修改');
  }
  return { kind: 'task.update', targetId: task.id, expectedRevision: expectedTaskRevision, input: { status: 'done', completeChildren } };
}

const completionKind = 'work.activity.complete';
function completionCommands(workspaceId: string, readResultEvidence: ReadResultEvidence) {
  async function prepare(tx: Prisma.TransactionClient, actor: Actor, input: CompletionInput) {
    const prepared = await prepareReview(tx, actor, workspaceId, input, readResultEvidence);
    if (prepared.prior) throw new DomainError('WORK_ACTIVITY_ALREADY_REVIEWED', '该工作尝试已有人工验收记录', 409);
    return { prepared, taskCommand: await taskCompletionCommand(tx, actor, input, prepared.activity) };
  }
  return new CommandService({
    kind: completionKind,
    scope: `${completionKind}:${workspaceId}`,
    authorize: (tx, actor) => assertWorkAuthorityScope(tx, actor, workspaceId),
    handler: {
      ownerOnly: true,
      async inspect(tx, actor, command) {
        const { review, approval } = completionCommandInput.parse(command.input);
        const { taskCommand, prepared } = await prepare(tx, actor, review);
        const task = await inspectCommandInTransaction(tx, actor, taskCommand);
        // Freeze the exact task revisions the owner is confirming, so the explicit preview
        // shows what will change and the confirmation can submit those same versions.
        const current = await tx.task.findUnique({
          where: { id: review.completeTask.taskId },
          select: { revision: true, children: { where: { deletedAt: null }, select: { id: true, revision: true }, orderBy: { id: 'asc' } } },
        });
        return {
          preconditions: { task: task.preconditions, review, output: prepared.output, approval },
          preview: {
            ...(task.preview as object),
            review: { activityId: review.activityId, attemptId: review.attemptId, resultId: review.resultId },
            approval,
            target: {
              taskId: review.completeTask.taskId, revision: current?.revision ?? null,
              completeChildren: review.completeTask.completeChildren,
              children: current?.children ?? [],
            },
          },
        };
      },
      async execute(tx, actor, command, context) {
        const { review, approval } = completionCommandInput.parse(command.input);
        if (approval === 'proposal' && !context.preview && !context.proposalId) {
          throw new DomainError('REVIEW_REQUIRED', '请刷新页面后确认这份预览', 409);
        }
        const { prepared, taskCommand } = await prepare(tx, actor, review);
        const task = await executeInTransaction(tx, actor, taskCommand, { ...context, requestId: review.operationId });
        const meta = task && typeof task === 'object' && 'meta' in task ? task.meta : undefined;
        if (context.preview) return { task, meta };
        return { ...await appendReview(tx, actor, workspaceId, review, prepared), task, meta };
      },
    },
  });
}

// Approval policy is chosen by the calling application, outside the review payload.
export function workActivityCompletionService(
  workspaceId: string, readResultEvidence: ReadResultEvidence, approval: 'owner_confirmation' | 'proposal',
) {
  const commands = completionCommands(workspaceId, readResultEvidence);
  const completion = (raw: unknown) => {
    const review = completionInput.parse(raw);
    return { requestId: review.operationId, commands: [{ kind: completionKind, input: { review, approval } }] };
  };
  return {
    preview: async (actor: Actor, raw: unknown) => commands.preview(actor, completion(raw)),
    // Read the current task impact without recording a review or mutating the task. The
    // current revision/child set is frozen into the returned preview, and the explicit
    // confirmation submits exactly those versions.
    impact: async (actor: Actor, raw: unknown) => {
      assertOwner(actor);
      const input = impactInput.parse(raw);
      const task = await prisma.task.findUnique({
        where: { id: input.taskId },
        select: { revision: true, children: { where: { deletedAt: null }, select: { id: true, revision: true }, orderBy: { id: 'asc' } } },
      });
      if (!task) throw new DomainError('NOT_FOUND', '任务不存在', 404);
      const review = completionInput.parse({
        activityId: input.activityId, attemptId: input.attemptId, resultId: input.resultId,
        operationId: input.operationId, decision: 'accept', comment: '',
        completeTask: {
          taskId: input.taskId, expectedTaskRevision: task.revision,
          completeChildren: input.completeChildren,
          expectedChildRevisions: Object.fromEntries(task.children.map((child) => [child.id, child.revision])),
        },
      });
      return commands.preview(actor, { requestId: review.operationId, commands: [{ kind: completionKind, input: { review, approval } }] });
    },
    confirm: async (actor: Actor, raw: unknown, previewToken?: string) =>
      commands.submit(actor, { ...completion(raw), previewToken }, { forceProposal: approval === 'proposal' }),
    approve: (actor: Actor, proposalId: string, raw: unknown) => commands.approve(actor, proposalId, raw),
    reject: (actor: Actor, proposalId: string, raw: unknown) => commands.reject(actor, proposalId, raw),
  };
}
