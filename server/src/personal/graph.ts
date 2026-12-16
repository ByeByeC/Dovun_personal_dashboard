// 个人时间线上的实体（统一图谱，工作项 #128）。个人事实没有标签和双链，第一个实体只能由所有者手工建立；
// 之后事实正文里精确出现实体本名或别名，就确定性地生成一条提及边，来源是这条事实的编号和版本。
// 这些函数只管数据，不注册命令；命令在 application/memory-graph/commands.ts，全部只对所有者开放。

import { Prisma, type PrismaClient } from '@prisma/client';
import { GRAPH_ALGORITHM, SUPPORTING_SOURCES, memoryEvidence, normalizeName, readGraphEvidence } from '../application/memory-graph/model.js';
import { loadDenials } from '../application/memory-graph/denial.js';

type Db = Prisma.TransactionClient | PrismaClient;
export type PersonalName = { entityId: string; name: string; normalized: string; kind: 'name' | 'alias' };

/** 本时间线上此刻对个人视角有效的证据版本：有效个人事实的编号和版本。 */
async function personalEvidenceVersions(db: Db, timelineId: string, ids: readonly string[]) {
  if (!ids.length) return new Map<string, number>();
  const rows = await db.$queryRaw<Array<{ id: string; revision: number }>>`
    SELECT m.id, m.revision FROM PersonalFactAccess a JOIN Memory m ON m.id = a.memoryId
    WHERE a.timelineId = ${timelineId} AND m.identity_id = 'personal' AND m.status = 'active' AND m.id IN (${Prisma.join([...new Set(ids)])})`;
  const versions = new Map(rows.map((row) => [row.id, row.revision]));
  const denied = await loadDenials(db, rows.map((row) => row.id));
  for (const denial of denied) if (denial.audience === null && denial.revision >= (versions.get(denial.memoryId) ?? Infinity)) versions.delete(denial.memoryId);
  return versions;
}

/** 个人视角此刻看得到的名称：有效实体的本名，以及证据为空或全部可读的别名。 */
export async function personalNames(db: Db, timelineId: string): Promise<PersonalName[]> {
  const all = await db.entity.findMany({ where: { timelineId, state: { in: ['active', 'merged'] } }, select: { id: true, name: true, displayName: true, state: true, mergedIntoId: true } });
  // 并入同一时间线里仍有效实体的，折叠到幸存者；并入工作实体（在个人视角里看不到）的，按被隐藏的一侧从未存在处理，保持原名。
  const activeInTimeline = new Set(all.filter((entity) => entity.state === 'active').map((entity) => entity.id));
  const entities = all.filter((entity) => entity.state === 'active' || !entity.mergedIntoId || !activeInTimeline.has(entity.mergedIntoId));
  const aliases = entities.length ? await db.entityAlias.findMany({ where: { entityId: { in: entities.map((entity) => entity.id) }, state: 'active', sourceType: { in: [...SUPPORTING_SOURCES] } } }) : [];
  const versions = await personalEvidenceVersions(db, timelineId, aliases.flatMap((alias) => readGraphEvidence(alias.evidence).map((ref) => ref.id)));
  const names: PersonalName[] = entities.map((entity) => ({ entityId: entity.id, name: entity.displayName ?? entity.name, normalized: normalizeName(entity.displayName ?? entity.name), kind: 'name' as const }));
  for (const alias of aliases) {
    const refs = readGraphEvidence(alias.evidence);
    // 没有证据的别名跟着实体走（所有者刚建的）；有证据的必须全部读得到，跨域带来的别名不进个人视角。
    if (refs.length && !refs.every((ref) => versions.get(ref.id) === ref.revision)) continue;
    names.push({ entityId: alias.entityId, name: alias.alias, normalized: alias.normalized, kind: 'alias' });
  }
  return names.filter((item) => item.normalized.length > 0);
}

/** 一条个人事实应当带的提及边：正文里精确出现的有效名称 → 实体。退役的事实不带任何边。 */
function desiredMentions(memory: { content: string; status: string }, names: PersonalName[]) {
  const text = normalizeName(memory.content);
  const desired = new Set<string>();
  if (memory.status === 'active') for (const item of names) if (text.includes(item.normalized)) desired.add(item.entityId);
  return desired;
}

/** 个人事实写入或更正后调用。重跑结果相同；版本变化时同一条边换成新版本的证据。 */
export async function syncPersonalMentions(tx: Db, input: { timelineId: string; memory: { id: string; revision: number; content: string; status: string }; now?: string }) {
  const names = await personalNames(tx, input.timelineId);
  const desired = desiredMentions(input.memory, names);
  const entityIds = (await tx.entity.findMany({ where: { timelineId: input.timelineId }, select: { id: true } })).map((entity) => entity.id);
  const existing = entityIds.length ? await tx.graphLink.findMany({ where: { fromType: 'memory', fromId: input.memory.id, toType: 'entity', toId: { in: entityIds }, relation: 'mentions' } }) : [];
  const timestamp = input.now ?? new Date().toISOString();
  const source = { sourceType: 'derived', verification: 'not_required', verifiedScope: null, evidence: JSON.stringify(memoryEvidence({ id: input.memory.id, revision: input.memory.revision, content: input.memory.content })), algorithm: GRAPH_ALGORITHM };
  for (const link of existing) {
    if (!desired.has(link.toId)) await tx.graphLink.delete({ where: { id: link.id } });
    else if (link.sourceType === 'legacy' || link.sourceType === 'derived') {
      const [ref] = readGraphEvidence(link.evidence);
      if (link.sourceType === 'legacy' || !ref || ref.revision !== input.memory.revision) await tx.graphLink.update({ where: { id: link.id }, data: { ...source, revision: { increment: 1 } } });
    }
  }
  const have = new Set(existing.filter((link) => desired.has(link.toId)).map((link) => link.toId));
  for (const entityId of desired) if (!have.has(entityId)) await tx.graphLink.create({ data: { topicId: null, fromType: 'memory', fromId: input.memory.id, toType: 'entity', toId: entityId, relation: 'mentions', createdAt: timestamp, ...source } });
}

/** 实体新建、改名、别名变化、合并或撤销之后调用：整条时间线的有效事实重算提及边。 */
export async function syncTimelineMentions(tx: Db, timelineId: string) {
  const facts = await tx.$queryRaw<Array<{ id: string; revision: number; content: string; status: string }>>`
    SELECT m.id, m.revision, m.content, m.status FROM PersonalFactAccess a JOIN Memory m ON m.id = a.memoryId
    WHERE a.timelineId = ${timelineId} AND m.identity_id = 'personal'`;
  const names = await personalNames(tx, timelineId);
  const timestamp = new Date().toISOString();
  const entityIds = (await tx.entity.findMany({ where: { timelineId }, select: { id: true } })).map((entity) => entity.id);
  const existing = facts.length && entityIds.length ? await tx.graphLink.findMany({ where: { fromType: 'memory', fromId: { in: facts.map((fact) => fact.id) }, toType: 'entity', toId: { in: entityIds }, relation: 'mentions' } }) : [];
  const byMemory = new Map(existing.map((link) => [`${link.fromId}:${link.toId}`, link]));
  for (const fact of facts) {
    const desired = desiredMentions(fact, names);
    for (const link of existing.filter((item) => item.fromId === fact.id)) if (!desired.has(link.toId)) await tx.graphLink.delete({ where: { id: link.id } });
    const evidence = JSON.stringify(memoryEvidence({ id: fact.id, revision: fact.revision, content: fact.content }));
    for (const entityId of desired) {
      const link = byMemory.get(`${fact.id}:${entityId}`);
      if (!link) await tx.graphLink.create({ data: { topicId: null, fromType: 'memory', fromId: fact.id, toType: 'entity', toId: entityId, relation: 'mentions', createdAt: timestamp, sourceType: 'derived', verification: 'not_required', verifiedScope: null, evidence, algorithm: GRAPH_ALGORITHM } });
      else if ((link.sourceType === 'legacy' || link.sourceType === 'derived') && link.evidence !== evidence) await tx.graphLink.update({ where: { id: link.id }, data: { sourceType: 'derived', verification: 'not_required', evidence, algorithm: GRAPH_ALGORITHM, revision: { increment: 1 } } });
    }
  }
}
