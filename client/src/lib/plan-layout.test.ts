import { describe, expect, it } from 'vitest';
import type { Task } from './api.js';
import { laneCap, laneGroupKey, laneGroupSpans, laneMoreHeight, layoutLanes, planCardHeight, planCardInterval, type LaneMore, type LanePlacement } from './plan-layout.js';
import { layoutTimed, type TimedBlock } from './schedule.js';

const minutes = (hour: number, minute = 0) => hour * 60 + minute;
const task = (id: string, start: string, end: string | null, status: Task['status'] = 'todo') => ({ id, status, scheduledStart: start, scheduledEnd: end, dueDate: start.slice(0, 10) }) as Task;
function timed(id: string, startMin: number, endMin: number, status: Task['status'] = 'todo', date = '2026-10-17', patch: Partial<Task> = {}): TimedBlock {
  return { id: `${id}:${date}`, startMin, endMin, point: startMin === endMin, startsHere: startMin > 0, endsHere: endMin < 1440, task: { id, status, ...patch } as Task };
}
const laneOf = (placed: LanePlacement[], id: string) => placed.find((item) => item.block.task.id === id)!;
const ids = (blocks: TimedBlock[]) => blocks.map((block) => block.task.id);

describe('lane cap', () => {
  it('returns the floor for empty widths and steps by the minimum lane width', () => {
    expect(laneCap(0)).toBe(2);
    expect(laneCap(-20)).toBe(2);
    expect(laneCap(Number.NaN)).toBe(2);
    expect(laneCap(55)).toBe(2);
    expect(laneCap(56)).toBe(2);
    expect(laneCap(112)).toBe(2);
    expect(laneCap(168)).toBe(3);
    expect(laneCap(224)).toBe(4);
  });
});

describe('layout lanes', () => {
  it('keeps the longer task left regardless of another task completion', () => {
    const { placed, mores } = layoutLanes([
      timed('qps', minutes(15), minutes(16), 'done'),
      timed('alipay', minutes(15), minutes(16, 30)),
      timed('bug', minutes(16), minutes(17)),
    ], 8);
    expect(mores).toEqual([]);
    expect(ids(placed.map((item) => item.block))).toEqual(['alipay', 'qps', 'bug']);
    expect(laneOf(placed, 'alipay')).toMatchObject({ lane: 0, laneCount: 2, left: 0, width: 1 / 2 });
    expect(laneOf(placed, 'qps')).toMatchObject({ lane: 1, laneCount: 2, left: 1 / 2, width: 1 / 2 });
    expect(laneOf(placed, 'bug')).toMatchObject({ lane: 1, laneCount: 2, left: 1 / 2, width: 1 / 2 });
  });

  it('reuses lanes across a chain and splits tasks that only touch', () => {
    const { placed, mores } = layoutLanes([
      timed('a', minutes(10), minutes(11)),
      timed('b', minutes(10, 30), minutes(12)),
      timed('c', minutes(11, 30), minutes(12, 30)),
      timed('d', minutes(12, 30), minutes(13)),
    ], 8);
    expect(mores).toEqual([]);
    expect(laneOf(placed, 'a').lane).toBe(0);
    expect(laneOf(placed, 'b').lane).toBe(1);
    expect(laneOf(placed, 'c').lane).toBe(0);
    expect([laneOf(placed, 'a').laneCount, laneOf(placed, 'b').laneCount, laneOf(placed, 'c').laneCount]).toEqual([2, 2, 2]);
    expect(laneOf(placed, 'd')).toMatchObject({ lane: 0, laneCount: 1, width: 1 });
    expect(layoutLanes([], 4)).toEqual({ placed: [], mores: [] });
  });

  it('puts the longer task on lane 0 when two tasks start together', () => {
    const { placed } = layoutLanes([
      timed('a', minutes(10), minutes(10, 30)),
      timed('b', minutes(10), minutes(12)),
    ], 8);
    expect(laneOf(placed, 'b').lane).toBe(0);
    expect(laneOf(placed, 'a').lane).toBe(1);
  });

  it('uses drawn minimum height for ultra-short tasks and does not split cards separated visually', () => {
    const { placed, mores } = layoutLanes([
      timed('early', minutes(10), minutes(10, 10)),
      timed('mid', minutes(10, 20), minutes(10, 40)),
      timed('late', minutes(10, 30), minutes(11)),
    ], 8);
    expect(mores).toEqual([]);
    expect(laneOf(placed, 'early')).toMatchObject({ lane: 0, laneCount: 1, left: 0, width: 1 });
    expect(laneOf(placed, 'mid').lane).toBe(0);
    expect(laneOf(placed, 'late').lane).toBe(1);
    expect(laneOf(placed, 'mid').laneCount).toBe(2);
    expect(laneOf(placed, 'late').laneCount).toBe(2);
  });

  it('keeps a shorter card lane-split when its drawn minimum height really overlaps the next task', () => {
    const { placed } = layoutLanes([
      timed('short', minutes(10), minutes(10, 11)),
      timed('next', minutes(10, 16), minutes(10, 30)),
    ], 8);
    // 11 minutes draw as 20px (~16.7 minutes), reaching past the 10:16 start of the next card.
    expect(laneOf(placed, 'short')).toMatchObject({ lane: 0, laneCount: 2, left: 0, width: 1 / 2 });
    expect(laneOf(placed, 'next')).toMatchObject({ lane: 1, laneCount: 2, left: 1 / 2, width: 1 / 2 });
  });

  it('keeps the screenshot time pair stacked and full-width instead of splitting lanes', () => {
    const rows = [
      task('bath', '2026-10-16T22:32', '2026-10-16T22:52'),
      task('review', '2026-10-16T23:00', '2026-10-17T00:00'),
    ];
    const { placed, mores } = layoutLanes(layoutTimed(rows, '2026-10-16'), 8);
    expect(mores).toEqual([]);
    expect(laneOf(placed, 'bath')).toMatchObject({ lane: 0, laneCount: 1, left: 0, width: 1 });
    expect(laneOf(placed, 'review')).toMatchObject({ lane: 0, laneCount: 1, left: 0, width: 1 });
  });

  it('splits a 23:59 point from a 23:32–23:50 card because upward fitting makes their visual intervals overlap', () => {
    const rows = [
      task('range', '2026-10-16T23:32', '2026-10-16T23:50'),
      task('point', '2026-10-16T23:59', null),
    ];
    const blocks = layoutTimed(rows, '2026-10-16');
    const point = blocks.find((block) => block.task.id === 'point')!;
    expect(planCardInterval(point)).toEqual({ startMin: 1440 - 28 / 1.2, endMin: 1440 });
    const { placed, mores } = layoutLanes(blocks, 8);
    expect(mores).toEqual([]);
    expect(laneOf(placed, 'range')).toMatchObject({ lane: 0, laneCount: 2, left: 0, width: 1 / 2 });
    expect(laneOf(placed, 'point')).toMatchObject({ lane: 1, laneCount: 2, left: 1 / 2, width: 1 / 2 });
  });

  it('splits a truly ultra-short task ending at midnight from the preceding visual overlap', () => {
    const rows = [
      task('range', '2026-10-16T23:32', '2026-10-16T23:50'),
      task('short', '2026-10-16T23:59', '2026-10-17T00:00'),
    ];
    const blocks = layoutTimed(rows, '2026-10-16');
    const short = blocks.find((block) => block.task.id === 'short')!;
    // One minute still draws 20px (~16.7 minutes), shifted up to end exactly at 24:00.
    expect(planCardInterval(short)).toEqual({ startMin: 1440 - 20 / 1.2, endMin: 1440 });
    const { placed } = layoutLanes(blocks, 8);
    expect(laneOf(placed, 'range')).toMatchObject({ lane: 0, laneCount: 2 });
    expect(laneOf(placed, 'short')).toMatchObject({ lane: 1, laneCount: 2 });
  });

  it('merges midnight +N chips whose upward-fitted minimum height overlaps the previous chip', () => {
    const result = layoutLanes([
      timed('anchor', minutes(22, 20), minutes(24)),
      timed('early-a', minutes(22, 30), minutes(22, 35)),
      timed('early-b', minutes(22, 30), minutes(22, 35)),
      timed('hidden-a', minutes(23, 21), minutes(23, 25)),
      timed('hidden-b', minutes(23, 59), minutes(24)),
    ], 2);
    expect(result.mores.map((more) => ({ id: more.id, startMin: more.startMin, endMin: more.endMin, blocks: ids(more.blocks) }))).toEqual([
      { id: 'early-a:more:1350', startMin: 1350, endMin: 1370, blocks: ['early-a', 'early-b'] },
      { id: 'hidden-a:more:1401', startMin: 1401, endMin: 1440, blocks: ['hidden-a', 'hidden-b'] },
    ]);
  });

  it('does not split cards that visually touch at the same minute', () => {
    const { placed } = layoutLanes([
      timed('first', minutes(10), minutes(10, 20)),
      timed('second', minutes(10, 20), minutes(10, 40)),
    ], 8);
    expect(laneOf(placed, 'first')).toMatchObject({ lane: 0, laneCount: 1, left: 0, width: 1 });
    expect(laneOf(placed, 'second')).toMatchObject({ lane: 0, laneCount: 1, left: 0, width: 1 });
    expect(laneOf(placed, 'first').groupKey).not.toBe(laneOf(placed, 'second').groupKey);
  });

  it('keeps lanes stable when completion status changes', () => {
    const rows = (status: Task['status']) => [
      timed('open', minutes(10), minutes(11)),
      timed('shut', minutes(10), minutes(12), status),
    ];
    const before = layoutLanes(rows('todo'), 8);
    const after = layoutLanes(rows('done'), 8);
    expect(after.placed.map((item) => ({ id: item.block.task.id, lane: item.lane, width: item.width }))).toEqual(before.placed.map((item) => ({ id: item.block.task.id, lane: item.lane, width: item.width })));
    expect(laneOf(after.placed, 'shut')).toMatchObject({ lane: 0, width: 1 / 2 });
    expect(laneOf(after.placed, 'open')).toMatchObject({ lane: 1, width: 1 / 2 });
    const only = layoutLanes([timed('open', minutes(10), minutes(11))], 8);
    expect(only.placed[0]).toMatchObject({ lane: 0, laneCount: 1, width: 1 });
  });

  it('keeps parents, children and siblings adjacent before unrelated tasks', () => {
    const rows = [
      timed('other', minutes(10), minutes(11)),
      timed('child-b', minutes(10), minutes(11), 'done', undefined, { parentId: 'parent', sortOrder: 1 }),
      timed('grandchild', minutes(10), minutes(11), 'todo', undefined, { parentId: 'child-a', sortOrder: 0 }),
      timed('parent', minutes(10), minutes(12), 'done'),
      timed('child-a', minutes(10), minutes(11), 'todo', undefined, { parentId: 'parent', sortOrder: 0 }),
    ];
    const { placed, mores } = layoutLanes(rows, 8);
    expect(mores).toEqual([]);
    expect(ids(placed.map((item) => item.block))).toEqual(['parent', 'child-a', 'grandchild', 'child-b', 'other']);
    expect(laneOf(placed, 'parent').laneCount).toBe(5);
  });

  it('keeps visible siblings together when their parent is absent', () => {
    const { placed } = layoutLanes([
      timed('z-other', minutes(10), minutes(11)),
      timed('b-child', minutes(10), minutes(11), 'todo', undefined, { parentId: 'missing', sortOrder: 1 }),
      timed('a-child', minutes(10), minutes(11), 'todo', undefined, { parentId: 'missing', sortOrder: 0 }),
    ], 8);
    expect(ids(placed.map((item) => item.block))).toEqual(['a-child', 'b-child', 'z-other']);
  });

  it('applies a valid manual order only to its exact overlap group', () => {
    const rows = [
      timed('a', minutes(10), minutes(11)),
      timed('b', minutes(10), minutes(11)),
      timed('c', minutes(10), minutes(11)),
    ];
    const group = [...rows].sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id));
    const key = laneGroupKey(group);
    expect(key).toBe('2026-10-17:600:a,b,c');
    const manual = layoutLanes(rows, 8, { manualOrders: { [key]: ['c', 'a', 'b'] } });
    expect(ids(manual.placed.map((item) => item.block))).toEqual(['c', 'a', 'b']);
    const changedGroup = layoutLanes(rows.slice(0, 2), 8, { manualOrders: { [key]: ['c', 'a', 'b'] } });
    expect(ids(changedGroup.placed.map((item) => item.block))).toEqual(['a', 'b']);
  });

  it('does not open an extra lane for completed tasks', () => {
    const { placed } = layoutLanes([
      timed('a', minutes(9), minutes(10)),
      timed('c', minutes(9, 30), minutes(11)),
      timed('b', minutes(10), minutes(11), 'done'),
    ], 8);
    expect(laneOf(placed, 'a').lane).toBe(0);
    expect(laneOf(placed, 'c').lane).toBe(1);
    expect(laneOf(placed, 'b')).toMatchObject({ lane: 0, laneCount: 2, width: 1 / 2 });
  });

  it('reuses two lanes when a manual order reverses a chronological chain', () => {
    const rows = [
      timed('a', minutes(10), minutes(11)),
      timed('b', minutes(10, 30), minutes(11, 30)),
      timed('c', minutes(11), minutes(12)),
    ];
    const result = layoutLanes(rows, 2, { manualOrders: { [laneGroupKey(rows)]: ['c', 'b', 'a'] } });
    expect(result.mores).toEqual([]);
    expect(result.placed).toHaveLength(3);
    expect(laneOf(result.placed, 'c')).toMatchObject({ lane: 0, laneCount: 2 });
    expect(laneOf(result.placed, 'a').lane).toBe(0);
    expect(laneOf(result.placed, 'b').lane).toBe(1);
    expect(sameLaneOverlap(result.placed)).toBe(false);
  });

  it('reuses lanes when family order puts a later parent before an earlier child', () => {
    const rows = [
      timed('child', minutes(10), minutes(11), 'todo', undefined, { parentId: 'parent' }),
      timed('other', minutes(10, 30), minutes(11, 30)),
      timed('parent', minutes(11), minutes(12)),
    ];
    const result = layoutLanes(rows, 2);
    expect(result.mores).toEqual([]);
    expect(result.placed).toHaveLength(3);
    expect(laneOf(result.placed, 'parent')).toMatchObject({ lane: 0, laneCount: 2 });
    expect(laneOf(result.placed, 'child').lane).toBe(0);
    expect(sameLaneOverlap(result.placed)).toBe(false);
  });

  it('does not grow a block into a free neighboring lane', () => {
    const { placed } = layoutLanes([
      timed('a', minutes(9), minutes(10)),
      timed('b', minutes(9, 30), minutes(11)),
    ], 8);
    expect(laneOf(placed, 'a')).toMatchObject({ lane: 0, laneCount: 2, left: 0, width: 1 / 2 });
    expect(laneOf(placed, 'b')).toMatchObject({ lane: 1, laneCount: 2, left: 1 / 2, width: 1 / 2 });
  });

  it('folds lanes past the cap into a +N chip and splits that chip across visual footprint gaps', () => {
    const packed = layoutLanes([
      timed('a', minutes(10), minutes(11)),
      timed('b', minutes(10), minutes(11)),
      timed('c', minutes(10), minutes(11)),
    ], 2);
    expect(packed.placed).toHaveLength(1);
    expect(laneOf(packed.placed, 'a')).toMatchObject({ lane: 0, laneCount: 2, left: 0, width: 1 / 2 });
    expect(packed.mores).toHaveLength(1);
    expect(packed.mores[0]).toMatchObject({ id: 'b:more:600', startMin: 600, endMin: 660, left: 1 / 2, width: 1 / 2 });
    expect(ids(packed.mores[0].blocks)).toEqual(['b', 'c']);

    const gapped = layoutLanes([
      timed('long', minutes(9), minutes(12)),
      timed('a', minutes(9), minutes(9, 30)),
      timed('b', minutes(9), minutes(9, 30)),
      timed('c', minutes(11), minutes(11, 30)),
    ], 2);
    expect(ids(gapped.placed.map((item) => item.block))).toEqual(['long']);
    expect(gapped.mores.map((more) => ({ id: more.id, startMin: more.startMin, endMin: more.endMin, blocks: ids(more.blocks) }))).toEqual([
      { id: 'a:more:540', startMin: 540, endMin: 570, blocks: ['a', 'b'] },
      { id: 'c:more:660', startMin: 660, endMin: 690, blocks: ['c'] },
    ]);

    const shorts = layoutLanes([
      timed('anchor', minutes(10), minutes(11)),
      timed('s1', minutes(10), minutes(10, 10)),
      timed('s2', minutes(10, 20), minutes(10, 40)),
    ], 2);
    expect(shorts.mores).toEqual([]);
    expect(laneOf(shorts.placed, 'anchor')).toMatchObject({ lane: 0, laneCount: 2 });
    expect(laneOf(shorts.placed, 's1').lane).toBe(1);
    expect(laneOf(shorts.placed, 's2').lane).toBe(1);
  });

  it('expands +N chip footprints to their minimum height so adjacent chips never overlap visually', () => {
    const result = layoutLanes([
      timed('anchor', minutes(10), minutes(13)),
      timed('m1', minutes(10), minutes(10, 5)),
      timed('m2', minutes(10), minutes(10, 5)),
      timed('m3', minutes(12), minutes(12, 5)),
    ], 2);
    expect(ids(result.placed.map((item) => item.block))).toEqual(['anchor']);
    expect(result.mores.map((more) => ({ id: more.id, startMin: more.startMin, endMin: more.endMin, blocks: ids(more.blocks) }))).toEqual([
      { id: 'm1:more:600', startMin: 600, endMin: 620, blocks: ['m1', 'm2'] },
      { id: 'm3:more:720', startMin: 720, endMin: 740, blocks: ['m3'] },
    ]);
  });

  it('keeps a cross-group midnight +N off the previous full-width card without inflating short cards', () => {
    const blocks = [
      timed('previous', minutes(23, 24), minutes(23, 41)),
      timed('tiny-a', minutes(23, 44), minutes(23, 45)),
      timed('tiny-b', minutes(23, 44), minutes(23, 45)),
      timed('tiny-c', minutes(23, 44), minutes(23, 45)),
    ];
    expect(blocks.slice(1).map(planCardHeight)).toEqual([20, 20, 20]);
    const result = layoutLanes(blocks, 2);
    expect(renderedCollisions(result)).toEqual([]);
    expect(laneOf(result.placed, 'previous')).toMatchObject({ lane: 0, laneCount: 2, left: 0, width: 1 / 2 });
    const visibleTiny = result.placed.filter((item) => item.block.task.id.startsWith('tiny-'));
    expect(ids(visibleTiny.map((item) => item.block))).toEqual(['tiny-a']);
    expect(visibleTiny[0]).toMatchObject({ lane: 0, laneCount: 2, left: 0, width: 1 / 2 });
    expect(result.mores).toHaveLength(1);
    expect(result.mores[0]).toMatchObject({ startMin: 1420, endMin: 1440, left: 1 / 2, width: 1 / 2 });
    expect(ids(result.mores[0].blocks)).toEqual(['tiny-b', 'tiny-c']);
    expect(laneMoreHeight(result.mores[0].endMin - result.mores[0].startMin)).toBe(24);
  });

  it('keeps a daytime +N off the next full-width task without inflating short cards', () => {
    const blocks = [
      timed('tiny-a', minutes(10), minutes(10, 1)),
      timed('tiny-b', minutes(10), minutes(10, 1)),
      timed('tiny-c', minutes(10), minutes(10, 1)),
      timed('next', minutes(10, 18), minutes(10, 40)),
    ];
    expect(blocks.slice(0, 3).map(planCardHeight)).toEqual([20, 20, 20]);
    const result = layoutLanes(blocks, 2);
    expect(renderedCollisions(result)).toEqual([]);
    expect(laneOf(result.placed, 'next')).toMatchObject({ lane: 0, laneCount: 2, left: 0, width: 1 / 2 });
    expect(ids(result.placed.filter((item) => item.block.task.id.startsWith('tiny-')).map((item) => item.block))).toEqual(['tiny-a']);
    expect(result.mores).toHaveLength(1);
    expect(result.mores[0]).toMatchObject({ startMin: 600, endMin: 620, left: 1 / 2, width: 1 / 2 });
    expect(ids(result.mores[0].blocks)).toEqual(['tiny-b', 'tiny-c']);
  });

  it('merges colliding daytime and midnight +N footprints from neighboring groups', () => {
    const daytime = layoutLanes([
      timed('a1', minutes(10), minutes(10, 1)),
      timed('a2', minutes(10), minutes(10, 1)),
      timed('a3', minutes(10), minutes(10, 1)),
      timed('b1', minutes(10, 18), minutes(10, 19)),
      timed('b2', minutes(10, 18), minutes(10, 19)),
      timed('b3', minutes(10, 18), minutes(10, 19)),
    ], 2);
    expect(renderedCollisions(daytime)).toEqual([]);
    expect(daytime.mores).toHaveLength(1);
    expect(ids(daytime.mores[0].blocks)).toEqual(['a2', 'a3', 'b2', 'b3']);
    expect(daytime.mores[0]).toMatchObject({ startMin: 600, left: 1 / 2, width: 1 / 2 });

    const midnight = layoutLanes([
      timed('a1', minutes(23, 21), minutes(23, 22)),
      timed('a2', minutes(23, 21), minutes(23, 22)),
      timed('a3', minutes(23, 21), minutes(23, 22)),
      timed('b1', minutes(23, 59), minutes(24)),
      timed('b2', minutes(23, 59), minutes(24)),
      timed('b3', minutes(23, 59), minutes(24)),
    ], 2);
    expect(renderedCollisions(midnight)).toEqual([]);
    expect(midnight.mores).toHaveLength(1);
    expect(ids(midnight.mores[0].blocks)).toEqual(['a2', 'a3', 'b2', 'b3']);
    expect(midnight.mores[0]).toMatchObject({ startMin: 1401, endMin: 1440, left: 1 / 2, width: 1 / 2 });
    expect(ids(midnight.placed.map((item) => item.block))).toEqual(['a1', 'b1']);
  });

  it('keeps full-width cards when a +N footprint only touches the neighbor at the boundary', () => {
    const midnight = layoutLanes([
      timed('previous', minutes(23, 20), minutes(23, 40)),
      timed('tiny-a', minutes(23, 44), minutes(23, 45)),
      timed('tiny-b', minutes(23, 44), minutes(23, 45)),
      timed('tiny-c', minutes(23, 44), minutes(23, 45)),
    ], 2);
    expect(renderedCollisions(midnight)).toEqual([]);
    expect(laneOf(midnight.placed, 'previous')).toMatchObject({ lane: 0, laneCount: 1, left: 0, width: 1 });
    expect(midnight.mores).toHaveLength(1);
    expect(midnight.mores[0].startMin).toBe(1420);

    const daytime = layoutLanes([
      timed('tiny-a', minutes(10), minutes(10, 1)),
      timed('tiny-b', minutes(10), minutes(10, 1)),
      timed('tiny-c', minutes(10), minutes(10, 1)),
      timed('next', minutes(10, 20), minutes(10, 40)),
    ], 2);
    expect(renderedCollisions(daytime)).toEqual([]);
    expect(laneOf(daytime.placed, 'next')).toMatchObject({ lane: 0, laneCount: 1, left: 0, width: 1 });
    expect(daytime.mores).toHaveLength(1);
    expect(daytime.mores[0].endMin).toBe(620);
  });

  it('keeps a pinned task visible and applies manual lane order when a cross-group +N expands the group', () => {
    const blocks = [
      timed('previous', minutes(23, 24), minutes(23, 41)),
      timed('tiny-a', minutes(23, 44), minutes(23, 45)),
      timed('tiny-b', minutes(23, 44), minutes(23, 45)),
      timed('tiny-c', minutes(23, 44), minutes(23, 45)),
    ];
    const pinned = layoutLanes(blocks, 2, { pinnedTaskId: 'tiny-c' });
    expect(renderedCollisions(pinned)).toEqual([]);
    expect(laneOf(pinned.placed, 'previous')).toMatchObject({ lane: 0, laneCount: 2 });
    expect(laneOf(pinned.placed, 'tiny-c')).toMatchObject({ lane: 0, laneCount: 2 });
    expect(ids(pinned.mores[0].blocks)).toEqual(['tiny-a', 'tiny-b']);

    const key = laneGroupKey([...blocks].sort((a, b) => a.startMin - b.startMin || a.task.id.localeCompare(b.task.id)));
    const reordered = layoutLanes(blocks, 2, { manualOrders: { [key]: ['previous', 'tiny-c', 'tiny-b', 'tiny-a'] } });
    expect(renderedCollisions(reordered)).toEqual([]);
    expect(ids(reordered.placed.filter((item) => item.block.task.id.startsWith('tiny-')).map((item) => item.block))).toEqual(['tiny-c']);
    expect(ids(reordered.mores[0].blocks)).toEqual(['tiny-a', 'tiny-b']);
  });

  it('keeps a saved subgroup order when narrowing merges that group under a neighboring card', () => {
    const blocks = [
      timed('previous', minutes(23, 24), minutes(23, 41)),
      timed('a', minutes(23, 44), minutes(23, 45)),
      timed('b', minutes(23, 44), minutes(23, 45)),
      timed('c', minutes(23, 44), minutes(23, 45)),
    ];
    const wide = layoutLanes(blocks, 3);
    const subgroupKey = laneOf(wide.placed, 'a').groupKey;
    expect(subgroupKey).toBe(laneOf(wide.placed, 'c').groupKey);
    expect(laneOf(wide.placed, 'previous').groupKey).not.toBe(subgroupKey);
    const manualOrders = { [subgroupKey]: ['c', 'b', 'a'] };
    const wideOrdered = layoutLanes(blocks, 3, { manualOrders });
    expect(ids(wideOrdered.placed.filter((item) => item.block.task.id !== 'previous').map((item) => item.block))).toEqual(['c', 'b', 'a']);
    const narrow = layoutLanes(blocks, 2, { manualOrders });
    expect(renderedCollisions(narrow)).toEqual([]);
    expect(ids(narrow.placed.filter((item) => item.block.task.id !== 'previous').map((item) => item.block))).toEqual(['c']);
    const wideAgain = layoutLanes(blocks, 3, { manualOrders });
    expect(ids(wideAgain.placed.filter((item) => item.block.task.id !== 'previous').map((item) => item.block))).toEqual(['c', 'b', 'a']);
    const mergedKey = laneGroupKey([...blocks].sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id)));
    const mergedWins = layoutLanes(blocks, 2, { manualOrders: { ...manualOrders, [mergedKey]: ['previous', 'a', 'b', 'c'] } });
    expect(ids(mergedWins.placed.filter((item) => item.block.task.id !== 'previous').map((item) => item.block))).toEqual(['a']);
  });

  it('does not reuse a stored subgroup order when a new task joins the overlap group without a +N merge', () => {
    const previous = [
      timed('a', minutes(10), minutes(11)),
      timed('b', minutes(10), minutes(11)),
    ];
    const storedKey = laneGroupKey([...previous].sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id)));
    const rows = [...previous, timed('c', minutes(10), minutes(11))];
    const wide = layoutLanes(rows, 8, { manualOrders: { [storedKey]: ['b', 'a'] } });
    expect(wide.mores).toEqual([]);
    expect(new Set(wide.placed.map((item) => item.groupKey)).size).toBe(1);
    expect(ids(wide.placed.map((item) => item.block))).toEqual(['a', 'b', 'c']);
  });

  it('swaps a pinned task out of +N and changes the +N count', () => {
    const rows = [
      timed('a', minutes(10), minutes(11)),
      timed('b', minutes(10), minutes(11)),
      timed('c', minutes(10), minutes(11)),
    ];
    const folded = layoutLanes(rows, 2);
    expect(ids(folded.mores[0].blocks)).toEqual(['b', 'c']);
    const pinned = layoutLanes(rows, 2, { pinnedTaskId: 'c' });
    expect(laneOf(pinned.placed, 'c')).toMatchObject({ lane: 0, laneCount: 2 });
    expect(ids(pinned.mores[0].blocks)).toEqual(['a', 'b']);
    expect(pinned.mores[0].blocks.some((block) => block.task.id === 'c')).toBe(false);

    const chain = [
      timed('a', minutes(9), minutes(12)),
      timed('b', minutes(9), minutes(10)),
      timed('d', minutes(9), minutes(10)),
      timed('c', minutes(11), minutes(12)),
    ];
    expect(layoutLanes(chain, 2).mores.map((more) => more.blocks.length)).toEqual([2, 1]);
    const swapped = layoutLanes(chain, 2, { pinnedTaskId: 'c' });
    expect(ids(swapped.placed.map((item) => item.block))).toEqual(['c']);
    expect(swapped.mores.map((more) => more.blocks.length)).toEqual([3]);
    expect(ids(swapped.mores[0].blocks)).toEqual(['a', 'b', 'd']);

    const visible = layoutLanes([
      timed('a', minutes(10), minutes(11)),
      timed('b', minutes(10), minutes(12), 'done'),
    ], 2, { pinnedTaskId: 'b' });
    expect(laneOf(visible.placed, 'b').lane).toBe(0);
    expect(visible.mores).toEqual([]);
  });

  it('ignores a saved manual order once visual footprints split its old group', () => {
    const rows = [
      timed('bath', minutes(22, 32), minutes(22, 52)),
      timed('review', minutes(23), minutes(24)),
    ];
    const legacyKey = '2026-10-17:1352:bath,review';
    const { placed } = layoutLanes(rows, 8, { manualOrders: { [legacyKey]: ['review', 'bath'] } });
    expect(ids(placed.map((item) => item.block))).toEqual(['bath', 'review']);
    expect(laneOf(placed, 'bath')).toMatchObject({ lane: 0, laneCount: 1, width: 1 });
    expect(laneOf(placed, 'review')).toMatchObject({ lane: 0, laneCount: 1, width: 1 });
  });

  it('computes lane group drag spans from the same visual footprint including minimum heights and midnight upward fitting', () => {
    const rows = [
      timed('point', minutes(10), minutes(10)),
      timed('short', minutes(10, 24), minutes(10, 25)),
      timed('midnight', minutes(23, 59), minutes(24)),
    ];
    const placed = layoutLanes(rows, 8).placed;
    const spans = laneGroupSpans(placed);
    expect(spans.get(laneOf(placed, 'midnight').groupKey)).toEqual({ startMin: 1440 - 20 / 1.2, endMin: 1440 });
    expect(spans.get(laneOf(placed, 'point').groupKey)).toEqual({ startMin: 600, endMin: 600 + 28 / 1.2 });
    expect(spans.get(laneOf(placed, 'short').groupKey)).toEqual({ startMin: 624, endMin: 624 + 20 / 1.2 });
  });

  it('gives an overlapping point its own lane', () => {
    const point = task('point', '2026-10-11T23:00', null);
    const range = task('range', '2026-10-11T23:00', '2026-10-12T01:00');
    const { placed } = layoutLanes(layoutTimed([point, range], '2026-10-11'), 8);
    expect(placed).toHaveLength(2);
    expect(new Set(placed.map((item) => item.lane)).size).toBe(2);
    expect(placed.every((item) => item.laneCount === 2)).toBe(true);
    expect(laneOf(placed, 'point').block).toMatchObject({ startMin: 1380, endMin: 1380, point: true });
  });

  it('places the post-midnight slice at minute 0 and keeps the following point in its own group', () => {
    const rows = [
      task('overnight', '2026-10-17T23:00', '2026-10-18T01:00'),
      task('point', '2026-10-18T00:30', null),
      task('later', '2026-10-18T01:00', null),
    ];
    const { placed, mores } = layoutLanes(layoutTimed(rows, '2026-10-18'), 8);
    expect(mores).toEqual([]);
    expect(laneOf(placed, 'overnight').block).toMatchObject({ startMin: 0, endMin: 60, startsHere: false, endsHere: true });
    expect(laneOf(placed, 'overnight').lane).toBe(0);
    expect(laneOf(placed, 'point')).toMatchObject({ lane: 1, laneCount: 2 });
    expect(laneOf(placed, 'point').block.point).toBe(true);
    expect(laneOf(placed, 'later')).toMatchObject({ lane: 0, laneCount: 1, width: 1 });
    expect(laneOf(placed, 'later').block.startMin).toBe(60);
  });

  it('keeps lane count within max concurrency and never overlaps a lane', () => {
    const rand = mulberry32(20261020);
    const spans = [0, 10, 20, 30, 45, 60, 90, 120];
    let sawOverlap = false;
    for (let trial = 0; trial < 40; trial += 1) {
      const count = 1 + Math.floor(rand() * 10);
      const blocks = Array.from({ length: count }, (_, index) => {
        const startMin = Math.floor(rand() * 46) * 30;
        const endMin = Math.min(1440, startMin + spans[Math.floor(rand() * spans.length)]);
        return timed(String.fromCharCode(97 + index), startMin, endMin, rand() < 0.25 ? 'done' : 'todo');
      });
      const concurrent = maxConcurrent(blocks);
      if (concurrent > 1) sawOverlap = true;
      for (const maxLanes of [2, 8]) {
        const pinnedTaskId = blocks[Math.floor(rand() * blocks.length)].task.id;
        const manualOrders = Object.fromEntries(layoutLanes(blocks, 8).placed.map((item) => [item.groupKey, [...item.groupTaskIds].reverse()]));
        for (const opts of [undefined, { pinnedTaskId }, { manualOrders }, { pinnedTaskId, manualOrders }] as const) {
          const result = layoutLanes(blocks, maxLanes, opts);
          expect(coveredIds(result)).toEqual(blocks.map((block) => block.id).sort());
          expect(sortedPlaced(result.placed)).toBe(true);
          for (const item of result.placed) {
            expect(item.laneCount).toBeLessThanOrEqual(concurrent);
            expect(item.laneCount).toBeGreaterThan(0);
            expect(item.left).toBeCloseTo(item.lane / item.laneCount);
            expect(item.width).toBeCloseTo(1 / item.laneCount);
          }
          if (result.mores.length === 0 && blocks.length > 0) expect(Math.max(...result.placed.map((item) => item.laneCount))).toBe(concurrent);
          expect(sameLaneOverlap(result.placed)).toBe(false);
          expect(renderedCollisions(result)).toEqual([]);
          if (opts && 'pinnedTaskId' in opts) expect(result.placed.some((item) => item.block.task.id === pinnedTaskId)).toBe(true);
        }
      }
    }
    expect(sawOverlap).toBe(true);
  });
});

function renderedCollisions(result: { placed: LanePlacement[]; mores: LaneMore[] }, dayEndMin = 1440) {
  const items = [
    ...result.placed.map((item) => {
      const interval = planCardInterval(item.block, dayEndMin);
      return { name: `card:${item.block.task.id}`, startMin: interval.startMin, endMin: interval.endMin, left: item.left, right: item.left + item.width };
    }),
    ...result.mores.map((more) => ({ name: `more:${more.id}`, startMin: more.startMin, endMin: more.endMin, left: more.left, right: more.left + more.width })),
  ];
  const hits: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (a.startMin < b.endMin && b.startMin < a.endMin && a.left < b.right - 1e-9 && b.left < a.right - 1e-9) hits.push(`${a.name}×${b.name}`);
    }
  }
  return hits;
}
function coveredIds(result: { placed: LanePlacement[]; mores: LaneMore[] }) {
  return [...result.placed.map((item) => item.block.id), ...result.mores.flatMap((more) => more.blocks.map((block) => block.id))].sort();
}
function sortedPlaced(placed: LanePlacement[]) {
  for (let index = 1; index < placed.length; index += 1) {
    const previous = placed[index - 1];
    const current = placed[index];
    if (previous.block.startMin > current.block.startMin) return false;
    if (previous.block.startMin === current.block.startMin && previous.lane > current.lane) return false;
  }
  return true;
}
function visualInterval(block: TimedBlock) {
  const heightMinutes = block.point ? 28 / 1.2 : Math.max(20 / 1.2, block.endMin - block.startMin);
  const endMin = Math.min(block.startMin + heightMinutes, 1440);
  return { startMin: endMin - heightMinutes, endMin };
}
function sameLaneOverlap(placed: LanePlacement[]) {
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      if (placed[i].lane !== placed[j].lane) continue;
      const a = visualInterval(placed[i].block);
      const b = visualInterval(placed[j].block);
      if (a.startMin < b.endMin && b.startMin < a.endMin) return true;
    }
  }
  return false;
}
function maxConcurrent(blocks: TimedBlock[]) {
  const events = blocks.flatMap((block) => {
    const interval = visualInterval(block);
    return [{ t: interval.startMin, d: 1 }, { t: interval.endMin, d: -1 }];
  });
  events.sort((a, b) => a.t - b.t || a.d - b.d);
  let current = 0;
  let max = 0;
  for (const event of events) {
    current += event.d;
    if (current > max) max = current;
  }
  return max;
}
function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
