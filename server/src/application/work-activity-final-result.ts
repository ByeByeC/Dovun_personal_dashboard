import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';

const id = z.string().min(1).max(200);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

const storedSchema = z.object({
  attemptId: id,
  sessionId: id,
  commandId: id,
  epoch: z.number().int().nonnegative(),
  nativeThreadId: id.nullable(),
  nativeTurnId: id,
  nativeMessageId: id,
  phase: z.string().nullable(),
  turnStatus: z.literal('completed'),
  text: z.string().min(1),
  contentHash: sha256,
  source: z.string().min(1),
  observedAt: z.string().datetime({ offset: true }),
}).strict();

export type StoredFinalResult = z.infer<typeof storedSchema> & { resultId: string };

export type FinalResultExpectation = Pick<StoredFinalResult,
  'attemptId' | 'sessionId' | 'commandId' | 'nativeThreadId' | 'nativeTurnId'> & { epoch?: number };

/** Same identity as the frozen core final native result. */
export function finalResultId(
  result: Pick<StoredFinalResult, 'attemptId' | 'commandId' | 'epoch' | 'nativeTurnId' | 'nativeMessageId' | 'contentHash'>,
) {
  return createHash('sha256')
    .update([result.attemptId, result.commandId, String(result.epoch), result.nativeTurnId, result.nativeMessageId, result.contentHash].join('\0'))
    .digest('hex');
}

export async function hasFinalResultStore(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<Array<{ ready: number }>>`
    SELECT 1 AS ready
    WHERE EXISTS (SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'work_attempt_final_results')
  `;
  return rows.length > 0;
}

/**
 * Read the immutable final result for one attempt. The table is written by the frozen core from
 * an authenticated node snapshot, so this module only rereads the persisted row; callers must
 * still prove the attempt/command/thread/turn/epoch binding before exposing it.
 */
export async function readStoredFinalResult(
  tx: Prisma.TransactionClient, attemptId: string,
): Promise<StoredFinalResult | null> {
  if (!(await hasFinalResultStore(tx))) return null;
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT attempt_id AS attemptId, session_id AS sessionId, command_id AS commandId, epoch,
      native_thread_id AS nativeThreadId, native_turn_id AS nativeTurnId, native_message_id AS nativeMessageId,
      phase, turn_status AS turnStatus, text, content_hash AS contentHash, source, observed_at AS observedAt
    FROM main.work_attempt_final_results
    WHERE attempt_id = ${attemptId}
    LIMIT 1
  `;
  const parsed = storedSchema.safeParse(rows[0]);
  return parsed.success ? { ...parsed.data, resultId: finalResultId(parsed.data) } : null;
}

export function finalResultMatches(stored: StoredFinalResult, expected: FinalResultExpectation) {
  return stored.attemptId === expected.attemptId
    && stored.sessionId === expected.sessionId
    && stored.commandId === expected.commandId
    && (expected.epoch === undefined || stored.epoch === expected.epoch)
    && stored.nativeThreadId === expected.nativeThreadId
    && stored.nativeTurnId === expected.nativeTurnId;
}
