import type { HarnessDispatchReceiptPart } from '@/chat.js';
import { networkApiMutation } from '@/lib/api.js';
import { isEditorRuntimeActive } from '@/lib/task-editor-runtime.js';
import { boundWorkspaceHeaders, workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';

export type ReceiptScope = { scope: string; generation: number };
type ReceiptStatus = 'received' | 'waiting_device' | 'accepted' | 'running' | 'completed' | 'failed' | 'interrupted' | 'expired' | 'unknown';
type StoredReceipt = {
  status: ReceiptStatus;
  source?: 'request' | 'harness_session' | 'harness_command';
  detail?: string;
  updatedAt?: string;
  attemptId?: string;
  sessionId?: string;
  epoch?: number;
  commandId?: string;
  commandStatus?: string;
  turnId?: string;
  turnStatus?: string;
};
type Attempt = {
  id: string;
  sessionId: string | null;
  commandId: string | null;
  nativeThreadId?: string | null;
  evidence?: { nativeTurnId: string; turnStatus: string } | null;
  receipt: StoredReceipt;
};
type WorkReceiptResponse = {
  id: string; requestId: string; tracking: string; receipt: StoredReceipt; attempts: Attempt[];
};
type ReceiptSession = { id: string; attemptId: string; epoch: number; threadId: string | null; commandId: string | null };
type DispatchView = {
  status: ReceiptStatus;
  detail?: string;
  updatedAt?: string;
  commandId?: string;
  session?: ReceiptSession;
};

export function receiptScopeIsCurrent(read: ReceiptScope) {
  const boundary = workspaceReadBoundary.get();
  return !!read.scope && boundary.generation === read.generation && !boundary.changing && boundary.denial !== 'permission'
    && isEditorRuntimeActive(read.scope);
}

/** The workspace a work write must name. A binding event or a stream reconnect clears the remembered
 *  binding until the next status read, so read it again first instead of sending a write without it. */
export async function currentBoundWorkspaceHeaders(): Promise<Record<string, string>> {
  const now = workspaceReadBoundary.get();
  if (!now.binding && !now.changing) {
    await networkApiMutation('/api/v1/sync/status', { cache: 'no-store', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  }
  return boundWorkspaceHeaders();
}

export async function scopedDispatchRead<T>(read: ReceiptScope, path: string, signal: AbortSignal): Promise<T> {
  const check = () => {
    signal.throwIfAborted();
    if (!receiptScopeIsCurrent(read)) throw new DOMException('Workspace changed', 'AbortError');
  };
  check();
  const { data } = await networkApiMutation<T>(path, { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  check();
  return data;
}

const validStatus = new Set<ReceiptStatus>(['received', 'waiting_device', 'accepted', 'running', 'completed', 'failed', 'interrupted', 'expired', 'unknown']);

function attemptStatus(attempt: Attempt): ReceiptStatus {
  const receipt = attempt.receipt;
  const attestedTurn = Boolean(attempt.evidence?.nativeTurnId && attempt.evidence.nativeTurnId === receipt.turnId
    && attempt.evidence.turnStatus === receipt.turnStatus);
  if (!validStatus.has(receipt.status)) return 'unknown';
  if (receipt.status === 'completed' || receipt.status === 'interrupted' || receipt.status === 'running') {
    const native = receipt.status === 'running' ? 'inProgress' : receipt.status;
    if (receipt.source !== 'harness_command' || !attempt.commandId || !attempt.sessionId || receipt.sessionId !== attempt.sessionId
      || !attestedTurn || receipt.turnStatus !== native) return 'unknown';
  }
  if (receipt.status === 'accepted' && receipt.commandStatus !== 'accepted') return 'unknown';
  return receipt.status;
}

export function projectDispatchReceipt(part: HarnessDispatchReceiptPart, response: WorkReceiptResponse): DispatchView {
  if (response?.id !== part.workRequestId || response.requestId !== part.requestId || response.tracking !== 'direct'
    || !Array.isArray(response.attempts)) return { status: 'unknown' };
  if (!response.attempts.length && !part.attemptId) {
    const root = response.receipt;
    return root?.source === 'request' && !root.attemptId && (root.status === 'received' || root.status === 'failed')
      ? { status: root.status, detail: root.detail, updatedAt: root.updatedAt }
      : { status: 'unknown' };
  }
  // Old chat parts pin the immutable direct request but lack an attempt ID.
  // A unique attempt can be recovered without mistaking another attempt for it.
  const matches = part.attemptId ? response.attempts.filter(item => item?.id === part.attemptId) : response.attempts;
  const attempt = matches.length === 1 ? matches[0] : undefined;
  const receipt = attempt?.receipt;
  if (!attempt?.id || !receipt || receipt.attemptId !== attempt.id || (receipt.commandId ?? null) !== attempt.commandId
    || (!part.attemptId && response.receipt?.attemptId !== attempt.id)) return { status: 'unknown' };

  const status = attemptStatus(attempt);
  const session = attempt.sessionId && attempt.sessionId === receipt.sessionId
    && (receipt.source === 'harness_command' || receipt.source === 'harness_session')
    && typeof receipt.epoch === 'number' && Number.isSafeInteger(receipt.epoch) && receipt.epoch >= 0
    ? { id: attempt.sessionId, attemptId: attempt.id, epoch: receipt.epoch, commandId: attempt.commandId, threadId: attempt.nativeThreadId ?? null }
    : undefined;
  return { status, ...(status !== 'unknown' ? { detail: receipt.detail } : {}), updatedAt: receipt.updatedAt, commandId: receipt.commandId, session };
}

export async function loadDispatchReceipt(read: ReceiptScope, part: HarnessDispatchReceiptPart, signal: AbortSignal) {
  const response = await scopedDispatchRead<WorkReceiptResponse>(read, `/api/v1/work-requests/${encodeURIComponent(part.workRequestId)}/receipt`, signal);
  return projectDispatchReceipt(part, response);
}

export async function verifyDispatchSession(read: ReceiptScope, part: HarnessDispatchReceiptPart, expected: ReceiptSession, signal: AbortSignal, current: () => boolean) {
  if (!current()) return null;
  const { session } = await loadDispatchReceipt(read, part, signal);
  if (!current() || !session || session.id !== expected.id || session.epoch !== expected.epoch
    || session.attemptId !== expected.attemptId || session.commandId !== expected.commandId || session.threadId !== expected.threadId) return null;
  const live = await scopedDispatchRead<{ id: string; epoch: number; threadId: string | null; status: string; harness?: string }>(
    read, `/api/v1/harness-sessions/${encodeURIComponent(session.id)}`, signal);
  if (!current() || live?.id !== session.id || live.epoch !== session.epoch || !live.threadId || live.status !== 'ready'
    || (session.threadId && session.threadId !== live.threadId)) return null;
  return { id: live.id, harness: live.harness };
}
