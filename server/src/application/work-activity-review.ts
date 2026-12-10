import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { harnessCommandSchema } from '../node-agent/harness-protocol.js';
import { CommandService, commandDigest, executeInTransaction, inspectCommandInTransaction, runSerializedCommand } from './commands.js';
import { isServerMode } from './desktop-paths.js';
import { assertOwner, assertTopicAccess, type Actor } from './security.js';
import { activeSyncBinding } from './sync-replica.js';
import { workActivityGroupWhere } from './work-activities.js';
import type { ReceiptStatus } from './work-requests.js';
import { editableTask, now } from './workspace-store.js';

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
type ReviewInput = z.infer<typeof reviewInput>;
type CompletionInput = z.infer<typeof completionInput>;

const executionIdentity = z.object({
  workspaceId: id,
  ownerId: id,
  attemptId: id,
  sessionId: id,
  commandId: id,
  nativeThreadId: id,
  nativeTurnId: id,
  epoch: z.number().int().nonnegative(),
}).strict();

type ExecutionIdentity = z.infer<typeof executionIdentity>;
export type WorkActivityResultEvidence = {
  execution: ExecutionIdentity;
  result: ExecutionIdentity & { resultId: string; status: ReceiptStatus };
};
type ResultScope = Pick<ExecutionIdentity, 'workspaceId' | 'ownerId' | 'attemptId' | 'sessionId' | 'commandId'>;

// The application adapter must read both the authenticated command binding and the
// immutable result with this transaction. Neither a public payload nor the live session
// projection can supply facts. An expired binding or missing result must return null.
type ReadResultEvidence = (tx: Prisma.TransactionClient, scope: ResultScope) => Promise<WorkActivityResultEvidence | null>;

function assertLocalAuthority() {
  if (isServerMode() || activeSyncBinding()) {
    throw new DomainError('WORK_ACTIVITY_LOCAL_ONLY', '工作活动目前仅支持未绑定的本机工作区', 409);
  }
}

async function assertLocalWorkspace(tx: Prisma.TransactionClient, actor: Actor, workspaceId: string) {
  assertOwner(actor);
  assertLocalAuthority();
  const workspace = await tx.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  if (!workspace || workspace.workspaceId !== workspaceId) {
    throw new DomainError('WORKSPACE_CHANGED', '工作区身份已变化，本机待同步修改已保留', 409);
  }
}

function verifiedResult(evidence: WorkActivityResultEvidence | null, identity: ExecutionIdentity, expectedResultId: string) {
  if (!evidence) return false;
  const { status, resultId, ...resultIdentity } = evidence.result;
  const binding = commandDigest(identity);
  return status === 'completed' && resultId === expectedResultId
    && commandDigest(evidence.execution) === binding && commandDigest(resultIdentity) === binding;
}

async function commandEpoch(tx: Prisma.TransactionClient, sessionId: string, commandId: string) {
  const command = await tx.harnessCommand.findUnique({
    where: { sessionId_commandId: { sessionId, commandId } },
    select: { status: true, payload: true },
  });
  if (command?.status !== 'accepted') return null;
  let payload: unknown;
  try { payload = JSON.parse(command.payload); } catch { return null; }
  const parsed = harnessCommandSchema.safeParse(payload);
  if (!parsed.success || parsed.data.commandId !== commandId) return null;
  const { operation, expectedEpoch } = parsed.data;
  return operation === 'send' || operation === 'enqueue' ? expectedEpoch : null;
}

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
  const activity = await tx.workRequest.findFirst({
    where: { id: input.activityId, ownerId: actor.id, tracking: 'activity' },
  });
  const notFound = () => new DomainError('WORK_ACTIVITY_NOT_FOUND', '工作活动不存在', 404);
  if (!activity) throw notFound();
  const group = await tx.workRequest.findMany({
    where: { ...workActivityGroupWhere(actor.id, activity), tracking: 'activity' },
    select: { id: true, previousRequestId: true },
  });
  const attempt = await tx.workAttempt.findUnique({ where: { id: input.attemptId } });
  if (!attempt || !group.some(({ id }) => id === attempt.requestId)) throw notFound();

  assertLocalAuthority();
  if (prior) return { prior, activity, attempt, operationHash };
  if (input.decision === 'reject' && !input.comment) throw new DomainError('REASON_REQUIRED', '打回必须填写理由', 400);

  // Predecessor links still identify the superseded version if two writes share
  // a timestamp. Ambiguous concurrent branches require resolution before review.
  const predecessors = new Set(group.map(({ previousRequestId }) => previousRequestId));
  const heads = group.filter(({ id }) => !predecessors.has(id));
  const latest = await tx.workAttempt.findFirst({
    where: { requestId: attempt.requestId }, orderBy: { sequence: 'desc' }, select: { id: true },
  });
  if (heads.length !== 1 || heads[0]?.id !== attempt.requestId || latest?.id !== attempt.id) {
    throw new DomainError('WORK_ACTIVITY_ATTEMPT_STALE', '该工作尝试已被后续尝试取代或需要重新核实', 409);
  }
  if (await tx.workActivityReview.findFirst({ where: { attemptId: attempt.id }, select: { id: true } })) {
    throw new DomainError('WORK_ACTIVITY_ALREADY_REVIEWED', '该工作尝试已有人工验收记录', 409);
  }
  const unverified = () => new DomainError('WORK_ACTIVITY_RESULT_UNVERIFIED', '尚未核实这次工作尝试的完整结果', 409);
  const { sessionId, commandId, nativeThreadId, nativeTurnId } = attempt;
  if (!sessionId || !commandId) throw unverified();
  const scope = { workspaceId, ownerId: actor.id, attemptId: attempt.id, sessionId, commandId };
  const epoch = await commandEpoch(tx, sessionId, commandId);
  const binding = executionIdentity.safeParse({ ...scope, nativeThreadId, nativeTurnId, epoch });
  // Existing native links and a command receipt only constrain the independent proof.
  // They cannot establish a returned result on their own.
  if (!binding.success || !verifiedResult(await readResultEvidence(tx, scope), binding.data, input.resultId)) throw unverified();
  assertLocalAuthority();
  return { prior, activity, attempt, operationHash };
}

async function appendReview(
  tx: Prisma.TransactionClient, actor: Actor, workspaceId: string, input: ReviewInput,
  prepared: Awaited<ReturnType<typeof prepareReview>>,
) {
  assertLocalAuthority();
  if (prepared.prior) return { review: prepared.prior, replayed: true };
  const { attempt, operationHash } = prepared;
  const review = await tx.workActivityReview.create({
    data: {
      workspaceId, operationId: input.operationId, operationHash, resultId: input.resultId,
      requestId: attempt.requestId, attemptId: attempt.id, decision: input.decision, comment: input.comment,
      actorId: actor.id, createdAt: now(),
    },
  });
  assertLocalAuthority();
  return { review, replayed: false };
}

// The internal services remain unwired until the durable result adapter exists.
export async function recordWorkActivityReview(
  actor: Actor, workspaceId: string, raw: unknown, readResultEvidence: ReadResultEvidence,
) {
  assertOwner(actor);
  assertLocalAuthority();
  const input = reviewInput.parse(raw);
  return runSerializedCommand(async (tx) => {
    await assertLocalWorkspace(tx, actor, workspaceId);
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
    authorize: (tx, actor) => assertLocalWorkspace(tx, actor, workspaceId),
    handler: {
      ownerOnly: true,
      async inspect(tx, actor, command) {
        const { review, approval } = completionCommandInput.parse(command.input);
        const { taskCommand } = await prepare(tx, actor, review);
        const task = await inspectCommandInTransaction(tx, actor, taskCommand);
        return {
          preconditions: { task: task.preconditions, review, approval },
          preview: { ...(task.preview as object), review: { activityId: review.activityId, attemptId: review.attemptId, resultId: review.resultId }, approval },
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
    confirm: async (actor: Actor, raw: unknown, previewToken?: string) =>
      commands.submit(actor, { ...completion(raw), previewToken }, { forceProposal: approval === 'proposal' }),
    approve: (actor: Actor, proposalId: string, raw: unknown) => commands.approve(actor, proposalId, raw),
    reject: (actor: Actor, proposalId: string, raw: unknown) => commands.reject(actor, proposalId, raw),
  };
}
