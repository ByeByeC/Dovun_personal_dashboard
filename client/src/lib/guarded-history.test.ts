import { expect, it } from 'vitest';
import { createGuardedHistory } from './guarded-history.js';
import { pushRouteState, routePosition } from './chat-return.js';

function fixture() {
  const entries: Array<{ state: unknown; hash: string }> = [{ state: null, hash: '#/today' }];
  let selected = 0;
  const moves: number[] = [];
  const entry = () => entries[selected];
  const history = {
    get state() { return entry().state; },
    replaceState(state: unknown, _title: string, hash?: string) {
      entries[selected] = { state, hash: hash ?? entry().hash };
    },
    pushState(state: unknown, _title: string, hash?: string) {
      entries.splice(selected + 1, entries.length, { state, hash: hash ?? entry().hash });
      selected++;
    },
    go(delta: number) { moves.push(delta); },
  };
  let dirty = false;
  const prompts: Array<() => void> = [];
  const published: string[] = [];
  const guard = createGuardedHistory({
    history,
    read: () => ({ position: routePosition(entry().state), hash: entry().hash }),
    publish: route => { published.push(route.hash); },
    protect: () => dirty ? (accept) => { prompts.push(accept); } : undefined,
    same: (a, b) => a.position === b.position && a.hash === b.hash,
    url: hash => hash,
  });
  const move = (delta: number) => {
    selected += delta;
    guard.sync();
    guard.sync(); // popstate followed by hashchange
  };
  guard.sync();
  pushRouteState(history, '#/plan');
  guard.sync();
  return { history, moves, prompts, published, entry, move, guard, makeDirty: () => { dirty = true; } };
}

it('returns to a dirty entry before confirming native Back and Forward', () => {
  const { move, moves, prompts, makeDirty, entry, published } = fixture();
  makeDirty();
  move(-1);
  expect(moves).toEqual([1]);
  expect(published[published.length - 1]).toBe('#/plan');
  move(moves.shift()!);
  expect(entry().hash).toBe('#/plan');
  expect(prompts).toHaveLength(1);
  prompts.shift()!();
  move(moves.shift()!);
  expect(published[published.length - 1]).toBe('#/today');

  move(1);
  expect(moves).toEqual([-1]);
  move(moves.shift()!);
  expect(prompts).toHaveLength(1);
  expect(entry().hash).toBe('#/today');
  expect(published[published.length - 1]).toBe('#/today');
  prompts.shift()!();
  move(moves.shift()!);
  expect(published[published.length - 1]).toBe('#/plan');
});

it('leaves a guarded hash replacement in place when cancelled and rejects superseded callbacks', () => {
  const { history, guard, entry, prompts, makeDirty } = fixture();
  makeDirty();
  history.replaceState(history.state, '', '#/settings');
  guard.sync();
  expect(entry().hash).toBe('#/plan');
  history.replaceState(history.state, '', '#/inbox');
  guard.sync();
  expect(entry().hash).toBe('#/plan');
  prompts[0]();
  expect(entry().hash).toBe('#/plan');
  prompts[1]();
  expect(entry().hash).toBe('#/inbox');
});
