import { createHash } from 'node:crypto';
import { sanitizeSvg } from '../agent/svg-sanitize.js';
import { prisma } from '../infrastructure/prisma.js';
import { nativeArtifactId } from '../node-agent/harness-artifacts.js';
import { HARNESS_SVG_LIMIT, type HarnessArtifact, type HarnessSnapshot } from '../node-agent/harness-protocol.js';
import { requestHarnessSnapshot } from './harness-sessions.js';
import type { Actor } from './security.js';
import { workActivityCoreEvidence } from './work-activity-core-evidence.js';
import {
  assertWorkAuthority, assertWorkAuthorityScope, readWorkActivityExecutionBinding, resolveWorkActivityAttempt,
  type WorkActivityResultEvidence,
} from './work-activity-results.js';

const nativeId = /^[a-f0-9]{64}$/;
const id = /^[A-Za-z0-9._-]{1,200}$/;

export type LiveArtifactReason = 'unverified' | 'permission_revoked' | 'missing' | 'changed' | 'unsupported' | 'read_failed';
export type LiveArtifactRead =
  | { status: 'available'; artifact: { nativeId: string; kind: 'svg'; name: string; contentHash: string }; bytes: Buffer }
  | { status: 'unavailable'; reason: LiveArtifactReason };

export type ActivitySnapshotProvider = (sessionId: string) => Promise<HarnessSnapshot | null>;

export type LiveArtifactOptions = {
  snapshotProvider?: ActivitySnapshotProvider;
  snapshotTimeoutMs?: number;
};

function safeHref(raw: string) {
  try {
    const path = decodeURIComponent(raw.split('#', 1)[0]);
    return !!path && path.toLowerCase().endsWith('.svg') && !path.startsWith('//') && !path.startsWith('/')
      && !/^[a-z][a-z0-9+.-]*:/i.test(path) && !path.includes('\\') && !path.split('/').includes('..');
  } catch { return false; }
}

function contentHash(source: string) {
  return createHash('sha256').update(Buffer.from(source, 'utf8')).digest('hex');
}

function current(
  snapshot: HarnessSnapshot, execution: WorkActivityResultEvidence['execution'],
): HarnessArtifact[] {
  if (snapshot.threadId !== execution.nativeThreadId) return [];
  return snapshot.view.artifacts ?? [];
}

/**
 * Read bytes for one artifact that belongs to a single formal final result. The snapshot is
 * requested from the authenticated executing node after the final result is proven, so the
 * current shared roots, pairing and file content are rechecked at read time. Only the existing
 * controlled SVG format and a native artifact reference are exposed.
 */
export async function readLiveActivityArtifact(
  actor: Actor, workspaceId: string,
  input: { activityId: string; attemptId: string; resultId: string; nativeId: string },
  options: LiveArtifactOptions = {},
): Promise<LiveArtifactRead> {
  if (!id.test(input.activityId) || !id.test(input.attemptId) || !nativeId.test(input.nativeId)) {
    return { status: 'unavailable', reason: 'unverified' };
  }
  const prepared = await prisma.$transaction(async (tx) => {
    await assertWorkAuthorityScope(tx, actor, workspaceId);
    const { attempt } = await resolveWorkActivityAttempt(tx, actor, { activityId: input.activityId, attemptId: input.attemptId });
    const execution = await readWorkActivityExecutionBinding(tx, actor, workspaceId, attempt);
    if (!execution) return null;
    const adapter = workActivityCoreEvidence(actor, workspaceId, input.activityId);
    const evidence = await adapter.readResult(tx, {
      workspaceId, ownerId: actor.id, attemptId: execution.attemptId, sessionId: execution.sessionId, commandId: execution.commandId,
    });
    if (!evidence || evidence.result.resultId !== input.resultId) return null;
    return { execution, evidence, attempt };
  });
  if (!prepared) return { status: 'unavailable', reason: 'unverified' };

  const provider = options.snapshotProvider
    ?? ((sessionId: string) => requestHarnessSnapshot(sessionId, options.snapshotTimeoutMs ?? 12_000, { requireFresh: true }));
  const snapshot = await provider(prepared.execution.sessionId);
  if (!snapshot) return { status: 'unavailable', reason: 'read_failed' };
  const artifacts = current(snapshot, prepared.execution);
  const exact = artifacts.find((item) => item.id === input.nativeId && item.kind === 'svg');
  if (!exact) {
    // The native id includes the file source. A different id for the same result message and
    // turn is a changed file; no entry for the turn means the current root/read no longer
    // publishes it.
    const sameTurn = artifacts.some((item) => item.kind === 'svg'
      && item.messageId === prepared.evidence.output.messageId && item.turnId === prepared.execution.nativeTurnId);
    return { status: 'unavailable', reason: sameTurn ? 'changed' : 'permission_revoked' };
  }
  if (exact.messageId !== prepared.evidence.output.messageId || exact.turnId !== prepared.execution.nativeTurnId) {
    return { status: 'unavailable', reason: 'unverified' };
  }
  if (!safeHref(exact.href) || !exact.source || Buffer.byteLength(exact.source, 'utf8') > HARNESS_SVG_LIMIT) {
    return { status: 'unavailable', reason: 'unsupported' };
  }
  if (nativeArtifactId(exact.messageId, exact.href, exact.source) !== input.nativeId) {
    return { status: 'unavailable', reason: 'changed' };
  }
  if (!/^[^/\\:\x00-\x1f\x7f]*\.svg$/i.test(exact.name)) return { status: 'unavailable', reason: 'unsupported' };
  try { sanitizeSvg(exact.source); } catch { return { status: 'unavailable', reason: 'unsupported' }; }
  assertWorkAuthority();
  return {
    status: 'available',
    artifact: { nativeId: input.nativeId, kind: 'svg', name: exact.name, contentHash: contentHash(exact.source) },
    bytes: Buffer.from(exact.source, 'utf8'),
  };
}
