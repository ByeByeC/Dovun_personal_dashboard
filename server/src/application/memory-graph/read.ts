// 带视角的图读取（方案第二节、补充条款 A1）：先按视角取证据，再算可见性，最后才归并。
// 一个视角能看到的，等于它此刻被授权读到的记忆所能支撑的部分；禁止先全局归并后过滤。
// 这里不缓存任何读取结果：每次请求都重读授权。

import { Prisma } from '@prisma/client';
import { personalStore } from '../../infrastructure/prisma.js';
import { currentOwnerTimeline } from '../../personal/store.js';
import { knowledgeFailure, readEvidence, readLabels } from '../knowledge.js';
import { assertTopicAccess, type Actor } from '../security.js';
import { versionProjection } from '../resources/version.js';
import { loadDenials } from './denial.js';
import { DERIVED_RELATIONS, GRAPH_PERSPECTIVES, SUPPORTING_SOURCES, deniedBy, evidenceReadable, listAuthorized, normalizeName, readGraphEvidence, scopeAuthorized, type GraphPerspective } from './model.js';
import type { GraphEdge, GraphNode, NodeType } from '../knowledge-graph.js';

export type EvidenceRow = { id: string; revision: number; identityId: string; topicId: string | null; kind: string; title: string; content: string; status: string; importance: number; labels: string; origin: string; evidence: string; createdAt: string; updatedAt: string };
type EntityRow = { id: string; topicId: string | null; name: string; kind: string; description: string; revision: number; displayName: string | null; state: string; mergedIntoId: string | null; timelineId: string | null; createdAt: string };
type LinkRow = { id: string; topicId: string | null; fromType: string; fromId: string; toType: string; toId: string; relation: string; note: string; sourceType: string; verification: string; verifiedScope: string | null; evidence: string; revision: number };
type AliasRow = { id: string; entityId: string; alias: string; normalized: string; sourceType: string; evidence: string; state: string };

export type UnifiedGraph = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  focusIds: string[];
  truncated: boolean;
  mode: 'fast' | 'smart';
  range: number;
  perspective: GraphPerspective;
  perspectives: readonly GraphPerspective[];
  /** 只有所有者的「我的全部」带：待核对的旧手工边、合并候选。 */
  pendingLinks: Array<{ id: string; relation: string; from: string; to: string; revision: number }>;
  mergeCandidates: Array<{ key: string; entityIds: string[] }>;
};

export const nodeKey = (type: string, id: string) => `${type}:${id}`;
export const excerpt = (value: string, size = 240) => value.replace(/\s+/g, ' ').trim().slice(0, size);

export async function ownerTimelineId(): Promise<string | null> {
  return (await personalStore.$transaction((tx) => currentOwnerTimeline(tx)))?.id ?? null;
}

const audienceOf = (perspective: GraphPerspective): 'work' | 'study' | null => (perspective === 'work' ? 'work' : perspective === 'study' ? 'study' : null);

/**
 * 这个视角此刻能读到的记忆。工作视角与工作助手的候选池一致（收集箱加当前清单的有效工作记忆）；
 * 学习视角只有授权给学习的共享事实；个人视角是时间线上的有效个人事实；
 * 所有者的「我的全部」沿用旧图的范围（当前清单）再加当前时间线。被拒版本在这里就剔除。
 */
export async function readableEvidence(perspective: GraphPerspective, input: { topicId: string | null; timelineId: string | null; includeHistory: boolean; owner: boolean; exactWorkScope: boolean }): Promise<Map<string, EvidenceRow>> {
  const rows = new Map<string, EvidenceRow>();
  const history = input.includeHistory && perspective === 'all';
  if (perspective === 'all' || perspective === 'work') {
    // 所有者助手视角：工作视角含收集箱与当前清单；所有者「我的全部」沿用当前清单。
    // 连接/非所有者调用者只能读清单授权范围内的非个人记忆，不能带收集箱并集，也不能读个人时间线。
    const scope = input.exactWorkScope
      ? { topicId: input.topicId }
      : perspective === 'work' && input.topicId ? { OR: [{ topicId: null }, { topicId: input.topicId }] } : { topicId: input.topicId };
    const work = await personalStore.memory.findMany({
      where: { ...scope, identityId: input.owner && perspective === 'work' ? 'work' : { not: 'personal' }, ...(history ? {} : { status: 'active' }) },
      select: { id: true, revision: true, identityId: true, topicId: true, kind: true, title: true, content: true, status: true, importance: true, labels: true, origin: true, evidence: true, createdAt: true, updatedAt: true },
    });
    for (const row of work) rows.set(row.id, row);
  }
  // 只有所有者视角的工作助手入口能读到时间线上共享给工作助手的个人事实；连接调用者没有个人时间线授权。
  if (input.owner && perspective === 'work') {
    const sharedTimelineId = await ownerTimelineId();
    if (sharedTimelineId) {
      const shared = await personalStore.$queryRaw<EvidenceRow[]>`
        SELECT m.id, m.revision, m.identity_id AS identityId, m.topicId, m.kind, m.title, m.content, m.status, m.importance, m.labels, m.origin, m.evidence, m.createdAt, m.updatedAt
        FROM PersonalFactAccess a JOIN Memory m ON m.id = a.memoryId
        WHERE a.timelineId = ${sharedTimelineId} AND m.identity_id = 'personal' AND m.status = 'active' AND a.work = 1`;
      for (const row of shared) rows.set(row.id, row);
    }
  }
  if (input.owner && input.timelineId && perspective !== 'work') {
    const personal = await personalStore.$queryRaw<EvidenceRow[]>`
      SELECT m.id, m.revision, m.identity_id AS identityId, m.topicId, m.kind, m.title, m.content, m.status, m.importance, m.labels, m.origin, m.evidence, m.createdAt, m.updatedAt
      FROM PersonalFactAccess a JOIN Memory m ON m.id = a.memoryId
      WHERE a.timelineId = ${input.timelineId} AND m.identity_id = 'personal'
        ${history ? Prisma.empty : Prisma.sql`AND m.status = 'active'`}
        ${perspective === 'study' ? Prisma.sql`AND a.study = 1` : Prisma.empty}`;
    for (const row of personal) rows.set(row.id, row);
  }
  const denials = await loadDenials(personalStore, [...rows.keys()]);
  const audience = audienceOf(perspective);
  for (const [id, row] of rows) if (deniedBy(denials, row, audience)) rows.delete(id);
  return rows;
}

const isDerived = (link: LinkRow) => (DERIVED_RELATIONS as readonly string[]).includes(link.relation) && link.fromType === 'memory' && link.toType === 'entity';
const supports = (link: LinkRow) => (SUPPORTING_SOURCES as readonly string[]).includes(link.sourceType);

export async function readUnifiedGraph(input: { actor: Actor; topicId: string | null; q: string; mode: 'fast' | 'smart'; range: number; focusType?: NodeType; focusId?: string; includeHistory: boolean; perspective: GraphPerspective }): Promise<UnifiedGraph> {
  const { topicId, perspective, actor } = input;
  // 视角授权跟随实际调用者：只有所有者会话能读个人时间线和学习/个人视角；连接账号只能在工作清单授权范围内读非个人证据。
  const owner = actor.kind === 'user';
  if (!owner && (perspective === 'study' || perspective === 'personal')) throw knowledgeFailure('SCOPE_DENIED', '当前调用者无权读取这个图谱视角', 403);
  assertTopicAccess(actor, topicId);
  const exactWorkScope = !owner;
  const history = input.includeHistory && perspective === 'all';
  const timelineId = owner && perspective !== 'work' ? await ownerTimelineId() : null;
  const evidence = await readableEvidence(perspective, { topicId, timelineId, includeHistory: input.includeHistory, owner, exactWorkScope });
  const audience = audienceOf(perspective);
  const denials = await loadDenials(personalStore, [...evidence.keys()]);
  const readable = (ref: { id: string; revision: number }) => evidenceReadable(ref, evidence) && !deniedBy(denials, ref, audience);

  const nodes = new Map<string, GraphNode & { text: string }>();
  const add = (node: GraphNode & { text: string }) => nodes.set(node.id, node);
  for (const memory of evidence.values()) add({ id: nodeKey('memory', memory.id), rawId: memory.id, type: 'memory', title: memory.title, kind: memory.kind, status: memory.status, excerpt: excerpt(memory.content), importance: memory.importance, labels: readLabels(memory.labels), origin: memory.origin, revision: memory.revision, createdAt: memory.createdAt, text: `${memory.title}\n${memory.content}\n${readLabels(memory.labels).join(' ')}` });
  // 只有所有者的「我的全部」带材料、任务和产物；助手视角只有记忆和它们支撑的实体。
  if (perspective === 'all') {
    const [materials, tasks] = await Promise.all([
      personalStore.material.findMany({ where: { topicId, sourceTaskId: null, ...(input.includeHistory ? {} : { archivedAt: null }) }, include: { versions: { orderBy: { revision: 'desc' }, take: 1 } } }),
      personalStore.task.findMany({ where: { topicId, ...(input.includeHistory ? {} : { deletedAt: null }) } }),
    ]);
    const taskIds = new Set(tasks.map((task) => task.id));
    const handoffs = taskIds.size ? await personalStore.handoff.findMany({ where: { taskId: { in: [...taskIds] } }, include: { runs: { include: { artifacts: true } } } }) : [];
    const artifacts = handoffs.flatMap((handoff) => handoff.runs.flatMap((run) => run.artifacts.map((artifact) => ({ artifact, taskId: handoff.taskId }))));
    for (const material of materials) { const content = material.versions[0] ? versionProjection(material.kind, material.versions[0]) : ''; add({ id: nodeKey('material', material.id), rawId: material.id, type: 'material', title: material.title, kind: material.kind, status: material.archivedAt ? 'archived' : 'active', excerpt: excerpt(content), revision: material.revision, createdAt: material.createdAt, text: `${material.title}\n${content}` }); }
    for (const task of tasks) add({ id: nodeKey('task', task.id), rawId: task.id, type: 'task', title: task.title, kind: task.status, status: task.deletedAt ? 'deleted' : task.status, excerpt: excerpt(`${task.description}\n${task.resultSummary}`), revision: task.revision, text: `${task.title}\n${task.description}\n${task.resultSummary}` });
    for (const item of artifacts) add({ id: nodeKey('artifact', item.artifact.id), rawId: item.artifact.id, type: 'artifact', title: item.artifact.name, kind: item.artifact.kind, excerpt: excerpt(item.artifact.content ?? item.artifact.path ?? ''), createdAt: item.artifact.createdAt, text: `${item.artifact.name}\n${item.artifact.content ?? ''}` });
  }

  // 候选实体：工作实体按清单取，个人实体按时间线取。学习、个人视角不取任何工作实体；连接调用者不取个人实体。
  const workScope = perspective === 'work' && topicId ? { OR: [{ topicId: null }, { topicId }] } : { topicId };
  const where = !owner
    ? { timelineId: null, topicId }
    : timelineId
      ? { OR: [...(perspective === 'all' || perspective === 'work' ? [{ timelineId: null, ...workScope }] : []), { timelineId }] }
      : { timelineId: null, ...workScope };
  const entities = await personalStore.entity.findMany({ where }) as EntityRow[];
  const entityById = new Map(entities.map((entity) => [entity.id, entity]));
  const entityIds = entities.map((entity) => entity.id);
  const links = (entityIds.length ? await personalStore.graphLink.findMany({ where: { OR: [{ toType: 'entity', toId: { in: entityIds } }, { fromType: 'entity', fromId: { in: entityIds } }] } }) : []) as LinkRow[];
  const aliases = (entityIds.length ? await personalStore.entityAlias.findMany({ where: { entityId: { in: entityIds }, state: 'active', sourceType: { in: [...SUPPORTING_SOURCES] } }, orderBy: { alias: 'asc' } }) : []) as AliasRow[];

  // 第一步：按视角取证据。一条边只有全部来源此刻可读才可见，只可见一部分按不存在处理。
  const derivedLinksOf = new Map<string, LinkRow[]>();
  const visibleLinksOf = new Map<string, LinkRow[]>();
  for (const link of links) {
    if (!isDerived(link) || !supports(link)) continue;
    derivedLinksOf.set(link.toId, [...(derivedLinksOf.get(link.toId) ?? []), link]);
    const refs = readGraphEvidence(link.evidence);
    if (!refs.length || !refs.every((ref) => ref.type === 'memory' && readable(ref))) continue;
    visibleLinksOf.set(link.toId, [...(visibleLinksOf.get(link.toId) ?? []), link]);
  }
  const supported = (entity: EntityRow) => (visibleLinksOf.get(entity.id) ?? []).length > 0;
  // 靠证据出现的实体（有过派生边）必须有此刻可读的证据，否则不以空壳返回。
  // 从没有过派生边的实体是决议本身：工作实体靠清单授权（手工本体），个人实体靠时间线上所有者本人的决议；学习视角只认证据。
  const selfAuthorized = (entity: EntityRow) => (derivedLinksOf.get(entity.id) ?? []).length > 0
    ? false
    : entity.timelineId ? entity.timelineId === timelineId && (perspective === 'all' || perspective === 'personal') : listAuthorized(perspective, topicId, entity.topicId);
  // 已并入的实体先按「自己有没有可见证据」判断；幸存者在这个视角不可见时，它保持原样，等同于另一侧从未存在。
  const visibleEntities = entities.filter((entity) => (history ? supported(entity) || selfAuthorized(entity) : (entity.state === 'active' || entity.state === 'merged') && (supported(entity) || selfAuthorized(entity))));
  const visibleIds = new Set(visibleEntities.map((entity) => entity.id));

  // 第二步：归并。幸存者在这个视角不可见时，被并入的实体保持原样，等同于另一侧从未存在。含历史的视图不折叠。
  const displayOf = new Map<string, string>();
  for (const entity of visibleEntities) {
    let target = entity; const seen = new Set([entity.id]);
    while (!history && target.state === 'merged' && target.mergedIntoId) { const next = entityById.get(target.mergedIntoId); if (!next || !visibleIds.has(next.id) || seen.has(next.id)) break; seen.add(next.id); target = next; }
    displayOf.set(entity.id, target.id);
  }
  const groupOf = new Map<string, EntityRow[]>();
  for (const entity of visibleEntities) { const key = displayOf.get(entity.id)!; groupOf.set(key, [...(groupOf.get(key) ?? []), entity]); }

  // 旧版本合并写下的已确认别名没有来源实体引用，只有工作侧记忆证据：按合并记录里的被并入实体做同样的来源可见性检查，
  // 防止旧库、旧快照或再次合并留下的行只靠幸存者证据进入受限视角。
  const legacyAliasIds = aliases
    .filter((alias) => alias.sourceType === 'confirmed' && !readGraphEvidence(alias.evidence).some((ref) => ref.type === 'entity'))
    .map((alias) => alias.id);
  const legacyAliasSource = new Map<string, string>();
  if (legacyAliasIds.length) {
    const rows = await personalStore.$queryRaw<Array<{ aliasId: string | null; sourceId: string }>>`
      SELECT CASE WHEN json_valid(c.after_snapshot) THEN json_extract(c.after_snapshot, '$.aliasId') END AS aliasId, c.entity_id AS sourceId
      FROM change_records c
      WHERE c.entity_type = 'entity' AND c.operation = 'merge'
        AND CASE WHEN json_valid(c.after_snapshot) THEN json_extract(c.after_snapshot, '$.aliasId') END IN (${Prisma.join(legacyAliasIds)})
      ORDER BY c.created_at DESC`;
    for (const row of rows) if (row.aliasId && !legacyAliasSource.has(row.aliasId)) legacyAliasSource.set(row.aliasId, row.sourceId);
  }

  // 别名只对能读到它全部证据的读者显示和参与匹配：记忆证据按当前授权读，实体来源证据要求来源实体在这个视角同样可见；
  // 没有证据的手工别名跟着它所属的实体在这个视角的可见性走。
  const visibleAliases = new Map<string, string[]>();
  for (const alias of aliases) {
    const refs = readGraphEvidence(alias.evidence);
    let owner = refs.length
      ? refs.every((ref) => (ref.type === 'memory' ? readable(ref) : visibleIds.has(ref.id)))
      : visibleIds.has(alias.entityId);
    if (owner && alias.sourceType === 'confirmed' && !refs.some((ref) => ref.type === 'entity')) {
      const source = legacyAliasSource.get(alias.id);
      owner = Boolean(source && visibleIds.has(source));
    }
    if (!owner) continue;
    const target = displayOf.get(alias.entityId);
    if (!target) continue;
    visibleAliases.set(target, [...(visibleAliases.get(target) ?? []), alias.alias]);
  }
  for (const [owner, members] of groupOf) {
    const head = entityById.get(owner)!;
    const names = [...new Set(visibleAliases.get(owner) ?? [])];
    const memories = new Set(members.flatMap((member) => (visibleLinksOf.get(member.id) ?? []).map((link) => link.fromId)));
    const description = members.map((member) => member.description).filter(Boolean).join('\n');
    const title = head.displayName ?? head.name;
    // 并入的幸存者在本视角不可见时，这个节点按仍然有效的实体展示（状态和并入指向都不暴露另一侧）。
    const state = head.state === 'merged' && !history ? 'active' : head.state;
    add({ id: nodeKey('entity', owner), rawId: owner, type: 'entity', title, kind: head.kind, description, excerpt: excerpt(head.description), revision: head.revision, createdAt: head.createdAt, aliases: names, state, mergedFrom: members.filter((member) => member.id !== owner).map((member) => member.id), ...(state === 'merged' && head.mergedIntoId ? { mergedInto: head.mergedIntoId } : {}), memoryCount: memories.size, text: `${[title, ...members.map((member) => member.name), ...names].join('\n')}\n${description}` });
  }

  const edges: GraphEdge[] = [];
  const edgeKey = new Set<string>();
  const connect = (edge: GraphEdge) => { const key = `${edge.relation}:${edge.from}:${edge.to}`; if (edgeKey.has(key) || !nodes.has(edge.from) || !nodes.has(edge.to)) return; edgeKey.add(key); edges.push(edge); };
  for (const memory of evidence.values()) for (const ref of readEvidence(memory.evidence)) connect({ id: `${memory.kind === 'crystal' && ref.type === 'memory' ? 'crystallized_from' : 'evidence'}:${memory.id}:${ref.id}`, from: nodeKey('memory', memory.id), to: nodeKey(ref.type, ref.id), relation: memory.kind === 'crystal' && ref.type === 'memory' ? 'crystallized_from' : 'evidence', manual: false, source: 'derived' });
  const endpoint = (type: string, id: string) => type === 'entity' && displayOf.get(id) ? nodeKey('entity', displayOf.get(id)!) : nodeKey(type, id);
  for (const link of links) {
    if (isDerived(link)) {
      if ((visibleLinksOf.get(link.toId) ?? []).includes(link)) connect({ id: link.id, from: nodeKey('memory', link.fromId), to: endpoint('entity', link.toId), relation: link.relation, note: link.note, manual: false, source: 'derived' });
      continue;
    }
    // 手工和已确认的关系：要已核验清单授权、这个视角带着那张清单的授权，两端都在图上。
    if (!supports(link) || !scopeAuthorized(perspective, topicId, link, exactWorkScope)) continue;
    connect({ id: link.id, from: endpoint(link.fromType, link.fromId), to: endpoint(link.toType, link.toId), relation: link.relation, note: link.note, manual: true, source: link.sourceType as 'manual' | 'confirmed' });
  }
  for (const entity of visibleEntities) if (history && entity.state === 'merged' && entity.mergedIntoId && nodes.has(nodeKey('entity', entity.mergedIntoId))) connect({ id: `merged:${entity.id}:${entity.mergedIntoId}`, from: nodeKey('entity', entity.id), to: nodeKey('entity', entity.mergedIntoId), relation: 'merged_into', manual: false, source: 'confirmed' });

  const terms = normalizeName(input.q).split(' ').filter(Boolean);
  const matches = (node: GraphNode & { text: string }) => { const hay = normalizeName(input.mode === 'fast' ? `${node.title}\n${(node.aliases ?? []).join(' ')}\n${(node.labels ?? []).join(' ')}` : node.text); return terms.every((term) => hay.includes(term)); };
  const focus = input.focusId && input.focusType ? endpoint(input.focusType, input.focusId) : '';
  const seeds = [...nodes.values()].filter((node) => (terms.length && matches(node)) || node.id === focus).map((node) => node.id);
  let visible = new Set(nodes.keys());
  let truncated = false;
  if (terms.length || focus) {
    visible = new Set(seeds);
    let frontier = [...seeds];
    const neighbors = new Map<string, string[]>();
    // 每一跳只走这个视角此刻可见的边：整条路径可见才展开。
    for (const edge of edges) { neighbors.set(edge.from, [...(neighbors.get(edge.from) ?? []), edge.to]); neighbors.set(edge.to, [...(neighbors.get(edge.to) ?? []), edge.from]); }
    for (let hop = 0; hop < input.range; hop += 1) {
      const next: string[] = [];
      for (const id of frontier) for (const neighbor of neighbors.get(id) ?? []) if (!visible.has(neighbor)) { visible.add(neighbor); next.push(neighbor); }
      frontier = next;
    }
  }
  if (visible.size > 500) { truncated = true; visible = new Set([...visible].slice(0, 500)); }
  const kept = [...nodes.values()].filter((node) => visible.has(node.id)).map(({ text: _text, ...node }) => node);
  const keptIds = new Set(kept.map((node) => node.id));

  // 合并候选只在所有者的「我的全部」里出现：本名或可见别名归一化后相同、且都还没并入别的实体。
  const mergeCandidates: UnifiedGraph['mergeCandidates'] = [];
  if (owner && perspective === 'all') {
    const groups = new Map<string, Set<string>>();
    for (const node of kept.filter((item) => item.type === 'entity' && item.state === 'active')) {
      for (const name of [node.title, ...(node.aliases ?? [])].map(normalizeName).filter(Boolean)) { const set = groups.get(name) ?? new Set<string>(); set.add(node.rawId); groups.set(name, set); }
    }
    for (const [key, set] of groups) if (set.size > 1) mergeCandidates.push({ key, entityIds: [...set].sort() });
    mergeCandidates.sort((left, right) => left.key.localeCompare(right.key, 'zh'));
  }
  return {
    nodes: kept, edges: edges.filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to)), focusIds: seeds.filter((id) => keptIds.has(id)), truncated,
    mode: input.mode, range: input.range, perspective,
    perspectives: owner ? (history ? ['all'] : GRAPH_PERSPECTIVES) : (history ? ['all'] : ['all', 'work']),
    pendingLinks: owner && perspective === 'all' ? await pendingManualLinks(topicId) : [], mergeCandidates,
  };
}

/** 所有者待核对的旧手工边。核验通过或被拒绝之前不画在图上，也不参与召回。 */
export async function pendingManualLinks(topicId: string | null): Promise<UnifiedGraph['pendingLinks']> {
  const links = await personalStore.graphLink.findMany({ where: { verification: 'pending', sourceType: { in: ['manual', 'confirmed'] }, topicId }, orderBy: { id: 'asc' } });
  const titleOf = async (type: string, id: string) => {
    if (type === 'entity') return (await personalStore.entity.findUnique({ where: { id }, select: { name: true } }))?.name ?? `entity:${id}`;
    if (type === 'memory') return (await personalStore.memory.findUnique({ where: { id }, select: { title: true } }))?.title ?? `memory:${id}`;
    if (type === 'task') return (await personalStore.task.findUnique({ where: { id }, select: { title: true } }))?.title ?? `task:${id}`;
    if (type === 'material') return (await personalStore.material.findUnique({ where: { id }, select: { title: true } }))?.title ?? `material:${id}`;
    return `${type}:${id}`;
  };
  return Promise.all(links.map(async (link) => ({ id: link.id, relation: link.relation, from: await titleOf(link.fromType, link.fromId), to: await titleOf(link.toType, link.toId), revision: link.revision })));
}
