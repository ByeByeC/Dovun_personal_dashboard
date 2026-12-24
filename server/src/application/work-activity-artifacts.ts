import { createHash } from 'node:crypto';
import type { Prisma, WorkArtifactReference } from '@prisma/client';
import { z } from 'zod';
import { sanitizeSvg } from '../agent/svg-sanitize.js';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import type { HarnessActivitySvgRead } from '../node-agent/harness-artifacts.js';
import { HARNESS_SVG_LIMIT } from '../node-agent/harness-protocol.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { supportsHarness } from './harness-sessions.js';
import { type Actor } from './security.js';
import {
  assertCurrentWorkActivityAttempt, assertWorkAuthority, assertWorkAuthorityScope, resolveWorkActivityAttempt,
  verifyWorkActivityResult, type ReadResultEvidence, type WorkActivityResultEvidence,
} from './work-activity-results.js';
import { now } from './workspace-store.js';

const id = z.string().regex(/^[A-Za-z0-9._-]{1,200}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().max(255).regex(/^[^/\\:\x00-\x1f\x7f]*\.svg$/i);
const scopeInput = z.object({ activityId: id, attemptId: id }).strict();
const recordInput = scopeInput.extend({ resultId: id, nativeId: sha256 });
const readInput = scopeInput.extend({ artifactId: sha256 });

const manifestEntry = z.object({
  nativeId: sha256, kind: z.string(), resultId: id, turnId: id, messageId: id, contentHash: sha256,
}).strict();
const referenceSchema = manifestEntry.omit({ kind: true, contentHash: true }).extend({
  workspaceId: id, executionHash: sha256,
});
const targetSchema = z.object({
  version: z.literal(1), kind: z.enum(['project', 'directory']), nodeId: id, locationId: id,
  pairingRevision: z.number().int().positive(), path: z.string().min(1),
  projectId: id.optional(), harness: z.string(),
});

export type WorkActivityArtifactEvidence = WorkActivityResultEvidence & {
  resultMessageId: string;
  artifact: z.infer<typeof manifestEntry>;
};
type Target = { nodeId: string; locationId: string; pairingRevision: number };
type ArtifactReadBinding = {
  execution: WorkActivityResultEvidence['execution'];
  target: Target;
  resultId: string;
  nativeId: string;
  messageId: string;
};
type ArtifactRead =
  | (Extract<HarnessActivitySvgRead, { status: 'available' }> & { binding: ArtifactReadBinding })
  | Extract<HarnessActivitySvgRead, { status: 'unavailable' }>;
type ArtifactPorts = {
  // Select the exact entry of the immutable result manifest, not a session snapshot.
  readEvidence(tx: Prisma.TransactionClient, scope: Parameters<ReadResultEvidence>[1], nativeId: string): Promise<WorkActivityArtifactEvidence | null>;
  // The adapter authenticates the responding paired node and its binding. That
  // node resolves the opaque ID in its manifest and checks the native project root.
  readSvg(binding: ArtifactReadBinding): Promise<ArtifactRead>;
};
type Reason = Extract<HarnessActivitySvgRead, { status: 'unavailable' }>['reason'] | 'not_found' | 'superseded';

class ArtifactUnavailable extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}

function storedJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

async function currentTarget(
  tx: Prisma.TransactionClient, attempt: Awaited<ReturnType<typeof resolveWorkActivityAttempt>>['attempt'],
  execution: WorkActivityResultEvidence['execution'],
): Promise<Target> {
  const request = attempt.request;
  const parsed = targetSchema.safeParse(storedJson(request.targetJson));
  if (!parsed.success) throw new ArtifactUnavailable('unverified');
  const target = parsed.data;
  if (target.harness !== 'codex' || request.targetHarness !== 'codex') throw new ArtifactUnavailable('unsupported');
  const denied = () => new ArtifactUnavailable('permission_revoked');
  if (target.nodeId !== request.targetNodeId || target.locationId !== request.targetLocationId) throw denied();
  const session = await tx.harnessSession.findFirst({
    where: {
      id: execution.sessionId, nodeId: target.nodeId, locationId: target.locationId, cwd: target.path,
      harness: 'codex', threadId: execution.nativeThreadId,
    },
    select: { id: true },
  });
  if (!session) throw denied();
  const node = await tx.agentNode.findFirst({
    where: { id: target.nodeId, status: 'active', deletedAt: null, pairingRevision: target.pairingRevision },
  });
  if (!node || !supportsHarness(node, 'codex')) throw denied();
  const location = target.kind === 'project'
    ? target.projectId && await tx.projectLocation.findFirst({
      where: {
        id: target.locationId, nodeId: target.nodeId, path: target.path, status: 'verified',
        projectId: target.projectId, project: { archivedAt: null },
      },
      select: { id: true },
    })
    : await tx.harnessDirectory.findFirst({
      where: { id: target.locationId, nodeId: target.nodeId, path: target.path }, select: { id: true },
    });
  if (!location) throw denied();
  return { nodeId: target.nodeId, locationId: target.locationId, pairingRevision: target.pairingRevision };
}

type Selection = z.infer<typeof recordInput> | z.infer<typeof readInput>;
async function loadArtifact(
  tx: Prisma.TransactionClient, actor: Actor, workspaceId: string, input: Selection, ports: ArtifactPorts,
) {
  await assertWorkAuthorityScope(tx, actor, workspaceId);
  const { activity, attempt } = await resolveWorkActivityAttempt(tx, actor, input);
  const artifactId = 'nativeId' in input
    ? commandDigest([workspaceId, actor.id, attempt.id, input.nativeId])
    : input.artifactId;
  const row = await tx.workArtifactReference.findFirst({
    where: { id: artifactId, requestId: attempt.requestId, attemptId: attempt.id },
  });
  let selection;
  if ('nativeId' in input) {
    // A late post from an old attempt cannot add or replace a reference. Already
    // captured history can still be reopened from that exact attempt.
    await assertCurrentWorkActivityAttempt(tx, actor, activity, attempt);
    selection = input;
  } else {
    if (!row) throw new ArtifactUnavailable('not_found');
    const stored = referenceSchema.safeParse(storedJson(row.referenceJson));
    if (!stored.success || stored.data.workspaceId !== workspaceId) throw new ArtifactUnavailable('unverified');
    selection = stored.data;
  }
  const evidence = await verifyWorkActivityResult(tx, actor, workspaceId, attempt, selection.resultId,
    (db, scope) => ports.readEvidence(db, scope, selection.nativeId));
  const entry = manifestEntry.safeParse(evidence.artifact);
  if (!entry.success || entry.data.nativeId !== selection.nativeId || entry.data.resultId !== selection.resultId
      || entry.data.turnId !== evidence.execution.nativeTurnId || entry.data.messageId !== evidence.resultMessageId
      || entry.data.messageId !== evidence.output.messageId) {
    throw new ArtifactUnavailable('unverified');
  }
  if (entry.data.kind !== 'svg' || (row && row.kind !== 'svg')) throw new ArtifactUnavailable('unsupported');
  const { contentHash, kind: _kind, ...identity } = entry.data;
  const reference = { ...identity, workspaceId, executionHash: commandDigest(evidence.execution) };
  if (row && (commandDigest(storedJson(row.referenceJson)) !== commandDigest(reference) || row.contentHash !== contentHash)) {
    throw new ArtifactUnavailable('unverified');
  }
  const target = await currentTarget(tx, attempt, evidence.execution);
  return {
    id: artifactId, requestId: attempt.requestId, row, reference, contentHash,
    binding: { target, execution: evidence.execution, resultId: identity.resultId, nativeId: identity.nativeId, messageId: identity.messageId },
  };
}

function checkedName(read: ArtifactRead, plan: Awaited<ReturnType<typeof loadArtifact>>) {
  if (read.status === 'unavailable') throw new ArtifactUnavailable(read.reason);
  if (commandDigest(read.binding) !== commandDigest(plan.binding)) throw new ArtifactUnavailable('unverified');
  const artifact = read.artifact;
  if (artifact.kind !== 'svg') throw new ArtifactUnavailable('unsupported');
  if (artifact.id !== plan.reference.nativeId || artifact.messageId !== plan.reference.messageId || artifact.turnId !== plan.reference.turnId) {
    throw new ArtifactUnavailable('unverified');
  }
  if (!Buffer.isBuffer(read.bytes) || !read.bytes.length || read.bytes.length > HARNESS_SVG_LIMIT || !name.safeParse(artifact.name).success) {
    throw new ArtifactUnavailable('unsupported');
  }
  if (createHash('sha256').update(read.bytes).digest('hex') !== plan.contentHash) throw new ArtifactUnavailable('changed');
  try { sanitizeSvg(new TextDecoder('utf-8', { fatal: true }).decode(read.bytes)); }
  catch { throw new ArtifactUnavailable('unsupported'); }
  return artifact.name;
}

async function accessArtifact(actor: Actor, workspaceId: string, input: Selection, ports: ArtifactPorts) {
  try {
    const load = (tx: Prisma.TransactionClient) => loadArtifact(tx, actor, workspaceId, input, ports);
    const plan = await prisma.$transaction(load);
    const read = await ports.readSvg(plan.binding).catch(() => { throw new ArtifactUnavailable('read_failed'); });
    const filename = checkedName(read, plan);

    // The node read can take time. Recheck result, group and grants before publishing
    // or returning a pointer, without holding an SQLite transaction over file I/O.
    const finalize = async (tx: Prisma.TransactionClient) => {
      const fresh = await load(tx);
      if (commandDigest(fresh.binding) !== commandDigest(plan.binding) || fresh.contentHash !== plan.contentHash) {
        throw new ArtifactUnavailable('unverified');
      }
      assertWorkAuthority();
      let row: WorkArtifactReference;
      if (fresh.row) {
        row = fresh.row;
      } else {
        if (!('nativeId' in input)) throw new ArtifactUnavailable('not_found');
        row = await tx.workArtifactReference.create({
          data: {
            id: fresh.id, requestId: fresh.requestId, attemptId: input.attemptId, kind: 'svg', name: filename,
            referenceJson: JSON.stringify(fresh.reference), contentHash: fresh.contentHash, createdAt: now(),
          },
        });
      }
      assertWorkAuthority();
      if (row.name !== filename) throw new ArtifactUnavailable('unverified');
      return {
        status: 'available' as const,
        artifact: { id: row.id, kind: 'svg' as const, name: row.name, contentHash: row.contentHash },
        pointer: { kind: 'work-activity-artifact' as const, activityId: input.activityId, attemptId: input.attemptId, artifactId: row.id },
      };
    };
    return 'nativeId' in input ? await runSerializedCommand(finalize) : await prisma.$transaction(finalize);
  } catch (error) {
    if (error instanceof ArtifactUnavailable) return { status: 'unavailable' as const, reason: error.reason };
    if (error instanceof DomainError) {
      if (error.code === 'WORK_ACTIVITY_NOT_FOUND') return { status: 'unavailable' as const, reason: 'not_found' as const };
      if (error.code === 'WORK_ACTIVITY_ATTEMPT_STALE') return { status: 'unavailable' as const, reason: 'superseded' as const };
      if (error.code === 'WORK_ACTIVITY_RESULT_UNVERIFIED') return { status: 'unavailable' as const, reason: 'unverified' as const };
    }
    throw error;
  }
}

// Internal application service. A trusted producer and the authenticated paired
// node adapter are required before a result or pointer is exposed by a route.
export function workActivityArtifactService(ports: ArtifactPorts) {
  return {
    record: async (actor: Actor, workspaceId: string, raw: unknown) => accessArtifact(actor, workspaceId, recordInput.parse(raw), ports),
    read: async (actor: Actor, workspaceId: string, raw: unknown) => accessArtifact(actor, workspaceId, readInput.parse(raw), ports),
  };
}
