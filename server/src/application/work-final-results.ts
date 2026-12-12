import { createHash } from 'node:crypto';
import { publishWorkspaceChange } from './workspace-events.js';
import { prisma } from '../infrastructure/prisma.js';

/**
 * Persist the final assistant text once per attempt. The source must be the same native turn
 * that carries the attempt's stable command id; streaming, commentary, user-only and
 * terminal-only turns are not final results.
 */

type NativeMessage = {
  id: string;
  turnId: string;
  role: 'user' | 'assistant';
  text: string;
  phase?: string;
  streaming?: boolean;
  clientCommandId?: string;
};
type NativeTurn = { id: string; status: 'inProgress' | 'completed' | 'failed' | 'interrupted' | 'unknown' };
export type FinalResultView = {
  threadId: string;
  messages: NativeMessage[];
  turn: NativeTurn | null;
  turns?: NativeTurn[];
};

export type FinalResult = {
  attemptId: string;
  sessionId: string;
  commandId: string;
  epoch: number;
  nativeThreadId: string | null;
  nativeTurnId: string;
  nativeMessageId: string;
  phase: string | null;
  turnStatus: string;
  text: string;
  contentHash: string;
  source: string;
  observedAt: string;
};

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** A completed final assistant message, not an intermediate stream. */
function finalMessage(messages: NativeMessage[], turnId: string) {
  const assistant = messages.filter((message) => message.role === 'assistant' && message.turnId === turnId
    && !message.streaming && message.text.trim().length > 0);
  const explicit = assistant.filter((message) => message.phase === 'final_answer');
  if (explicit.length) return explicit.at(-1)!;
  const neutral = assistant.filter((message) => message.phase === undefined);
  return neutral.at(-1) ?? null;
}

export async function recordWorkAttemptFinalResults(
  sessionId: string, epoch: number, source: 'snapshot' | 'events', view: FinalResultView,
): Promise<void> {
  const turnStatus = new Map<string, string>();
  for (const turn of view.turns ?? []) turnStatus.set(turn.id, turn.status);
  if (view.turn) turnStatus.set(view.turn.id, view.turn.status);
  const turnsByCommand = new Map<string, string>();
  for (const message of view.messages) {
    if (message.role === 'user' && message.clientCommandId) turnsByCommand.set(message.clientCommandId, message.turnId);
  }
  if (!turnsByCommand.size) return;
  const attempts = await prisma.workAttempt.findMany({
    where: { sessionId, commandId: { in: [...turnsByCommand.keys()] } },
    select: { id: true, commandId: true, nativeTurnId: true, request: { select: { id: true, tracking: true, sourceKind: true } } },
  });
  if (!attempts.length) return;
  const observedAt = new Date().toISOString();
  for (const attempt of attempts) {
    const turnId = attempt.commandId ? turnsByCommand.get(attempt.commandId) : undefined;
    if (!turnId || turnStatus.get(turnId) !== 'completed') continue;
    if (attempt.nativeTurnId && attempt.nativeTurnId !== turnId) continue;
    const message = finalMessage(view.messages, turnId);
    if (!message) continue;
    const contentHash = digest(message.text);
    const existing = await prisma.workAttemptFinalResult.findUnique({ where: { attemptId: attempt.id } });
    if (existing) continue;
    try {
      await prisma.workAttemptFinalResult.create({ data: {
        attemptId: attempt.id, sessionId, commandId: attempt.commandId!, epoch, nativeThreadId: view.threadId || null,
        nativeTurnId: turnId, nativeMessageId: message.id, phase: message.phase ?? null, turnStatus: 'completed',
        text: message.text, contentHash, source, observedAt, createdAt: observedAt,
      } });
      // Wake mounted views without putting the answer or personal source into SSE.
      const personal = attempt.request?.tracking === 'direct' && attempt.request.sourceKind === 'personal';
      publishWorkspaceChange(personal
        ? { kind: 'delivery', deliveryId: attempt.request.id, commandId: attempt.commandId }
        : { kind: 'delivery' });
    } catch (error) {
      // The unique attempt key makes duplicate snapshots/events harmless.
      if (!(error instanceof Error) || !('code' in error) || (error as { code?: string }).code !== 'P2002') throw error;
    }
  }
}

export async function readAttemptFinalResult(attemptId: string): Promise<FinalResult | null> {
  const row = await prisma.workAttemptFinalResult.findUnique({ where: { attemptId } });
  if (!row) return null;
  return {
    attemptId: row.attemptId, sessionId: row.sessionId, commandId: row.commandId, epoch: row.epoch,
    nativeThreadId: row.nativeThreadId, nativeTurnId: row.nativeTurnId, nativeMessageId: row.nativeMessageId,
    phase: row.phase, turnStatus: row.turnStatus, text: row.text, contentHash: row.contentHash,
    source: row.source, observedAt: row.observedAt,
  };
}

export function finalResultId(result: Pick<FinalResult, 'attemptId' | 'commandId' | 'epoch' | 'nativeTurnId' | 'nativeMessageId' | 'contentHash'>) {
  return digest([result.attemptId, result.commandId, String(result.epoch), result.nativeTurnId, result.nativeMessageId, result.contentHash].join('\0'));
}
