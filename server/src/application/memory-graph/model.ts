// 统一记忆图谱（工作项 #128）：一个实体空间、一套用户决议、一个界面。
// 节点、别名、边都没有自己的权限；谁能看到，只取决于此刻能不能读到支撑它们的记忆。
// 这一层只放纯函数和常量，不碰数据库。

import { createHash } from 'node:crypto';

export const GRAPH_ALGORITHM = 'unified-graph@1';
/** 产生 label / mentions 边的关系名，与 syncLabelEntities 一致。 */
export const DERIVED_RELATIONS = ['label', 'mentions'] as const;
/** 手工关系，由 graph.link 建立。 */
export const MANUAL_RELATIONS = ['related', 'about', 'contrasts'] as const;
/** 边的来源类型。legacy 是迁移后尚未回填分类的行，任何视角都看不到。 */
export const LINK_SOURCES = ['legacy', 'derived', 'manual', 'confirmed', 'candidate', 'rejected'] as const;
export type LinkSource = (typeof LINK_SOURCES)[number];
/** 可以支撑可见性的来源：派生、手工（已核验）、已确认。候选和已拒绝不支撑任何东西。 */
export const SUPPORTING_SOURCES: readonly LinkSource[] = ['derived', 'manual', 'confirmed'];
export const ENTITY_STATES = ['active', 'retired', 'merged'] as const;
/** 图谱视角：所有者全部、工作助手、学习助手、个人助手。 */
export const GRAPH_PERSPECTIVES = ['all', 'work', 'study', 'personal'] as const;
export type GraphPerspective = (typeof GRAPH_PERSPECTIVES)[number];
export const isGraphPerspective = (value: unknown): value is GraphPerspective => typeof value === 'string' && (GRAPH_PERSPECTIVES as readonly string[]).includes(value);

export const PERSONAL_KEY_PREFIX = '@personal:';
export const personalTopicKey = (timelineId: string) => `${PERSONAL_KEY_PREFIX}${timelineId}`;
export const isPersonalTopicKey = (topicKey: string) => topicKey.startsWith(PERSONAL_KEY_PREFIX);
export const INBOX_SCOPE = 'inbox';
export const topicScope = (topicId: string) => `topic:${topicId}`;

/** 与图谱搜索同一个归一化：兼容分解、小写、空白合并。 */
export const normalizeName = (value: string) => value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();
export const contentHash = (content: string) => createHash('sha256').update(content).digest('hex');

export type MemoryGraphEvidence = { type: 'memory'; id: string; revision: number; hash?: string };
/** 实体来源证据：合并产生的别名必须同时登记来源实体与幸存者，受限视角看不到来源实体时不展示这个别名。 */
export type EntityGraphEvidence = { type: 'entity'; id: string };
export type GraphEvidence = MemoryGraphEvidence | EntityGraphEvidence;
const parseJson = <T>(value: string | null | undefined, fallback: T): T => { try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; } };
/** 证据列一律是 JSON 数组；读不出来按空处理，绝不猜。 */
export function readGraphEvidence(value: string | null | undefined): GraphEvidence[] {
  const parsed = parseJson<unknown>(value, []);
  if (!Array.isArray(parsed)) return [];
  const refs: GraphEvidence[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const type = (item as { type?: unknown }).type;
    const id = (item as { id?: unknown }).id;
    if (typeof id !== 'string') continue;
    if (type === 'entity') refs.push({ type: 'entity', id });
    else if (type === 'memory' && Number.isInteger((item as { revision?: unknown }).revision)) refs.push({ type: 'memory', id, revision: (item as { revision: number }).revision, ...(typeof (item as { hash?: unknown }).hash === 'string' ? { hash: (item as { hash: string }).hash } : {}) });
  }
  return refs;
}
export const memoryEvidence = (memory: { id: string; revision: number; content: string }): MemoryGraphEvidence[] => [{ type: 'memory', id: memory.id, revision: memory.revision, hash: contentHash(memory.content) }];
export const entityEvidenceRefs = (...ids: string[]): EntityGraphEvidence[] => [...new Set(ids)].map((id) => ({ type: 'entity' as const, id }));
export const memoryEvidenceRefs = (refs: GraphEvidence[]): MemoryGraphEvidence[] => refs.filter((ref): ref is MemoryGraphEvidence => ref.type === 'memory');
export const entityEvidenceRefList = (refs: GraphEvidence[]): EntityGraphEvidence[] => refs.filter((ref): ref is EntityGraphEvidence => ref.type === 'entity');

/** 这条记忆此刻对这个视角可读吗：编号在证据集里、版本一致。证据集由视角读取器按当前授权现算。 */
export function evidenceReadable(ref: { id: string; revision: number }, readable: ReadonlyMap<string, { id: string; revision: number }>) {
  const row = readable.get(ref.id);
  return Boolean(row) && row!.revision === ref.revision;
}
/** 一组证据全部可读才是真；空证据组返回 false，调用方按对象类型另行决定。 */
export function allEvidenceReadable(refs: GraphEvidence[], readable: ReadonlyMap<string, { id: string; revision: number }>) {
  return refs.length > 0 && refs.every((ref) => ref.type === 'memory' && evidenceReadable(ref, readable));
}

/** 视角能看到哪些清单的工作实体（手工本体的清单授权）。学习、个人视角没有任何清单授权。 */
export function listAuthorized(perspective: GraphPerspective, topicId: string | null, entityTopicId: string | null): boolean {
  if (perspective === 'work') return entityTopicId === null || entityTopicId === topicId;
  // 所有者的「我的全部」沿用旧图的范围：当前清单，不含收集箱。
  if (perspective === 'all') return entityTopicId === topicId;
  return false;
}

/** 手工边的清单授权：已核验，并且这个视角带着那张清单的授权。 */
export function scopeAuthorized(perspective: GraphPerspective, topicId: string | null, link: { verification: string; verifiedScope: string | null }, exactScope = false): boolean {
  if (link.verification !== 'verified' || !link.verifiedScope) return false;
  if (perspective === 'work') {
    if (exactScope) return link.verifiedScope === (topicId ? topicScope(topicId) : INBOX_SCOPE);
    return link.verifiedScope === INBOX_SCOPE || link.verifiedScope === topicScope(topicId ?? '');
  }
  if (perspective === 'all') return link.verifiedScope === (topicId ? topicScope(topicId) : INBOX_SCOPE);
  return false;
}

export type DenialReason = 'retire' | 'delete' | 'revoke';
export const denialId = (memoryId: string, revision: number, reason: DenialReason, audience?: string | null) => `${memoryId}:${revision}:${reason}:${audience ?? ''}`;
/** 拒绝记录的判定：同一记忆、不带受众的拒绝，或带本视角受众的拒绝，且拒绝版本不早于证据版本。 */
export function deniedBy(denials: ReadonlyArray<{ memoryId: string; revision: number; audience: string | null }>, ref: { id: string; revision: number }, audience?: 'work' | 'study' | null) {
  return denials.some((denial) => denial.memoryId === ref.id && denial.revision >= ref.revision && (denial.audience === null || denial.audience === audience));
}
