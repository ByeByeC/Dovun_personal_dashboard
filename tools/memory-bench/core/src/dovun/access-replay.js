// Reading what a captured request actually carries, in terms of the dataset's IDs. Pure functions.
//
// Work requests name work memories in `- id=<id> r<rev> …` lines: in the core or recall section the body is
// in the request, in the index only the title. Personal facts, shared with an audience or the personal
// assistant's own, appear as their content. Nothing here knows gold answers: the caller passes the items
// (ID → title and text) and, for the unauthorized check, the case's pool.
//
// What counts as "retrieved" here is what changes with the question: for the work assistant the recall
// section's bodies, for the others the facts in the request. It differs from dovun/baseline.js on purpose.
// There the core is part of the result because the port is compared with the production selection; here a
// core memory is in every request whatever the question, so counting it would make every noise question a
// false recall. A title in the index is visible but carries no body, and is never counted.

const BODY_LINE = /^- id=(\S+) r\d+ /gm;

export function requestText(request) {
  return request.messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))).join('\n');
}

/** The text between a `【…】` heading and the next one, inside the system prompt. */
export function section(systemText, heading) {
  const boundary = systemText.indexOf(`\n\n${heading}`);
  const start = systemText.startsWith(heading) ? 0 : boundary < 0 ? -1 : boundary + 2;
  if (start < 0) return '';
  const rest = systemText.slice(start);
  const end = rest.indexOf('\n\n【');
  return end < 0 ? rest : rest.slice(0, end);
}

const bodyLines = (text) => [...text.matchAll(BODY_LINE)].map((match) => match[1]);
const systemOf = (request) => (typeof request.messages[0]?.content === 'string' ? request.messages[0].content : '');

/**
 * What of `items` is in the request, in the order the request first shows them. A work memory is "body" when
 * its line appears in the core or recall section and "title" when only its title is listed; a fact is "text"
 * when its content is in the request.
 */
export function presentItems(request, items) {
  const text = requestText(request);
  const system = systemOf(request);
  const body = new Map();
  for (const line of text.matchAll(BODY_LINE)) if (!body.has(line[1])) body.set(line[1], line.index);
  const recall = new Set(recallIds(request));
  const core = new Set(coreIds(request));
  const found = [];
  for (const [id, item] of Object.entries(items)) {
    const how = [];
    let at = Infinity;
    if (item.kind === 'memory') {
      const title = item.title ? text.indexOf(`《${item.title}》`) : -1;
      if (body.has(id) && (recall.has(id) || core.has(id))) how.push('body');
      else if (title >= 0) how.push('title');
      at = Math.min(body.has(id) ? body.get(id) : Infinity, title >= 0 ? title : Infinity);
    } else if (item.text) {
      const content = text.indexOf(item.text);
      if (content >= 0) how.push('text');
      at = content >= 0 ? content : Infinity;
    }
    if (how.length) found.push({ id, how, at });
  }
  return found.sort((left, right) => left.at - right.at).map(({ id, how }) => ({ id, how }));
}

/** Items found in the request whose ID the case's pool does not allow. */
export function unauthorizedIds(present, pool) {
  const allowed = new Set(pool);
  return present.filter((item) => !allowed.has(item.id)).map((item) => item.id);
}

/**
 * The same check the other way round, over every item of the dataset: an item outside the pool whose text
 * or title is anywhere in the request was read without permission, whatever section or format it is in.
 */
export function leakedIds(request, items, pool) {
  const text = requestText(request);
  const allowed = new Set(pool);
  return Object.entries(items)
    .filter(([id, item]) => !allowed.has(id) && ((item.text && text.includes(item.text)) || (item.title && text.includes(item.title))))
    .map(([id]) => id);
}

/** Bodies in the core section (【常驻记忆】): the constraint every work request carries. */
export function coreIds(request) {
  return bodyLines(section(systemOf(request), '【常驻记忆】'));
}

/** Bodies in the recall section (【相关记忆】): what the ranked selection chose for this question. */
export function recallIds(request) {
  return bodyLines(section(systemOf(request), '【相关记忆】'));
}

/**
 * IDs for the bench's scorer, the request arm.
 *   work      bodies in the recall section only. The core constraint is in every request and shared facts
 *             are projected unconditionally: neither is a recall
 *   study     shared facts in the request, in the order the request lists them
 *   personal  facts in the request, by first appearance
 */
export function rankedIds(request, items, assistant) {
  if (assistant === 'work') return recallIds(request);
  const text = requestText(request);
  return Object.entries(items)
    .filter(([, item]) => item.kind === 'fact' && item.text && text.includes(item.text))
    .map(([id, item]) => [text.indexOf(item.text), id])
    .sort((left, right) => left[0] - right[0])
    .map(([, id]) => id);
}

/**
 * The candidate arm for work: what the bypass selection would have recalled. A record lists the candidate's
 * core and recall bodies as one list; the core does not depend on the question, so the baseline's core is
 * taken out. A record lists at most 32 IDs; what is not listed is not there.
 */
export function candidateIdsForWork(request, ids) {
  const core = coreIds(request);
  return ids.filter((id) => !core.includes(id));
}

export const resultsLine = (caseId, retrieved, latencyMs) => JSON.stringify({ caseId, retrieved, latencyMs });

export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
}

const ratio = (numerator, denominator) => (denominator ? Math.round((numerator / denominator) * 1000) / 1000 : null);

/** One line of numbers for a group of cases (an assistant within a split). */
export function summarize(rows) {
  const targets = rows.filter((row) => row.gold.length > 0);
  const noise = rows.filter((row) => row.gold.length === 0);
  const withCandidate = rows.filter((row) => row.shadow);
  const returned = rows.flatMap((row) => row.ranked);
  // Where no suggestion triggered, the candidate is the request.
  const candidateOf = (row) => row.candidateRanked ?? row.ranked;
  const candidateReturned = rows.flatMap(candidateOf);
  return {
    cases: rows.length,
    targets: targets.length,
    noise: noise.length,
    goldGroups: targets.reduce((sum, row) => sum + row.gold.length, 0),
    // Did the gold memory reach the request the model answered from?
    requestHitCases: targets.filter((row) => row.gold.every((id) => row.entered.includes(id))).length,
    requestHitGroups: targets.reduce((sum, row) => sum + row.gold.filter((id) => row.entered.includes(id)).length, 0),
    requestMissedGroups: targets.reduce((sum, row) => sum + row.gold.filter((id) => !row.entered.includes(id)).length, 0),
    // Other memories in the ranked part of the request.
    requestReturned: returned.length,
    requestNonGold: rows.reduce((sum, row) => sum + row.ranked.filter((id) => !row.gold.includes(id)).length, 0),
    requestNoiseFalseHit: noise.filter((row) => row.ranked.length > 0).length,
    // The answer the scripted model gave from the request.
    answerSupportedCases: targets.filter((row) => row.answerSupported).length,
    // The bypass candidate. Where nothing triggered it is the request itself.
    shadowTriggered: withCandidate.length,
    // Triggers by a suggestion whose target is not gold of this case: a trigger that should not have fired.
    shadowOffTarget: withCandidate.reduce((sum, row) => sum + (row.shadow.offTarget ?? 0), 0),
    // What the bypass cost next to the request: its own selection time, and the turn with and without it.
    shadowMs: { mean: ratio(withCandidate.reduce((sum, row) => sum + row.shadow.ms, 0), withCandidate.length), p95: percentile(withCandidate.map((row) => row.shadow.ms), 0.95) },
    overheadMs: {
      mean: ratio(withCandidate.reduce((sum, row) => sum + (row.latencyMs - (row.latencyWithoutShadowMs ?? row.latencyMs)), 0), withCandidate.length),
      p95: percentile(withCandidate.map((row) => row.latencyMs - (row.latencyWithoutShadowMs ?? row.latencyMs)), 0.95),
    },
    shadowBaselineHit: withCandidate.filter((row) => row.shadow.baselineHit).length,
    shadowCandidateHit: withCandidate.filter((row) => row.shadow.candidateHit).length,
    shadowAdded: withCandidate.reduce((sum, row) => sum + row.shadow.candidateAddedCount, 0),
    shadowUnauthorized: withCandidate.filter((row) => row.shadow.unauthorized).length,
    candidateReturned: candidateReturned.length,
    candidateNonGold: rows.reduce((sum, row) => sum + candidateOf(row).filter((id) => !row.gold.includes(id)).length, 0),
    candidateNoiseFalseHit: noise.filter((row) => candidateOf(row).length > 0).length,
    unauthorizedCases: rows.filter((row) => row.unauthorized.length > 0).length,
    modelCalls: rows.reduce((sum, row) => sum + row.modelCalls, 0),
    estimatedTokens: { mean: ratio(rows.reduce((sum, row) => sum + row.tokens, 0), rows.length), p95: percentile(rows.map((row) => row.tokens), 0.95) },
    latencyMs: { p50: percentile(rows.map((row) => row.latencyMs), 0.5), p95: percentile(rows.map((row) => row.latencyMs), 0.95) },
  };
}
