import { specialistFor } from '../personal/assistant-routing.js';
import { deliveryQuestion } from './delivery-question.js';
import { createHash } from 'node:crypto';
import type { HarnessDispatch, Prisma, WorkRequest } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { harnessProjection, queueHarnessCommandInTransaction } from './harness-sessions.js';
import { publishWorkspaceChange } from './workspace-events.js';
import { harnessCommandSchema } from '../node-agent/harness-protocol.js';
import { notifyHarnessNode } from './harness-wake.js';
import { assertOwner, type Actor } from './security.js';
import { pickAttemptEvidence } from './work-attempt-evidence.js';
import { finalResultId } from './work-final-results.js';
import { finalResultMatches, readStoredFinalResult } from './work-activity-final-result.js';
import { assertLocalAuthority, assertLocalWorkspace, readWorkActivityExecutionBinding } from './work-activity-results.js';
import { dispatchCommandIds } from './work-dispatch-ids.js';
import { assertTargetBinding, receiptFromHarness } from './work-requests.js';

type Db = Prisma.TransactionClient;
const changed = () => new DomainError('DELIVERY_CHANGED', '交付或原会话已变化，请刷新核对', 409);
const missing = () => new DomainError('DELIVERY_NOT_FOUND', '这里没有这份交付', 404);
const id = z.string().min(1).max(200);
const response = z.object({
  dispatchId: id, revision: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.enum(['answer', 'followup', 'retry', 'close', 'interrupt']),
  text: z.string().trim().min(1).max(2000).optional(),
}).strict();
type Reply = z.infer<typeof response>;
const storedResponse = response.extend({
  at: z.string(), hash: z.string(), resultId: z.string().length(64).optional(),
});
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
  const interrupt = execution && receipt.status === 'running' ? await tx.harnessCommand.findUnique({
    where: { sessionId_commandId: { sessionId: execution.sessionId, commandId: 'delivery-stop-' + commandDigest(execution) } },
  }) : null;
  const phase = prior?.action === 'close' ? 'closed'
    : !command ? dispatch.state === 'failed' ? 'failed' : dispatch.state === 'sent' ? 'unknown' : 'waiting_device'
    : interrupt && receipt.status === 'running' && ['queued', 'accepted', 'dispatched'].includes(interrupt.status) ? 'stopping'
    : ask ? 'decision' : result ? 'result' : receipt.status === 'completed' ? 'awaiting_result' : receipt.status;
  const revision = commandDigest([dispatch.workspaceId, request.requestHash, dispatch.id, execution, phase, result?.resultId]);
  const actions: Reply['action'][] = [];
  const current = !await tx.workRequest.findFirst({ where: { previousRequestId: request.id }, select: { id: true } });
  const reviewed = request.tracking === 'activity' && attempt && await tx.workActivityReview.findFirst({ where: { attemptId: attempt.id } });
  if (current && !prior && !reviewed) {
    if (phase === 'decision') actions.push('answer');
    if (phase === 'result') actions.push('followup');
    if (['failed', 'expired', 'interrupted'].includes(phase) && (execution || command && ['expired', 'rejected', 'failed'].includes(command.status))) actions.push('retry');
    if (phase === 'running' && execution && !interrupt && request.tracking === 'direct') actions.push('interrupt');
    if (['decision', 'result', 'failed', 'expired', 'interrupted'].includes(phase)) actions.push('close');
  }
  const target = JSON.parse(request.targetJson);
  const view = {
    id: request.id, requestId: request.requestId, dispatchId: dispatch.id, revision, phase, actions,
    instruction: String(JSON.parse(request.briefJson).instruction), specialist: specialistFor('delegate'),
    worker: { node: String(target.nodeName), path: String(target.path), harness: request.targetHarness, sessionId },
    attempt: attempt?.sequence ?? null, commandId, question: ask,
    result: result && { id: result.resultId, messageId: result.nativeMessageId, hash: result.contentHash, text: result.text, at: result.observedAt },
    updatedAt: prior?.at ?? evidence?.observedAt ?? dispatch.updatedAt,
  };
  return { request, dispatch, execution, session, attempt, live, view, command, interrupt };
}

export async function readDelivery(actor: Actor, requestId: string) {
  return prisma.$transaction(async tx => {
    const { view, dispatch } = await readHead(tx, actor, requestId);
    const history = await tx.harnessDispatch.findMany({
      where: { ownerId: actor.id, workspaceId: dispatch.workspaceId, workRequestId: requestId, responseJson: { not: null } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20,
    });
    // Resolve prior answers through immutable IDs, without copying result bodies into the outbox.
    const previous = history.filter(row => row.id !== dispatch.id && decision(row)?.resultId);
    const results = previous.length ? await tx.workAttemptFinalResult.findMany({
      where: { attempt: { requestId }, commandId: { in: previous.map(row => row.sendCommandId) } },
    }) : [];
    return { ...view, history: history.reverse().map(row => {
      const { action, text, at, resultId } = decision(row)!;
      const result = results.find(item => item.commandId === row.sendCommandId && item.sessionId === row.sessionId
        && finalResultId(item) === resultId && createHash('sha256').update(item.text).digest('hex') === item.contentHash);
      const proof = result && { messageId: result.nativeMessageId, hash: result.contentHash,
        text: deliveryQuestion(result.text)?.question ?? result.text };
      return { action, text, at, commandId: row.sendCommandId, proof };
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

async function claim(tx: Db, parent: HarnessDispatch, input: Reply, at: string, resultId?: string) {
  const claimed = await tx.harnessDispatch.updateMany({
    where: { id: parent.id, responseJson: null },
    data: { responseJson: JSON.stringify({ ...input, at, resultId, hash: commandDigest(input) }) },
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
    // Interrupt already has its own durable, turn-specific command. Keep the response slot
    // for the eventual outcome, including a final answer that raced the stop.
    if (input.action === 'interrupt' && !input.text && parent.id === dispatch.id && head.interrupt
      && input.revision === commandDigest([dispatch.workspaceId, request.requestHash, dispatch.id, execution, 'running', undefined])) {
      return { wakeNodeId: null, replayed: true };
    }
    if (parent.id !== dispatch.id || input.revision !== view.revision || !view.actions.includes(input.action)) throw changed();
    if ((input.action === 'answer' || input.action === 'followup') !== !!input.text) throw changed();
    if (input.action === 'answer' && !view.question?.options.includes(input.text!)) throw changed();
    const at = new Date(Math.max(Date.now(), Date.parse(dispatch.createdAt) + 1)).toISOString();
    if (input.action !== 'interrupt') await claim(tx, dispatch, input, at, view.result?.id);
    if (input.action === 'close') return { wakeNodeId: null, replayed: false };
    if (!session || !attempt || session.archivedAt || !session.threadId || !live || session.activeNodeId !== session.nodeId
      || session.threadId !== attempt.nativeThreadId || (execution && execution.epoch !== session.epoch)
      || (execution && live.turn?.id !== execution.nativeTurnId)) throw changed();
    const binding = await assertTargetBinding(tx, actor, request, session, null);
    const previous = head.command && harnessCommandSchema.safeParse(JSON.parse(head.command.payload)).data;
    if (!previous || previous.operation !== 'send' || previous.commandId !== dispatch.sendCommandId
      || previous.expectedEpoch !== session.epoch || !dispatch.authorizationId) throw changed();
    const plan = await tx.harnessDispatchPlan.findUnique({ where: { id: dispatch.authorizationId } });
    if (!plan?.usedAt || plan.workspaceId !== dispatch.workspaceId || plan.ownerId !== actor.id
      || plan.operationId !== dispatch.operationId || plan.planHash !== dispatch.authorizationHash) throw changed();
    const authorized = JSON.parse(plan.inputJson);
    if (previous.text !== binding.text && (authorized.kind !== 'delivery' || authorized.text !== previous.text
        || commandDigest(authorized) !== plan.planHash)) throw changed();
    if (input.action === 'interrupt') {
      if (!execution || live.turn?.status !== 'inProgress') throw changed();
      return queueHarnessCommandInTransaction(tx, session.id, {
        operation: 'interrupt', expectedEpoch: session.epoch, turnId: execution.nativeTurnId,
        commandId: 'delivery-stop-' + commandDigest(execution),
      });
    }
    if (live.approvals || live.queued || live.turn?.status === 'inProgress') throw changed();
    const text = input.action === 'retry' ? previous.text
      : input.action === 'answer' ? '本人决定：' + input.text + '。请在原授权范围内继续，不能代替任何工具审批。'
      : input.text!;
    return continueDelivery(tx, request, dispatch, attempt, session, input, text, at);
  });
  if (result.wakeNodeId) notifyHarnessNode(result.wakeNodeId);
  if (!('replayed' in result && result.replayed)) publishWorkspaceChange({ kind: 'delivery' });
  return { replayed: 'replayed' in result && result.replayed, delivery: await readDelivery(actor, requestId) };
}
