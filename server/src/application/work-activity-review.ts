import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { harnessCommandSchema } from '../node-agent/harness-protocol.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { isServerMode } from './desktop-paths.js';
import { assertOwner, type Actor } from './security.js';
import { activeSyncBinding } from './sync-replica.js';
import { workActivityGroupWhere } from './work-activities.js';
import type { ReceiptStatus } from './work-requests.js';
import { now } from './workspace-store.js';

const id = z.string().min(1).max(200).refine((value) => value.trim() === value);
const reviewInput = z.object({
  activityId: id,
  attemptId: id,
  resultId: id,
  operationId: id,
  decision: z.enum(['accept', 'reject']),
  comment: z.string().trim().max(2000).default(''),
}).strict();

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

// Local application service. Stage C's completed receipt does not identify an immutable
// result yet, so there is no route or production evidence adapter for this operation.
export async function recordWorkActivityReview(
  actor: Actor, expectedWorkspaceId: string, raw: unknown, readResultEvidence: ReadResultEvidence,
) {
  assertOwner(actor);
  assertLocalAuthority();
  const input = reviewInput.parse(raw);
  const operationHash = commandDigest(input);
  return runSerializedCommand(async (tx) => {
    assertLocalAuthority();
    const workspace = await tx.syncWorkspace.findUnique({ where: { id: 'workspace' } });
    if (!workspace || workspace.workspaceId !== expectedWorkspaceId) {
      throw new DomainError('WORKSPACE_CHANGED', '工作区身份已变化，本机待同步修改已保留', 409);
    }
    const workspaceId = workspace.workspaceId;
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
    if (prior) return { review: prior, replayed: true };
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
    const review = await tx.workActivityReview.create({
      data: {
        workspaceId, operationId: input.operationId, operationHash, resultId: input.resultId,
        requestId: attempt.requestId, attemptId: attempt.id, decision: input.decision, comment: input.comment,
        actorId: actor.id, createdAt: now(),
      },
    });
    return { review, replayed: false };
  });
}
