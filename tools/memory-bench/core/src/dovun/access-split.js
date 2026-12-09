// Splitting the memory-access cases into what suggestions are learned from and what they are judged on.
//
// The holdout must be unseen in both senses: it happened later (time) and it is in other conversations
// (session). Either criterion alone can be used to divide the cases; assertUnseen then checks both.

/** Earlier cases train, the rest hold out. `cutoff` is an ISO time; a case exactly at it is holdout. */
export function splitByTime(cases, cutoff) {
  const at = Date.parse(cutoff);
  if (!Number.isFinite(at)) throw new Error('cutoff 必须是 ISO 时间');
  return {
    train: cases.filter((item) => Date.parse(item.asOf) < at),
    holdout: cases.filter((item) => Date.parse(item.asOf) >= at),
  };
}

/** Cases of the listed conversations train, the rest hold out. */
export function splitBySession(cases, trainSessions) {
  const sessions = new Set(trainSessions);
  return {
    train: cases.filter((item) => sessions.has(item.session)),
    holdout: cases.filter((item) => !sessions.has(item.session)),
  };
}

/**
 * Throws unless the holdout is unseen under both criteria: no shared conversation, and every holdout
 * case is later than every train case. Returns what was checked, for the report.
 */
export function assertUnseen(train, holdout) {
  if (!train.length || !holdout.length) throw new Error('训练集和留出集都不能为空');
  const trainSessions = new Set(train.map((item) => item.session));
  const shared = [...new Set(holdout.map((item) => item.session))].filter((session) => trainSessions.has(session));
  if (shared.length) throw new Error(`留出集里有 ${shared.length} 段对话同时出现在训练集里`);
  const latestTrain = Math.max(...train.map((item) => Date.parse(item.asOf)));
  const earliestHoldout = Math.min(...holdout.map((item) => Date.parse(item.asOf)));
  if (earliestHoldout <= latestTrain) throw new Error('留出集里有不晚于训练集的样本');
  return { trainCases: train.length, holdoutCases: holdout.length, trainSessions: trainSessions.size, holdoutSessions: new Set(holdout.map((item) => item.session)).size, latestTrain, earliestHoldout };
}
