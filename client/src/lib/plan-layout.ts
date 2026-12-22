import type { TimedBlock } from './schedule.js';
import { planMinutePx } from './plan-time-bands.js';

export const laneMinPx = 56;
export const planCardMinHeight = 20;
export const planPointCardHeight = 28;
export const laneMoreMinHeight = 24;
export const planDayMinutes = 24 * 60;

/** How many lanes fit in `widthPx`, including the "+N" lane. Never below `floor`. */
export function laneCap(widthPx: number, minPx = laneMinPx, floor = 2) {
  const base = Number.isFinite(floor) ? floor : 2;
  if (!Number.isFinite(widthPx) || !Number.isFinite(minPx) || minPx <= 0 || widthPx <= 0) return base;
  return Math.max(base, Math.floor(widthPx / minPx));
}

export type LanePlacement = { block: TimedBlock; lane: number; laneCount: number; left: number; width: number; groupKey: string; groupTaskIds: string[] };
/** One "+N" chip. `startMin`/`endMin` are its actual visual minutes inside the day, including minimum height and upward fitting. */
export type LaneMore = { id: string; startMin: number; endMin: number; left: number; width: number; blocks: TimedBlock[] };

type Slot = { block: TimedBlock; lane: number };
type CardGeometry = Pick<TimedBlock, 'startMin' | 'endMin' | 'point'>;
export type PlanVisualInterval = { startMin: number; endMin: number };

/** Density tier shared by rendering and layout so both read the same duration boundaries. */
export function planCardTier(block: CardGeometry) {
  const minutes = block.endMin - block.startMin;
  return block.point ? 'point' : minutes <= 18 ? 'micro' : minutes <= 35 ? 'compact' : 'normal';
}
/** Actual card height in pixels: normal tasks follow duration; ultra-short and start-only tasks keep their minimum heights. */
export function planCardHeight(block: CardGeometry) {
  return block.point ? planPointCardHeight : Math.max(planCardMinHeight, (block.endMin - block.startMin) * planMinutePx);
}
/** Fit an element's height inside the day by moving it upward at the bottom edge, matching the drawn `top` clamp. */
function clampVisualInterval(startMin: number, heightPx: number, dayEndMin: number): PlanVisualInterval {
  const heightMinutes = heightPx / planMinutePx;
  const endMin = Math.min(startMin + heightMinutes, dayEndMin);
  return { startMin: endMin - heightMinutes, endMin };
}
/** Shared visual interval of a card: minimum height plus upward containment at the day's bottom edge, exact for touching ordinary tasks. */
export function planCardInterval(block: CardGeometry, dayEndMin = planDayMinutes): PlanVisualInterval {
  if (!block.point) {
    const durationHeight = (block.endMin - block.startMin) * planMinutePx;
    if (durationHeight >= planCardMinHeight && block.endMin <= dayEndMin) {
      return { startMin: block.startMin, endMin: block.endMin };
    }
  }
  return clampVisualInterval(block.startMin, planCardHeight(block), dayEndMin);
}
/** "+N" chip height in pixels; its visual span already includes this minimum. */
export function laneMoreHeight(spanMinutes: number) {
  return Math.max(laneMoreMinHeight, spanMinutes * planMinutePx);
}
function laneMoreInterval(blocks: readonly CardGeometry[], dayEndMin = planDayMinutes): PlanVisualInterval {
  let startMin = Number.POSITIVE_INFINITY;
  let endMin = Number.NEGATIVE_INFINITY;
  for (const block of blocks) {
    const interval = planCardInterval(block, dayEndMin);
    startMin = Math.min(startMin, interval.startMin);
    endMin = Math.max(endMin, interval.endMin);
  }
  return clampVisualInterval(startMin, laneMoreHeight(endMin - startMin), dayEndMin);
}
function overlaps(a: TimedBlock, b: TimedBlock, dayEndMin: number) {
  const aInterval = planCardInterval(a, dayEndMin);
  const bInterval = planCardInterval(b, dayEndMin);
  return aInterval.startMin < bInterval.endMin && bInterval.startMin < aInterval.endMin;
}
/** Visible minutes each lane group covers, including minimum height and upward fitting, for horizontal drag grouping. */
export function laneGroupSpans(placed: readonly Pick<LanePlacement, 'block' | 'groupKey'>[], dayEndMin = planDayMinutes) {
  const spans = new Map<string, { startMin: number; endMin: number }>();
  for (const item of placed) {
    const interval = planCardInterval(item.block, dayEndMin);
    const span = spans.get(item.groupKey);
    spans.set(item.groupKey, span
      ? { startMin: Math.min(span.startMin, interval.startMin), endMin: Math.max(span.endMin, interval.endMin) }
      : interval);
  }
  return spans;
}
/** layoutTimed ids look like `${taskId}:${yyyy-mm-dd}`. More ids drop that day suffix. */
function dayAgnosticBlockId(block: TimedBlock) {
  return block.id.replace(/:\d{4}-\d{2}-\d{2}$/, '');
}
function byStart(a: TimedBlock, b: TimedBlock) {
  return a.startMin - b.startMin || (b.endMin - b.startMin) - (a.endMin - a.startMin) || a.id.localeCompare(b.id);
}
/** Overlap grouping and lane allocation follow the same visual starts that are drawn. */
function byVisualStart(dayEndMin: number) {
  return (a: TimedBlock, b: TimedBlock) => {
    const aStart = planCardInterval(a, dayEndMin).startMin;
    const bStart = planCardInterval(b, dayEndMin).startMin;
    return aStart - bStart || byStart(a, b);
  };
}
function bySibling(a: TimedBlock, b: TimedBlock) {
  const aOrder = a.task.sortOrder ?? Number.POSITIVE_INFINITY;
  const bOrder = b.task.sortOrder ?? Number.POSITIVE_INFINITY;
  return aOrder - bOrder || byStart(a, b);
}
/** Group visible branches under their nearest visible root or missing parent. */
function familyKey(block: TimedBlock, visible: Map<string, TimedBlock>) {
  let current = block;
  const seen = new Set<string>();
  while (!seen.has(current.task.id)) {
    seen.add(current.task.id);
    const parentId = current.task.parentId;
    if (!parentId) return `task:${current.task.id}`;
    const parent = visible.get(parentId);
    if (!parent) return `parent:${parentId}`;
    current = parent;
  }
  return `task:${block.task.id}`;
}
/** Keep parents next to children without changing the chronological overlap groups. */
function byFamily(group: TimedBlock[]) {
  const visible = new Map(group.map((block) => [block.task.id, block]));
  const families = new Map<string, TimedBlock[]>();
  for (const block of group) {
    const key = familyKey(block, visible);
    const family = families.get(key) ?? [];
    family.push(block);
    families.set(key, family);
  }
  const orderedFamilies = [...families.entries()].map(([key, blocks]) => {
    const children = new Map<string | null, TimedBlock[]>();
    const roots: TimedBlock[] = [];
    for (const block of blocks) {
      const parentId = block.task.parentId;
      if (parentId && visible.has(parentId)) {
        const siblings = children.get(parentId) ?? [];
        siblings.push(block);
        children.set(parentId, siblings);
      } else roots.push(block);
    }
    const flattened: TimedBlock[] = [];
    const visit = (block: TimedBlock) => {
      flattened.push(block);
      for (const child of (children.get(block.task.id) ?? []).sort(bySibling)) visit(child);
    };
    for (const root of roots.sort(bySibling)) visit(root);
    return { key, blocks, flattened };
  });
  orderedFamilies.sort((a, b) => {
    const aFirst = [...a.blocks].sort(byStart)[0];
    const bFirst = [...b.blocks].sort(byStart)[0];
    return byStart(aFirst, bFirst) || a.key.localeCompare(b.key);
  });
  return orderedFamilies.flatMap((family) => family.flattened);
}
/** Date, group start and exact membership scope a saved order to one overlap group. */
export function laneGroupKey(group: TimedBlock[]) {
  if (!group.length) return '';
  const day = /:(\d{4}-\d{2}-\d{2})$/.exec(group[0].id)?.[1] ?? '';
  const ids = group.map((block) => block.task.id).sort();
  return `${day}:${group[0].startMin}:${ids.join(',')}`;
}
function permutation(blocks: TimedBlock[], order: readonly string[] | undefined) {
  if (!order || order.length !== blocks.length) return null;
  const visible = new Map(blocks.map((block) => [block.task.id, block]));
  if (new Set(order).size !== order.length || order.some((id) => !visible.has(id))) return null;
  return order.map((id) => visible.get(id)!);
}
/**
 * Exact saved order for this overlap group wins.
 * Orders passed in are only the explicit orders of groups that this +N collision merge
 * actually folded in, including groups from earlier merge steps. They are written back
 * into the family-order slots. Callers that are not merging pass none, so a new member
 * invalidates a stored subset instead of scanning historical keys.
 */
function applyManualOrder(group: TimedBlock[], order: readonly string[] | undefined, inheritedOrders: readonly (readonly string[])[] = []) {
  const fallback = byFamily(group);
  const exact = permutation(fallback, order);
  if (exact) return exact;
  if (!inheritedOrders.length) return fallback;
  const byId = new Map(fallback.map((block) => [block.task.id, block]));
  const subsets = inheritedOrders
    .filter((ids) => permutation(ids.map((id) => byId.get(id)!).filter(Boolean), ids))
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  const result = [...fallback];
  const used = new Set<string>();
  for (const ids of subsets) {
    if (ids.some((id) => used.has(id) || !byId.has(id))) continue;
    const positions: number[] = [];
    result.forEach((block, index) => { if (ids.includes(block.task.id)) positions.push(index); });
    ids.forEach((id, index) => {
      result[positions[index]] = byId.get(id)!;
      used.add(id);
    });
  }
  return result;
}
function maxConcurrency(group: TimedBlock[], dayEndMin: number) {
  const events: { t: number; d: number }[] = [];
  for (const block of group) {
    const interval = planCardInterval(block, dayEndMin);
    events.push({ t: interval.startMin, d: 1 }, { t: interval.endMin, d: -1 });
  }
  events.sort((a, b) => a.t - b.t || a.d - b.d);
  let current = 0;
  let max = 0;
  for (const event of events) {
    current += event.d;
    if (current > max) max = current;
  }
  return max;
}
/** Allocate chronologically to preserve max concurrency, then order whole lanes by display preference. */
function assignLanes(group: TimedBlock[], dayEndMin: number): Slot[] {
  const preference = new Map(group.map((block, index) => [block.task.id, index]));
  const chronological = [...group].sort((a, b) => {
    const aStart = planCardInterval(a, dayEndMin).startMin;
    const bStart = planCardInterval(b, dayEndMin).startMin;
    return aStart - bStart || a.startMin - b.startMin || preference.get(a.task.id)! - preference.get(b.task.id)!;
  });
  const laneEnds = Array.from({ length: maxConcurrency(group, dayEndMin) }, () => -1);
  const slots: Slot[] = [];
  for (const block of chronological) {
    const interval = planCardInterval(block, dayEndMin);
    const lane = laneEnds.findIndex((end) => end <= interval.startMin);
    laneEnds[lane] = interval.endMin;
    slots.push({ block, lane });
  }
  // A later task may rank first after a horizontal move. Move its entire lane
  // rather than treating earlier tasks as if they followed it in time.
  const lanePriority = laneEnds.map(() => Number.POSITIVE_INFINITY);
  for (const slot of slots) lanePriority[slot.lane] = Math.min(lanePriority[slot.lane], preference.get(slot.block.task.id)!);
  const laneOrder = lanePriority.map((_, lane) => lane).sort((a, b) => lanePriority[a] - lanePriority[b]);
  const laneIndex = new Map(laneOrder.map((lane, index) => [lane, index]));
  return slots.map((slot) => ({ ...slot, lane: laneIndex.get(slot.lane)! })).sort((a, b) => preference.get(a.block.task.id)! - preference.get(b.block.task.id)!);
}
/** Keep the dragged block mounted: if it would fall into "+N", swap it with the overlapping block on the last visible lane. */
function keepPinnedVisible(slots: Slot[], maxLanes: number, pinnedTaskId: string | undefined, dayEndMin: number) {
  if (!pinnedTaskId || maxLanes < 2) return;
  const laneCount = slots.reduce((max, slot) => Math.max(max, slot.lane + 1), 0);
  if (laneCount <= maxLanes) return;
  const pinned = slots.find((slot) => slot.block.task.id === pinnedTaskId);
  if (!pinned || pinned.lane < maxLanes - 1) return;
  const visibleLane = maxLanes - 2;
  const from = pinned.lane;
  const displaced = slots.filter((slot) => slot.lane === visibleLane && overlaps(slot.block, pinned.block, dayEndMin));
  pinned.lane = visibleLane;
  for (const slot of displaced) slot.lane = from;
}
/** Hidden tasks on the last lane and beyond become "+N" chips, split where their visual intervals leave a gap. */
function collapse(slots: Slot[], maxLanes: number, groupKey: string, dayEndMin: number): { placed: LanePlacement[]; mores: LaneMore[] } {
  const laneCount = slots.reduce((max, slot) => Math.max(max, slot.lane + 1), 0);
  const overflow = laneCount > maxLanes;
  const denom = overflow ? maxLanes : laneCount;
  const placed: LanePlacement[] = [];
  const hidden: TimedBlock[] = [];
  const groupTaskIds = slots.map((slot) => slot.block.task.id);
  for (const slot of slots) {
    if (!overflow || slot.lane < maxLanes - 1) placed.push({ block: slot.block, lane: slot.lane, laneCount: denom, left: slot.lane / denom, width: 1 / denom, groupKey, groupTaskIds: [...groupTaskIds] });
    else hidden.push(slot.block);
  }
  const mores: LaneMore[] = [];
  hidden.sort(byVisualStart(dayEndMin));
  for (const block of hidden) {
    const blockChip = laneMoreInterval([block], dayEndMin);
    const current = mores[mores.length - 1];
    if (!current || blockChip.startMin >= current.endMin) {
      mores.push({ id: `${dayAgnosticBlockId(block)}:more:${block.startMin}`, startMin: blockChip.startMin, endMin: blockChip.endMin, left: (maxLanes - 1) / denom, width: 1 / denom, blocks: [block] });
      continue;
    }
    current.blocks.push(block);
    const merged = laneMoreInterval(current.blocks, dayEndMin);
    current.startMin = merged.startMin;
    current.endMin = merged.endMin;
  }
  for (const more of mores) {
    more.blocks.sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id));
    const first = more.blocks[0];
    more.id = `${dayAgnosticBlockId(first)}:more:${first.startMin}`;
  }
  return { placed, mores };
}
type GroupLayout = { placed: LanePlacement[]; mores: LaneMore[] };
type GroupState = GroupLayout & { blocks: TimedBlock[]; carriedOrders: readonly (readonly string[])[] };
/** Layout one overlap group. `inheritedOrders` is empty unless this call is a +N collision merge. */
function layoutGroup(blocks: TimedBlock[], cap: number, opts: { pinnedTaskId?: string; manualOrders?: Readonly<Record<string, readonly string[]>> } | undefined, dayEndMin: number, inheritedOrders: readonly (readonly string[])[] = []): GroupState {
  const groupKey = laneGroupKey(blocks);
  const exact = opts?.manualOrders?.[groupKey];
  const ordered = applyManualOrder(blocks, exact, inheritedOrders);
  const slots = assignLanes(ordered, dayEndMin);
  keepPinnedVisible(slots, cap, opts?.pinnedTaskId, dayEndMin);
  const own = permutation(blocks, exact)?.map((block) => block.task.id);
  return { blocks, carriedOrders: own ? [own, ...inheritedOrders] : [...inheritedOrders], ...collapse(slots, cap, groupKey, dayEndMin) };
}
/** First pair of different groups whose visible cards or +N chips actually intersect on both axes. */
function collidingGroups(states: readonly GroupState[], dayEndMin: number): readonly [number, number] | null {
  const spans = states.flatMap((state, group) => [
    ...state.placed.map((item) => {
      const interval = planCardInterval(item.block, dayEndMin);
      return { group, startMin: interval.startMin, endMin: interval.endMin, left: item.left, right: item.left + item.width };
    }),
    ...state.mores.map((more) => ({ group, startMin: more.startMin, endMin: more.endMin, left: more.left, right: more.left + more.width })),
  ]).sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  for (let i = 0; i < spans.length; i += 1) {
    const a = spans[i];
    for (let j = i + 1; j < spans.length && spans[j].startMin < a.endMin; j += 1) {
      const b = spans[j];
      if (a.group === b.group) continue;
      if (a.startMin < b.endMin && b.startMin < a.endMin && a.left < b.right - 1e-9 && b.left < a.right - 1e-9) return [a.group, b.group];
    }
  }
  return null;
}
export function layoutLanes(blocks: TimedBlock[], maxLanes: number, opts?: { pinnedTaskId?: string; manualOrders?: Readonly<Record<string, readonly string[]>>; dayEndMin?: number }): { placed: LanePlacement[]; mores: LaneMore[] } {
  const cap = Number.isFinite(maxLanes) ? Math.max(1, Math.floor(maxLanes)) : Number.POSITIVE_INFINITY;
  const dayEndMin = opts?.dayEndMin ?? planDayMinutes;
  const sorted = [...blocks].sort(byVisualStart(dayEndMin));
  const groups: TimedBlock[][] = [];
  let groupEnd = -1;
  for (const block of sorted) {
    const interval = planCardInterval(block, dayEndMin);
    if (!groups.length || interval.startMin >= groupEnd) { groups.push([]); groupEnd = -1; }
    groups[groups.length - 1].push(block);
    groupEnd = Math.max(groupEnd, interval.endMin);
  }
  for (const group of groups) group.sort(byStart);
  const states: GroupState[] = groups.map((group) => layoutGroup(group, cap, opts, dayEndMin));
  // A +N chip can expand beyond its group's card footprint (minimum height and midnight
  // upward fitting). Only when that real chip intersects another group's visible card or
  // chip do we widen the shared group so lane allocation keeps both reachable and apart.
  for (let collision = collidingGroups(states, dayEndMin); collision; collision = collidingGroups(states, dayEndMin)) {
    const first = Math.min(...collision);
    const second = Math.max(...collision);
    const merged = [...states[first].blocks, ...states[second].blocks].sort(byStart);
    const inherited = [...states[first].carriedOrders, ...states[second].carriedOrders];
    const next = layoutGroup(merged, cap, opts, dayEndMin, inherited);
    states.splice(second, 1);
    states.splice(first, 1, next);
  }
  const placed = states.flatMap((state) => state.placed);
  const mores = states.flatMap((state) => state.mores);
  placed.sort((a, b) => a.block.startMin - b.block.startMin || a.lane - b.lane || a.block.id.localeCompare(b.block.id));
  return { placed, mores };
}
