import { createHash } from 'node:crypto';
import { publishWorkspaceChange } from './workspace-events.js';
import { prisma } from '../infrastructure/prisma.js';

/**
 * Native evidence kept for one work attempt.
 *
 * Kept deliberately separate from the WorkRequest/WorkAttempt rows and from the in-memory
 * Harness projection: the receipt is still derived, but a terminal native result survives a
 * server restart. Rows are append-only and keyed by the attempt plus the stable Harness
 * command id, so another command or an unrelated desktop message in the same session cannot
 * overwrite this attempt's result.
 */

export type AttemptEvidenceFact = {
  commandId: string;
  nativeThreadId: string | null;
  nativeTurnId: string;
  turnStatus: string;
};

export type AttemptEvidence = {
  epoch: number;
  seq: number | null;
  nativeThreadId: string | null;
  nativeTurnId: string;
  turnStatus: string;
  observedAt: string;
  source: string;
};

export function isTerminalTurnStatus(status: string) {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

/** A native `unknown` is a final verdict for that turn and stays readable after a restart,
 * but it does not block a later completed/ failed observation from replacing it. */
export function isSettledTurnStatus(status: string) {
  return isTerminalTurnStatus(status) || status === 'unknown';
}

/** Stable identity for a persisted native result; it never depends on the current session turn. */
export function evidenceResultId(attemptId: string, evidence: Pick<AttemptEvidence, 'epoch' | 'nativeTurnId' | 'turnStatus'>) {
  return createHash('sha256').update([attemptId, String(evidence.epoch), evidence.nativeTurnId, evidence.turnStatus].join('\0')).digest('hex');
}

const terminal = new Set(['completed', 'failed', 'interrupted']);

/**
 * Pick the evidence that describes this attempt's result. A terminal observation always wins
 * over a later non-terminal frame (a stale snapshot or a replayed event must not reopen a
 * finished turn). Otherwise the newest observation is used.
 */
export function pickAttemptEvidence(rows: readonly AttemptEvidence[]): AttemptEvidence | null {
  if (!rows.length) return null;
  let latest: AttemptEvidence | null = null;
  let lastTerminal: AttemptEvidence | null = null;
  for (const row of rows) {
    if (!latest || row.observedAt >= latest.observedAt) latest = row;
    if (terminal.has(row.turnStatus)) lastTerminal = row;
  }
  return lastTerminal ?? latest;
}

export async function readAttemptEvidence(attemptId: string): Promise<AttemptEvidence | null> {
  const rows = await prisma.workAttemptEvidence.findMany({
    where: { attemptId },
    orderBy: [{ observedAt: 'asc' }, { id: 'asc' }],
    select: {
      epoch: true, seq: true, nativeThreadId: true, nativeTurnId: true, turnStatus: true, observedAt: true, source: true,
    },
  });
  return pickAttemptEvidence(rows);
}

/**
 * Persist newly observed native turns for attempts in one session. `facts` must come from
 * user messages whose clientCommandId equals the command id; nothing here guesses from the
 * session's current turn.
 */
export async function recordWorkAttemptEvidence(
  sessionId: string, epoch: number, seq: number | null, source: 'snapshot' | 'events', facts: readonly AttemptEvidenceFact[],
): Promise<void> {
  if (!facts.length) return;
  const commandIds = [...new Set(facts.map((fact) => fact.commandId))];
  const attempts = await prisma.workAttempt.findMany({
    where: { sessionId, commandId: { in: commandIds } },
    select: { id: true, commandId: true, nativeTurnId: true },
  });
  if (!attempts.length) return;
  const observedAt = new Date().toISOString();
  for (const attempt of attempts) {
    for (const fact of facts) {
      if (fact.commandId !== attempt.commandId) continue;
      const rows = await prisma.workAttemptEvidence.findMany({
        where: { attemptId: attempt.id },
        orderBy: [{ observedAt: 'asc' }, { id: 'asc' }],
        select: {
          epoch: true, seq: true, nativeThreadId: true, nativeTurnId: true, turnStatus: true, observedAt: true, source: true,
        },
      });
      // An old guessed nativeTurnId must not block the first authenticated fact for this stable
      // command id. Once evidence exists, a different turn cannot silently replace it.
      if (attempt.nativeTurnId && attempt.nativeTurnId !== fact.nativeTurnId && rows.length) continue;
      if (rows.length && rows.some((row) => row.nativeTurnId !== fact.nativeTurnId)) continue;
      const current = pickAttemptEvidence(rows);
      // A terminal native result is final for this command; a second hard terminal or a late
      // non-terminal frame cannot flip the attempt's result.
      if (current && terminal.has(current.turnStatus)) continue;
      if (current && current.epoch === epoch && current.nativeTurnId === fact.nativeTurnId && current.turnStatus === fact.turnStatus) continue;
      try {
        await prisma.workAttemptEvidence.create({ data: {
          attemptId: attempt.id, sessionId, commandId: fact.commandId, epoch, seq,
          nativeThreadId: fact.nativeThreadId, nativeTurnId: fact.nativeTurnId,
          turnStatus: fact.turnStatus, observedAt, source,
        } });
      } catch (error) {
        // The unique key makes a duplicated snapshot/event batch harmless.
        if (!(error instanceof Error) || !('code' in error) || (error as { code?: string }).code !== 'P2002') throw error;
      }
      if (!attempt.nativeTurnId || attempt.nativeTurnId !== fact.nativeTurnId) {
        attempt.nativeTurnId = fact.nativeTurnId;
        await prisma.workAttempt.updateMany({ where: { id: attempt.id }, data: { nativeTurnId: fact.nativeTurnId } });
      }
      publishWorkspaceChange({ kind: 'delivery' });
    }
  }
}
