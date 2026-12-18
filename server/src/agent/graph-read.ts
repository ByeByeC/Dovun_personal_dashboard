import { z } from 'zod';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { ownerActor } from '../application/security.js';
import { readUnifiedGraph } from '../application/memory-graph/read.js';
import { graphRecallAvailable } from '../application/memory-graph/recall.js';
import { normalizeName } from '../application/memory-graph/model.js';
import type { StoredChatContext } from './chat-context.js';
import { builtinToolMessageId } from './ids.js';

const inputSchema = z.object({
  q: z.string().trim().min(1).max(200),
  range: z.number().int().min(1).max(2).default(1),
  limit: z.number().int().min(1).max(12).default(8),
}).strict();

/** A bounded projection over the canonical authorized graph; never a second graph or graph QA call. */
export async function readAssistantGraph(args: Record<string, unknown>, context: StoredChatContext, conversationId: string, ownerVerified: boolean) {
  const input = inputSchema.safeParse(args);
  if (!input.success) throw new DomainError('INVALID_TOOL_ARGUMENTS', '图谱查询只接受 q、1–2 跳 range 和 1–12 条 limit', 400);
  if (!ownerVerified) throw new DomainError('CAPABILITY_UNAVAILABLE', '缺少已验证的图谱读取身份', 403);
  if (context.identityId !== 'work' || (context.schemaVersion === 3 && context.mode === 'cleared')) throw new DomainError('CAPABILITY_UNAVAILABLE', '当前工作上下文不能读取图谱', 403);
  const conversation = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { identityId: true } });
  if (conversation?.identityId !== 'work') throw new DomainError('CAPABILITY_UNAVAILABLE', '只有当前执行的工作助手可以读取图谱', 403);
  if (!graphRecallAvailable()) throw new DomainError('GRAPH_UNAVAILABLE', '统一图谱未开启，或当前执行端是绑定副本', 409);
  const topicId = context.scope.kind === 'topic' ? context.scope.topicId : null;
  const graph = await readUnifiedGraph({ actor: ownerActor, topicId, q: input.data.q, mode: 'fast', range: input.data.range, includeHistory: false, perspective: 'work' });
  const terms = normalizeName(input.data.q).split(' ').filter(Boolean);
  const candidates = graph.nodes.filter(node => node.type === 'memory' || node.type === 'entity');
  const ordered = candidates.map((node, index) => ({ node, index, direct: terms.every(term => normalizeName(node.title).includes(term)) ? 1 : 0 }))
    .sort((left, right) => right.direct - left.direct || left.index - right.index).map(item => item.node);
  const nodes = ordered.slice(0, input.data.limit);
  const ids = new Set(nodes.map(node => node.id));
  const edges = graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)).slice(0, 24);
  return {
    items: nodes.map(node => ({
      type: node.type,
      id: node.rawId,
      title: node.title,
      ...(node.kind ? { kind: node.kind } : {}),
      ...(node.revision !== undefined ? { revision: node.revision } : {}),
      ...(node.excerpt ? { excerpt: node.excerpt.slice(0, 240) } : {}),
      ...(node.type === 'entity' && node.memoryCount !== undefined ? { memoryCount: node.memoryCount } : {}),
    })),
    edges: edges.map(edge => ({ relation: edge.relation, from: edge.from, to: edge.to })),
    matched: nodes.length,
    truncated: graph.truncated || candidates.length > nodes.length,
    range: input.data.range,
  };
}

/** Marker stored only on internal tool envelopes so public projections can redact graph-derived readbacks. */
export const GRAPH_SOURCE_PROJECTION = 'graph-source' as const;

type PublicResultLike = { success?: unknown; data?: unknown; error?: unknown; code?: unknown };

/** Safe public metadata of a read_context_source result derived from graph content. */
export function redactGraphDerivedResult(value: PublicResultLike) {
  const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data) ? value.data as Record<string, unknown> : null;
  return {
    success: value.success === true,
    ...(value.success === true ? {
      data: {
        ...(typeof data?.messageId === 'string' ? { messageId: data.messageId } : {}),
        ...(typeof data?.role === 'string' ? { role: data.role } : {}),
        ...(typeof data?.offset === 'number' ? { offset: data.offset } : {}),
        ...(typeof data?.totalCharacters === 'number' ? { totalCharacters: data.totalCharacters } : {}),
        ...(data && (typeof data.nextOffset === 'number' || data.nextOffset === null) ? { nextOffset: data.nextOffset } : {}),
        redacted: true,
      },
    } : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
    ...(typeof value.code === 'string' ? { code: value.code } : {}),
  };
}

/** Whether a stored tool row is graph_read or a read_context_source derived from graph content. */
export function isGraphDerivedToolContent(raw: string): boolean {
  try {
    const row = JSON.parse(raw) as Record<string, unknown>;
    return row.toolName === 'graph_read' || (row.toolName === 'read_context_source' && row.publicProjection === GRAPH_SOURCE_PROJECTION);
  } catch { return false; }
}

/** Safe public pairing ID carried by a stored graph-scoped tool row, if present. */
export function publicToolCallIdForToolContent(raw: string): string | null {
  try {
    const row = JSON.parse(raw) as Record<string, unknown>;
    if ((row.toolName === 'graph_read' || row.toolName === 'read_context_source') && typeof row.sourceMessageId === 'string') return row.sourceMessageId;
    return null;
  } catch { return null; }
}

/** Browser telemetry for graph tools. The full authorized result stays only in model execution history. */
export function graphToolContentForSnapshot(raw: string): string {
  try {
    const row = JSON.parse(raw) as Record<string, unknown>;
    if (row.toolName === 'graph_read') {
      const data = row.data && typeof row.data === 'object' ? row.data as { items?: unknown[]; truncated?: boolean } : null;
      return JSON.stringify({
        toolName: 'graph_read',
        ...(typeof row.sourceMessageId === 'string' ? { toolCallId: row.sourceMessageId } : {}),
        ...(typeof row.sourceMessageId === 'string' ? { sourceMessageId: row.sourceMessageId } : {}),
        ...(typeof row.assistantMessageId === 'string' ? { assistantMessageId: row.assistantMessageId } : {}),
        success: row.success === true,
        ...(row.success === true ? { data: { matched: data?.items?.length ?? 0, truncated: data?.truncated === true } } : {}),
        ...(typeof row.error === 'string' ? { error: row.error } : {}),
        ...(typeof row.code === 'string' ? { code: row.code } : {}),
      });
    }
    if (row.toolName === 'read_context_source') {
      const safeId = typeof row.sourceMessageId === 'string' ? row.sourceMessageId : undefined;
      if (row.publicProjection === GRAPH_SOURCE_PROJECTION) {
        return JSON.stringify({
          toolName: 'read_context_source',
          ...(safeId ? { toolCallId: safeId, sourceMessageId: safeId } : {}),
          ...(typeof row.assistantMessageId === 'string' ? { assistantMessageId: row.assistantMessageId } : {}),
          ...redactGraphDerivedResult(row),
        });
      }
      const { publicProjection: _privateMarker, ...rest } = row;
      return JSON.stringify({ ...rest, ...(safeId ? { toolCallId: safeId } : {}) });
    }
    return raw;
  } catch { return raw; }
}

/** Keep call/result pairing while removing graph query text from public conversation snapshots. */
export function graphToolCallsForSnapshot(raw: string | null, runId: string, assistantMessageId: string): string | null {
  if (!raw) return raw;
  try {
    const calls = JSON.parse(raw) as Array<{ function?: { name?: string; arguments?: string } }>;
    if (!Array.isArray(calls)) return raw;
    let changed = false;
    const projected = calls.map(call => {
      const name = call.function?.name;
      if (name !== 'graph_read' && name !== 'read_context_source') return call;
      changed = true;
      return {
        ...call,
        id: builtinToolMessageId(runId, assistantMessageId, (call as { id?: string }).id ?? ''),
        function: { ...call.function, ...(name === 'graph_read' ? { arguments: '{}' } : {}) },
      };
    });
    return changed ? JSON.stringify(projected) : raw;
  } catch { return raw; }
}
