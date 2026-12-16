// 统一图谱的用户决议（方案第三节、补充条款 A1）：别名、合并、撤销、旧手工边的核验与拒绝、个人实体。
// 全部只对所有者本人的界面会话开放（ownerOnly）：助手和外部连接连提议都提不了，只能读到结果。
// 合并不新建混合范围：决议跑在所有者会话下，对两侧证据逐项走各自身份的读取校验，有一项读不到就整次失败，不写任何行。
// 合并不改写记忆行，不动标签，不动共享位；每个决议写一行变更记录，可撤销时比对当前版本。

import { z } from 'zod';
import { Prisma, type PrismaClient } from '@prisma/client';
import { jsonSchema } from '../command-catalog.js';
import { registerCommandHandler } from '../commands.js';
import { registerUndoHandler, type UndoRecord } from '../undo-registry.js';
import { recordChange, type MutationContext } from '../workspace-store.js';
import { assertOwner, type Actor } from '../security.js';
import { knowledgeFailure, knowledgeNow } from '../knowledge.js';
import { GRAPH_ALGORITHM, SUPPORTING_SOURCES, deniedBy, entityEvidenceRefList, entityEvidenceRefs, memoryEvidenceRefs, normalizeName, readGraphEvidence, personalTopicKey, type GraphEvidence, type MemoryGraphEvidence } from './model.js';
import { loadDenials } from './denial.js';
import { verifyManualLink } from './backfill.js';
import { currentOwnerTimeline } from '../../personal/store.js';
import { syncTimelineMentions } from '../../personal/graph.js';

type Db = Prisma.TransactionClient | PrismaClient;
type EntityRow = { id: string; topicKey: string; topicId: string | null; name: string; kind: string; description: string; revision: number; displayName: string | null; state: string; mergedIntoId: string | null; timelineId: string | null; createdAt: string; updatedAt: string };
type AliasRow = { id: string; entityId: string; alias: string; normalized: string; sourceType: string; evidence: string; state: string; algorithm: string | null; createdAt: string; updatedAt: string };

const failure = (code: string, message: string, status = 409) => knowledgeFailure(code, message, status);
const requireCurrentRevision = (expected: number | undefined, actual: number) => {
  if (!Number.isInteger(expected) || expected !== actual) throw failure('VERSION_CONFLICT', '内容已经变化，请刷新后重试');
};

const evidenceStale = () => failure('EVIDENCE_STALE', '支撑这个实体的记忆已经变化，请刷新后重试');

/** 实体此刻的证据快照：支撑它的 label / mentions 边各自登记的证据版本。边登记的证据格式不对或与来源不一致时直接判陈旧。 */
export async function entityEvidence(db: Db, entityId: string): Promise<GraphEvidence[]> {
  // 已并入它的实体算同一个节点：在合并后的节点上做决议，证据快照带上两侧。
  const members = [entityId, ...(await db.entity.findMany({ where: { state: 'merged', mergedIntoId: entityId }, select: { id: true } })).map((entity) => entity.id)];
  const links = await db.graphLink.findMany({ where: { fromType: 'memory', toType: 'entity', toId: { in: members }, relation: { in: ['label', 'mentions'] }, sourceType: { in: [...SUPPORTING_SOURCES] } }, select: { id: true, fromId: true, evidence: true } });
  const refs = new Map<string, MemoryGraphEvidence>();
  for (const link of links) {
    const registered = memoryEvidenceRefs(readGraphEvidence(link.evidence));
    // 派生边必须登记有效的来源版本；空证据（例如被拒版本或坏回填）不能支撑任何决议。
    if (!registered.length) throw evidenceStale();
    for (const ref of registered) {
      if (ref.id !== link.fromId) throw evidenceStale();
      const existing = refs.get(ref.id);
      if (existing && existing.revision !== ref.revision) throw evidenceStale();
      refs.set(ref.id, { type: 'memory', id: ref.id, revision: ref.revision });
    }
  }
  return [...refs.values()];
}

/**
 * 联合授权复核：每条登记的证据都按其自身范围重新读取——行存在、版本与登记一致、仍是有效状态、
 * 未被拒绝记录作废；个人事实还必须在当前所有者时间线的授权范围内。任何一条读不到就整次失败。
 * 命令事务跑在带个人记录拦截的客户端上，因此这里用原始查询按编号读状态和授权。
 */
export async function assertEvidenceCurrent(db: Db, refs: GraphEvidence[]) {
  if (!refs.length) return;
  const memoryRefs = memoryEvidenceRefs(refs);
  const entityRefs = entityEvidenceRefList(refs);
  let timelineId: string | null | undefined;
  if (memoryRefs.length) {
    const ids = [...new Set(memoryRefs.map((ref) => ref.id))];
    const rows = await db.$queryRaw<Array<{ id: string; revision: number; identityId: string; status: string }>>`SELECT id, revision, identity_id AS identityId, status FROM Memory WHERE id IN (${Prisma.join(ids)})`;
    const current = new Map(rows.map((row) => [row.id, row]));
    const denials = await loadDenials(db, ids);
    for (const ref of memoryRefs) {
      const row = current.get(ref.id);
      if (!row || row.revision !== ref.revision || row.status !== 'active') throw evidenceStale();
      if (deniedBy(denials, ref)) throw evidenceStale();
      if (row.identityId === 'personal') {
        if (timelineId === undefined) timelineId = (await currentOwnerTimeline(db))?.id ?? null;
        if (!timelineId) throw evidenceStale();
        const access = await db.personalFactAccess.findFirst({ where: { memoryId: ref.id, timelineId }, select: { memoryId: true } });
        if (!access) throw evidenceStale();
      }
    }
  }
  if (entityRefs.length) {
    const ids = [...new Set(entityRefs.map((ref) => ref.id))];
    const rows = await db.entity.findMany({ where: { id: { in: ids } }, select: { id: true, timelineId: true, state: true } });
    const current = new Map(rows.map((row) => [row.id, row]));
    for (const ref of entityRefs) {
      const row = current.get(ref.id);
      if (!row || !['active', 'merged'].includes(row.state)) throw evidenceStale();
      if (row.timelineId) {
        if (timelineId === undefined) timelineId = (await currentOwnerTimeline(db))?.id ?? null;
        if (!timelineId || row.timelineId !== timelineId) throw evidenceStale();
      }
    }
  }
}

async function requireEntity(db: Db, id: string, expectedRevision: number | undefined): Promise<EntityRow> {
  // 实体写入必须带当前版本；省略或过时都按版本冲突拒绝，不能跳过比较。
  if (!Number.isInteger(expectedRevision) || (expectedRevision as number) <= 0) throw failure('VERSION_CONFLICT', '实体已经变化，请刷新后重试');
  const entity = (await db.entity.findUnique({ where: { id } })) as EntityRow | null;
  if (!entity) throw failure('NOT_FOUND', '实体不存在', 404);
  if (entity.revision !== expectedRevision) throw failure('VERSION_CONFLICT', '实体已经变化，请刷新后重试');
  // 个人实体只能操作当前所有者时间线上的对象；旧时间线的行不能用于新决议。
  if (entity.timelineId && (await currentOwnerTimeline(db))?.id !== entity.timelineId) throw failure('NOT_FOUND', '个人时间线不存在', 404);
  return entity;
}

/** 条件更新实体版本；版本在读取后被改过时整次拒绝，不覆盖先写。 */
async function commitEntity(tx: Db, entity: EntityRow, expectedRevision: number, data: Prisma.EntityUpdateManyMutationInput, timestamp: string): Promise<EntityRow> {
  const changed = await tx.entity.updateMany({ where: { id: entity.id, revision: expectedRevision }, data: { ...data, updatedAt: timestamp } });
  if (!changed.count) throw failure('VERSION_CONFLICT', '实体已经变化，请刷新后重试');
  return (await tx.entity.findUniqueOrThrow({ where: { id: entity.id } })) as EntityRow;
}

/** 同一范围里已经有这个名称：别的实体的本名，或别的实体上有效的别名。比较一律用归一化形式。 */
async function aliasTaken(db: Db, topicKey: string, normalized: string, options: { exceptEntityIds?: string[]; exceptAliasId?: string } = {}) {
  if (!normalized) return true;
  const except = options.exceptEntityIds ?? [];
  const [named, aliased] = await Promise.all([
    db.entity.findMany({ where: { topicKey, ...(except.length ? { id: { notIn: except } } : {}) }, select: { name: true, displayName: true } }),
    db.entityAlias.findFirst({ where: { normalized, state: 'active', sourceType: { in: [...SUPPORTING_SOURCES] }, id: options.exceptAliasId ? { not: options.exceptAliasId } : undefined, entity: { topicKey, ...(except.length ? { id: { notIn: except } } : {}) } }, select: { id: true } }),
  ]);
  return named.some((row) => normalizeName(row.displayName ?? row.name) === normalized) || Boolean(aliased);
}

async function addAlias(tx: Db, actor: Actor, entity: EntityRow, alias: string, sourceType: 'manual' | 'confirmed', evidence: GraphEvidence[], context: MutationContext) {
  assertOwner(actor);
  const normalized = normalizeName(alias);
  const timestamp = knowledgeNow();
  const row = (await tx.entityAlias.create({ data: { entityId: entity.id, alias, normalized, sourceType, evidence: JSON.stringify(evidence), algorithm: GRAPH_ALGORITHM, createdAt: timestamp, updatedAt: timestamp } })) as AliasRow;
  await commitEntity(tx, entity, entity.revision, { revision: { increment: 1 } }, timestamp);
  await recordChange(tx, 'entityAlias', row.id, 'create', null, row, context);
  if (entity.timelineId) await syncTimelineMentions(tx, entity.timelineId);
  return row;
}

const aliasSchema = z.object({ entityId: z.string().min(1), alias: z.string().trim().min(1).max(80) }).strict();
const mergeSchema = z.object({ survivorId: z.string().min(1), survivorRevision: z.number().int().positive() }).strict();
const personalCreateSchema = z.object({ name: z.string().trim().min(1).max(80), aliases: z.array(z.string().trim().min(1).max(80)).max(10).default([]) }).strict();
const personalRenameSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();

export function registerMemoryGraphCommands() {
  registerCommandHandler('entity.alias.add', {
    description: '给实体加一个别名。证据是此刻实体的证据快照，读不到全部证据的视角看不到这个别名。',
    inputSchema: jsonSchema(aliasSchema), ownerOnly: true,
    inspect: async (tx, actor, command) => {
      assertOwner(actor);
      const data = aliasSchema.parse(command.input);
      const entity = await requireEntity(tx, data.entityId, command.expectedRevision);
      if (entity.state !== 'active') throw failure('ENTITY_NOT_ACTIVE', '已退役或已并入的实体不能加别名');
      const normalized = normalizeName(data.alias);
      if (normalized === normalizeName(entity.displayName ?? entity.name) || await aliasTaken(tx, entity.topicKey, normalized, { exceptEntityIds: [entity.id] })) throw failure('ALIAS_TAKEN', '这个范围里已经有同名实体或别名');
      await assertEvidenceCurrent(tx, await entityEvidence(tx, entity.id));
      return { preconditions: { entityId: entity.id, revision: entity.revision, normalized }, preview: { entity: entity.displayName ?? entity.name, alias: data.alias } };
    },
    execute: async (tx, actor, command, context) => {
      assertOwner(actor);
      const data = aliasSchema.parse(command.input);
      const entity = await requireEntity(tx, data.entityId, command.expectedRevision);
      if (entity.state !== 'active') throw failure('ENTITY_NOT_ACTIVE', '已退役或已并入的实体不能加别名');
      const normalized = normalizeName(data.alias);
      if (normalized === normalizeName(entity.displayName ?? entity.name) || await aliasTaken(tx, entity.topicKey, normalized, { exceptEntityIds: [entity.id] })) throw failure('ALIAS_TAKEN', '这个范围里已经有同名实体或别名');
      const evidence = await entityEvidence(tx, entity.id);
      await assertEvidenceCurrent(tx, evidence);
      return addAlias(tx, actor, entity, data.alias, 'manual', evidence, context);
    },
  });

  registerCommandHandler('entity.alias.remove', {
    description: '拒绝实体的一个别名。别名行保留，之后任何视角都不再显示和匹配它。',
    inputSchema: jsonSchema(z.object({}).strict()), ownerOnly: true,
    inspect: async (tx, actor, command) => {
      assertOwner(actor);
      const alias = (await tx.entityAlias.findUnique({ where: { id: command.targetId } })) as AliasRow | null;
      if (!alias) throw failure('NOT_FOUND', '别名不存在', 404);
      if (alias.state !== 'active') throw failure('ALIAS_NOT_ACTIVE', '这个别名已经拒绝');
      const entity = await requireEntity(tx, alias.entityId, command.expectedRevision);
      return { preconditions: { aliasId: alias.id, state: alias.state, entityId: entity.id, revision: entity.revision }, preview: { alias: alias.alias } };
    },
    execute: async (tx, actor, command, context) => {
      assertOwner(actor);
      const alias = (await tx.entityAlias.findUnique({ where: { id: command.targetId } })) as AliasRow | null;
      if (!alias) throw failure('NOT_FOUND', '别名不存在', 404);
      if (alias.state !== 'active') throw failure('ALIAS_NOT_ACTIVE', '这个别名已经拒绝');
      const entity = await requireEntity(tx, alias.entityId, command.expectedRevision);
      const timestamp = knowledgeNow();
      const changed = await tx.entityAlias.updateMany({ where: { id: alias.id, state: 'active' }, data: { state: 'rejected', updatedAt: timestamp } });
      if (!changed.count) throw failure('ALIAS_NOT_ACTIVE', '这个别名已经拒绝');
      // 别名的变化计入实体版本；并发的陈旧清理由同一个条件更新挡住。
      await commitEntity(tx, entity, entity.revision, { revision: { increment: 1 } }, timestamp);
      const rejected = (await tx.entityAlias.findUniqueOrThrow({ where: { id: alias.id } })) as AliasRow;
      await recordChange(tx, 'entityAlias', alias.id, 'reject', alias, rejected, context);
      if (entity.timelineId) await syncTimelineMentions(tx, entity.timelineId);
      return rejected;
    },
  });

  registerCommandHandler('entity.merge', {
    description: '所有者确认两个实体是同一个：被并入的实体指向幸存者，本名成为幸存者的已确认别名。不改写任何记忆。',
    inputSchema: jsonSchema(mergeSchema), ownerOnly: true,
    inspect: async (tx, actor, command) => {
      assertOwner(actor);
      const data = mergeSchema.parse(command.input);
      const merged = await requireEntity(tx, command.targetId!, command.expectedRevision);
      const survivor = await requireEntity(tx, data.survivorId, data.survivorRevision);
      if (merged.id === survivor.id) throw failure('INVALID_MERGE', '不能把实体并入自己', 400);
      if (merged.state !== 'active' || survivor.state !== 'active') throw failure('ENTITY_NOT_ACTIVE', '已退役或已并入的实体不能参与合并');
      await reviewMergeEvidence(tx, merged, survivor);
      return { preconditions: { mergedId: merged.id, mergedRevision: merged.revision, survivorId: survivor.id, survivorRevision: survivor.revision }, preview: { merged: merged.displayName ?? merged.name, survivor: survivor.displayName ?? survivor.name } };
    },
    execute: async (tx, actor, command, context) => {
      assertOwner(actor);
      const data = mergeSchema.parse(command.input);
      const merged = await requireEntity(tx, command.targetId!, command.expectedRevision);
      const survivor = await requireEntity(tx, data.survivorId, data.survivorRevision);
      if (merged.id === survivor.id || merged.state !== 'active' || survivor.state !== 'active') throw failure('INVALID_MERGE', '实体状态已变化，请刷新后重试');
      const evidence = await reviewMergeEvidence(tx, merged, survivor);
      // 合并别名登记来源实体（被并入实体和幸存者）与记忆证据：受限视角看不到任一来源实体时，别名不可见。
      const aliasEvidence: GraphEvidence[] = [...evidence, ...entityEvidenceRefs(merged.id, survivor.id)];
      const timestamp = knowledgeNow();
      const mergedAfter = await commitEntity(tx, merged, merged.revision, { state: 'merged', mergedIntoId: survivor.id, revision: { increment: 1 } }, timestamp);
      const survivorAfter = await commitEntity(tx, survivor, survivor.revision, { revision: { increment: 1 } }, timestamp);
      // 被并入实体的本名成为幸存者的已确认别名，证据是双方的证据快照：只在读得到全部证据的视角出现。
      const name = merged.displayName ?? merged.name;
      const taken = normalizeName(name) === normalizeName(survivor.displayName ?? survivor.name) || await aliasTaken(tx, survivor.topicKey, normalizeName(name), { exceptEntityIds: [survivor.id, merged.id] });
      // 再次合并同一对实体时，(entityId, alias) 上可能留着上一次合并被撤销后停用的别名：
      // 只有它确实是那次合并留下的、之后也没被所有者明确拒绝过，才重新启用并换上这次的证据快照。
      let alias: AliasRow | null = null;
      if (!taken) {
        const existing = (await tx.entityAlias.findUnique({ where: { entityId_alias: { entityId: survivor.id, alias: name } } })) as AliasRow | null;
        if (!existing) alias = await tx.entityAlias.create({ data: { entityId: survivor.id, alias: name, normalized: normalizeName(name), sourceType: 'confirmed', evidence: JSON.stringify(aliasEvidence), algorithm: GRAPH_ALGORITHM, createdAt: timestamp, updatedAt: timestamp } });
        else if (existing.state === 'rejected' && existing.sourceType === 'confirmed') {
          const prior = await tx.changeRecord.findFirst({ where: { entityId: merged.id, entityType: 'entity', operation: 'merge', undoneAt: { not: null } }, orderBy: { createdAt: 'desc' } });
          const priorAliasId = prior?.afterSnapshot ? (JSON.parse(prior.afterSnapshot) as { aliasId?: string | null }).aliasId : null;
          const ownerRejected = await tx.changeRecord.count({ where: { entityId: existing.id, entityType: 'entityAlias', operation: 'reject', createdAt: { gte: prior?.createdAt ?? timestamp } } });
          if (priorAliasId === existing.id && !ownerRejected) {
            const restored = await tx.entityAlias.updateMany({ where: { id: existing.id, state: 'rejected' }, data: { state: 'active', evidence: JSON.stringify(aliasEvidence), updatedAt: timestamp } });
            if (!restored.count) throw failure('VERSION_CONFLICT', '别名已有后续修改');
            alias = (await tx.entityAlias.findUniqueOrThrow({ where: { id: existing.id } })) as AliasRow;
          }
        }
      }
      await recordChange(tx, 'entity', merged.id, 'merge', merged, { ...mergedAfter, survivorId: survivor.id, survivorRevision: survivorAfter.revision, aliasId: alias?.id ?? null, evidence: aliasEvidence }, context);
      for (const timelineId of new Set([merged.timelineId, survivor.timelineId].filter((item): item is string => Boolean(item)))) await syncTimelineMentions(tx, timelineId);
      return { merged: mergedAfter, survivor: survivorAfter, alias };
    },
  });

  registerCommandHandler('graph.link.verify', {
    description: '核验一条旧手工关系：两端都在它当初的清单里才通过，并记下那张清单。通过前不画在图上，也不参与召回。',
    inputSchema: jsonSchema(z.object({}).strict()), ownerOnly: true,
    inspect: async (tx, actor, command) => {
      assertOwner(actor);
      const link = await tx.graphLink.findUnique({ where: { id: command.targetId } });
      if (!link) throw failure('NOT_FOUND', '关系不存在', 404);
      requireCurrentRevision(command.expectedRevision, link.revision);
      if (!['manual', 'confirmed'].includes(link.sourceType) || link.verification !== 'pending') throw failure('LINK_NOT_PENDING', '这条关系不在待核对里');
      if (!await verifyManualLink(tx, link)) throw failure('LINK_UNVERIFIABLE', '两端不在它当初的清单里，无法核验；可以拒绝这条关系');
      return { preconditions: { linkId: link.id, verification: link.verification, revision: link.revision }, preview: { relation: link.relation, from: `${link.fromType}:${link.fromId}`, to: `${link.toType}:${link.toId}` } };
    },
    execute: async (tx, actor, command, context) => {
      assertOwner(actor);
      const link = await tx.graphLink.findUnique({ where: { id: command.targetId } });
      if (!link) throw failure('NOT_FOUND', '关系不存在', 404);
      if (!['manual', 'confirmed'].includes(link.sourceType) || link.verification !== 'pending') throw failure('LINK_NOT_PENDING', '这条关系不在待核对里');
      requireCurrentRevision(command.expectedRevision, link.revision);
      const scope = await verifyManualLink(tx, link);
      if (!scope) throw failure('LINK_UNVERIFIABLE', '两端不在它当初的清单里，无法核验；可以拒绝这条关系');
      const changed = await tx.graphLink.updateMany({ where: { id: link.id, revision: link.revision, verification: 'pending', sourceType: { in: ['manual', 'confirmed'] } }, data: { verification: 'verified', verifiedScope: scope, algorithm: GRAPH_ALGORITHM, revision: { increment: 1 } } });
      if (!changed.count) throw failure('VERSION_CONFLICT', '内容已经变化，请刷新后重试');
      const after = await tx.graphLink.findUniqueOrThrow({ where: { id: link.id } });
      await recordChange(tx, 'graphLink', link.id, 'verify', link, after, context);
      return after;
    },
  });

  registerCommandHandler('graph.link.reject', {
    description: '拒绝一条待核对的手工关系。关系行保留，之后任何视角都不再显示它。',
    inputSchema: jsonSchema(z.object({}).strict()), ownerOnly: true,
    inspect: async (tx, actor, command) => {
      assertOwner(actor);
      const link = await tx.graphLink.findUnique({ where: { id: command.targetId } });
      if (!link) throw failure('NOT_FOUND', '关系不存在', 404);
      requireCurrentRevision(command.expectedRevision, link.revision);
      if (!['manual', 'confirmed'].includes(link.sourceType) || link.verification !== 'pending') throw failure('LINK_NOT_PENDING', '这条关系不在待核对里');
      return { preconditions: { linkId: link.id, verification: link.verification, revision: link.revision }, preview: { relation: link.relation } };
    },
    execute: async (tx, actor, command, context) => {
      assertOwner(actor);
      const link = await tx.graphLink.findUnique({ where: { id: command.targetId } });
      if (!link) throw failure('NOT_FOUND', '关系不存在', 404);
      if (!['manual', 'confirmed'].includes(link.sourceType) || link.verification !== 'pending') throw failure('LINK_NOT_PENDING', '这条关系不在待核对里');
      requireCurrentRevision(command.expectedRevision, link.revision);
      const changed = await tx.graphLink.updateMany({ where: { id: link.id, revision: link.revision, verification: 'pending', sourceType: { in: ['manual', 'confirmed'] } }, data: { sourceType: 'rejected', verification: 'not_required', algorithm: GRAPH_ALGORITHM, revision: { increment: 1 } } });
      if (!changed.count) throw failure('VERSION_CONFLICT', '内容已经变化，请刷新后重试');
      const after = await tx.graphLink.findUniqueOrThrow({ where: { id: link.id } });
      await recordChange(tx, 'graphLink', link.id, 'reject', link, after, context);
      return after;
    },
  });

  registerCommandHandler('personal.entity.create', {
    description: '在个人时间线上建立一个实体，可同时给几个别名。个人事实正文里出现本名或别名时自动生成提及边。',
    inputSchema: jsonSchema(personalCreateSchema), ownerOnly: true,
    inspect: async (tx, actor, command) => {
      assertOwner(actor);
      const data = personalCreateSchema.parse(command.input);
      const timeline = await currentOwnerTimeline(tx);
      if (!timeline) throw failure('NOT_FOUND', '个人时间线不存在', 404);
      const topicKey = personalTopicKey(timeline.id);
      if (await tx.entity.findUnique({ where: { topicKey_name: { topicKey, name: data.name } } })) throw failure('ENTITY_NAME_TAKEN', '个人时间线上已经有同名实体');
      const names = [data.name, ...data.aliases].map(normalizeName);
      if (new Set(names).size !== names.length || names.some((name) => !name)) throw failure('INVALID_ALIAS', '本名和别名不能重复或为空', 400);
      if (await tx.entityAlias.findFirst({ where: { normalized: { in: names.filter((name) => name !== normalizeName(data.name)) }, state: 'active', entity: { topicKey } } })) throw failure('ALIAS_TAKEN', '个人时间线上已经有这个别名');
      return { preconditions: { timelineId: timeline.id, name: data.name }, preview: { name: data.name, aliases: data.aliases } };
    },
    execute: async (tx, actor, command, context) => {
      assertOwner(actor);
      const data = personalCreateSchema.parse(command.input);
      const timeline = await currentOwnerTimeline(tx);
      if (!timeline) throw failure('NOT_FOUND', '个人时间线不存在', 404);
      const timestamp = knowledgeNow();
      const entity = (await tx.entity.create({ data: { topicKey: personalTopicKey(timeline.id), topicId: null, timelineId: timeline.id, name: data.name, kind: 'concept', description: '', createdAt: timestamp, updatedAt: timestamp, ...(command.entityId ? { id: command.entityId } : {}) } })) as EntityRow;
      for (const alias of data.aliases) await tx.entityAlias.create({ data: { entityId: entity.id, alias, normalized: normalizeName(alias), sourceType: 'manual', evidence: '[]', algorithm: GRAPH_ALGORITHM, createdAt: timestamp, updatedAt: timestamp } });
      await recordChange(tx, 'entity', entity.id, 'create', null, entity, context);
      await syncTimelineMentions(tx, timeline.id);
      return entity;
    },
  });

  registerCommandHandler('personal.entity.rename', {
    description: '改个人实体的本名。不改写任何个人事实，提及边按新本名重算。',
    inputSchema: jsonSchema(personalRenameSchema), ownerOnly: true,
    inspect: async (tx, actor, command) => {
      assertOwner(actor);
      const data = personalRenameSchema.parse(command.input);
      const entity = await requireEntity(tx, command.targetId!, command.expectedRevision);
      if (!entity.timelineId) throw failure('NOT_PERSONAL_ENTITY', '这不是个人实体', 400);
      if (entity.state !== 'active') throw failure('ENTITY_NOT_ACTIVE', '实体已经退役或并入');
      if (await tx.entity.findUnique({ where: { topicKey_name: { topicKey: entity.topicKey, name: data.name } } })) throw failure('ENTITY_NAME_TAKEN', '个人时间线上已经有同名实体');
      return { preconditions: { entityId: entity.id, revision: entity.revision }, preview: { from: entity.name, to: data.name } };
    },
    execute: async (tx, actor, command, context) => {
      assertOwner(actor);
      const data = personalRenameSchema.parse(command.input);
      const entity = await requireEntity(tx, command.targetId!, command.expectedRevision);
      if (!entity.timelineId) throw failure('NOT_PERSONAL_ENTITY', '这不是个人实体', 400);
      if (entity.state !== 'active') throw failure('ENTITY_NOT_ACTIVE', '实体已经退役或并入');
      const timestamp = knowledgeNow();
      const after = await commitEntity(tx, entity, entity.revision, { name: data.name, revision: { increment: 1 } }, timestamp);
      await recordChange(tx, 'entity', entity.id, 'update', entity, after, context);
      await syncTimelineMentions(tx, entity.timelineId);
      return after;
    },
  });

  registerCommandHandler('personal.entity.retire', {
    description: '退役一个个人实体。保留行和决议，之后不再显示和匹配；可从变更历史恢复。',
    inputSchema: jsonSchema(z.object({}).strict()), ownerOnly: true,
    inspect: async (tx, actor, command) => {
      assertOwner(actor);
      const entity = await requireEntity(tx, command.targetId!, command.expectedRevision);
      if (!entity.timelineId) throw failure('NOT_PERSONAL_ENTITY', '这不是个人实体', 400);
      if (entity.state !== 'active') throw failure('ENTITY_NOT_ACTIVE', '实体已经退役或并入');
      return { preconditions: { entityId: entity.id, revision: entity.revision }, preview: { name: entity.name } };
    },
    execute: async (tx, actor, command, context) => {
      assertOwner(actor);
      const entity = await requireEntity(tx, command.targetId!, command.expectedRevision);
      if (!entity.timelineId || entity.state !== 'active') throw failure('ENTITY_NOT_ACTIVE', '实体已经退役或并入');
      const after = await commitEntity(tx, entity, entity.revision, { state: 'retired', revision: { increment: 1 } }, knowledgeNow());
      await recordChange(tx, 'entity', entity.id, 'retire', entity, after, context);
      await syncTimelineMentions(tx, entity.timelineId);
      return after;
    },
  });

  registerUndoHandler('entityAlias', async (tx, actor, record: UndoRecord) => {
    assertOwner(actor);
    const before = record.beforeSnapshot ? JSON.parse(record.beforeSnapshot) as AliasRow : null;
    const after = record.afterSnapshot ? JSON.parse(record.afterSnapshot) as AliasRow : null;
    const current = (await tx.entityAlias.findUnique({ where: { id: record.entityId } })) as AliasRow | null;
    const bumpEntity = async (entityId: string, timestamp: string) => {
      const entity = await tx.entity.findUnique({ where: { id: entityId } });
      if (entity) await commitEntity(tx, entity as EntityRow, entity.revision, { revision: { increment: 1 } }, timestamp);
      return entity;
    };
    if (record.operation === 'create') {
      // 别名和边的归属行没被删过；撤销创建就是把它关掉，撤销拒绝就是把它打开。
      if (!current || current.state !== after?.state) throw failure('UNDO_CONFLICT', '别名已有后续修改');
      const timestamp = knowledgeNow();
      const changed = await tx.entityAlias.updateMany({ where: { id: current.id, state: current.state }, data: { state: 'rejected', updatedAt: timestamp } });
      if (!changed.count) throw failure('UNDO_CONFLICT', '别名已有后续修改');
      await bumpEntity(current.entityId, timestamp);
      const restored = (await tx.entityAlias.findUniqueOrThrow({ where: { id: current.id } })) as AliasRow;
      const entity = await tx.entity.findUnique({ where: { id: current.entityId } });
      if (entity?.timelineId) await syncTimelineMentions(tx, entity.timelineId);
      return restored;
    }
    if (record.operation === 'reject') {
      if (!current || !before || current.state !== after?.state) throw failure('UNDO_CONFLICT', '别名已有后续修改');
      const timestamp = knowledgeNow();
      const changed = await tx.entityAlias.updateMany({ where: { id: current.id, state: current.state }, data: { state: before.state, updatedAt: timestamp } });
      if (!changed.count) throw failure('UNDO_CONFLICT', '别名已有后续修改');
      await bumpEntity(current.entityId, timestamp);
      const restored = (await tx.entityAlias.findUniqueOrThrow({ where: { id: current.id } })) as AliasRow;
      const entity = await tx.entity.findUnique({ where: { id: current.entityId } });
      if (entity?.timelineId) await syncTimelineMentions(tx, entity.timelineId);
      return restored;
    }
    throw failure('UNDO_CONFLICT', '缺少可验证的别名版本');
  });
}

/** 合并前的联合授权复核：两侧的边、别名证据逐项核对当前版本。返回双方的证据快照。 */
async function reviewMergeEvidence(tx: Db, merged: EntityRow, survivor: EntityRow) {
  const [mergedEvidence, survivorEvidence, aliasRows] = await Promise.all([entityEvidence(tx, merged.id), entityEvidence(tx, survivor.id), tx.entityAlias.findMany({ where: { entityId: { in: [merged.id, survivor.id] }, state: 'active', sourceType: { in: [...SUPPORTING_SOURCES] } } })]);
  const evidence = [...new Map([...mergedEvidence, ...survivorEvidence].map((ref) => [ref.id, ref])).values()];
  const aliasEvidence = aliasRows.flatMap((alias) => readGraphEvidence(alias.evidence));
  await assertEvidenceCurrent(tx, [...evidence, ...aliasEvidence]);
  return evidence;
}
