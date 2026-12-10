import { personalStore } from '../infrastructure/prisma.js';

/**
 * Which of the given work-memory IDs the work assistant may read right now in one list: the conditions
 * of the pool `selectWorkMemory` reads from, checked by ID. Evidence and shadow records are taken beside
 * a request that may be older than the moment of writing, so they never name a memory that was retired
 * or moved out of reach in the meantime.
 *
 * One indexed read for any number of IDs. Nothing is read, and nothing is readable, for another
 * assistant or when the caller does not say which list it is.
 */
export async function readableWorkMemoryIds(identityId: string, topicId: string | null | undefined, ids: readonly string[]): Promise<Set<string>> {
  const wanted = [...new Set(ids)];
  if (identityId !== 'work' || topicId === undefined || !wanted.length) return new Set();
  const list = topicId?.trim() || null;
  const rows = await personalStore.memory.findMany({
    where: { id: { in: wanted }, identityId: 'work', status: 'active', OR: [{ topicId: null }, ...(list ? [{ topicId: list }] : [])] },
    select: { id: true },
  });
  return new Set(rows.map((row) => row.id));
}
