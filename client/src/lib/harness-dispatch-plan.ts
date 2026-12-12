import { ApiError, networkApiMutation } from '@/lib/api.js';
import type { ChatMessage, HarnessDispatchPlanPart } from '@/chat.js';
import { HARNESS_TEXT_LIMIT, harnessKind, type HarnessKind } from '../../../server/src/node-agent/harness-protocol.js';
import { receiptScopeIsCurrent, scopedDispatchRead, type ReceiptScope } from './harness-dispatch-receipt.js';
import { workspaceReadBoundary } from './workspace-read-boundary.js';

type DispatchSourceScope = { kind: 'cleared' | 'all' | 'inbox' } | { kind: 'topic'; topicId: string };
type FrozenAttachment = {
  type: 'material' | 'task'; id: string; revision: number; hash: string; title: string; content: string; selectionId?: string;
};

/** The owner-only plan response introduced by the frozen dispatch preview contract. */
export type DispatchPreview = {
  source: {
    conversationId: string; messageId: string; runId: string; scope: DispatchSourceScope;
    contextMode: 'follow' | 'pinned' | 'cleared' | 'legacy'; taskId: string | null; contentHash: string;
    binding: { scopeType: 'task' | 'topic'; scopeId: string; projectId: string; updatedAt: string } | null;
  };
  target: {
    nodeId: string; nodeName: string; locationId: string; projectName: string; projectId: string | null;
    harness: HarnessKind; path: string; registeredCwd: string; pairingRevision: number;
    kind: 'project' | 'directory'; label: string;
  };
  continuation: { sessionId: string; nativeThreadId: string; epoch: number; registeredCwd: string } | null;
  brief: {
    version: 1; instruction: string; scope: string; acceptance: string;
    attachments: FrozenAttachment[]; truncated: false; capturedAt: string;
  };
  sendText: string;
};

export type DispatchPlan = {
  planId: string; operationId: string; workspaceId: string; conversationId: string; planHash: string; expiresAt: string;
} & (
  { status: 'pending'; workRequestId: null; preview: DispatchPreview }
  | { status: 'used'; workRequestId: string; preview: null }
  | { status: 'expired' | 'unverified'; workRequestId: null; preview: null }
);
type PendingPlan = Extract<DispatchPlan, { status: 'pending' }>;

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const segment = (value: unknown): value is string => typeof value === 'string' && /^[\w-]+$/.test(value);
const hexHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const stamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const revision = (value: unknown, minimum: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function sha256(input: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function isAttachment(value: unknown): value is FrozenAttachment {
  const item = object(value);
  return !!item && (item.type === 'material' || item.type === 'task') && nonempty(item.id) && revision(item.revision, 1)
    && hexHash(item.hash) && typeof item.title === 'string' && typeof item.content === 'string'
    && (item.selectionId === undefined || item.type === 'material' && nonempty(item.selectionId));
}

function isDispatchPreview(value: unknown): value is DispatchPreview {
  const preview = object(value);
  const source = object(preview?.source), scope = object(source?.scope), binding = object(source?.binding);
  const target = object(preview?.target), brief = object(preview?.brief), continuation = object(preview?.continuation);
  if (!preview || !source || !scope || !target || !brief) return false;
  return nonempty(source.conversationId) && nonempty(source.messageId) && nonempty(source.runId) && hexHash(source.contentHash)
    && (source.taskId === null || nonempty(source.taskId))
    && ['cleared', 'inbox', 'all', 'topic'].some(kind => scope.kind === kind)
    && (scope.kind !== 'topic' || nonempty(scope.topicId))
    && ['follow', 'pinned', 'cleared', 'legacy'].some(mode => source.contextMode === mode)
    && (source.binding === null || !!binding && nonempty(binding.projectId) && stamp(binding.updatedAt)
      && ((binding.scopeType === 'task' && !!source.taskId && binding.scopeId === source.taskId)
        || (binding.scopeType === 'topic' && scope.kind === 'topic' && binding.scopeId === scope.topicId)))
    && nonempty(target.nodeId) && nonempty(target.nodeName) && nonempty(target.locationId) && nonempty(target.projectName)
    && (target.kind === 'project' ? nonempty(target.projectId) : target.kind === 'directory' && target.projectId === null)
    && harnessKind.safeParse(target.harness).success && revision(target.pairingRevision, 0) && nonempty(target.label)
    && nonempty(target.registeredCwd) && target.registeredCwd === target.path
    && (preview.continuation === null || !!continuation && nonempty(continuation.sessionId) && nonempty(continuation.nativeThreadId)
      && revision(continuation.epoch, 0) && continuation.registeredCwd === target.registeredCwd)
    && brief.version === 1 && brief.truncated === false && stamp(brief.capturedAt) && nonempty(brief.instruction)
    && typeof brief.scope === 'string' && typeof brief.acceptance === 'string'
    && Array.isArray(brief.attachments) && brief.attachments.every(isAttachment)
    && nonempty(preview.sendText) && preview.sendText.length <= HARNESS_TEXT_LIMIT
    && (preview.sendText === brief.instruction || preview.sendText.startsWith(brief.instruction + '\n\n'));
}

function matchesAttachments(preview: DispatchPreview, context: NonNullable<ChatMessage['context']>) {
  const page = context.schemaVersion === 3 ? context : undefined;
  const identities = new Set<string>();
  return preview.brief.attachments.every(item => {
    const identity = JSON.stringify([item.type, item.id, item.selectionId]);
    if (identities.has(identity) || page?.mode === 'cleared') return false;
    identities.add(identity);
    if (item.selectionId !== undefined) {
      const selected = page?.attachments.find(attachment => attachment.id === item.selectionId);
      return selected?.kind === 'selection' && !selected.unsaved && selected.materialId === item.id
        && !selected.taskId && !selected.learningMapId && !selected.learningNodeId && !selected.learningItemId
        && 'materialRevision' in selected && selected.materialRevision === item.revision && selected.text === item.content;
    }
    if (item.type === 'material') {
      return !!page?.selectedMaterialIds.includes(item.id)
        && !page.attachments.some(attachment => attachment.kind === 'selection' && attachment.materialId === item.id)
        && (page.materialId !== item.id || page.materialVersionMode !== 'historical' || page.materialRevision === item.revision);
    }
    return context.selectedTaskIds.includes(item.id)
      && (item.id !== context.taskId || page?.mode === 'pinned' && (page.taskRevision === null || page.taskRevision === item.revision));
  });
}

export function findDispatchSource(preview: DispatchPreview, owner: ChatMessage, messages: ChatMessage[]) {
  if (!owner.id) return undefined;
  const ownerIndex = messages.findIndex(item => item.role === 'assistant' && item.id === owner.id);
  const sourceIndex = messages.findIndex(item => item.role === 'user' && item.id === preview.source.messageId);
  return sourceIndex >= 0 && sourceIndex < ownerIndex ? messages[sourceIndex] : undefined;
}

/** Match the server's preview to the original, currently loaded chat. The payload is always
 * the returned sendText. The client never assembles it from the local message or attachments. */
export async function verifyDispatchPreview(plan: PendingPlan, source: ChatMessage | undefined, owner: ChatMessage, signal: AbortSignal) {
  const preview = plan.preview;
  const context = source?.context;
  if (!source?.id || source.role !== 'user' || !source.createdAt || !context || context.identityId === 'study' || owner.runId !== preview.source.runId
    || source.id !== preview.source.messageId || source.content.trim() !== preview.brief.instruction) return false;
  const mode = context.schemaVersion === 3 ? context.mode : 'legacy';
  const scope = mode === 'cleared' ? { kind: 'cleared' } as const : context.scope;
  if (mode !== preview.source.contextMode || scope.kind !== preview.source.scope.kind
    || (scope.kind === 'topic' && preview.source.scope.kind === 'topic' && scope.topicId !== preview.source.scope.topicId)
    || (mode === 'cleared' ? null : context.taskId) !== preview.source.taskId
    || !matchesAttachments(preview, context)) return false;
  const operation = await sha256(plan.conversationId + '\0' + source.id);
  const sourceHash = await sha256(JSON.stringify({ content: source.content, createdAt: source.createdAt, role: source.role }));
  signal.throwIfAborted();
  return plan.operationId === 'dispatch-' + operation.slice(0, 40) && preview.source.contentHash === sourceHash;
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

export async function readDispatchPlan(read: ReceiptScope, part: HarnessDispatchPlanPart, conversationId: string, signal: AbortSignal): Promise<DispatchPlan> {
  assertPlanScope(read, signal);
  if (!nonempty(conversationId) || (part.conversationId !== undefined && part.conversationId !== conversationId)) {
    throw new Error('Dispatch source conversation changed');
  }
  const plan = await scopedDispatchRead<DispatchPlan>(read, planPath(part) + '?' + new URLSearchParams({ conversationId }), signal);
  assertPlanScope(read, signal);
  const binding = workspaceReadBoundary.get().binding;
  if (plan?.planId !== part.planId || plan.operationId !== part.requestId || plan.conversationId !== conversationId
    || !nonempty(plan.workspaceId) || (binding?.workspaceId && plan.workspaceId !== binding.workspaceId)
    || !hexHash(plan.planHash) || !stamp(plan.expiresAt)) throw new Error('Unrecognized dispatch plan');
  switch (plan.status) {
    case 'pending':
      if (plan.workRequestId === null && part.conversationId === plan.conversationId && isDispatchPreview(plan.preview)
        && plan.preview.source.conversationId === conversationId && plan.preview.target.label === part.targetLabel
        && plan.preview.brief.instruction.slice(0, 500) === part.instruction) return plan;
      break;
    case 'used':
      if (segment(plan.workRequestId) && plan.preview === null) return plan;
      break;
    case 'expired':
    case 'unverified':
      if (plan.workRequestId === null && plan.preview === null) return plan;
  }
  throw new Error('Unrecognized dispatch plan');
}

export const dispatchPlanIsLive = (plan: PendingPlan) => Date.parse(plan.expiresAt) > Date.now();
export const dispatchClaimKey = (read: ReceiptScope, plan: DispatchPlan) => JSON.stringify([read.scope, plan.workspaceId, plan.operationId]);

/** Re-read the same plan and bind a single POST to the preview that was visible at the click. */
export async function authorizeDispatchPlan(read: ReceiptScope, part: HarnessDispatchPlanPart, viewed: PendingPlan, signal: AbortSignal,
  current: () => boolean, reserve: (key: string, until: number) => Promise<boolean>) {
  const check = () => {
    assertPlanScope(read, signal);
    if (!current()) throw new DOMException('Chat visit changed', 'AbortError');
  };
  check();
  await readDispatchOwnerBinding(read, signal);
  check();
  const latest = await readDispatchPlan(read, part, viewed.conversationId, signal);
  if (latest.status !== 'pending' || !dispatchPlanIsLive(latest)) return 'checked';
  if (latest.workspaceId !== viewed.workspaceId || latest.planHash !== viewed.planHash
    || latest.expiresAt !== viewed.expiresAt || JSON.stringify(latest.preview) !== JSON.stringify(viewed.preview)) {
    throw new Error('Dispatch confirmation changed');
  }
  check();
  if (!await reserve(dispatchClaimKey(read, latest), Date.parse(latest.expiresAt))) return 'checking';
  check();
  if (!dispatchPlanIsLive(latest)) return 'checked';
  try {
    await networkApiMutation(planPath(part) + '/authorize', { method: 'POST', cache: 'no-store',
      body: JSON.stringify({ conversationId: viewed.conversationId, planHash: viewed.planHash }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    check();
    return 'checking';
  } catch (error) {
    check();
    if (error instanceof ApiError && [400, 401, 403, 404, 409, 422].includes(error.status ?? 0)) throw error;
    return 'checking';
  }
}
