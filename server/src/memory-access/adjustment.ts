import { randomUUID } from 'node:crypto';
import { prisma } from '../infrastructure/prisma.js';
import { memoryShadowEnabled } from './flags.js';
import { readsAsCorrection, sharedTerms, termsOf } from './lexicon.js';
import { memoryPolicyVersion } from './policy.js';
import { openDocument, openJournal } from './store.js';
import { readMemoryAccessTrace } from './trace.js';

// Natural correction → versioned recall suggestion (shadow only, work assistant).
//
// When the user corrects an answer in ordinary words, the system checks whether it can tie three things
// together: the question that was asked, the recall record of the request that answered it, and a
// source the user can still read today. Only then does it write a suggestion. Anything short of that
// is recorded as "pending diagnosis" and nothing else happens. A suggestion never edits a memory, its
// text or its permissions, and never widens identity, list or audience: both kinds are evaluated by
// running the ordinary selection again inside the same scope and budgets.
//
//   query_expansion   the question with the suggestion's words added
//   rerank            the same question, with the target put first among the entries the ranking chose
//
// A suggestion belongs to whoever made it: the owner, the workspace registered on this machine when it
// was made, the assistant and the situation. Versions chain, and suggestions come into force, only
// within exactly that; a file copied from another owner, workspace or assistant carries nothing.
//
// Off by default. State lives in files next to the database (store.ts), bounded; pending rows expire.

export type RecallScenario = { identityId: 'work'; topicId: string | null; page: string; section: string | null };
/**
 * Who a suggestion belongs to. `workspaceId` is the workspace registered on this machine when it was
 * made: null while the machine is bound to none, which is a state of its own and not "any workspace".
 * A caller that cannot say passes undefined and gets nothing.
 */
export type AdjustmentOwner = { ownerId: string; workspaceId: string | null | undefined };
export type AdjustmentKind = 'query_expansion' | 'rerank';
export type AdjustmentStatus = 'shadow' | 'disabled' | 'rolled_back';
export type PendingReason =
  | 'no_original_question' // 这段对话里没有这条纠正所针对的问题
  | 'no_recall_record' // 原问题出站时没有留下召回记录
  | 'no_matching_source' // 纠正内容对不上任何记忆，或重合的词太少
  | 'ambiguous_target' // 同时对上多条，分不清指哪条
  | 'already_in_request' // 那条记忆当时就在请求里，问题不在召回
  | 'source_unavailable' // 目标已不在可用状态
  | 'out_of_scope'; // 目标在别的清单里，建议不能扩范围

export type RecallAdjustment = {
  id: string;
  ownerId: string;
  workspaceId: string | null;
  scenario: RecallScenario;
  targetId: string;
  targetRevision: number;
  kind: AdjustmentKind;
  /** Words added to the query when the suggestion is evaluated. Empty for a rerank, which adds nothing to the query. Never the question or the correction itself. */
  terms: string[];
  /** Applies to later questions in this scenario that share at least minHits of these words with the original question. */
  trigger: { anchors: string[]; minHits: number };
  evidence: {
    conversationId: string;
    originalUserMessageId: string;
    correctionUserMessageId: string;
    originalAttemptId: string;
    policyVersion: string;
  };
  version: number;
  previousId: string | null;
  status: AdjustmentStatus;
  createdAt: string;
  updatedAt: string;
};

export type RecallPending = {
  id: string;
  conversationId: string;
  correctionUserMessageId: string;
  originalUserMessageId: string | null;
  reason: PendingReason;
  createdAt: string;
  expiresAt: string;
};

export const ADJUSTMENT_LIMITS = Object.freeze({
  termsPerAdjustment: 8,
  termLength: 8,
  anchorsPerTrigger: 24,
  /**
   * A later question is "the same kind" when it shares this many trigger words with the original one. One
   * shared word is not enough: pieces like 帮我 or 准备 are in questions of every kind, and a suggestion that
   * fires on them is compared on questions it has nothing to do with. Two is the evidence the correction
   * itself needs (minSharedTerms) and the recall gate needs (RECALL_MIN_HITS).
   */
  minTriggerHits: 2,
  /** Distinct words the correction must share with a memory before it counts as evidence. */
  minSharedTerms: 2,
  adjustmentsStored: 500,
  pendingTtlHours: 24 * 7,
  pendingFileBytes: 2 * 1024 * 1024,
  /** User messages looked back through for the question being corrected. */
  lookbackMessages: 40,
  sourceRows: 5000,
});
/** A target was "in the pool" when the selection ranked it and only a cut kept its body out. */
const IN_POOL_TRIM = new Set(['recall_budget', 'top_k', 'score_floor']);

const DOCUMENT = 'adjustments.json';
const PENDING = 'recall-pending.jsonl';
type Document = { schemaVersion: 1; adjustments: RecallAdjustment[] };

const PENDING_REASONS: PendingReason[] = ['no_original_question', 'no_recall_record', 'no_matching_source', 'ambiguous_target', 'already_in_request', 'source_unavailable', 'out_of_scope'];

const scenarioKey = (scenario: RecallScenario) => JSON.stringify([scenario.identityId, scenario.topicId, scenario.page, scenario.section]);
/** Whose suggestion it is, or null when the row does not say: no owner, or no statement about the workspace. Such a row is nobody's. */
const ownerKeyOf = (who: AdjustmentOwner): string | null => (typeof who.ownerId === 'string' && who.ownerId && (typeof who.workspaceId === 'string' || who.workspaceId === null) ? JSON.stringify([who.ownerId, who.workspaceId]) : null);
const statesWorkspace = (who: AdjustmentOwner): who is { ownerId: string; workspaceId: string | null } => ownerKeyOf(who) !== null;
/** One owner, one workspace, one assistant and situation: the suggestions that belong together. Null when the row does not say whose it is. */
const situationKeyOf = (who: AdjustmentOwner & { scenario: RecallScenario }): string | null => {
  const owner = ownerKeyOf(who);
  return owner && who.scenario?.identityId === 'work' ? `${owner}\n${scenarioKey(who.scenario)}` : null;
};
/** A version chain is one such situation and one target. */
const keyOf = (adjustment: AdjustmentOwner & { scenario: RecallScenario; targetId: string }): string | null => {
  const situation = situationKeyOf(adjustment);
  return situation ? `${situation}\n${adjustment.targetId}` : null;
};
const clipTerms = (terms: string[]) => [...new Set(terms)].filter((term) => term.length <= ADJUSTMENT_LIMITS.termLength).slice(0, ADJUSTMENT_LIMITS.termsPerAdjustment);
const clip = (value: string, max: number) => (value.length <= max ? value : value.slice(0, max));
const newestFirst = (left: RecallAdjustment, right: RecallAdjustment) => right.version - left.version;

/**
 * The situation a suggestion belongs to: the work assistant, one list, one page and section. Anything
 * else — study, personal, another list, another page — is a different situation and shares nothing.
 */
export function recallScenarioFor(context: { identityId?: string | null; page?: string | null; section?: string | null; scope: { kind: string; topicId?: string } }): RecallScenario | null {
  if ((context.identityId ?? 'work') !== 'work') return null;
  const page = (context.page ?? '').trim().slice(0, 64);
  if (!page) return null;
  return {
    identityId: 'work',
    topicId: context.scope.kind === 'topic' ? context.scope.topicId!.trim().slice(0, 64) : null,
    page,
    section: context.section?.trim().slice(0, 64) || null,
  };
}

function document() {
  return openDocument<Document>(DOCUMENT, { schemaVersion: 1, adjustments: [] });
}

/** Every suggestion stored, oldest first. */
export async function listAdjustments(): Promise<RecallAdjustment[]> {
  return document()?.read()?.adjustments ?? [];
}

export async function findAdjustment(id: string): Promise<RecallAdjustment | null> {
  return (await listAdjustments()).find((adjustment) => adjustment.id === id) ?? null;
}

/** Pending diagnoses that have not expired. */
export function listPending(): RecallPending[] {
  const rows = openJournal<RecallPending>(PENDING)?.read() ?? [];
  const now = new Date().toISOString();
  return rows.filter((row) => row.expiresAt > now);
}

type Chain = RecallAdjustment[];

/** Chains of versions of one suggestion (same owner, workspace, situation and target), each newest first. */
function chains(adjustments: RecallAdjustment[]): Chain[] {
  const groups = new Map<string, RecallAdjustment[]>();
  for (const adjustment of adjustments) {
    // A row that says whose it is not forms no chain: it is left alone and never read.
    const key = keyOf(adjustment);
    if (key) groups.set(key, [...(groups.get(key) ?? []), adjustment]);
  }
  return [...groups.values()].map((chain) => [...chain].sort(newestFirst));
}

/**
 * The version in force for a chain: the newest, unless it was rolled back, in which case the newest
 * one before it. A disabled version switches the whole suggestion off; disabling is not a rollback.
 */
function effective(chain: Chain): RecallAdjustment | null {
  for (const adjustment of chain) {
    if (adjustment.status === 'shadow') return adjustment;
    if (adjustment.status === 'disabled') return null;
  }
  return null;
}

/**
 * Suggestions in force for one owner, one workspace and one situation, at most one per target. A
 * suggestion must match all of it: another owner, another workspace (or none stated), another
 * assistant, list, page or section shares nothing.
 */
export async function effectiveAdjustments(for_: AdjustmentOwner & { scenario: RecallScenario }): Promise<RecallAdjustment[]> {
  const situation = situationKeyOf(for_);
  if (!situation) return [];
  return chains(await listAdjustments())
    .filter((chain) => situationKeyOf(chain[0]!) === situation)
    .map(effective)
    .filter((adjustment): adjustment is RecallAdjustment => Boolean(adjustment));
}

export type DetectionOutcome =
  | { kind: 'none' }
  | { kind: 'pending'; reason: PendingReason }
  | { kind: 'adjustment'; adjustment: RecallAdjustment; created: boolean };

/**
 * Reads a new user message as a possible correction. Runs no model and never changes a memory.
 * `scenario`, `workspaceId` and `ownerId` come from the server session; the model has no say in them.
 * Does nothing while the policy is off, whoever calls it.
 */
export async function detectMemoryCorrection(input: {
  conversationId: string;
  correctionUserMessageId: string;
  scenario: RecallScenario;
  workspaceId: string | null;
  ownerId: string;
}): Promise<DetectionOutcome> {
  if (!memoryShadowEnabled()) return { kind: 'none' };
  const pending = async (originalUserMessageId: string | null, reason: PendingReason): Promise<DetectionOutcome> => {
    const now = new Date();
    openJournal<RecallPending>(PENDING)?.append({
      id: randomUUID(), conversationId: input.conversationId, correctionUserMessageId: input.correctionUserMessageId,
      originalUserMessageId, reason, createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ADJUSTMENT_LIMITS.pendingTtlHours * 3_600_000).toISOString(),
    });
    return { kind: 'pending', reason };
  };
  const correction = await prisma.message.findUnique({ where: { id: input.correctionUserMessageId }, select: { content: true } });
  if (!correction || !readsAsCorrection(correction.content)) return { kind: 'none' };

  // 1. The question being corrected: the nearest earlier user message that is not itself a correction,
  //    so a second correction of the same answer still points at the same question.
  const users = await prisma.message.findMany({
    where: { conversationId: input.conversationId, role: 'user' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: ADJUSTMENT_LIMITS.lookbackMessages, select: { id: true, content: true },
  });
  const position = users.findIndex((row) => row.id === input.correctionUserMessageId);
  const original = position < 0 ? undefined : users.slice(position + 1).find((row) => !readsAsCorrection(row.content));
  if (!original) return pending(null, 'no_original_question');

  // 2. What was actually in the request that answered it.
  const run = await prisma.agentRun.findUnique({ where: { sourceUserMessageId: original.id }, select: { id: true } });
  const trace = run ? await readMemoryAccessTrace(run.id) : null;
  const sent = trace?.evidence === 'recorded' ? [...trace.attempts].reverse().find((attempt) => attempt.sent)?.sent : undefined;
  if (!sent) return pending(original.id, 'no_recall_record');

  // 3. A source the user can read in this situation today, matching words of the correction that the
  //    question did not contain. Status is not filtered here, so a retired source is reported as such
  //    instead of a weaker match being taken for the target.
  const memories = await prisma.memory.findMany({
    where: { identityId: 'work' }, orderBy: { updatedAt: 'desc' }, take: ADJUSTMENT_LIMITS.sourceRows,
    select: { id: true, title: true, content: true, revision: true, status: true, topicId: true },
  });
  const questionTerms = new Set(termsOf(original.content));
  const scored = memories
    .map((memory) => ({ memory, terms: sharedTerms(correction.content, `${memory.title}\n${memory.content}`).filter((term) => !questionTerms.has(term)) }))
    .filter((row) => row.terms.length >= ADJUSTMENT_LIMITS.minSharedTerms)
    .sort((left, right) => right.terms.length - left.terms.length);
  const best = scored[0];
  if (!best) return pending(original.id, 'no_matching_source');
  if (scored[1]?.terms.length === best.terms.length) return pending(original.id, 'ambiguous_target');
  const target = best.memory;
  if (sent.items.some((item) => item.id === target.id)) return pending(original.id, 'already_in_request');
  if (target.status !== 'active') return pending(original.id, 'source_unavailable');
  // Inbox memories are reachable from every situation; a memory of another list is not.
  if (target.topicId !== null && target.topicId !== input.scenario.topicId) return pending(original.id, 'out_of_scope');

  // In the pool means the selection already ranked it and only a cut kept its body out.
  const selection = trace!.evidence === 'recorded' ? trace!.selected : null;
  const inPool = Boolean(selection && (selection.items.some((item) => item.id === target.id && item.placement !== 'index')
    || selection.trimmed.some((item) => item.id === target.id && IN_POOL_TRIM.has(item.reason))));
  const kind: AdjustmentKind = inPool ? 'rerank' : 'query_expansion';
  // A rerank puts the target, which passed the gate, first among what the ranking chose, and adds
  // nothing to the query: its title's words would bring in other memories that merely share them.
  const terms = kind === 'query_expansion' ? clipTerms(best.terms) : [];
  const targetTerms = new Set(termsOf(target.title));
  const anchors = termsOf(original.content).filter((term) => !targetTerms.has(term)).slice(0, ADJUSTMENT_LIMITS.anchorsPerTrigger);
  // A suggestion without an owner, or without a statement about the workspace, could never come into force.
  const key = keyOf({ ...input, targetId: target.id });
  const store = document();
  if (!key || !store) return { kind: 'none' };
  type Created = { kind: 'adjustment'; adjustment: RecallAdjustment; created: boolean };
  return store.update((current): { value: Document; result: Created } => {
    const previous = current.adjustments.filter((adjustment) => keyOf(adjustment) === key).sort(newestFirst)[0];
    // An identical suggestion that is already in force is not versioned again.
    if (previous && previous.status === 'shadow' && previous.kind === kind && previous.terms.join('\n') === terms.join('\n')) {
      return { value: current, result: { kind: 'adjustment', adjustment: previous, created: false } };
    }
    const now = new Date().toISOString();
    const adjustment: RecallAdjustment = {
      id: randomUUID(), ownerId: input.ownerId, workspaceId: input.workspaceId, scenario: input.scenario, targetId: target.id, targetRevision: target.revision,
      kind, terms,
      trigger: { anchors, minHits: ADJUSTMENT_LIMITS.minTriggerHits },
      evidence: {
        conversationId: input.conversationId, originalUserMessageId: original.id, correctionUserMessageId: input.correctionUserMessageId,
        originalAttemptId: sent.attemptId, policyVersion: memoryPolicyVersion(),
      },
      version: (previous?.version ?? 0) + 1, previousId: previous?.id ?? null, status: 'shadow', createdAt: now, updatedAt: now,
    };
    const adjustments = [...current.adjustments, adjustment];
    // Bounded: when the store is full the oldest entries go first.
    const kept = adjustments.length > ADJUSTMENT_LIMITS.adjustmentsStored ? adjustments.slice(adjustments.length - ADJUSTMENT_LIMITS.adjustmentsStored) : adjustments;
    return { value: { schemaVersion: 1, adjustments: kept }, result: { kind: 'adjustment', adjustment, created: true } };
  });
}

/**
 * Switch one version off. Memory, versions and sharing grants are not touched. Only the owner of the
 * suggestion, in the workspace it was made in, can: for anyone else it is as if there were none.
 */
export async function disableAdjustment(id: string, who: AdjustmentOwner): Promise<RecallAdjustment | null> {
  const store = document();
  if (!store) return null;
  return store.update((current) => {
    const target = current.adjustments.find((adjustment) => adjustment.id === id);
    if (!target || !statesWorkspace(who) || !statesWorkspace(target) || ownerKeyOf(target) !== ownerKeyOf(who)) return { value: current, result: null };
    const updated = { ...target, status: 'disabled' as const, updatedAt: new Date().toISOString() };
    return { value: { schemaVersion: 1, adjustments: current.adjustments.map((adjustment) => (adjustment.id === id ? updated : adjustment)) }, result: updated as RecallAdjustment | null };
  });
}

/**
 * Roll one version back to the version before it and return the version now in force (null when none
 * is). As with disabling, only the owner of the suggestion, in the workspace it was made in, can.
 */
export async function rollbackAdjustment(id: string, who: AdjustmentOwner): Promise<{ rolledBack: RecallAdjustment; effective: RecallAdjustment | null } | null> {
  const store = document();
  if (!store) return null;
  return store.update((current) => {
    const target = current.adjustments.find((adjustment) => adjustment.id === id);
    if (!target || !statesWorkspace(who) || !statesWorkspace(target) || ownerKeyOf(target) !== ownerKeyOf(who)) return { value: current, result: null };
    const updated = { ...target, status: 'rolled_back' as const, updatedAt: new Date().toISOString() };
    const adjustments = current.adjustments.map((adjustment) => (adjustment.id === id ? updated : adjustment));
    const key = keyOf(target);
    const chain = chains(adjustments).find((group) => key && keyOf(group[0]!) === key) ?? [];
    const result = { rolledBack: updated as RecallAdjustment, effective: effective(chain) };
    return { value: { schemaVersion: 1, adjustments }, result: result as { rolledBack: RecallAdjustment; effective: RecallAdjustment | null } | null };
  });
}

/** Whether a later question is close enough to the original one for the suggestion to be tried. */
export function triggeredBy(adjustment: RecallAdjustment, question: string) {
  const terms = new Set(termsOf(question));
  return adjustment.trigger.anchors.filter((anchor) => terms.has(anchor)).length >= adjustment.trigger.minHits;
}

/**
 * Drop expired pending rows, then the oldest rows above the file bound. A file that has not changed
 * since the last pass and holds nothing expired is not read: the check is one stat call.
 */
export function purgePending(now = new Date()) {
  const store = openJournal<RecallPending>(PENDING);
  if (!store || !store.due(now)) return { removed: 0 };
  const kept = store.compact((row) => row.expiresAt > now.toISOString(), ADJUSTMENT_LIMITS.pendingFileBytes);
  return { removed: kept.removed };
}

/** Every reason a correction can end up pending, for exhaustive checks. */
export function pendingReasons(): PendingReason[] {
  return [...PENDING_REASONS];
}

/** Short identifier of a suggestion for records and logs; carries no content. */
export function adjustmentRef(adjustment: RecallAdjustment) {
  return clip(`${adjustment.kind}@v${adjustment.version}:${adjustment.targetId}`, 80);
}
