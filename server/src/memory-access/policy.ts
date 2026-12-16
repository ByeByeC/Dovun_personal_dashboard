import { createHash } from 'node:crypto';
import * as recall from '../application/memory-recall.js';
import { graphRecallAvailable } from '../application/memory-graph/recall.js';

// Identity of the selection policy that produced a request's memories. The revision label is bumped by
// hand when the selection logic changes; the constant fingerprint changes on its own when a frozen
// recall constant changes. Diagnostics and shadow comparisons record it so evidence never has to be
// rebuilt from today's code to describe an older request.

export const RECALL_REVISION = '2026-11-05';

const CONSTANT_NAMES = [
  'CORE_BUDGET', 'CORE_TITLE_CLIP', 'CORE_CONTENT_CLIP', 'RECALL_BUDGET', 'RECALL_TOP_K', 'RECALL_TITLE_CLIP', 'RECALL_CONTENT_CLIP',
  'RECALL_QUERY_CHARS', 'RECALL_MIN_HITS', 'RECALL_BIGRAM_WEIGHT', 'RECALL_MIN_BIGRAM_HITS', 'RECALL_MIN_SCORE_RATIO', 'RECALL_INDEX_BUDGET',
  'RECALL_INDEX_TITLE_CLIP',
] as const;
export type RecallConstants = Record<(typeof CONSTANT_NAMES)[number], number>;

export function recallConstants(): RecallConstants {
  return Object.fromEntries(CONSTANT_NAMES.map((name) => [name, (recall as unknown as Record<string, number>)[name]])) as RecallConstants;
}

/** Pure form, so tests can show the fingerprint follows the frozen table. */
export function policyVersionOf(constants: RecallConstants): string {
  const fingerprint = createHash('sha256').update(CONSTANT_NAMES.map((name) => `${name}=${constants[name]}`).join('\n')).digest('hex').slice(0, 8);
  return `work-recall@${RECALL_REVISION}+c.${fingerprint}`;
}

let cached: string | undefined;

export function memoryPolicyVersion(): string {
  cached ??= policyVersionOf(recallConstants());
  return cached;
}

// The other two assistants have no ranked recall to fingerprint: the study assistant reads shared
// facts only, the personal assistant reads its own facts by the question's words. Bumped by hand.
export const SHARED_FACTS_REVISION = '2026-12-09';
export const PERSONAL_FACTS_REVISION = '2026-12-09';
/** 统一图谱的实体扩展：选择逻辑多了一步，版本号单独记；只在扩展实际可用时附在策略版本后面。 */
export const GRAPH_RECALL_REVISION = '2026-12-17';

/** The policy version recorded with evidence, for the assistant that produced the request. */
export function policyVersionFor(identityId: string): string {
  if (identityId === 'personal') return `personal-facts@${PERSONAL_FACTS_REVISION}${graphSuffix()}`;
  if (identityId === 'study') return `shared-facts@${SHARED_FACTS_REVISION}`;
  return `${memoryPolicyVersion()}${graphSuffix()}`;
}

function graphSuffix() {
  return graphRecallAvailable() ? `+graph@${GRAPH_RECALL_REVISION}` : '';
}
