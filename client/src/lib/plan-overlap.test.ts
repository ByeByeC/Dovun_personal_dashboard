import { describe, expect, it } from 'vitest';
import { planOverlap } from './plan-overlap.js';

const time = (t: string) => '2026-10-12T' + t;
function slot(id: string, from: string, to: string) {
  return { id, title: id, scheduledStart: time(from), scheduledEnd: time(to), status: 'todo' as const };
}
describe('可选的时间冲突提示', () => {
  const task = slot('a', '14:00', '14:30');
  it('不改变当前写入，跳过连续占用及短空档，精确保留时长', () => {
    const other = slot('b', '13:50', '14:12');
    expect(planOverlap(task, [slot('e', '15:30', '16:00'), slot('c', '14:16', '14:47'), other, task])).toEqual({
      conflict: other,
      move: { dueDate: '2026-10-12', scheduledStart: time('14:47'), scheduledEnd: time('15:17') },
    });
    expect(task.scheduledStart).toBe(time('14:00'));
  });
  it('忽略相接、已完成、全天、时间点及自身', () => {
    const t = slot('b', '14:00', '14:20');
    expect(
      planOverlap(task, [
        task,
        slot('c', '13:00', '14:00'),
        slot('d', '14:30', '15:00'),
        { ...t, status: 'done' },
        { ...t, scheduledEnd: null },
        { ...t, scheduledStart: null, scheduledEnd: null },
      ]),
    ).toBeUndefined();
  });
  it('不把安排悄悄挪到第二天', () => {
    expect(planOverlap(task, [slot('b', '14:15', '23:50')])?.move).toBeNull();
  });
});
