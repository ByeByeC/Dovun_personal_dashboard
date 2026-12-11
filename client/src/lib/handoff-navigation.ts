/** Locate the original Handoff view, optionally focused on one of its own runs. */
export function handoffRunsHash(handoffId: string, runId?: string) {
  const params = new URLSearchParams({ tab: 'handoffs', handoffId });
  if (runId) params.set('runId', runId);
  return `#/runs?${params.toString()}`;
}
