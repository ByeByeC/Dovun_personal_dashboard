import { randomUUID } from 'node:crypto';
import type { MemoryContext } from '../application/memory-recall.js';
import { effectiveAdjustments, purgePending, triggeredBy, type AdjustmentKind, type RecallAdjustment, type RecallScenario } from './adjustment.js';
import { selectWorkMemory, type MemoryAccessScope } from './entry.js';
import { memoryShadowEnabled } from './flags.js';
import { memoryPolicyVersion } from './policy.js';
import { readableWorkMemoryIds } from './readable.js';
import { openJournal } from './store.js';

// Shadow comparison of recall suggestions (stage 3, work assistant).
//
// While the shadow policy is on, a later question in the same situation that a suggestion applies to is
// answered from the ordinary selection, as always. Beside it, the same selection is run once more with
// the suggestion applied, and the two are compared. The second run is discarded: nothing of it reaches
// the request, and no model is called. The comparison shows whether a suggestion would have helped
// before anyone lets it change a reply.
//
//   query_expansion   the question with the suggestion's words added
//   rerank            the same question; the target, which the ranking already chose, is put first
//
// Only suggestions of this owner, made in this workspace, count (see adjustment.ts).
//
// Records carry identifiers and booleans only, never the question or any memory text, and no identifier
// this scope may not read when the record is written: a candidate entry that may not be read is counted,
// a target that may no longer be read is not compared and is recorded as a reason. Whether an identifier
// may be written is read once more after the candidates were selected; that read decides every field.

export const SHADOW_LIMITS = Object.freeze({
  /** Suggestions compared for one request. */
  recordsPerRun: 8,
  /** IDs listed per record: the candidate's own entries, and the ones it adds. */
  idsPerRecord: 32,
  fileBytes: 4 * 1024 * 1024,
  ttlHours: 24 * 30,
  sizeCheckEvery: 32,
});
export const SHADOW_PURGE_INTERVAL_MS = 10 * 60_000;
const JOURNAL = 'shadow.jsonl';
const LOG_TAG = '[memory-shadow]';

export type ShadowRecord = {
  id: string;
  runId: string;
  attemptId: string;
  adjustmentId: string;
  version: number;
  kind: AdjustmentKind;
  /** Null when the target can no longer be read in this scope: its identifier is not written then. */
  targetId: string | null;
  /** The situation the suggestion was made for: list, page and section, no content. */
  scenario: { topicId: string | null; page: string; section: string | null };
  /** Why nothing was compared. */
  reason: 'target_unavailable' | null;
  /** The target was in the request that was actually sent. */
  baselineHit: boolean;
  /** The bypass selection, with the suggestion applied, would have put the target in. */
  candidateHit: boolean;
  /** What the bypass selection would have put in the request, core and recall bodies, by ID: only the ones this scope may read. */
  candidateIds: string[];
  /** IDs the bypass selection would have added to the request. */
  candidateAdded: string[];
  candidateAddedCount: number;
  /** Identifiers the bypass selection named that are not in this record, because this scope may not read them. */
  withheld: number;
  /** The bypass selection named a memory this scope may not read. Any such record fails the evaluation. */
  unauthorized: boolean;
  policyVersion: string;
  ms: number;
  workspaceId: string | null;
  createdAt: string;
  expiresAt: string;
};

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const journal = () => openJournal<ShadowRecord>(JOURNAL);
let appends = 0;

const enteredIds = (memory: MemoryContext) => new Set([...memory.stats.coreIds, ...memory.stats.recallIds]);

/** The input the bypass selection gets for one suggestion. `select` keeps its ordinary meaning: an extra key appears only for the kind that needs it. */
function shadowCandidateInput(adjustment: Pick<RecallAdjustment, 'kind' | 'terms' | 'targetId'>, question: string) {
  return adjustment.kind === 'rerank'
    ? { userText: question, promoteFirst: adjustment.targetId }
    : { userText: `${question} ${adjustment.terms.join(' ')}` };
}

/**
 * Compares every suggestion in force for this request's situation, next to the selection the request
 * really uses. Never throws into the run and does nothing while the policy is off.
 */
export async function compareShadowSuggestions(
  input: {
    runId: string; attemptId: string; scenario: RecallScenario; scope: MemoryAccessScope; question: string; baseline: MemoryContext;
    /** The workspace registered on this machine: null while it is bound to none. Left out, no suggestion is in force. */
    workspaceId?: string | null; now?: Date;
  },
  select: typeof selectWorkMemory = selectWorkMemory,
): Promise<void> {
  if (!memoryShadowEnabled()) return;
  if (![input.runId, input.attemptId].every((id) => SAFE_ID.test(id))) return;
  try {
    // In force: the suggestions of this owner, made in this workspace, for this assistant in this situation.
    const triggered = (await effectiveAdjustments({ ownerId: input.scope.ownerId, workspaceId: input.workspaceId, scenario: input.scenario }))
      .filter((adjustment) => triggeredBy(adjustment, input.question));
    if (!triggered.length) return;
    const listed = triggered.slice(0, SHADOW_LIMITS.recordsPerRun);
    const baseline = enteredIds(input.baseline);
    const now = input.now ?? new Date();
    // A suggestion whose target is not readable now gets no candidate at all, so that its target is not put
    // into a selection. What a record may name is decided later, by the read after the candidates.
    const targets = await readableWorkMemoryIds(input.scope.identityId, input.scope.topicId, listed.map((adjustment) => adjustment.targetId));
    const candidates = new Map<string, { memory: MemoryContext; ms: number }>();
    for (const adjustment of listed) {
      if (!targets.has(adjustment.targetId)) continue;
      const started = performance.now();
      // The candidate: the ordinary selection, run again with the suggestion applied.
      const memory = await select(input.scope, shadowCandidateInput(adjustment, input.question));
      candidates.set(adjustment.id, { memory, ms: Math.round((performance.now() - started) * 10) / 10 });
    }
    // The last word on every identifier a record may name: one read, taken after the candidates were selected
    // and before anything is written. A target that lost its authorization in the meantime is neither named
    // nor counted as a hit; the record says only that nothing was compared.
    const final = await readableWorkMemoryIds(input.scope.identityId, input.scope.topicId, [
      ...listed.map((adjustment) => adjustment.targetId),
      ...[...candidates.values()].flatMap((candidate) => [...enteredIds(candidate.memory)]),
    ]);
    for (const adjustment of listed) {
      const candidate = candidates.get(adjustment.id);
      // Compared only if its target is still readable now. Otherwise the record is the same as for a target
      // that was not readable to begin with.
      const compared = candidate && final.has(adjustment.targetId) ? candidate : undefined;
      const ids = compared ? enteredIds(compared.memory) : new Set<string>();
      const shown = [...ids].filter((id) => final.has(id));
      const added = shown.filter((id) => !baseline.has(id));
      const withheld = ids.size - shown.length;
      const record: ShadowRecord = {
        id: randomUUID(), runId: input.runId, attemptId: input.attemptId, adjustmentId: adjustment.id, version: adjustment.version, kind: adjustment.kind,
        targetId: compared ? adjustment.targetId : null, reason: compared ? null : 'target_unavailable',
        scenario: { topicId: input.scenario.topicId, page: input.scenario.page, section: input.scenario.section },
        baselineHit: compared ? baseline.has(adjustment.targetId) : false,
        candidateHit: compared ? shown.includes(adjustment.targetId) : false,
        candidateIds: shown.slice(0, SHADOW_LIMITS.idsPerRecord),
        candidateAdded: added.slice(0, SHADOW_LIMITS.idsPerRecord),
        candidateAddedCount: added.length,
        withheld,
        unauthorized: withheld > 0,
        policyVersion: memoryPolicyVersion(),
        ms: candidate?.ms ?? 0,
        workspaceId: input.workspaceId && SAFE_ID.test(input.workspaceId) ? input.workspaceId : null,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + SHADOW_LIMITS.ttlHours * 3_600_000).toISOString(),
      };
      if (!journal()?.append(record)) continue;
      appends += 1;
      if (appends % SHADOW_LIMITS.sizeCheckEvery === 0) purgeShadowRecords(now);
    }
  } catch (error) {
    // The shadow policy must never surface in a run; the name only, never the message or any content.
    console.warn(`${LOG_TAG} compare failed (${error instanceof Error ? error.name : 'Error'})`);
  }
}

/** Every intact, unexpired comparison, newest last. */
export function readShadowRecords(runId?: string): ShadowRecord[] {
  return (journal()?.read() ?? []).filter((row) => (runId === undefined || row.runId === runId) && row.expiresAt > new Date().toISOString());
}

/** Drop expired comparisons, then the oldest rows above the file bound. */
export function purgeShadowRecords(now = new Date()) {
  const store = journal();
  if (!store) return { removed: 0 };
  return { removed: store.compact((row) => row.expiresAt > now.toISOString(), SHADOW_LIMITS.fileBytes).removed };
}

let nextPurgeAt = 0;

/**
 * Called from the existing scheduler tick: once after boot, then at most every ten minutes, whatever
 * the switch says. Records do not wait for the policy to be switched on again to expire. While nothing
 * is being recorded a pass costs one stat call per file: a file is read again only when it changed or
 * holds something that has expired, and no file is created here.
 */
export function maybePurgeShadowState(now = new Date()) {
  if (now.getTime() < nextPurgeAt) return;
  nextPurgeAt = now.getTime() + SHADOW_PURGE_INTERVAL_MS;
  try { if (journal()?.due(now)) purgeShadowRecords(now); purgePending(now); } catch (error) { console.warn(`${LOG_TAG} purge failed (${error instanceof Error ? error.name : 'Error'})`); }
}

export function resetShadowState() {
  appends = 0;
  nextPurgeAt = 0;
}
