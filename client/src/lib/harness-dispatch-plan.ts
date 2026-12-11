import { ApiError, networkApiMutation } from '@/lib/api.js';
import { readStoredToolArguments, type ChatMessage, type HarnessDispatchPlanPart } from '@/chat.js';
import { harnessNames } from '../../../server/src/node-agent/harness-protocol.js';
import { receiptScopeIsCurrent, scopedDispatchRead, type ReceiptScope } from './harness-dispatch-receipt.js';
import { workspaceReadBoundary } from './workspace-read-boundary.js';

type DispatchPlan = {
  planId: string;
  operationId: string;
  status: 'pending' | 'used' | 'expired';
  expiresAt: string;
  workRequestId: string | null;
};

export type DispatchDetails = {
  conversationId: string;
  sourceMessageId: string;
  instruction: string;
  scope: string;
  acceptance: string;
  target: { nodeId: string; nodeName: string; locationId: string; projectName: string; path: string; harness: string };
  sessionId?: string;
  attachments: Array<{ id: string; kind: 'material' | 'task'; title?: string; selectionRevision?: number }>;
};

const segment = (value: unknown): value is string => typeof value === 'string' && /^[\w-]+$/.test(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function operationId(conversationId: string, messageId: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${conversationId}\0${messageId}`));
  const hex = Array.from(new Uint8Array(bytes).subarray(0, 20), byte => byte.toString(16).padStart(2, '0')).join('');
  return 'dispatch-' + hex;
}

/** The frozen status GET has no brief. Use its exact stored tool result and the operation ID of
 * the original user row from this thread. Never substitute the current composer or nearest turn. */
export async function resolveDispatchDetails(part: HarnessDispatchPlanPart, conversationId: string, owner: ChatMessage, messages: ChatMessage[], signal: AbortSignal): Promise<DispatchDetails | null> {
  if (!conversationId || !owner.id || !/^dispatch-[0-9a-f]{40}$/.test(part.requestId)) return null;
  const calls = owner.tools?.filter(tool => tool.name === 'dispatch_harness' && object(tool.result)?.planId === part.planId) ?? [];
  if (calls.length !== 1) return null;
  const call = calls[0];
  const args = readStoredToolArguments(owner, call);
  if (!args || call.status !== 'done') return null;
  const saved = object(call.result);
  const target = object(saved?.target);
  if (saved?.status !== 'pending_authorization' || !nonempty(part.instruction) || saved.instruction !== part.instruction || target?.label !== part.targetLabel
    || !segment(target.nodeId) || !segment(target.locationId) || !segment(target.harness) || !Object.prototype.hasOwnProperty.call(harnessNames, target.harness)
    || !nonempty(target.nodeName) || !nonempty(target.projectName) || !nonempty(target.path)) return null;
  for (const key of ['nodeId', 'locationId', 'harness'] as const) {
    if (args[key] !== undefined && (!nonempty(args[key]) || args[key].trim() !== target[key])) return null;
  }
  if ((args.scope !== undefined && typeof args.scope !== 'string') || (args.acceptance !== undefined && typeof args.acceptance !== 'string')) return null;
  const attachments: DispatchDetails['attachments'] = [];
  for (const [kind, ids] of [['material', args.materialIds], ['task', args.taskIds]] as const) {
    if (ids === undefined) continue;
    if (!Array.isArray(ids) || !ids.every(nonempty)) return null;
    for (const id of new Set(ids.map(value => value.trim()))) attachments.push({ kind, id });
  }
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : args.sessionId;
  if (sessionId !== undefined && !segment(sessionId)) return null;
  const messageIndex = messages.findIndex(message => message.role === 'assistant' && message.id === owner.id);
  for (let i = messageIndex - 1; i >= 0; i--) {
    signal.throwIfAborted();
    const source = messages[i];
    if (source.role !== 'user' || !source.id || source.content.trim().slice(0, 500) !== part.instruction) continue;
    if (await operationId(conversationId, source.id) !== part.requestId) continue;
    signal.throwIfAborted();
    if (sessionId && !source.content.includes(sessionId)) return null;
    const explicitlyAttached = source.context?.schemaVersion === 3 ? source.context.attachments : [];
    for (const item of attachments) {
      item.title = explicitlyAttached.find(attachment =>
        !attachment.unsaved && (item.kind === 'material' ? attachment.materialId : attachment.taskId) === item.id)?.title;
      if (source.context?.schemaVersion === 3) {
        if (item.kind === 'material' && item.id === source.context.materialId) item.selectionRevision = source.context.materialRevision ?? undefined;
        if (item.kind === 'task' && item.id === source.context.taskId) item.selectionRevision = source.context.taskRevision ?? undefined;
      }
    }
    return { conversationId, sourceMessageId: source.id, instruction: source.content.trim(),
      scope: typeof args.scope === 'string' ? args.scope : '', acceptance: typeof args.acceptance === 'string' ? args.acceptance : '',
      target: { nodeId: target.nodeId, nodeName: target.nodeName, locationId: target.locationId, projectName: target.projectName, path: target.path, harness: target.harness },
      sessionId, attachments };
  }
  return null;
}

export function dispatchPlanScopeIsCurrent(read: ReceiptScope) {
  const binding = workspaceReadBoundary.get().binding;
  return receiptScopeIsCurrent(read) && binding?.mode === 'local' && !binding.bound;
}

function assertPlanScope(read: ReceiptScope, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!dispatchPlanScopeIsCurrent(read)) throw new DOMException('Workspace changed', 'AbortError');
}

export async function readDispatchOwnerBinding(read: ReceiptScope, signal: AbortSignal) {
  const raw = object(await scopedDispatchRead<unknown>(read, '/api/v1/sync/status', signal));
  if (raw?.mode !== 'local' || raw.bound !== false || (raw.workspaceId !== null && !nonempty(raw.workspaceId))) {
    throw new Error('Unrecognized local owner status');
  }
  assertPlanScope(read, signal);
  return true;
}

function planPath(part: HarnessDispatchPlanPart) {
  if (!segment(part.planId)) throw new Error('Invalid dispatch plan ID');
  return '/api/v1/work-dispatch-plans/' + encodeURIComponent(part.planId);
}

export async function readDispatchPlan(read: ReceiptScope, part: HarnessDispatchPlanPart, signal: AbortSignal) {
  assertPlanScope(read, signal);
  const plan = await scopedDispatchRead<DispatchPlan>(read, planPath(part), signal);
  assertPlanScope(read, signal);
  if (plan?.planId !== part.planId || plan.operationId !== part.requestId || !['pending', 'used', 'expired'].includes(plan.status)
    || !Number.isFinite(Date.parse(plan.expiresAt)) || (plan.workRequestId !== null && !segment(plan.workRequestId))) {
    throw new Error('Unrecognized dispatch plan');
  }
  return plan;
}

const livePending = (plan: DispatchPlan) => plan.status === 'pending' && !plan.workRequestId && Date.parse(plan.expiresAt) > Date.now();
export const canAuthorizeDispatch = (plan: DispatchPlan, details: DispatchDetails | null) =>
  livePending(plan) && !!details && details.attachments.length === 0;
export const dispatchClaimKey = (read: ReceiptScope, part: HarnessDispatchPlanPart) => JSON.stringify([read.scope, part.requestId]);

/** A click may reconcile an ambiguous reply by GET. No branch sends a second POST. */
export async function authorizeDispatchPlan(read: ReceiptScope, part: HarnessDispatchPlanPart, details: DispatchDetails, signal: AbortSignal,
  current: () => boolean, reserve: (key: string, until: number) => Promise<boolean>) {
  const check = () => {
    assertPlanScope(read, signal);
    if (!current()) throw new DOMException('Chat visit changed', 'AbortError');
  };
  check();
  await readDispatchOwnerBinding(read, signal);
  check();
  const latest = await readDispatchPlan(read, part, signal);
  if (!canAuthorizeDispatch(latest, details)) return 'checked';
  check();
  if (!await reserve(dispatchClaimKey(read, part), Date.parse(latest.expiresAt))) return 'checking';
  check();
  if (!livePending(latest)) return 'checked';
  try {
    await networkApiMutation(planPath(part) + '/authorize', { method: 'POST', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    check();
    return 'checking';
  } catch (error) {
    check();
    if (error instanceof ApiError && [401, 403].includes(error.status ?? 0)) throw error;
    return 'checking';
  }
}

export async function verifyPlanWorkRequest(read: ReceiptScope, part: HarnessDispatchPlanPart, plan: DispatchPlan, details: DispatchDetails, signal: AbortSignal) {
  if (plan.status !== 'used' || !plan.workRequestId || plan.planId !== part.planId || plan.operationId !== part.requestId) return null;
  assertPlanScope(read, signal);
  const work = await scopedDispatchRead<{ id: string; requestId: string; tracking: string; sourceKind: string; sourceConversationId: string; sourceMessageId: string;
    target: { nodeId: string; locationId: string; harness: string; path: string };
    brief: { instruction: string; scope: string; acceptance: string; truncated?: boolean; attachments: Array<{ type: string; id: string; revision?: number; title?: string }> };
    attempts: Array<{ sessionId?: string | null }>;
  }>(read, '/api/v1/work-requests/' + encodeURIComponent(plan.workRequestId), signal);
  assertPlanScope(read, signal);
  if (work?.id !== plan.workRequestId || work.requestId !== part.requestId || work.tracking !== 'direct' || work.sourceKind !== 'conversation'
    || work.sourceConversationId !== details.conversationId || work.sourceMessageId !== details.sourceMessageId
    || work.target?.nodeId !== details.target.nodeId || work.target.locationId !== details.target.locationId
    || work.target.harness !== details.target.harness || work.target.path !== details.target.path
    || work.brief?.instruction !== details.instruction || work.brief.scope !== details.scope || work.brief.acceptance !== details.acceptance
    || !Array.isArray(work.brief.attachments) || !Array.isArray(work.attempts)
    || (details.sessionId && work.attempts.some(attempt => attempt?.sessionId && attempt.sessionId !== details.sessionId))) return null;

  const expected = new Set(details.attachments.map(item => JSON.stringify([item.kind, item.id])));
  const actual = new Set(work.brief.attachments.map(item => JSON.stringify([item?.type, item?.id])));
  if ([...actual].some(key => !expected.has(key)) || (!work.brief.truncated && actual.size !== expected.size)) return null;
  return { id: work.id, attachments: work.brief.attachments };
}
