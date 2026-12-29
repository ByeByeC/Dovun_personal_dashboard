// Calendar calculations shared by the workspace and the standalone mobile page.
import type { Task } from './api.js';

export function addMinutes(value: string, minutes: number) {
  return new Date(Date.parse(`${value}:00Z`) + minutes * 60000).toISOString().slice(0, 16);
}
/** 任务落在哪一天：优先 scheduledStart 的日期，其次 dueDate，null 表示无归属 */
export function scheduleDateKey(task: Pick<Task, 'scheduledStart' | 'dueDate'>) {
  return task.scheduledStart ? task.scheduledStart.slice(0, 10) : task.dueDate ?? null;
}
export type Scheduled = Pick<Task, 'dueDate' | 'scheduledStart' | 'scheduledEnd'>;
export function scheduleLastDate(task: Scheduled) {
  return task.scheduledEnd ? addMinutes(task.scheduledEnd, -1).slice(0, 10) : scheduleDateKey(task);
}
export function occursOn(task: Scheduled, dateKey: string) {
  const first = scheduleDateKey(task);
  const last = scheduleLastDate(task);
  return Boolean(first && last && first <= dateKey && last >= dateKey);
}
