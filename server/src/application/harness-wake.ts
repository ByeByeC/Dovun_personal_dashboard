import { randomUUID } from 'node:crypto';

let cursor = randomUUID();
const waiters = new Map<string, Set<() => void>>();
const listeners = new Set<(nodeId: string) => void>();

export function harnessWakeCursor() { return cursor; }

/** Relay delivery listens to the same wake as the HTTP long poll. The cursor still changes first. */
export function onHarnessWake(listener: (nodeId: string) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyHarnessNode(nodeId: string) {
  cursor = randomUUID();
  for (const finish of waiters.get(nodeId) ?? []) finish();
  for (const listener of listeners) listener(nodeId);
}

export function waitForHarnessWork(nodeId: string, after: string, delay: number, signal: AbortSignal) {
  if (after !== cursor || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const waiting = waiters.get(nodeId) ?? new Set<() => void>();
    waiters.set(nodeId, waiting);
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      waiting.delete(finish);
      if (!waiting.size) waiters.delete(nodeId);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    waiting.add(finish);
    signal.addEventListener('abort', finish, { once: true });
  });
}
