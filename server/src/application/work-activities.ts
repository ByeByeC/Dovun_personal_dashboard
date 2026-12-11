import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { HarnessDispatchPlan, Prisma, WorkRequest } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { assertOwner, type Actor } from './security.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { isServerMode } from './desktop-paths.js';
import { dispatchCommandIds } from './work-dispatch-ids.js';
import { attachWorkAttempt, readWorkReceipt, readWorkRequest } from './work-requests.js';
import { processWorkDispatch } from './work-dispatch.js';

/**
 * Server contract for an existing tracked activity. A plan freezes the activity's original
 * brief/target and the action (first send, continuation of the authorized session, or a rework
 * child in the same group). Authorization creates the one outbox row for that action; viewing,
 * promotion or review never sends.
 */

const id = z.string().trim().min(1).max(200);
export const activityAction = z.enum(['first_send', 'continue', 'rework']);
export type ActivityAction = z.infer<typeof activityAction>;
const planInput = z.object({ action: activityAction }).strict();
const confirmInput = z.object({ planHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

type ActivityProof = {
  version: 1;
  kind: 'activity';
  requestId: string;
  action: ActivityAction;
  operationId: string;
  workspaceId: string;
  targetJson: string;
  briefJson: string;
  briefHash: string;
  requestHash: string;
  sessionId: string | null;
  pinnedSession: boolean;
  attemptSequence: number;
  previousRequestId: string | null;
  groupId: string;
};
type PlanDb = Prisma.TransactionClient;
const now = () => new Date().toISOString();

async function assertActivityOwner(actor: Actor) {
  assertOwner(actor);
  if (isServerMode() || (await import('./sync-replica.js')).activeSyncBinding()) {
    throw new DomainError('WORKSPACE_BOUND', '绑定工作区暂不支持活动发送', 409);
  }
}

function proofOf(plan: HarnessDispatchPlan): ActivityProof {
  let value: unknown;
  try { value = JSON.parse(plan.inputJson); } catch { value = null; }
  const parsed = value as Partial<ActivityProof> | null;
  if (!parsed || parsed.version !== 1 || parsed.kind !== 'activity' || typeof parsed.requestId !== 'string'
      || !activityAction.safeParse(parsed.action).success || typeof parsed.operationId !== 'string'
      || commandDigest(value) !== plan.planHash) {
    throw new DomainError('ACTIVITY_PLAN_INVALID', '活动发送方案无法核对，请重新生成', 409);
  }
  return parsed as ActivityProof;
}

function viewOf(plan: HarnessDispatchPlan, proof: ActivityProof) {
  let target: Record<string, unknown> = {};
  try { target = JSON.parse(plan.targetJson) as Record<string, unknown>; } catch { /* invalid preview is rejected below */ }
  const brief = (() => { try { return JSON.parse(proof.briefJson) as { instruction?: string } } catch { return null; } })();
  return {
    planId: plan.id, activityRequestId: proof.requestId, action: proof.action, operationId: proof.operationId,
    status: plan.usedAt ? 'used' : plan.expiresAt <= now() ? 'expired' : 'pending',
    planHash: plan.planHash, expiresAt: plan.expiresAt,
    target: { ...target, label: `${String(target.nodeName ?? '')} · ${String(target.projectName ?? '')}`.trim() },
    instruction: typeof brief?.instruction === 'string' ? brief.instruction.slice(0, 500) : '',
    sessionId: proof.sessionId, previousRequestId: proof.previousRequestId,
    attemptSequence: proof.attemptSequence,
  };
}

async function outboxForPlan(tx: PlanDb, plan: HarnessDispatchPlan) {
  return tx.harnessDispatch.findFirst({
    where: { ownerId: plan.ownerId, authorizationId: plan.id, authorizedAt: { not: null } },
    orderBy: { createdAt: 'desc' }, select: { id: true, workRequestId: true },
  });
}

async function planForAction(actor: Actor, request: WorkRequest, action: ActivityAction) {
  if (request.ownerId !== actor.id) throw new DomainError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
  if (request.tracking !== 'activity') throw new DomainError('ACTIVITY_REQUIRED', '这个工作请求不是可跟踪活动', 409);
  const attempts = await prisma.workAttempt.findMany({ where: { requestId: request.id }, orderBy: [{ sequence: 'desc' }, { id: 'desc' }], take: 1 });
  const latest = await prisma.harnessDispatch.findFirst({ where: { workRequestId: request.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const nextSequence = (attempts[0]?.sequence ?? 0) + 1;
  if (action === 'first_send') {
    if (attempts.length || latest) {
      const existing = await prisma.harnessDispatchPlan.findFirst({
        where: { ownerId: actor.id, operationId: `activity:${request.id}:first` }, orderBy: { createdAt: 'asc' },
      });
      if (existing) return existing;
      throw new DomainError('ACTIVITY_ALREADY_STARTED', '这个活动已经发过执行，请使用续跑或返工', 409);
    }
  }
  if ((action === 'continue' || action === 'rework') && !attempts.length) {
    throw new DomainError('ACTIVITY_NOT_STARTED', '这个活动还没有可续跑的执行', 409);
  }
  if (action === 'continue' && !latest?.sessionId) {
    throw new DomainError('ACTIVITY_NOT_STARTED', '这个活动还没有可续跑的原会话', 409);
  }
  const operationId = action === 'first_send' ? `activity:${request.id}:first`
    : action === 'continue' ? `activity:${request.id}:continue:${nextSequence}`
      : `activity:${request.id}:rework:${randomUUID()}`;
  const existing = await prisma.harnessDispatchPlan.findFirst({ where: { ownerId: actor.id, operationId }, orderBy: { createdAt: 'asc' } });
  if (existing) return existing;
  const workspace = await prisma.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' }, select: { workspaceId: true } });
  const proof: ActivityProof = {
    version: 1, kind: 'activity', requestId: request.id, action, operationId, workspaceId: workspace.workspaceId,
    targetJson: request.targetJson, briefJson: request.briefJson, briefHash: request.briefHash, requestHash: request.requestHash,
    sessionId: action === 'continue' ? latest!.sessionId! : null,
    pinnedSession: action === 'continue',
    attemptSequence: action === 'first_send' ? 1 : action === 'continue' ? nextSequence : 1,
    previousRequestId: action === 'rework' ? request.id : null, groupId: request.groupId,
  };
  const planHash = commandDigest(proof);
  const plan = await prisma.harnessDispatchPlan.create({ data: {
    ownerId: actor.id, operationId, conversationId: request.sourceConversationId ?? '',
    sourceMessageId: request.sourceMessageId ?? request.id, workspaceId: proof.workspaceId,
    inputJson: JSON.stringify(proof), targetJson: request.targetJson, planHash,
    createdAt: now(), expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  } });
  return plan;
}

export async function createWorkActivityPlan(actor: Actor, requestId: string, raw: unknown) {
  await assertActivityOwner(actor);
  const input = planInput.parse(raw);
  await (await import('./sync-log.js')).syncWorkspaceIdentity();
  const request = await prisma.workRequest.findFirst({ where: { id: requestId, ownerId: actor.id } });
  if (!request) throw new DomainError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
  const plan = await planForAction(actor, request, input.action);
  return viewOf(plan, proofOf(plan));
}

export async function readWorkActivityPlan(actor: Actor, planId: string) {
  await assertActivityOwner(actor);
  const plan = await prisma.harnessDispatchPlan.findFirst({ where: { id: planId, ownerId: actor.id } });
  if (!plan) throw new DomainError('ACTIVITY_PLAN_NOT_FOUND', '活动发送方案不存在', 404);
  const proof = proofOf(plan);
  const outbox = await outboxForPlan(prisma, plan);
  return { ...viewOf(plan, proof), workRequestId: outbox?.workRequestId ?? null };
}

export async function authorizeWorkActivityPlan(actor: Actor, planId: string, raw: unknown) {
  await assertActivityOwner(actor);
  const confirmation = confirmInput.parse(raw);
  const result = await runSerializedCommand(async tx => {
    const plan = await tx.harnessDispatchPlan.findFirst({ where: { id: planId, ownerId: actor.id } });
    if (!plan) throw new DomainError('ACTIVITY_PLAN_NOT_FOUND', '活动发送方案不存在', 404);
    if (confirmation.planHash !== plan.planHash) throw new DomainError('ACTIVITY_PLAN_CHANGED', '当前确认与显示的方案不一致', 409);
    const used = await outboxForPlan(tx, plan);
    if (plan.usedAt) {
      if (used) return used;
      throw new DomainError('ACTIVITY_PLAN_UNVERIFIED', '历史确认与发送记录无法核对', 409);
    }
    if (plan.expiresAt <= now()) throw new DomainError('ACTIVITY_PLAN_EXPIRED', '这份活动发送方案已过期', 409);
    const proof = proofOf(plan);
    const original = await tx.workRequest.findFirst({ where: { id: proof.requestId, ownerId: actor.id } });
    if (!original) throw new DomainError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
    const authorizedAt = now();
    const claimed = await tx.harnessDispatchPlan.updateMany({
      where: { id: plan.id, usedAt: null, planHash: confirmation.planHash, expiresAt: { gt: authorizedAt } },
      data: { usedAt: authorizedAt },
    });
    if (!claimed.count) throw new DomainError('ACTIVITY_PLAN_EXPIRED', '这份活动发送方案已过期', 409);
    let request = original;
    if (proof.action === 'rework') {
      const requestId = `activity-rework-${commandDigest(proof.operationId).slice(0, 32)}`;
      request = await tx.workRequest.upsert({
        where: { ownerId_requestId: { ownerId: actor.id, requestId } },
        create: {
          ownerId: actor.id, requestId,
          requestHash: commandDigest({ requestId, sourceKind: original.sourceKind, sourceTaskId: original.sourceTaskId,
            sourceConversationId: original.sourceConversationId, sourceMessageId: original.sourceMessageId,
            brief: JSON.parse(original.briefJson), target: JSON.parse(original.targetJson), tracking: 'activity', previousRequestId: original.id }),
          sourceKind: original.sourceKind, sourceTaskId: original.sourceTaskId,
          sourceConversationId: original.sourceConversationId, sourceMessageId: original.sourceMessageId,
          sourceRevision: original.sourceRevision, sourceSnapshotJson: original.sourceSnapshotJson,
          briefJson: original.briefJson, briefHash: original.briefHash,
          targetNodeId: original.targetNodeId, targetLocationId: original.targetLocationId, targetHarness: original.targetHarness,
          targetJson: original.targetJson, tracking: 'activity', groupId: original.groupId,
          previousRequestId: original.id, createdAt: authorizedAt,
        },
        update: {},
      });
    }
    const ids = dispatchCommandIds(proof.operationId);
    const target = JSON.parse(request.targetJson) as Record<string, unknown>;
    const authorization = {
      ownerId: actor.id, workspaceId: proof.workspaceId, nodeId: target.nodeId, locationId: target.locationId,
      path: target.path ?? null, projectId: target.projectId ?? null,
      pairingRevision: target.pairingRevision ?? null, harness: target.harness ?? request.targetHarness,
    };
    const outbox = await tx.harnessDispatch.create({ data: {
      workRequestId: request.id, ownerId: actor.id, operationId: proof.operationId,
      conversationId: request.sourceConversationId ?? '', sourceMessageId: request.sourceMessageId ?? request.id,
      targetJson: request.targetJson, inputJson: JSON.stringify(proof), authorizationJson: JSON.stringify(authorization),
      requestHash: request.requestHash, briefHash: request.briefHash, workspaceId: proof.workspaceId,
      sessionId: proof.sessionId, pinnedSession: proof.pinnedSession, authorizedAt, authorizationId: plan.id,
      authorizationHash: plan.planHash, startCommandId: ids.startCommandId, sendCommandId: ids.sendCommandId,
      state: 'pending_session', createdAt: authorizedAt, updatedAt: authorizedAt,
    } });
    return { id: outbox.id, workRequestId: request.id };
  });
  await processWorkDispatch(result.id);
  const receipt = await readWorkReceipt(actor, result.workRequestId);
  return { planId, workRequestId: result.workRequestId, ...receipt };
}
