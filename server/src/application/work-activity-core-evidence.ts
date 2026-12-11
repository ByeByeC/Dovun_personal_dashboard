import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { commandDigest } from './commands.js';
import type { Actor } from './security.js';
import type { WorkActivityArtifactEvidence } from './work-activity-artifacts.js';
import type { WorkActivityTurnEvidence } from './work-activity-cancellation.js';
import {
  assertLocalAuthority, assertLocalWorkspace, readWorkActivityExecutionBinding, resolveWorkActivityAttempt,
  workActivityExecutionIdentity, workActivityFinalOutputIdentity, type ReadResultEvidence, type WorkActivityResultEvidence,
} from './work-activity-results.js';

const id = z.string().min(1).max(200);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const targetSchema = z.object({
  version: z.literal(1), nodeId: id, locationId: id, harness: id, pairingRevision: z.number().int().positive(),
});
const observationRow = z.object({
  turnStatus: z.enum(['inProgress', 'completed', 'interrupted', 'failed', 'unknown']),
  source: z.enum(['snapshot', 'events']),
  observedAt: z.string().datetime({ offset: true }),
});
const outputIdentity = z.object({
  execution: workActivityExecutionIdentity, resultId: sha256, output: workActivityFinalOutputIdentity,
}).strict();

type Execution = WorkActivityResultEvidence['execution'];
type ResultScope = Parameters<ReadResultEvidence>[1];
type ObservationRow = z.infer<typeof observationRow>;
type CoreObservation = {
  status: 'observed';
  request: {
    id: string; groupId: string; sourceKind: string; sourceRevision: number | null;
    sourceTaskId: string | null; sourceConversationId: string | null; sourceMessageId: string | null;
  };
  execution: Execution;
  observation: ObservationRow & { resultId: string | null };
};
type FinalObservation = CoreObservation & { observation: ObservationRow & { turnStatus: 'completed'; resultId: string } };
type OutputProof = z.infer<typeof outputIdentity> & { artifact?: WorkActivityArtifactEvidence['artifact'] };
type NativeProofReaders = {
  // The node/result store must independently reread authenticated final output
  // and verify its content hash. A C observation or arbitrary session history
  // item is not a source for this port.
  readFinalOutput?(tx: Prisma.TransactionClient, observed: FinalObservation, nativeId?: string): Promise<OutputProof | null>;
  // A persisted running observation does not grant a live interrupt. The
  // adapter verifies this exact live command/turn from the authenticated node.
  readLiveTurn?(tx: Prisma.TransactionClient, execution: Execution): Promise<WorkActivityTurnEvidence | null>;
};
type ObservationResult = CoreObservation | { status: 'unavailable'; reason: 'core_unavailable' | 'unverified' };

const unavailable = (reason: 'core_unavailable' | 'unverified'): ObservationResult => ({ status: 'unavailable', reason });

function storedJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

async function readObservation(
  tx: Prisma.TransactionClient, actor: Actor, workspaceId: string, activityId: string, attemptId: string,
): Promise<ObservationResult> {
  await assertLocalWorkspace(tx, actor, workspaceId);
  const { activity, attempt } = await resolveWorkActivityAttempt(tx, actor, { activityId, attemptId });
  // This worktree deliberately does not install C's migrations. Once integrated,
  // use its typed stores with the same narrow projection.
  const schema = await tx.$queryRaw<Array<{ ready: number }>>`
    SELECT 1 AS ready
    WHERE (SELECT count(*) FROM main.sqlite_master
           WHERE type = 'table' AND name IN ('work_attempt_evidence', 'harness_dispatches')) = 2
      AND (SELECT count(*) FROM pragma_table_info('harness_dispatches', 'main')
           WHERE name IN ('workspace_id', 'request_hash', 'authorized_at')) = 3
  `;
  if (!schema.length) return unavailable('core_unavailable');
  const execution = await readWorkActivityExecutionBinding(tx, actor, workspaceId, attempt);
  if (!execution) return unavailable('unverified');

  const frozen = targetSchema.safeParse(storedJson(attempt.request.targetJson));
  const { targetNodeId, targetLocationId, targetHarness } = attempt.request;
  if (!frozen.success || frozen.data.nodeId !== targetNodeId || frozen.data.locationId !== targetLocationId
      || frozen.data.harness !== targetHarness) return unavailable('unverified');
  const session = await tx.harnessSession.findFirst({
    where: {
      id: execution.sessionId, nodeId: targetNodeId, locationId: targetLocationId,
      harness: targetHarness, threadId: execution.nativeThreadId,
    },
    select: { id: true },
  });
  const paired = await tx.agentNode.findFirst({
    where: { id: targetNodeId, pairingRevision: frozen.data.pairingRevision, status: 'active', deletedAt: null },
    select: { id: true },
  });
  if (!session || !paired) return unavailable('unverified');

  // The C writer derives observations from its authenticated Node and exact
  // clientCommandId. Match that row against the original authorized dispatch,
  // including the workspace and frozen request, inside the owner transaction.
  const raw = await tx.$queryRaw<unknown[]>`
    SELECT e.turn_status AS turnStatus, e.source, e.observed_at AS observedAt
    FROM main.work_attempt_evidence e
    JOIN main.work_attempts a ON a.id = e.attempt_id
    JOIN main.work_requests r ON r.id = a.request_id
    JOIN main.harness_dispatches d ON d.work_request_id = r.id
    WHERE e.attempt_id = ${execution.attemptId} AND e.session_id = ${execution.sessionId}
      AND e.command_id = ${execution.commandId} AND e.epoch = ${execution.epoch}
      AND e.native_thread_id = ${execution.nativeThreadId} AND e.native_turn_id = ${execution.nativeTurnId}
      AND r.owner_id = ${execution.ownerId} AND d.owner_id = r.owner_id AND d.workspace_id = ${execution.workspaceId}
      AND d.session_id = e.session_id AND d.send_command_id = e.command_id AND d.authorized_at <> ''
      AND d.request_hash = r.request_hash AND d.brief_hash = r.brief_hash AND d.target_json = r.target_json
      AND (r.source_kind <> 'conversation' OR (d.conversation_id = r.source_conversation_id AND d.source_message_id = r.source_message_id))
    ORDER BY e.observed_at DESC, e.id DESC
  `;
  const parsed = z.array(observationRow).safeParse(raw);
  if (!parsed.success) return unavailable('unverified');
  const hardTerminals = parsed.data.filter(({ turnStatus }) => ['completed', 'interrupted', 'failed'].includes(turnStatus));
  if (new Set(hardTerminals.map(({ turnStatus }) => turnStatus)).size > 1) return unavailable('unverified');
  const terminal = hardTerminals[0];
  const observed = terminal ?? parsed.data.find(({ turnStatus }) => turnStatus === 'unknown') ?? parsed.data[0];
  if (!observed) return unavailable('unverified');
  // b50027b hashes these exact fields. Expose that identity only for an
  // unambiguous hard terminal, independently of any output proof.
  const resultId = terminal ? createHash('sha256')
    .update([execution.attemptId, String(execution.epoch), execution.nativeTurnId, observed.turnStatus].join('\0')).digest('hex') : null;
  assertLocalAuthority();
  return {
    status: 'observed', execution,
    request: {
      id: attempt.requestId, groupId: activity.groupId, sourceRevision: attempt.request.sourceRevision,
      sourceKind: activity.sourceKind, sourceTaskId: activity.sourceTaskId,
      sourceConversationId: activity.sourceConversationId, sourceMessageId: activity.sourceMessageId,
    },
    observation: { ...observed, resultId },
  };
}

function matchesScope(execution: Execution, scope: ResultScope) {
  return execution.workspaceId === scope.workspaceId && execution.ownerId === scope.ownerId &&
    execution.attemptId === scope.attemptId && execution.sessionId === scope.sessionId && execution.commandId === scope.commandId;
}

// Bind to the application's authenticated owner and original activity. This
// adapter is internal; the frozen core has no final-output or artifact provider.
export function workActivityCoreEvidence(
  actor: Actor, workspaceId: string, activityId: string, native: NativeProofReaders = {},
) {
  const observe = (tx: Prisma.TransactionClient, attemptId: string) => readObservation(tx, actor, workspaceId, activityId, attemptId);

  async function readOutput(tx: Prisma.TransactionClient, scope: ResultScope, nativeId?: string) {
    const stored = await observe(tx, scope.attemptId);
    if (stored.status !== 'observed' || !matchesScope(stored.execution, scope) ||
        stored.observation.turnStatus !== 'completed' || !stored.observation.resultId || !native.readFinalOutput) return null;
    const observed: FinalObservation = { ...stored, observation: { ...stored.observation, turnStatus: 'completed', resultId: stored.observation.resultId } };
    const proof = await native.readFinalOutput(tx, observed, nativeId);
    if (!proof) return null;
    const { artifact, ...output } = proof;
    const identity = outputIdentity.safeParse(output);
    if (!identity.success || commandDigest(identity.data.execution) !== commandDigest(observed.execution) ||
        identity.data.resultId !== observed.observation.resultId) return null;
    assertLocalAuthority();
    return {
      evidence: {
        execution: observed.execution, result: { ...observed.execution, status: 'completed' as const, resultId: identity.data.resultId },
        output: identity.data.output,
      },
      artifact,
    };
  }

  return {
    observe,
    async readTurn(tx: Prisma.TransactionClient, execution: Execution): Promise<WorkActivityTurnEvidence | null> {
      const stored = await observe(tx, execution.attemptId);
      if (stored.status !== 'observed' || commandDigest(stored.execution) !== commandDigest(execution)) return null;
      const status = stored.observation.turnStatus;
      if (status !== 'inProgress') return { execution: stored.execution, status };
      const unknown = { execution: stored.execution, status: 'unknown' as const };
      if (!native.readLiveTurn) return unknown;
      const current = await tx.harnessSession.findUnique({
        where: { id: execution.sessionId }, select: { nodeId: true, activeNodeId: true, epoch: true, status: true },
      });
      if (!current || current.epoch !== execution.epoch || current.status !== 'ready' || current.activeNodeId !== current.nodeId) return unknown;
      const live = await native.readLiveTurn(tx, stored.execution);
      assertLocalAuthority();
      return live?.status === 'inProgress' && commandDigest(live.execution) === commandDigest(stored.execution)
        ? { execution: stored.execution, status: 'inProgress' }
        : unknown;
    },
    async readResult(tx: Prisma.TransactionClient, scope: ResultScope): Promise<WorkActivityResultEvidence | null> {
      return (await readOutput(tx, scope))?.evidence ?? null;
    },
    async readArtifact(tx: Prisma.TransactionClient, scope: ResultScope, nativeId: string): Promise<WorkActivityArtifactEvidence | null> {
      const output = await readOutput(tx, scope, nativeId);
      if (!output?.artifact || output.artifact.nativeId !== nativeId || output.artifact.resultId !== output.evidence.result.resultId ||
          output.artifact.turnId !== output.evidence.execution.nativeTurnId || output.artifact.messageId !== output.evidence.output.messageId) return null;
      return { ...output.evidence, resultMessageId: output.evidence.output.messageId, artifact: output.artifact };
    },
  };
}
