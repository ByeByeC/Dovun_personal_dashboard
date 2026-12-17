// 拒绝记录（方案补充条款 A2）：撤回、退役、硬删除都以「记忆编号 + 版本」登记。
// 回填、副本并入和图读取在用到一条记忆之前先比对拒绝记录，被拒版本一律丢弃。
// 已经出站的请求无法回收，这条记录只管之后的选择、显示和召回。

import { Prisma, type PrismaClient } from '@prisma/client';
import { denialId, type DenialReason } from './model.js';

type Db = Prisma.TransactionClient | PrismaClient;

/** 只追加。同一条拒绝重复登记时保持最早那条。 */
export async function recordDenial(tx: Db, input: { memoryId: string; revision: number; reason: DenialReason; audience?: 'work' | 'study' | null; now?: string }) {
  const id = denialId(input.memoryId, input.revision, input.reason, input.audience ?? null);
  if (await tx.memoryGraphDenial.findUnique({ where: { id } })) return;
  await tx.memoryGraphDenial.create({ data: { id, memoryId: input.memoryId, revision: input.revision, reason: input.reason, audience: input.audience ?? null, createdAt: input.now ?? new Date().toISOString() } });
}

export async function loadDenials(tx: Db, memoryIds: readonly string[]) {
  if (!memoryIds.length) return [];
  return tx.memoryGraphDenial.findMany({ where: { memoryId: { in: [...memoryIds] } }, select: { memoryId: true, revision: true, audience: true } });
}

/**
 * 硬删除一条记忆：清除行、版本、派生边、以它为证据的别名、个人授权行和个人主题状态里对它的引用，
 * 只留拒绝记录防止旧快照或回填把它带回来。产品里目前没有调用方，入口另行设计。
 */
export async function purgeMemory(tx: Db, memoryId: string, now = new Date().toISOString()) {
  const memory = await tx.memory.findUnique({ where: { id: memoryId }, select: { revision: true } });
  const revision = memory?.revision ?? 1;
  // 先登记再删除：中途失败时宁可多留一条拒绝记录，也不能让对象复活。
  await recordDenial(tx, { memoryId, revision, reason: 'delete', now });
  await tx.graphLink.deleteMany({ where: { OR: [{ fromType: 'memory', fromId: memoryId }, { toType: 'memory', toId: memoryId }] } });
  await tx.$executeRaw`DELETE FROM EntityAlias WHERE EXISTS (SELECT 1 FROM json_each(EntityAlias.evidence) e WHERE json_extract(e.value,'$.type')='memory' AND json_extract(e.value,'$.id')=${memoryId})`;
  await tx.$executeRaw`DELETE FROM GraphLink WHERE EXISTS (SELECT 1 FROM json_each(GraphLink.evidence) e WHERE json_extract(e.value,'$.type')='memory' AND json_extract(e.value,'$.id')=${memoryId})`;
  await tx.$executeRaw`DELETE FROM PersonalTopicState WHERE EXISTS (SELECT 1 FROM json_each(PersonalTopicState.factsJson) WHERE value=${memoryId})`;
  await tx.personalFactAccess.deleteMany({ where: { memoryId } });
  await tx.memoryVersion.deleteMany({ where: { memoryId } });
  await tx.memory.deleteMany({ where: { id: memoryId } });
  return { memoryId, revision };
}
