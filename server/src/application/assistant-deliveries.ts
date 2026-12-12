import { createHash } from 'node:crypto';
import type { HarnessDispatch, Prisma, WorkRequest } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { harnessProjection, queueHarnessCommandInTransaction } from './harness-sessions.js';
import { notifyHarnessNode } from './harness-wake.js';
import { assertOwner, type Actor } from './security.js';
import { pickAttemptEvidence } from './work-attempt-evidence.js';
import { finalResultMatches, readStoredFinalResult } from './work-activity-final-result.js';
import { assertLocalAuthority, assertLocalWorkspace, readWorkActivityExecutionBinding } from './work-activity-results.js';
import { dispatchCommandIds } from './work-dispatch-ids.js';
import { assertTargetBinding, receiptFromHarness } from './work-requests.js';

type Db = Prisma.TransactionClient;
const changed = () => new DomainError('DELIVERY_CHANGED', '交付或原会话已变化，请刷新核对', 409);
const missing = () => new DomainError('DELIVERY_NOT_FOUND', '这里没有这份交付', 404);
const id = z.string().min(1).max(200);
const question = z.object({
  dovun: z.literal('decision.v1'), question: z.string().trim().min(1).max(500),
  options: z.array(z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u)).min(2).max(6)
    .refine(values => new Set(values).size === values.length),
}).strict();

// Only a whole final answer can request a choice. Never execute text supplied by a worker.
export function deliveryQuestion(text: string) {
  if (text.length > 4096) return null;
  try { return question.safeParse(JSON.parse(text)).data ?? null; } catch { return null; }
}

const response = z.object({
  dispatchId: id, revision: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.enum(['answer', 'followup', 'retry', 'close', 'interrupt']),
  text: z.string().trim().min(1).max(2000).optional(),
}).strict();
type Reply = z.infer<typeof response>;
const storedResponse = response.extend({ at: z.string(), hash: z.string() });
function decision(dispatch: HarnessDispatch) {
  if (!dispatch.responseJson) return null;
  return storedResponse.parse(JSON.parse(dispatch.responseJson));
}

async function readHead(tx: Db, actor: Actor, requestId: string) {
  assertOwner(actor);
  assertLocalAuthority();
  const request = await tx.workRequest.findFirst({ where: { id: requestId, ownerId: actor.id } });
  const dispatch = await tx.harnessDispatch.findFirst({
    where: { workRequestId: requestId, ownerId: actor.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  if (!request || !dispatch?.authorizedAt || !dispatch.workspaceId || dispatch.hubLeaseId
    || dispatch.requestHash !== request.requestHash || dispatch.briefHash !== request.briefHash
    || dispatch.targetJson !== request.targetJson) throw missing();
  await assertLocalWorkspace(tx, actor, dispatch.workspaceId);
  const sessionId = dispatch.sessionId;
  const commandId = dispatch.sendCommandId;
  const session = sessionId ? await tx.harnessSession.findUnique({ where: { id: sessionId } }) : null;
  const attempt = sessionId ? await tx.workAttempt.findUnique({
    where: { sessionId_commandId: { sessionId, commandId } },
    include: { evidence: { orderBy: [{ observedAt: 'asc' }, { id: 'asc' }] } },
  }) : null;
  if (attempt && attempt.requestId !== request.id) throw changed();
  const command = sessionId ? await tx.harnessCommand.findUnique({ where: { sessionId_commandId: { sessionId, commandId } } }) : null;
  const execution = attempt && await readWorkActivityExecutionBinding(tx, actor, dispatch.workspaceId, attempt);
  const evidence = execution && attempt && pickAttemptEvidence(attempt.evidence.filter(row =>
    row.epoch === execution.epoch && row.nativeThreadId === execution.nativeThreadId && row.nativeTurnId === execution.nativeTurnId
      && row.sessionId === sessionId && row.commandId === commandId));
  const live = session && harnessProjection(session.id, session.epoch);
  const receipt = receiptFromHarness(command, session, evidence, !!live);
  const stored = execution && receipt.status === 'completed' && await readStoredFinalResult(tx, execution.attemptId);
  const result = stored && execution && finalResultMatches(stored, execution)
    && createHash('sha256').update(stored.text).digest('hex') === stored.contentHash ? stored : null;
  const ask = result && deliveryQuestion(result.text);
  const prior = decision(dispatch);
  const phase = prior?.action === 'close' ? 'closed'
    : !command ? dispatch.state === 'failed' ? 'failed' : dispatch.state === 'sent' ? 'unknown' : 'waiting_device'
    : prior?.action === 'interrupt' && receipt.status === 'running' ? 'stopping'
    : ask ? 'decision' : result ? 'result' : receipt.status === 'completed' ? 'awaiting_result' : receipt.status;
  const revision = commandDigest([dispatch.workspaceId, request.requestHash, dispatch.id, execution, phase, result?.resultId]);
  const actions: Reply['action'][] = [];
  const current = !await tx.workRequest.findFirst({ where: { previousRequestId: request.id }, select: { id: true } });
  if (current && !prior) {
    if (phase === 'decision') actions.push('answer');
    if (phase === 'result') actions.push('followup');
    if (['failed', 'expired', 'interrupted'].includes(phase) && (execution || command?.status === 'expired' || command?.status === 'rejected')) actions.push('retry');
    if (phase === 'running' && execution) actions.push('interrupt');
    if (['decision', 'result', 'failed', 'expired', 'interrupted'].includes(phase)) actions.push('close');
  }
  const target = JSON.parse(request.targetJson);
  const view = {
    id: request.id, requestId: request.requestId, dispatchId: dispatch.id, revision, phase, actions,
    instruction: String(JSON.parse(request.briefJson).instruction), specialist: 'work' as const,
    worker: { node: String(target.nodeName), path: String(target.path), harness: request.targetHarness, sessionId },
    attempt: attempt?.sequence ?? null, commandId, question: ask,
    result: result && { id: result.resultId, messageId: result.nativeMessageId, hash: result.contentHash, text: result.text, at: result.observedAt },
    updatedAt: prior?.at ?? evidence?.observedAt ?? dispatch.updatedAt,
  };
  return { request, dispatch, execution, session, attempt, live, view };
}

export async function readDelivery(actor: Actor, requestId: string) {
  return prisma.$transaction(async tx => {
    const { view } = await readHead(tx, actor, requestId);
    const history = await tx.harnessDispatch.findMany({
      where: { ownerId: actor.id, workRequestId: requestId, responseJson: { not: null } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20,
    });
    return { ...view, history: history.reverse().map(row => {
      const { action, text, at } = decision(row)!;
      return { action, text, at, commandId: row.sendCommandId };
    }) };
  });
}

// Read through one consistent database snapshot. No session or model is started on reads.
export async function deliveryInbox(actor: Actor, raw: unknown) {
  assertOwner(actor);
  assertLocalAuthority();
  const { cursor } = z.object({ cursor: id.optional() }).strict().parse(raw);
  return prisma.$transaction(async tx => {
    const workspace = await tx.syncWorkspace.findUnique({ where: { id: 'workspace' } });
    if (!workspace) return { items: [], nextCursor: null };
    const rows = await tx.workRequest.findMany({
      where: { ownerId: actor.id, tracking: 'direct', dispatches: { some: {
        workspaceId: workspace.workspaceId, authorizedAt: { not: null }, hubLeaseId: null,
      } } }, select: { id: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), take: 13,
    });
    const items = [];
    for (const row of rows.slice(0, 12)) {
      try {
        const { view } = await readHead(tx, actor, row.id);
        items.push({ id: row.id, instruction: view.instruction.slice(0, 120), phase: view.phase, worker: view.worker });
      } catch (error) {
        if (!(error instanceof DomainError) || error.code !== 'DELIVERY_NOT_FOUND') throw error;
      }
    }
    return { items, nextCursor: rows.length > 12 ? rows[11].id : null };
  }, { timeout: 10000 });
}

async function claim(tx: Db, parent: HarnessDispatch, input: Reply, at: string) {
  const claimed = await tx.harnessDispatch.updateMany({
    where: { id: parent.id, responseJson: null },
    data: { responseJson: JSON.stringify({ ...input, at, hash: commandDigest(input) }) },
  });
  if (!claimed.count) throw changed();
}

async function continueDelivery(tx: Db, request: WorkRequest, parent: HarnessDispatch, attempt: {
  id: string; sequence: number;
}, session: { id: string; epoch: number; threadId: string | null }, input: Reply, text: string, at: string) {
  const operationId = 'respond-' + commandDigest(parent.id);
  const ids = dispatchCommandIds(operationId);
  const proof = { kind: 'delivery', operationId, input, sessionId: session.id, epoch: session.epoch,
    threadId: session.threadId, requestHash: request.requestHash, text };
  const authority = { ownerId: request.ownerId, workspaceId: parent.workspaceId!, conversationId: parent.conversationId,
    sourceMessageId: parent.sourceMessageId, targetJson: request.targetJson, operationId, inputJson: JSON.stringify(proof), createdAt: at };
  const plan = await tx.harnessDispatchPlan.create({ data: {
    ...authority, planHash: commandDigest(proof), usedAt: at, expiresAt: new Date(Date.parse(at) + 600000).toISOString(),
  } });
  await tx.harnessDispatch.create({ data: {
    ...authority, ...ids, workRequestId: request.id, requestHash: request.requestHash, briefHash: request.briefHash,
    authorizationId: plan.id, authorizationHash: plan.planHash, authorizedAt: at, authorizationJson: parent.authorizationJson,
    state: 'sent', pinnedSession: true, sessionId: session.id, updatedAt: at,
  } });
  await tx.workAttempt.create({ data: {
    requestId: request.id, sequence: attempt.sequence + 1, continuationOfId: attempt.id,
    sessionId: session.id, nativeThreadId: session.threadId, commandId: ids.sendCommandId, createdAt: at,
  } });
  return queueHarnessCommandInTransaction(tx, session.id, {
    operation: 'send', commandId: ids.sendCommandId, text, expectedEpoch: session.epoch,
  });
}

export async function respondToDelivery(actor: Actor, requestId: string, raw: unknown) {
  assertOwner(actor);
  const input = response.parse(raw);
  const result = await runSerializedCommand(async tx => {
    const head = await readHead(tx, actor, requestId);
    const { dispatch, request, execution, session, view, attempt, live } = head;
    const parent = await tx.harnessDispatch.findFirst({
      where: { id: input.dispatchId, workRequestId: requestId, ownerId: actor.id, workspaceId: dispatch.workspaceId },
    });
    if (!parent) throw changed();
    if (parent.responseJson && decision(parent)?.hash === commandDigest(input)) return { wakeNodeId: null, replayed: true };
    if (parent.id !== dispatch.id || input.revision !== view.revision || !view.actions.includes(input.action)) throw changed();
    if ((input.action === 'answer' || input.action === 'followup') !== !!input.text) throw changed();
    if (input.action === 'answer' && !view.question?.options.includes(input.text!)) throw changed();
    const at = new Date(Math.max(Date.now(), Date.parse(dispatch.createdAt) + 1)).toISOString();
    await claim(tx, dispatch, input, at);
    if (input.action === 'close') return { wakeNodeId: null, replayed: false };
    if (!session || !attempt || session.archivedAt || !session.threadId || !live || session.activeNodeId !== session.nodeId
      || session.threadId !== attempt.nativeThreadId || (execution && execution.epoch !== session.epoch)
      || (execution && live.turn && live.turn.id !== execution.nativeTurnId)) throw changed();
    const binding = await assertTargetBinding(tx, actor, request, session, null);
    if (input.action === 'interrupt') {
      if (!execution || live.turn?.status !== 'inProgress') throw changed();
      return queueHarnessCommandInTransaction(tx, session.id, {
        operation: 'interrupt', expectedEpoch: session.epoch, turnId: execution.nativeTurnId,
        commandId: 'delivery-stop-' + commandDigest(execution),
      });
    }
    if (live.approvals || live.queued || live.turn?.status === 'inProgress') throw changed();
    const text = input.action === 'retry' ? binding.text
      : input.action === 'answer' ? '本人决定：' + input.text + '。请在原授权范围内继续，不能代替任何工具审批。'
      : input.text!;
    return continueDelivery(tx, request, dispatch, attempt, session, input, text, at);
  });
  if (result.wakeNodeId) notifyHarnessNode(result.wakeNodeId);
  return { replayed: 'replayed' in result && result.replayed, delivery: await readDelivery(actor, requestId) };
}
