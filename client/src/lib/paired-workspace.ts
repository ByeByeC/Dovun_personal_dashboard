import { workspaceHeaders, workspaceUrl } from '../../../server/src/mobile-access/workspace-wire.js';

type WriteObserver = (method: string, path: string, data: unknown) => Promise<void>;
type Route = {
  fetcher: (request: Request) => Promise<Response>;
  scope: string;
  observe?: () => WriteObserver | undefined;
};
let paired: Route | undefined;

/** Called once by the pairing gate, before importing the workspace. Switching
 * workspaces always loads a new document, including after a failed reconnect. */
export function setPairedFetch(fetcher: Route['fetcher'], scope: string, observe?: Route['observe']) {
  if (paired || !scope.trim() || typeof fetcher !== 'function') throw new Error('WORKSPACE_SCOPE_CHANGED');
  paired = { fetcher, scope, observe };
}

/** Capture the original connection before sending. A reconnect rotates the store. */
export const pairedWriteObserver = () => paired?.observe?.();

export function pairedWorkspace(): string | undefined {
  return paired?.scope;
}

/** For stores that predate workspace-scoped drafts. Never read a legacy
 * private workspace value as the initial value for a new pairing. */
export function workspaceKey(key: string) {
  return paired ? 'dovun.paired:' + JSON.stringify([paired.scope, key]) : key;
}

export async function workspaceFetch(path: string | URL, init?: RequestInit): Promise<Response> {
  if (!paired) return fetch(path, init);
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin || url.username || url.password || url.hash || !url.pathname.startsWith('/api/')) {
    throw new TypeError('WORKSPACE_PATH_INVALID');
  }
  workspaceUrl(url.pathname + url.search);
  const request = new Request(url, {
    ...init, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
    headers: workspaceHeaders(new Headers(init?.headers)),
  });
  request.signal.throwIfAborted();
  // A failed paired request must never fall back to the same-origin Hub.
  return paired.fetcher(request);
}
