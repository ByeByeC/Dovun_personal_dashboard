import type { ModelMessage } from '../agent.js';
import { isAssistantIdentityId, type AssistantIdentityId } from '../agent/identities.js';
import { buildMemoryContext, type MemoryContext, type MemorySelectionTrace } from '../application/memory-recall.js';
import { ownerActor } from '../application/security.js';
import { DomainError } from '../domain/task.js';
import { Prisma } from '@prisma/client';
import { personalStore } from '../infrastructure/prisma.js';
import { readFacts, sharedFactsForRequest } from '../personal/facts.js';
import { tokens } from '../personal/store.js';
import type { ContextFact, ContextRange } from '../personal/context/contracts.js';
import { memoryGraphEnabled } from '../application/memory-graph/flag.js';

// The one entry through which the work, study and personal assistants read long-term memory.
//
//   work      selectWorkMemory   → buildMemoryContext（收集箱 + 当前清单）
//             projectSharedFacts → 共享事实，受众 work
//   study     projectSharedFacts → 共享事实，受众 study。学习域概况、主题简报和对话历史不是长期记忆，不经这里
//   personal  personalContextFacts / listPersonalFacts → PersonalFactAccess + Memory，受众 personal
//
// Each adapter keeps the read logic it already had; the entry adds what they must share. The scope
// comes from the server-side session only, so nothing a model writes in tool arguments can widen it.
// Nothing here caches a read: every outbound call reads the current authorization again. The only
// stores are Memory, MemoryVersion and PersonalFactAccess.

export type MemoryAccessScope = {
  identityId: AssistantIdentityId;
  /** Always the signed-in workspace owner; the three assistants serve nobody else. */
  ownerId: string;
  /** Work assistant: null for the inbox, otherwise the current list. Unused by study and personal. */
  topicId: string | null;
  /** Personal assistant timeline. Unused by work and study. */
  timelineId: string | null;
};

type SharedFact = Awaited<ReturnType<typeof sharedFactsForRequest>>['facts'][number];

const scopeError = () => new DomainError('MEMORY_SCOPE', '记忆读取范围与助手身份不一致', 500);

/** Builds a scope from values the server already decided. The personal assistant reads one timeline and no list; the other two read lists and no timeline. Anything else is a programming error. */
export function memoryScopeFor(input: { identityId: string; topicId?: string | null; timelineId?: string | null }): MemoryAccessScope {
  if (!isAssistantIdentityId(input.identityId)) throw scopeError();
  const topicId = input.topicId?.trim() ? input.topicId.trim() : null;
  const timelineId = input.timelineId?.trim() ? input.timelineId.trim() : null;
  if (input.identityId === 'personal' ? timelineId === null || topicId !== null : timelineId !== null) throw scopeError();
  return { identityId: input.identityId, ownerId: ownerActor.id, topicId, timelineId };
}

function requireScope(scope: MemoryAccessScope, identityId: AssistantIdentityId) {
  if (scope.identityId !== identityId || scope.ownerId !== ownerActor.id) throw scopeError();
}

/**
 * Stage "selected" for the work assistant. The study assistant has no Memory recall and must not reach this.
 * `promoteFirst` is for the shadow policy's rerank candidate only: one entry that passed the gate goes first, the rest is unchanged. The request never passes it.
 * 实体扩展（统一图谱）只在开关打开、且这台设备不是已绑定副本时启用；模块按需加载，关闭时请求逐字节不变。
 */
export async function selectWorkMemory(
  scope: MemoryAccessScope,
  input: { userText: string; observe?: (trace: MemorySelectionTrace) => void; promoteFirst?: string },
): Promise<MemoryContext> {
  requireScope(scope, 'work');
  const graph = memoryGraphEnabled() && (await import('../application/memory-graph/recall.js')).graphRecallAvailable();
  return buildMemoryContext({ topicId: scope.topicId, identityId: scope.identityId, userText: input.userText, promoteFirst: input.promoteFirst, graph }, input.observe);
}

/**
 * The outbound step shared by the work and study assistants: project the personal facts the user
 * shared with this audience into the request. Reads the current grants on every call. A run that
 * already referenced a fact whose revision is no longer authorized is refused
 * (SHARED_REFERENCE_CHANGED), which is how a resume after revocation stops.
 */
export async function projectSharedFacts(
  scope: MemoryAccessScope,
  messages: ModelMessage[],
  sourceUserMessageId?: string,
  read: typeof sharedFactsForRequest = sharedFactsForRequest,
): Promise<{ messages: ModelMessage[]; facts: SharedFact[] }> {
  requireScope(scope, scope.identityId);
  if (scope.identityId === 'personal') throw scopeError();
  const projected = await read(messages, scope.identityId, sourceUserMessageId);
  // readFacts already filters by audience. Restating it here keeps the guarantee in one place and
  // fails closed: a fact without this audience is never sent, even if a future read stops filtering.
  if (projected.facts.some((fact) => !(scope.identityId === 'work' ? fact.work : fact.study))) throw scopeError();
  return projected;
}

/**
 * Personal assistant, request context: facts visible to the personal audience inside the given sequence range, ranked by the question's words.
 * `graph` 打开统一图谱的实体扩展：问题里唯一命中的实体本名参与打分，沿它的提及边的事实进入同一套排序；门槛和预算不变。
 */
export async function personalContextFacts(
  tx: Prisma.TransactionClient,
  scope: MemoryAccessScope,
  range: ContextRange & { question: string },
  options: { graph?: boolean } = {},
): Promise<Array<ContextFact & { rank: number }>> {
  requireScope(scope, 'personal');
  // The timeline and the owner come from the runtime's own claim; they must be the ones in the scope.
  if (scope.timelineId !== range.scope.timelineId || scope.ownerId !== range.scope.ownerId) throw scopeError();
  const list = /记忆|what do you remember/i.test(range.question);
  let expansion: { words: string[]; entityIds: string[] } | null = null;
  if (options.graph && !list && memoryGraphEnabled()) {
    const recall = await import('../application/memory-graph/recall.js');
    if (recall.graphRecallAvailable()) expansion = await recall.expandPersonalQuery(tx, { timelineId: scope.timelineId!, question: range.question });
  }
  const words = [...new Set([...questionWords(range.question), ...(expansion?.words ?? [])])];
  if (!list && !words.length) return [];
  const rank = words.map((word) => Prisma.sql`CASE WHEN instr(lower(m.content), ${word})>0 THEN ${Math.min(word.length, 8)} ELSE 0 END`);
  // 沿提及边纳入：只认来源版本与事实当前版本一致的派生或已确认的边。
  if (expansion?.entityIds.length) rank.push(Prisma.sql`CASE WHEN EXISTS (SELECT 1 FROM GraphLink l WHERE l.fromType='memory' AND l.fromId=m.id AND l.toType='entity' AND l.toId IN (${Prisma.join(expansion.entityIds)}) AND l.relation IN ('label','mentions') AND l.sourceType IN ('derived','confirmed') AND json_extract(l.evidence,'$[0].revision')=m.revision) THEN 2 ELSE 0 END`);
  const score = rank.length ? Prisma.sql`(${Prisma.join(rank, ' + ')})` : Prisma.sql`0`;
  const rows = await tx.$queryRaw<{ id: string; content: string; revision: number; seq: number; visibleAt: string; rank: number }[]>`
    SELECT m.id,m.content,m.revision,a.sourceSeq AS seq,m.updatedAt AS visibleAt,
      ${score} AS rank
    FROM PersonalFactAccess a JOIN Memory m ON m.id=a.memoryId
    WHERE a.timelineId=${range.scope.timelineId} AND m.identity_id='personal' AND m.status='active'
      AND a.sourceSeq>${range.afterSeq} AND a.sourceSeq<${range.beforeSeq} AND m.updatedAt<${range.cutoffAt}
      ${list ? Prisma.empty : Prisma.sql`AND ${score}>0`}
    ORDER BY rank DESC,a.sourceSeq DESC LIMIT ${range.limit}
  `;
  return rows.map((row) => ({ ...row, scope: range.scope, ref: { kind: 'memory', id: row.id, revision: row.revision } }));
}

/** Personal assistant, listing: the same store through the audience-independent read. */
export async function listPersonalFacts(scope: MemoryAccessScope, before = Number.MAX_SAFE_INTEGER) {
  requireScope(scope, 'personal');
  return readFacts(scope.timelineId!, 'personal', '', before);
}

/**
 * Whether an assistant may read one memory row by ID (the memory_read tool). Personal rows never
 * resolve through this client, and a row belongs to exactly one assistant.
 */
export function assertReadableMemory(scope: MemoryAccessScope, memory: { identityId: string }) {
  requireScope(scope, scope.identityId);
  if (memory.identityId !== scope.identityId) throw new DomainError('NOT_FOUND', '记忆不存在', 404);
}

/** Question words used to rank personal facts: the timeline tokenizer, multi-character words only, at most twenty. */
export const questionWords = (question: string) => tokens(question).filter((word) => word.length > 1).slice(0, 20);

/** The workspace registered on this machine, for evidence correlation only. Absent until the first sync setup. */
export async function registeredWorkspaceId(): Promise<string | null> {
  const row = await personalStore.syncWorkspace.findUnique({ where: { id: 'workspace' }, select: { workspaceId: true } });
  return row?.workspaceId ?? null;
}
