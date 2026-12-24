import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { harnessCommandSchema } from '../node-agent/harness-protocol.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { harnessProjection, queueHarnessCommandInTransaction } from './harness-sessions.js';
import { notifyHarnessNode } from './harness-wake.js';
import type { Actor } from './security.js';
import {
  assertCurrentWorkActivityAttempt, assertWorkAuthority, assertWorkAuthorityScope, readWorkActivityExecutionBinding,
  resolveWorkActivityAttempt, workActivityExecutionIdentity,
} from './work-activity-results.js';
import { now } from './workspace-store.js';

const id = z.string().trim().min(1).max(200);
const inputSchema = z.object({ activityId: id, attemptId: id, operationId: id }).strict();
const receiptSchema = z.object({ internalScope: id, execution: workActivityExecutionIdentity }).strict();
const targetSchema = z.object({
  version: z.literal(1), nodeId: id, locationId: id, harness: id, pairingRevision: z.number().int().positive(),
});
const turnEvidence = z.object({
  execution: workActivityExecutionIdentity,
  status: z.enum(['inProgress', 'completed', 'interrupted', 'failed', 'unknown']),
  interruptedByCommandId: id.optional(),
}).strict();

type Input = z.infer<typeof inputSchema>;
type Execution = z.infer<typeof workActivityExecutionIdentity>;
type Attempt = Awaited<ReturnType<typeof resolveWorkActivityAttempt>>['attempt'];
export type WorkActivityTurnEvidence = z.infer<typeof turnEvidence>;
type ReadTurnEvidence = (tx: Prisma.TransactionClient, execution: Execution) => Promise<WorkActivityTurnEvidence | null>;
type NativeReceipt = { status: string; expiresAt: string };
type CancellationStatus = 'requesting' | 'cancelled' | 'interrupted' | 'completed' | 'failed' | 'not_applied' | 'unknown';

const internalScope = 'work.activity.cancel';
const unverified = () => new DomainError('WORK_ACTIVITY_TURN_UNVERIFIED', '尚未核实这次工作的原生轮次', 409);
const notRunning = () => new DomainError('WORK_ACTIVITY_TURN_NOT_RUNNING', '该轮已结束，请刷新会话', 409);

function storedJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

function nativeInterrupt(execution: Execution) {
  return {
    operation: 'interrupt' as const,
    commandId: `activity-cancel-${commandDigest(execution)}`,
    expectedEpoch: execution.epoch,
    turnId: execution.nativeTurnId,
  };
}

async function exactTurn(tx: Prisma.TransactionClient, execution: Execution, readEvidence: ReadTurnEvidence) {
  const evidence = turnEvidence.safeParse(await readEvidence(tx, execution));
  return evidence.success && commandDigest(evidence.data.execution) === commandDigest(execution) ? evidence.data : null;
}

async function assertInterruptTarget(tx: Prisma.TransactionClient, execution: Execution, attempt: Attempt) {
  const { targetNodeId, targetLocationId, targetHarness, targetJson } = attempt.request;
  const frozen = targetSchema.safeParse(storedJson(targetJson));
  if (!frozen.success || frozen.data.nodeId !== targetNodeId || frozen.data.locationId !== targetLocationId
      || frozen.data.harness !== targetHarness) throw unverified();
  const session = await tx.harnessSession.findFirst({
    where: {
      id: execution.sessionId, threadId: execution.nativeThreadId, epoch: execution.epoch,
      status: 'ready', nodeId: targetNodeId, activeNodeId: targetNodeId, locationId: targetLocationId, harness: targetHarness,
    },
    select: { id: true },
  });
  const node = await tx.agentNode.findFirst({
    where: { id: targetNodeId, pairingRevision: frozen.data.pairingRevision, status: 'active', deletedAt: null },
    select: { id: true },
  });
  if (!session || !node) throw unverified();
  // Live state may veto a stale write. It never supplies the command-to-turn
  // ownership proof or the terminal outcome.
  const live = harnessProjection(execution.sessionId, execution.epoch)?.turn;
  if (!live || live.id !== execution.nativeTurnId || live.status === 'unknown') throw unverified();
  if (live.status !== 'inProgress') throw notRunning();
}

function cancellationStatus(receipt: NativeReceipt | null, turn: WorkActivityTurnEvidence | null, commandId: string): CancellationStatus {
  if (turn?.status === 'completed' || turn?.status === 'failed') return turn.status;
  if (turn?.status === 'interrupted') {
    return receipt?.status === 'accepted' && turn.interruptedByCommandId === commandId ? 'cancelled' : 'interrupted';
  }
  if (!receipt) return 'unknown';
  const expired = Date.parse(receipt.expiresAt) <= Date.now();
  if (receipt.status === 'expired' || receipt.status === 'rejected' || receipt.status === 'queued' && expired) {
    return 'not_applied';
  }
  if (turn?.status !== 'inProgress') return 'unknown';
  if (receipt.status === 'accepted' || receipt.status === 'queued' || receipt.status === 'dispatched' && !expired) return 'requesting';
  return 'unknown';
}

function operationKey(actor: Actor, workspaceId: string, operationId: string) {
  return { actorId: actor.id, requestId: commandDigest([internalScope, workspaceId, operationId]) };
}

async function findOperation(tx: Prisma.TransactionClient, actor: Actor, workspaceId: string, input: Input) {
  const row = await tx.requestReceipt.findUnique({
    where: { actorId_requestId: operationKey(actor, workspaceId, input.operationId) },
  });
  if (!row) return null;
  const receipt = receiptSchema.safeParse(storedJson(row.response));
  if (row.requestHash !== commandDigest(input) || !receipt.success || receipt.data.internalScope !== internalScope
      || receipt.data.execution.workspaceId !== workspaceId || receipt.data.execution.ownerId !== actor.id
      || receipt.data.execution.attemptId !== input.attemptId) {
    throw new DomainError('REQUEST_CONFLICT', '相同请求 ID 不能对应不同内容', 409);
  }
  return receipt.data.execution;
}

function project(input: Input, execution: Execution, receipt: NativeReceipt | null, turn: WorkActivityTurnEvidence | null) {
  const { commandId } = nativeInterrupt(execution);
  return { ...input, commandId, status: cancellationStatus(receipt, turn, commandId) };
}

async function readOperation(
  tx: Prisma.TransactionClient, actor: Actor, input: Input, execution: Execution, attempt: Attempt, readEvidence: ReadTurnEvidence,
) {
  const current = await readWorkActivityExecutionBinding(tx, actor, execution.workspaceId, attempt);
  if (!current || commandDigest(current) !== commandDigest(execution)) return project(input, execution, null, null);
  const expected = nativeInterrupt(execution);
  const command = await tx.harnessCommand.findUnique({
    where: { sessionId_commandId: { sessionId: execution.sessionId, commandId: expected.commandId } },
  });
  if (!command || commandDigest(storedJson(command.payload)) !== commandDigest(expected)) {
    return project(input, execution, null, null);
  }
  const turn = await exactTurn(tx, execution, readEvidence);
  assertWorkAuthority();
  if (turn?.status === 'inProgress') {
    const live = harnessProjection(execution.sessionId, execution.epoch)?.turn;
    if (live?.id !== execution.nativeTurnId || live.status !== 'inProgress') return project(input, execution, command, null);
  }
  return project(input, execution, command, turn);
}

// The production adapter must bind observations to the original accepted send and
// authenticated native turn. Neither a client turn ID nor the latest session view
// can prove ownership. No product routes instantiate this service yet.
export function workActivityCancellationService(readEvidence: ReadTurnEvidence) {
  return {
    async request(actor: Actor, workspaceId: string, raw: unknown) {
      const input = inputSchema.parse(raw);
      const { result, wakeNodeId } = await runSerializedCommand(async (tx) => {
        await assertWorkAuthorityScope(tx, actor, workspaceId);
        const prior = await findOperation(tx, actor, workspaceId, input);
        const { activity, attempt } = await resolveWorkActivityAttempt(tx, actor, input);
        if (prior) return { result: await readOperation(tx, actor, input, prior, attempt, readEvidence), wakeNodeId: null };

        await assertCurrentWorkActivityAttempt(tx, actor, activity, attempt);
        const execution = await readWorkActivityExecutionBinding(tx, actor, workspaceId, attempt);
        if (!execution) throw unverified();
        const turn = await exactTurn(tx, execution, readEvidence);
        if (!turn || turn.status === 'unknown') throw unverified();
        if (turn.status !== 'inProgress') throw notRunning();
        await assertInterruptTarget(tx, execution, attempt);
        assertWorkAuthority();
        const command = harnessCommandSchema.parse(nativeInterrupt(execution));
        const queued = await queueHarnessCommandInTransaction(tx, execution.sessionId, command);
        await tx.requestReceipt.create({
          data: {
            ...operationKey(actor, workspaceId, input.operationId), requestHash: commandDigest(input),
            response: JSON.stringify({ internalScope, execution }), createdAt: now(),
          },
        });
        assertWorkAuthority();
        return { result: project(input, execution, queued.receipt, turn), wakeNodeId: queued.wakeNodeId };
      });
      if (wakeNodeId) notifyHarnessNode(wakeNodeId);
      return result;
    },

    async read(actor: Actor, workspaceId: string, raw: unknown) {
      const input = inputSchema.parse(raw);
      return prisma.$transaction(async (tx) => {
        await assertWorkAuthorityScope(tx, actor, workspaceId);
        const execution = await findOperation(tx, actor, workspaceId, input);
        const { attempt } = await resolveWorkActivityAttempt(tx, actor, input);
        if (!execution) throw new DomainError('WORK_ACTIVITY_CANCEL_NOT_FOUND', '未找到这次操作', 404);
        return readOperation(tx, actor, input, execution, attempt, readEvidence);
      });
    },
  };
}
