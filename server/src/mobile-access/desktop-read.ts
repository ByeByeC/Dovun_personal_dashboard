import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { decodeMobileRequest, mobileError, mobileResponseSchema, MAX_MOBILE_FRAME_BYTES } from './protocol.js';
import type { Device } from './trust-store.js';

const projection = { id: true, topicId: true, title: true, status: true, revision: true, dueDate: true, scheduledStart: true, scheduledEnd: true } as const;
function task(row: Prisma.TaskGetPayload<{ select: typeof projection }>) {
  return { id: row.id, listId: row.topicId ?? 'inbox', title: row.title, completed: row.status === 'done', revision: row.revision,
    ...(row.dueDate && { dueDate: row.dueDate }),
    ...(row.scheduledStart && { scheduledStart: row.scheduledStart }),
    ...(row.scheduledEnd && { scheduledEnd: row.scheduledEnd }),
  };
}

export async function validLists(lists: string[]) {
  const ids = lists.filter(id => id !== 'inbox');
  return ids.length === 0 || ids.length === await prisma.topic.count({ where: { id: { in: ids }, archivedAt: null } });
}

// Compare only the public projection. A change to an unshared list, a
// document or a global sequence number cannot produce a phone notification.
export async function listFingerprint(listId: string, device: Readonly<Device>) {
  if (!device.lists.includes(listId)) return null;
  const topicId = listId === 'inbox' ? null : listId;
  const topic = topicId === null ? { name: '' } : await prisma.topic.findFirst({
    where: { id: topicId, archivedAt: null }, select: { name: true },
  });
  if (!topic) return null;
  const rows = await prisma.task.findMany({
    where: { topicId, deletedAt: null }, orderBy: { id: 'asc' }, select: projection,
  });
  return createHash('sha256').update(JSON.stringify([topic.name, rows.map(task)])).digest('hex');
}

// Do not reuse the owner query or hand a mobile peer an Actor. Every path starts
// with the attached grant, including search and pagination. No document joins.
export async function readMobileFrame(frame: string, device: Readonly<Device>) {
  const request = decodeMobileRequest(frame);
  if (request.op === 'error') return request;
  const { requestId, v } = request;
  const denied = mobileError('NOT_ALLOWED', requestId);
  if (request.op === 'task.read') {
    const visible: Prisma.TaskWhereInput[] = [
      { topicId: { in: device.lists.filter(id => id !== 'inbox') }, topic: { archivedAt: null } },
    ];
    if (device.lists.includes('inbox')) visible.push({ topicId: null });
    const row = await prisma.task.findFirst({
      where: { id: request.taskId, deletedAt: null, OR: visible }, select: projection,
    });
    if (!row) return denied;
    const parsed = mobileResponseSchema.safeParse({ v, requestId, op: 'task.result', task: task(row) });
    return parsed.success ? parsed.data : denied;
  }
  if (request.op !== 'tasks.list' || !device.lists.includes(request.listId)) return denied;
  const listId = request.listId;
  return prisma.$transaction(async tx => {
    const topicId = listId === 'inbox' ? null : listId;
    const topic = topicId === null ? { name: '' } : await tx.topic.findFirst({
      where: { id: topicId, archivedAt: null }, select: { name: true },
    });
    if (!topic) return denied;
    const rows = await tx.task.findMany({
      where: { topicId, deletedAt: null, ...(request.afterId ? { id: { gt: request.afterId } } : {}),
        ...(request.query ? { title: { contains: request.query } } : {}) },
      orderBy: { id: 'asc' }, take: 9, select: projection,
    });
    const tasks = rows.slice(0, 8).map(task);
    do {
      const page = { v, requestId, op: 'tasks.page', listId, name: topic.name, tasks,
        next: tasks.length < rows.length ? tasks[tasks.length - 1].id : null };
      if (Buffer.byteLength(JSON.stringify(page)) <= MAX_MOBILE_FRAME_BYTES) {
        const result = mobileResponseSchema.safeParse(page);
        return result.success ? result.data : denied;
      }
      tasks.pop();
    } while (tasks.length);
    return mobileError('FRAME_TOO_LARGE', requestId);
  });
}
