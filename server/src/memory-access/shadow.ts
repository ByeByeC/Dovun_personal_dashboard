import { randomUUID } from 'node:crypto';
import type { MemoryContext } from '../application/memory-recall.js';
import { prisma } from '../infrastructure/prisma.js';
import { effectiveAdjustments, purgePending, triggeredBy, type AdjustmentKind, type RecallAdjustment, type RecallScenario } from './adjustment.js';
import { selectWorkMemory, type MemoryAccessScope } from './entry.js';
import { memoryShadowEnabled } from './flags.js';
import { memoryPolicyVersion } from './policy.js';
import { openJournal, type Journal } from './store.js';

// Shadow comparison of recall suggestions (stage 3, work assistant).
//
// While the shadow policy is on, a later question in the same situation that a suggestion applies to is
// answered from the ordinary selection, as always. Beside it, the same selection is run once more on the
// question with the suggestion's words added, and the two are compared. The second run is discarded:
// nothing of it reaches the request, and no model is called. The comparison shows whether a suggestion
// would have helped before anyone lets it change a reply.
//
// Records carry identifiers and booleans only, never the question or any memory text.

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
  targetId: string;
  /** The situation the suggestion was made for: list, page and section, no content. */
  scenario: { topicId: string | null; page: string; section: string | null };
  /** The target was in the request that was actually sent. */
  baselineHit: boolean;
  /** The bypass selection, with the suggestion's words added, would have put the target in. */
  candidateHit: boolean;
  /** What the bypass selection would have put in the request, core and recall bodies, by ID. */
  candidateIds: string[];
  /** IDs the bypass selection would have added to the request. */
  candidateAdded: string[];
  candidateAddedCount: number;
  /** The bypass selection named a memory this scope may not read. Any such record fails the evaluation. */
  unauthorized: boolean;
  policyVersion: string;
  ms: number;
  workspaceId: string | null;
  createdAt: string;
  expiresAt: string;
};

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const journals = new Map<string, Journal<ShadowRecord>>();
function journal(): Journal<ShadowRecord> | null {
  const file = `${process.env.DATABASE_URL ?? ''}\n${JOURNAL}`;
  let open = journals.get(file);
  if (!open) {
    open = openJournal<ShadowRecord>(JOURNAL) ?? undefined;
    if (!open) return null;
    journals.set(file, open);
  }
  return open;
}
let appends = 0;

const enteredIds = (memory: MemoryContext) => new Set([...memory.stats.coreIds, ...memory.stats.recallIds]);

/**
 * Compares every suggestion in force for this request's situation, next to the selection the request
 * really uses. Never throws into the run and does nothing while the policy is off.
 */
export async function compareShadowSuggestions(
  input: {
    runId: string; attemptId: string; scenario: RecallScenario; scope: MemoryAccessScope; question: string; baseline: MemoryContext;
    workspaceId?: string | null; now?: Date;
  },
  select: typeof selectWorkMemory = selectWorkMemory,
): Promise<void> {
  if (!memoryShadowEnabled()) return;
  if (![input.runId, input.attemptId].every((id) => SAFE_ID.test(id))) return;
  try {
    const triggered = (await effectiveAdjustments(input.scenario)).filter((adjustment) => triggeredBy(adjustment, input.question));
    if (!triggered.length) return;
    // Read independently of the selection: what this scope may read right now.
    const readable = new Set((await prisma.memory.findMany({
      where: { identityId: 'work', status: 'active', OR: [{ topicId: null }, ...(input.scope.topicId ? [{ topicId: input.scope.topicId }] : [])] },
      select: { id: true },
    })).map((row) => row.id));
    const baseline = enteredIds(input.baseline);
    const now = input.now ?? new Date();
    for (const adjustment of triggered.slice(0, SHADOW_LIMITS.recordsPerRun)) {
      const started = performance.now();
      // The candidate: the ordinary selection, run again on the question with the suggestion's words added.
      const candidate = await select(input.scope, { userText: `${input.question} ${adjustment.terms.join(' ')}` });
      const ids = enteredIds(candidate);
      const added = [...ids].filter((id) => !baseline.has(id));
      const stamp = now.toISOString();
      const record: ShadowRecord = {
        id: randomUUID(), runId: input.runId, attemptId: input.attemptId, adjustmentId: adjustment.id, version: adjustment.version, kind: adjustment.kind,
        targetId: adjustment.targetId, scenario: { topicId: input.scenario.topicId, page: input.scenario.page, section: input.scenario.section },
        baselineHit: baseline.has(adjustment.targetId),
        candidateHit: ids.has(adjustment.targetId),
        candidateIds: [...ids].filter((id) => SAFE_ID.test(id)).slice(0, SHADOW_LIMITS.idsPerRecord),
        candidateAdded: added.filter((id) => SAFE_ID.test(id)).slice(0, SHADOW_LIMITS.idsPerRecord),
        candidateAddedCount: added.length,
        unauthorized: [...ids].some((id) => !readable.has(id)),
        policyVersion: memoryPolicyVersion(),
        ms: Math.round((performance.now() - started) * 10) / 10,
        workspaceId: input.workspaceId && SAFE_ID.test(input.workspaceId) ? input.workspaceId : null,
        createdAt: stamp,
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
let purgedAtStartup = false;

/** Called from the existing scheduler tick: once after boot, then only while the policy is on. */
export function maybePurgeShadowState(now = new Date()) {
  if (purgedAtStartup && !memoryShadowEnabled()) return;
  if (now.getTime() < nextPurgeAt) return;
  nextPurgeAt = now.getTime() + SHADOW_PURGE_INTERVAL_MS;
  purgedAtStartup = true;
  try { purgeShadowRecords(now); purgePending(now); } catch (error) { console.warn(`${LOG_TAG} purge failed (${error instanceof Error ? error.name : 'Error'})`); }
}

export function resetShadowState() {
  journals.clear();
  appends = 0;
  nextPurgeAt = 0;
  purgedAtStartup = false;
}
