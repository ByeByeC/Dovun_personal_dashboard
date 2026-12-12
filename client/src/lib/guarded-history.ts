import { markRoutePosition } from './chat-return.js';

type Route = { position?: number; hash: string };
type Confirm = (accept: () => void) => void;
type NavigationHost = Pick<History, 'state' | 'pushState' | 'replaceState' | 'go'>;

/** A browser traversal first moves the URL. Move back to the editor's entry
 * before requesting permission and replay precisely the authorized traversal. */
export function createGuardedHistory<T extends Route>(options: {
  history: NavigationHost;
  read: () => T;
  publish: (location: T) => void;
  same: (first: T, second: T) => boolean;
  protect: (previous: T, next: T) => Confirm | undefined;
  url: (hash: string) => string;
}) {
  const { history, read, publish, same, protect, url } = options;
  let current = read();
  let storedState: unknown = history.state;
  let returning: { target: T; last: T; confirm: Confirm } | undefined;
  let accepted: T | undefined;
  let attempt = 0;
  const distance = (from: T, to: T) => (to.position ?? 0) - (from.position ?? 0);

  const accept = (next: T) => {
    current = next;
    storedState = history.state;
    publish(next);
  };
  return {
    sync() {
      let next = read();
      if (next.position === undefined) {
        // An entry created outside this router has no reliable direction.
        markRoutePosition(history, current.position ?? 0);
        next = read();
        if (current.position === undefined) { accept(next); return; }
      }
      if (returning) {
        if (!same(next, current)) {
          // Browsers can emit both events for the same traversal. If a second
          // user navigation intervened, return from its actual entry.
          const delta = distance(next, current);
          if (delta && !same(next, returning.last)) {
            returning.last = next;
            history.go(delta);
          }
          return;
        }
        const { target, confirm } = returning;
        returning = undefined;
        const selection = ++attempt;
        confirm(() => {
          if (selection !== attempt || !same(read(), current)) return;
          accepted = target;
          history.go(distance(current, target));
        });
        return;
      }
      if ((accepted && same(next, accepted)) || same(next, current)) {
        if (accepted && same(next, accepted)) accepted = undefined;
        accept(next);
        return;
      }
      attempt++;
      accepted = undefined;
      const confirm = protect(current, next);
      if (!confirm) { accept(next); return; }
      const delta = distance(current, next);
      if (delta) {
        returning = { target: next, last: next, confirm };
        history.go(-delta);
      } else {
        const intended = history.state;
        history.replaceState(storedState, '', url(current.hash));
        const selection = attempt;
        confirm(() => {
          if (selection !== attempt || !same(read(), current)) return;
          history.replaceState(intended, '', url(next.hash));
          accept(next);
        });
      }
    },
    dispose() { attempt++; returning = undefined; accepted = undefined; },
  };
}
