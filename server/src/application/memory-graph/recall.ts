// 召回扩展（方案第五节「召回链路」）：第一步与图谱搜索共用——文本归一化，在读者可见的名称和别名上做精确匹配。
// 唯一命中才扩展；同名无法判定时一个都不扩展，走字面排序。没有命中时调用方拿到的查询与原来完全相同。
// 出站请求里不出现任何实体引用：扩展的产物只是追加到查询里的实体本名，以及沿提及边纳入排序的记忆编号。

import { Prisma, type PrismaClient } from '@prisma/client';
import { personalStore } from '../../infrastructure/prisma.js';
import { activeSyncBinding } from '../sync-replica.js';
import { memoryGraphEnabled } from './flag.js';
import { SUPPORTING_SOURCES, normalizeName } from './model.js';
import { tokens } from '../../personal/store.js';

type Db = Prisma.TransactionClient | PrismaClient;
/** 别名至少两个字；单字名称几乎命中所有问题，不参与扩展。 */
const MIN_NAME_LENGTH = 2;

/** 实体扩展是否可用：开关打开，且这台设备不是已绑定的副本（绑定后记忆的权威在 Hub，本机离线或在线都不扩展）。 */
export function graphRecallAvailable(): boolean {
  return memoryGraphEnabled() && !activeSyncBinding();
}

export type QueryExpansion = { terms: string[]; entityIds: string[]; linkedIds: string[]; reads: number };

/** 按匹配到的字符串归并目标：同一个字符串指向多个实体时视为无法判定，不扩展。 */
function resolveHits(hits: Array<{ matched: string; entityId: string }>): string[] {
  const targets = new Map<string, Set<string>>();
  for (const hit of hits) { const set = targets.get(hit.matched) ?? new Set<string>(); set.add(hit.entityId); targets.set(hit.matched, set); }
  const expanded = new Set<string>();
  for (const set of targets.values()) if (set.size === 1) expanded.add([...set][0]);
  return [...expanded];
}

/**
 * 工作助手：收集箱加当前清单内、此刻可读的实体本名和别名里，在问题里精确出现的。
 * 两次索引读：实体连同它沿 label / mentions 边取出的可读记忆一次，别名连同它的证据可读性一次。
 */
export async function expandWorkQuery(input: { topicId: string | null; userText: string }, db: Db = personalStore): Promise<QueryExpansion> {
  const question = normalizeName(input.userText);
  const topicId = input.topicId ?? '';
  const entities = await db.$queryRaw<Array<{ id: string; name: string; displayName: string | null; state: string; mergedIntoId: string | null; linked: string | null }>>`
    SELECT e.id, e.name, e.displayName, e.state, e.mergedIntoId,
      (SELECT group_concat(l.fromId) FROM GraphLink l JOIN Memory m ON m.id = l.fromId
        WHERE l.toType = 'entity' AND l.toId = e.id AND l.relation IN ('label', 'mentions') AND l.sourceType IN ('derived', 'confirmed')
          AND m.identity_id = 'work' AND m.status = 'active' AND (m.topicId IS NULL OR m.topicId = ${topicId})
          AND json_extract(l.evidence, '$[0].revision') = m.revision
          AND NOT EXISTS (SELECT 1 FROM MemoryGraphDenial d WHERE d.memoryId = m.id AND d.revision >= m.revision AND (d.audience IS NULL OR d.audience = 'work'))
      ) AS linked
    FROM Entity e
    WHERE e.timelineId IS NULL AND (e.topicId IS NULL OR e.topicId = ${topicId})
      AND (e.state = 'active' OR (e.state = 'merged' AND NOT EXISTS (
        SELECT 1 FROM Entity t WHERE t.id = e.mergedIntoId AND t.timelineId IS NULL AND t.state = 'active' AND (t.topicId IS NULL OR t.topicId = ${topicId})
      )))`;
  const aliases = await db.$queryRaw<Array<{ entityId: string; alias: string; normalized: string; evidence: string; unreadable: number | bigint }>>`
    SELECT a.entityId, a.alias, a.normalized, a.evidence,
      (SELECT count(*) FROM json_each(a.evidence) x WHERE NOT (
        (json_extract(x.value, '$.type') = 'memory' AND EXISTS (
          SELECT 1 FROM Memory m WHERE m.id = json_extract(x.value, '$.id') AND m.revision = json_extract(x.value, '$.revision')
            AND m.status = 'active'
            AND ((m.identity_id = 'work' AND (m.topicId IS NULL OR m.topicId = ${topicId}))
              OR (m.identity_id = 'personal' AND EXISTS (SELECT 1 FROM PersonalFactAccess pa WHERE pa.memoryId = m.id AND pa.work = 1)))
            AND NOT EXISTS (SELECT 1 FROM MemoryGraphDenial d WHERE d.memoryId = m.id AND d.revision >= m.revision AND (d.audience IS NULL OR d.audience = 'work'))
        ))
        OR (json_extract(x.value, '$.type') = 'entity' AND EXISTS (
          SELECT 1 FROM Entity e WHERE e.id = json_extract(x.value, '$.id') AND e.timelineId IS NULL
            AND (e.topicId IS NULL OR e.topicId = ${topicId}) AND e.state IN ('active', 'merged')
        ))
      )) AS unreadable
    FROM EntityAlias a
    WHERE a.state = 'active' AND a.sourceType IN (${Prisma.join([...SUPPORTING_SOURCES])})
      AND a.entityId IN (SELECT e.id FROM Entity e WHERE e.timelineId IS NULL AND (e.topicId IS NULL OR e.topicId = ${topicId})
        AND (e.state = 'active' OR (e.state = 'merged' AND NOT EXISTS (
          SELECT 1 FROM Entity t WHERE t.id = e.mergedIntoId AND t.timelineId IS NULL AND t.state = 'active' AND (t.topicId IS NULL OR t.topicId = ${topicId})
        ))))
      AND (
        a.sourceType <> 'confirmed'
        OR EXISTS (SELECT 1 FROM json_each(a.evidence) x WHERE json_extract(x.value, '$.type') = 'entity')
        OR EXISTS (
          SELECT 1 FROM change_records c JOIN Entity src ON src.id = c.entity_id
          WHERE c.entity_type = 'entity' AND c.operation = 'merge'
            AND CASE WHEN json_valid(c.after_snapshot) THEN json_extract(c.after_snapshot, '$.aliasId') END = a.id
            AND src.timelineId IS NULL AND (src.topicId IS NULL OR src.topicId = ${topicId}) AND src.state IN ('active', 'merged')
        )
      )`;
  const reads = 2;
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  const hits: Array<{ matched: string; entityId: string }> = [];
  for (const entity of entities) {
    const name = normalizeName(entity.displayName ?? entity.name);
    if (name.length >= MIN_NAME_LENGTH && question.includes(name)) hits.push({ matched: name, entityId: entity.id });
  }
  for (const alias of aliases) {
    // 有证据的别名要全部证据此刻可读；没有证据的别名跟着实体走（实体已在可读范围内）。
    if (Number(alias.unreadable) > 0 || alias.normalized.length < MIN_NAME_LENGTH || !question.includes(alias.normalized)) continue;
    hits.push({ matched: alias.normalized, entityId: alias.entityId });
  }
  // 归并：幸存者也在这个范围里时，扩展用的是幸存者的本名；否则被并入的实体保持自己。
  const displayOf = (id: string) => {
    let entity = byId.get(id); const seen = new Set([id]);
    while (entity?.state === 'merged' && entity.mergedIntoId && byId.has(entity.mergedIntoId) && !seen.has(entity.mergedIntoId)) { seen.add(entity.mergedIntoId); entity = byId.get(entity.mergedIntoId); }
    return entity?.id ?? id;
  };
  const folded = hits.map((hit) => ({ matched: hit.matched, entityId: displayOf(hit.entityId) }));
  const entityIds = resolveHits(folded);
  const terms = entityIds.flatMap((id) => {
    const entity = byId.get(id)!;
    const name = normalizeName(entity.displayName ?? entity.name);
    // 本名已经在问题里，再追加一次只会重复计分。
    return name.length && !question.includes(name) ? [entity.displayName ?? entity.name] : [];
  });
  // 沿实体的 label / mentions 边取出的记忆：被并入的实体和幸存者算同一个显示节点。
  const linkedIds = [...new Set(entities.filter((entity) => entityIds.includes(displayOf(entity.id))).flatMap((entity) => (entity.linked ?? '').split(',').filter(Boolean)))];
  return { terms: [...new Set(terms)], entityIds, linkedIds, reads };
}

export type PersonalExpansion = { words: string[]; entityIds: string[]; reads: number };

/**
 * 个人助手：时间线上有效的实体本名和别名里，在问题里精确出现的。两次索引读：实体连同它的提及边一次，别名连同证据可读性一次。
 * 证据只认本时间线上此刻有效的个人事实。
 */
export async function expandPersonalQuery(tx: Db, input: { timelineId: string; question: string }): Promise<PersonalExpansion> {
  const question = normalizeName(input.question);
  const entities = await tx.$queryRaw<Array<{ id: string; name: string; displayName: string | null; state: string; mergedIntoId: string | null }>>`
    SELECT e.id, e.name, e.displayName, e.state, e.mergedIntoId FROM Entity e
    WHERE e.timelineId = ${input.timelineId}
      AND (e.state = 'active' OR (e.state = 'merged' AND NOT EXISTS (
        SELECT 1 FROM Entity t WHERE t.id = e.mergedIntoId AND t.timelineId = ${input.timelineId} AND t.state = 'active'
      )))`;
  const aliases = await tx.$queryRaw<Array<{ entityId: string; alias: string; normalized: string; unreadable: number | bigint }>>`
    SELECT a.entityId, a.alias, a.normalized,
      (SELECT count(*) FROM json_each(a.evidence) x WHERE NOT (
        (json_extract(x.value, '$.type') = 'memory' AND EXISTS (
          SELECT 1 FROM PersonalFactAccess pa JOIN Memory m ON m.id = pa.memoryId
          WHERE pa.timelineId = ${input.timelineId} AND m.identity_id = 'personal' AND m.status = 'active'
            AND m.id = json_extract(x.value, '$.id') AND m.revision = json_extract(x.value, '$.revision')
            AND NOT EXISTS (SELECT 1 FROM MemoryGraphDenial d WHERE d.memoryId = m.id AND d.revision >= m.revision AND d.audience IS NULL)
        ))
        OR (json_extract(x.value, '$.type') = 'entity' AND EXISTS (
          SELECT 1 FROM Entity e WHERE e.id = json_extract(x.value, '$.id') AND e.timelineId = ${input.timelineId} AND e.state IN ('active', 'merged')
        ))
      )) AS unreadable
    FROM EntityAlias a
    WHERE a.state = 'active' AND a.sourceType IN (${Prisma.join([...SUPPORTING_SOURCES])})
      AND a.entityId IN (SELECT e.id FROM Entity e WHERE e.timelineId = ${input.timelineId}
        AND (e.state = 'active' OR (e.state = 'merged' AND NOT EXISTS (
          SELECT 1 FROM Entity t WHERE t.id = e.mergedIntoId AND t.timelineId = ${input.timelineId} AND t.state = 'active'
        ))))
      AND (
        a.sourceType <> 'confirmed'
        OR EXISTS (SELECT 1 FROM json_each(a.evidence) x WHERE json_extract(x.value, '$.type') = 'entity')
        OR EXISTS (
          SELECT 1 FROM change_records c JOIN Entity src ON src.id = c.entity_id
          WHERE c.entity_type = 'entity' AND c.operation = 'merge'
            AND CASE WHEN json_valid(c.after_snapshot) THEN json_extract(c.after_snapshot, '$.aliasId') END = a.id
            AND src.timelineId = ${input.timelineId} AND src.state IN ('active', 'merged')
        )
      )`;
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  const hits: Array<{ matched: string; entityId: string }> = [];
  for (const entity of entities) {
    const name = normalizeName(entity.displayName ?? entity.name);
    if (name.length >= MIN_NAME_LENGTH && question.includes(name)) hits.push({ matched: name, entityId: entity.id });
  }
  for (const alias of aliases) if (Number(alias.unreadable) === 0 && alias.normalized.length >= MIN_NAME_LENGTH && question.includes(alias.normalized)) hits.push({ matched: alias.normalized, entityId: alias.entityId });
  const displayOf = (id: string) => {
    let entity = byId.get(id); const seen = new Set([id]);
    while (entity?.state === 'merged' && entity.mergedIntoId && byId.has(entity.mergedIntoId) && !seen.has(entity.mergedIntoId)) { seen.add(entity.mergedIntoId); entity = byId.get(entity.mergedIntoId); }
    return entity?.id ?? id;
  };
  const folded = hits.map((hit) => ({ matched: hit.matched, entityId: displayOf(hit.entityId) }));
  const entityIds = resolveHits(folded);
  const words = entityIds.flatMap((id) => { const entity = byId.get(id)!; return tokens(entity.displayName ?? entity.name).filter((word) => word.length > 1); });
  return { words: [...new Set(words)], entityIds, reads: 2 };
}
