import type { Prisma, WorkAttempt, WorkRequest } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { harnessCommandSchema } from '../node-agent/harness-protocol.js';
import { commandDigest } from './commands.js';
import { assertOwner, type Actor } from './security.js';
import { activeSyncBinding } from './sync-replica.js';
import { workActivityGroupWhere } from './work-activities.js';
import type { ReceiptStatus } from './work-requests.js';

const id = z.string().min(1).max(200).refine((value) => value.trim() === value);

export const workActivityExecutionIdentity = z.object({
  workspaceId: id,
  ownerId: id,
  attemptId: id,
  sessionId: id,
  commandId: id,
  nativeThreadId: id,
  nativeTurnId: id,
  epoch: z.number().int().nonnegative(),
}).strict();
export const workActivityFinalOutputIdentity = z.object({
  messageId: id,
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

type ExecutionIdentity = z.infer<typeof workActivityExecutionIdentity>;
export type WorkActivityResultEvidence = {
  execution: ExecutionIdentity;
  result: ExecutionIdentity & { resultId: string; status: ReceiptStatus };
  output: z.infer<typeof workActivityFinalOutputIdentity>;
};
type ResultScope = Pick<ExecutionIdentity, 'workspaceId' | 'ownerId' | 'attemptId' | 'sessionId' | 'commandId'>;

// The application adapter must read both the authenticated command binding and the
// immutable result with this transaction. Neither a public payload nor the live session
// projection can supply facts. An expired binding or missing result must return null.
export type ReadResultEvidence<T extends WorkActivityResultEvidence = WorkActivityResultEvidence> =
  (tx: Prisma.TransactionClient, scope: ResultScope) => Promise<T | null>;

/** Work records belong to the process that runs the workspace: an unbound desktop or the Hub.
 * A bound desktop is only a replica and forwards work records to the Hub. */
export function assertWorkAuthority() {
  if (activeSyncBinding()) {
    throw new DomainError('WORK_ACTIVITY_LOCAL_ONLY', '这台桌面已绑定工作区，工作记录由服务器处理', 409);
  }
}

export async function assertWorkAuthorityScope(tx: Prisma.TransactionClient, actor: Actor, workspaceId: string) {
  assertOwner(actor);
  assertWorkAuthority();
  const workspace = await tx.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  if (!workspace || workspace.workspaceId !== workspaceId) {
    throw new DomainError('WORKSPACE_CHANGED', '工作区身份已变化，本机待同步修改已保留', 409);
  }
}

function verifiedResult(evidence: WorkActivityResultEvidence | null, identity: ExecutionIdentity, expectedResultId: string) {
  if (!evidence || !workActivityFinalOutputIdentity.safeParse(evidence.output).success) return false;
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

export async function resolveWorkActivityAttempt(
  tx: Prisma.TransactionClient, actor: Actor, input: { activityId: string; attemptId: string },
) {
  const activity = await tx.workRequest.findFirst({
    where: { id: input.activityId, ownerId: actor.id, tracking: 'activity' },
  });
  const notFound = () => new DomainError('WORK_ACTIVITY_NOT_FOUND', '工作活动不存在', 404);
  if (!activity) throw notFound();
  const attempt = await tx.workAttempt.findFirst({
    where: { id: input.attemptId, request: { ...workActivityGroupWhere(actor.id, activity), tracking: 'activity' } },
    include: { request: { select: {
      sourceRevision: true, targetNodeId: true, targetLocationId: true, targetHarness: true, targetJson: true,
    } } },
  });
  if (!attempt) throw notFound();
  return { activity, attempt };
}

export async function assertCurrentWorkActivityAttempt(
  tx: Prisma.TransactionClient, actor: Actor, activity: WorkRequest, attempt: WorkAttempt,
) {
  const group = await tx.workRequest.findMany({
    where: { ...workActivityGroupWhere(actor.id, activity), tracking: 'activity' },
    select: { id: true, previousRequestId: true },
  });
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
}

export async function verifyWorkActivityResult<T extends WorkActivityResultEvidence>(
  tx: Prisma.TransactionClient, actor: Actor, workspaceId: string, attempt: WorkAttempt,
  resultId: string, readResultEvidence: ReadResultEvidence<T>,
) {
  const unverified = () => new DomainError('WORK_ACTIVITY_RESULT_UNVERIFIED', '尚未核实这次工作尝试的完整结果', 409);
  const binding = await readWorkActivityExecutionBinding(tx, actor, workspaceId, attempt);
  // Stored links only constrain the independent proof. A command receipt alone cannot prove a result.
  if (!binding) throw unverified();
  const { ownerId, attemptId, sessionId, commandId } = binding;
  const evidence = await readResultEvidence(tx, { workspaceId, ownerId, attemptId, sessionId, commandId });
  if (!evidence || !verifiedResult(evidence, binding, resultId)) throw unverified();
  assertWorkAuthority();
  return evidence;
}

export async function readWorkActivityExecutionBinding(
  tx: Prisma.TransactionClient, actor: Actor, workspaceId: string, attempt: WorkAttempt,
) {
  const { sessionId, commandId, nativeThreadId, nativeTurnId } = attempt;
  if (!sessionId || !commandId) return null;
  const scope = { workspaceId, ownerId: actor.id, attemptId: attempt.id, sessionId, commandId };
  const epoch = await commandEpoch(tx, sessionId, commandId);
  return workActivityExecutionIdentity.safeParse({ ...scope, nativeThreadId, nativeTurnId, epoch }).data ?? null;
}
