import type { Task } from './api.js';
import { addMinutes, minutesBetween } from './schedule.js';

type Interval = Pick<Task, 'id' | 'scheduledStart' | 'scheduledEnd' | 'status' | 'title'>;

// Only suggest moving a bounded interval. A point, an all-day entry and a finished
// task don't reserve time here. Preserve the user's day and the exact duration.
export function planOverlap(task: Interval, others: readonly Interval[]) {
  const { scheduledStart: start, scheduledEnd: end } = task;
  if (!start || !end || task.status === 'done' || start >= end) return;
  const duration = minutesBetween(start, end);
  if (!Number.isFinite(duration) || duration <= 0) return;
  const intervals = others
    .filter(
      (other) =>
        other.id !== task.id &&
        other.status !== 'done' &&
        other.scheduledStart &&
        other.scheduledEnd &&
        other.scheduledStart < other.scheduledEnd &&
        other.scheduledEnd > start,
    )
    .sort((a, b) => a.scheduledStart!.localeCompare(b.scheduledStart!));
  let free = start;
  let conflict: Interval | undefined;
  for (const other of intervals) {
    if (other.scheduledStart! >= addMinutes(free, duration)) break;
    conflict ??= other;
    if (other.scheduledEnd! > free) free = other.scheduledEnd!;
  }
  if (!conflict) return;
  const finish = addMinutes(free, duration);
  return {
    conflict,
    move:
      finish.slice(0, 10) === start.slice(0, 10)
        ? { dueDate: start.slice(0, 10), scheduledStart: free, scheduledEnd: finish }
        : null,
  };
}
