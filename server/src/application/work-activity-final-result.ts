import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { finalResultId } from './work-final-results.js';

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

/**
 * Read the immutable final result for one attempt from the core migration. The row is written
 * only from an authenticated node snapshot; callers must still prove the
 * attempt/command/thread/turn/epoch binding before exposing it. The identity is the same one
 * the frozen core exposes as attempts[].finalResult.
 */
export async function readStoredFinalResult(
  tx: Prisma.TransactionClient, attemptId: string,
): Promise<StoredFinalResult | null> {
  const row = await tx.workAttemptFinalResult.findUnique({
    where: { attemptId },
    select: {
      attemptId: true, sessionId: true, commandId: true, epoch: true, nativeThreadId: true,
      nativeTurnId: true, nativeMessageId: true, phase: true, turnStatus: true, text: true,
      contentHash: true, source: true, observedAt: true,
    },
  });
  const parsed = storedSchema.safeParse(row);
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
