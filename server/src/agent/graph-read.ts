import { z } from 'zod';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { ownerActor } from '../application/security.js';
import { readUnifiedGraph } from '../application/memory-graph/read.js';
import { graphRecallAvailable } from '../application/memory-graph/recall.js';
import { normalizeName } from '../application/memory-graph/model.js';
import type { StoredChatContext } from './chat-context.js';
import { builtinToolMessageId, isGraphScopedTool } from './ids.js';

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

/** Whether a stored tool row is graph_read or a read_context_source explicitly marked as graph-derived. */
export function isGraphDerivedToolContent(raw: string): boolean {
  try {
    const row = JSON.parse(raw) as Record<string, unknown>;
    return row.toolName === 'graph_read' || (row.toolName === 'read_context_source' && row.publicProjection === GRAPH_SOURCE_PROJECTION);
  } catch { return false; }
}

/** Safe public pairing ID carried by a stored graph-scoped tool row, if present. */
export function publicToolCallIdForToolContent(raw: string, fallbackId?: string | null): string | null {
  try {
    const row = JSON.parse(raw) as Record<string, unknown>;
    if (!isGraphScopedTool(typeof row.toolName === 'string' ? row.toolName : null)) return null;
    if (typeof row.sourceMessageId === 'string' && row.sourceMessageId) return row.sourceMessageId;
    return fallbackId ?? null;
  } catch { return fallbackId ?? null; }
}

export type ToolContentProjectionOptions = {
  publicToolCallId?: string | null;
  graphDerived?: boolean;
};

/** Browser telemetry for graph tools. The full authorized result stays only in model execution history. */
export function graphToolContentForSnapshot(raw: string, options: ToolContentProjectionOptions = {}): string {
  try {
    const row = JSON.parse(raw) as Record<string, unknown>;
    const safeId = options.publicToolCallId ?? (typeof row.sourceMessageId === 'string' ? row.sourceMessageId : undefined);
    if (row.toolName === 'graph_read') {
      const data = row.data && typeof row.data === 'object' ? row.data as { items?: unknown[]; truncated?: boolean } : null;
      const matched = data && 'matched' in data && typeof (data as { matched?: unknown }).matched === 'number'
        ? (data as { matched: number }).matched
        : data?.items?.length ?? 0;
      return JSON.stringify({
        toolName: 'graph_read',
        ...(safeId ? { toolCallId: safeId, sourceMessageId: safeId } : {}),
        ...(typeof row.assistantMessageId === 'string' ? { assistantMessageId: row.assistantMessageId } : {}),
        success: row.success === true,
        ...(row.success === true ? { data: { matched, truncated: data?.truncated === true } } : {}),
        ...(typeof row.error === 'string' ? { error: row.error } : {}),
        ...(typeof row.code === 'string' ? { code: row.code } : {}),
      });
    }
    if (row.toolName === 'read_context_source') {
      if (options.graphDerived === true || row.publicProjection === GRAPH_SOURCE_PROJECTION) {
        return JSON.stringify({
          toolName: 'read_context_source',
          ...(safeId ? { toolCallId: safeId, sourceMessageId: safeId } : {}),
          ...(typeof row.assistantMessageId === 'string' ? { assistantMessageId: row.assistantMessageId } : {}),
          ...redactGraphDerivedResult(row),
        });
      }
      const { publicProjection: _privateMarker, ...rest } = row;
      const existingSource = typeof row.sourceMessageId === 'string' ? row.sourceMessageId : safeId;
      return JSON.stringify({ ...rest, ...(safeId ? { toolCallId: safeId, ...(existingSource ? { sourceMessageId: existingSource } : {}) } : {}) });
    }
    return raw;
  } catch { return raw; }
}

/** Keep call/result pairing while removing graph query text from public conversation snapshots. */
export function graphToolCallsForSnapshot(
  raw: string | null,
  runId: string,
  assistantMessageId: string,
  fallbackPublicId?: (assistantMessageId: string, rawCallId: string, toolName: string) => string | null | undefined,
): string | null {
  if (!raw) return raw;
  try {
    const calls = JSON.parse(raw) as Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
    if (!Array.isArray(calls)) return raw;
    let changed = false;
    const projected = calls.map(call => {
      const name = call.function?.name;
      if (!isGraphScopedTool(name)) return call;
      changed = true;
      const rawCallId = typeof call.id === 'string' ? call.id : '';
      const publicId = (runId ? builtinToolMessageId(runId, assistantMessageId, rawCallId) : null)
        ?? fallbackPublicId?.(assistantMessageId, rawCallId, name ?? '')
        ?? builtinToolMessageId(runId, assistantMessageId, rawCallId);
      return {
        ...call,
        id: publicId,
        function: { ...call.function, ...(name === 'graph_read' ? { arguments: '{}' } : {}) },
      };
    });
    return changed ? JSON.stringify(projected) : raw;
  } catch { return raw; }
}

/** Graph_read events/results exposed to browsers only ever carry status, counts and safe errors. */
export function projectGraphReadResultForPublic(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const result = value as Record<string, unknown>;
  const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data as Record<string, unknown> : null;
  const matched = typeof data?.matched === 'number' && Number.isFinite(data.matched)
    ? data.matched
    : Array.isArray(data?.items) ? data.items.length : 0;
  return {
    success: result.success === true,
    ...(result.success === true ? { data: { matched, truncated: data?.truncated === true } } : {}),
    ...(typeof result.error === 'string' ? { error: result.error } : {}),
    ...(typeof result.code === 'string' ? { code: result.code } : {}),
  };
}

export function isPublicToolCallId(value: unknown): value is string {
  return typeof value === 'string' && /^tool_[0-9a-f]{24}$/.test(value);
}

const rawCallKey = (assistantMessageId: string, rawCallId: string) => `${assistantMessageId}\u0000${rawCallId}`;

type ParsedToolRow = {
  toolName: string;
  rawToolCallId: string | null;
  assistantMessageId: string | null;
  sourceMessageId: string | null;
};

function parseToolRow(content: string): ParsedToolRow | null {
  try {
    const row = JSON.parse(content) as Record<string, unknown>;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const toolName = typeof row.toolName === 'string' ? row.toolName : '';
    if (!isGraphScopedTool(toolName)) return null;
    return {
      toolName,
      rawToolCallId: typeof row.toolCallId === 'string' ? row.toolCallId : null,
      assistantMessageId: typeof row.assistantMessageId === 'string' ? row.assistantMessageId : null,
      sourceMessageId: typeof row.sourceMessageId === 'string' && row.sourceMessageId ? row.sourceMessageId : null,
    };
  } catch { return null; }
}

export type GraphToolProjectionInfo = {
  rowId: string;
  publicId: string;
  toolName: string;
  rawToolCallId: string | null;
  assistantMessageId: string | null;
  graphDerived: boolean;
  content: string;
  parsed: Record<string, unknown> | null;
};

type GraphEventToolInfo = { publicId: string; toolName: string; graphDerived: boolean };

type GraphProjectionMessageRow = { id: string; content: string; toolCallId?: string | null };
type GraphProjectionDb = {
  message: { findMany: (args: any) => Promise<any[]> };
  agentRunEvent?: { findMany: (args: any) => Promise<any[]> };
};

function parseCallSourceId(sourceId: string): { runId: string; assistantMessageId: string; rawCallId: string } | null {
  if (!sourceId.startsWith('call:')) return null;
  const rest = sourceId.slice('call:'.length);
  const first = rest.indexOf(':');
  if (first <= 0) return null;
  const runId = rest.slice(0, first);
  const remainder = rest.slice(first + 1);
  const second = remainder.indexOf(':');
  if (second <= 0) return null;
  return { runId, assistantMessageId: remainder.slice(0, second), rawCallId: remainder.slice(second + 1) };
}

function looksLikeGraphSourceReadback(data: Record<string, unknown> | null): boolean {
  if (!data || typeof data.content !== 'string') return false;
  const content = data.content;
  return content.includes('"toolName":"graph_read"') || (content.includes('"items":[') && content.includes('"edges":['));
}

/** Read-time legacy projection shared by snapshots and persisted run events. */
export class GraphPublicProjection {
  private rowsByRowId = new Map<string, GraphToolProjectionInfo>();
  private rowsByPublicId = new Map<string, GraphToolProjectionInfo>();
  private rowsByAssistantRaw = new Map<string, GraphToolProjectionInfo>();
  private rowsByRawId = new Map<string, GraphToolProjectionInfo | null>();
  private eventsByAssistantRaw = new Map<string, GraphEventToolInfo>();
  private eventsByPublicId = new Map<string, GraphEventToolInfo>();
  private eventsByRawId = new Map<string, GraphEventToolInfo | null>();

  addRow(row: GraphProjectionMessageRow, parsed: ParsedToolRow, publicId: string): GraphToolProjectionInfo {
    const content = row.content;
    let parsedContent: Record<string, unknown> | null = null;
    try {
      const value = JSON.parse(content) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) parsedContent = value as Record<string, unknown>;
    } catch { /* keep row content as-is for callers */ }
    const info: GraphToolProjectionInfo = {
      rowId: row.id,
      publicId,
      toolName: parsed.toolName,
      rawToolCallId: parsed.rawToolCallId ?? (typeof row.toolCallId === 'string' ? row.toolCallId : null),
      assistantMessageId: parsed.assistantMessageId,
      graphDerived: false,
      content,
      parsed: parsedContent,
    };
    this.rowsByRowId.set(row.id, info);
    this.rowsByPublicId.set(publicId, info);
    if (info.assistantMessageId && info.rawToolCallId) {
      const key = rawCallKey(info.assistantMessageId, info.rawToolCallId);
      if (!this.rowsByAssistantRaw.has(key)) this.rowsByAssistantRaw.set(key, info);
    }
    if (info.rawToolCallId) {
      const existing = this.rowsByRawId.get(info.rawToolCallId);
      this.rowsByRawId.set(info.rawToolCallId, existing === undefined ? info : existing === info ? info : null);
    }
    return info;
  }

  private derivedFor(info: GraphToolProjectionInfo, seen = new Set<string>()): boolean {
    if (info.toolName === 'graph_read') return true;
    if (info.toolName !== 'read_context_source') return false;
    if (info.parsed?.publicProjection === GRAPH_SOURCE_PROJECTION) return true;
    const data = info.parsed?.data && typeof info.parsed.data === 'object' && !Array.isArray(info.parsed.data)
      ? info.parsed.data as Record<string, unknown> : null;
    const targetId = typeof data?.messageId === 'string' ? data.messageId : null;
    if (!targetId || seen.has(info.rowId)) return false;
    seen.add(info.rowId);
    const target = this.rowsByRowId.get(targetId) ?? this.rowsByPublicId.get(targetId);
    return target ? this.derivedFor(target, seen) : false;
  }

  finalizeGraphDerived() {
    for (const info of this.rowsByRowId.values()) info.graphDerived = this.derivedFor(info);
  }

  addGraphEvent(rawData: unknown, runId: string | null) {
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) return;
    const data = rawData as Record<string, unknown>;
    const toolName = typeof data.toolName === 'string' ? data.toolName : '';
    if (!isGraphScopedTool(toolName)) return;
    const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : null;
    if (!toolCallId) return;
    const messageId = typeof data.messageId === 'string' ? data.messageId : null;
    const rawCallId = isPublicToolCallId(toolCallId) ? null : toolCallId;
    const publicId = isPublicToolCallId(toolCallId)
      ? toolCallId
      : messageId && runId ? builtinToolMessageId(runId, messageId, toolCallId) : null;
    if (!publicId) return;
    const info: GraphEventToolInfo = this.eventsByPublicId.get(publicId) ?? { publicId, toolName, graphDerived: false };
    if (!this.eventsByPublicId.has(publicId)) this.eventsByPublicId.set(publicId, info);
    if (rawCallId && messageId) {
      const key = rawCallKey(messageId, rawCallId);
      if (!this.rowsByAssistantRaw.has(key) && !this.eventsByAssistantRaw.has(key)) this.eventsByAssistantRaw.set(key, info);
    }
    if (rawCallId) {
      const existing = this.eventsByRawId.get(rawCallId);
      this.eventsByRawId.set(rawCallId, existing === undefined ? info : existing === info ? info : null);
    }
  }

  publicIdForAssistantCall(assistantMessageId: string, rawCallId: string): string | null {
    const key = rawCallKey(assistantMessageId, rawCallId);
    return this.rowsByAssistantRaw.get(key)?.publicId ?? this.eventsByAssistantRaw.get(key)?.publicId ?? null;
  }

  private resolveToolRow(row: GraphProjectionMessageRow): GraphToolProjectionInfo | null {
    const cached = this.rowsByRowId.get(row.id);
    if (cached) return cached;
    const parsed = parseToolRow(row.content);
    if (!parsed) return null;
    const fallback = parsed.assistantMessageId && parsed.rawToolCallId
      ? this.publicIdForAssistantCall(parsed.assistantMessageId, parsed.rawToolCallId) : null;
    const publicId = parsed.sourceMessageId ?? (isPublicToolCallId(row.id) ? row.id : fallback ?? row.id);
    const info = this.addRow({ id: row.id, content: row.content, toolCallId: row.toolCallId }, parsed, publicId);
    info.graphDerived = this.derivedFor(info);
    return info;
  }

  projectToolRow(row: GraphProjectionMessageRow): { toolCallId: string | null; content: string } {
    const info = this.resolveToolRow(row);
    if (!info) return { toolCallId: null, content: row.content };
    return {
      toolCallId: info.publicId,
      content: graphToolContentForSnapshot(row.content, { publicToolCallId: info.publicId, graphDerived: info.graphDerived }),
    };
  }

  private findForEvent(data: Record<string, unknown>, runId: string | null): GraphEventToolInfo | null {
    const messageId = typeof data.messageId === 'string' ? data.messageId : null;
    const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : null;
    if (messageId && toolCallId) {
      const key = rawCallKey(messageId, toolCallId);
      const row = this.rowsByAssistantRaw.get(key);
      if (row) return { publicId: row.publicId, toolName: row.toolName, graphDerived: row.graphDerived };
      const event = this.eventsByAssistantRaw.get(key);
      if (event) return event;
      if (runId && !isPublicToolCallId(toolCallId)) {
        const publicId = builtinToolMessageId(runId, messageId, toolCallId);
        const rowByHash = this.rowsByPublicId.get(publicId);
        if (rowByHash) return { publicId: rowByHash.publicId, toolName: rowByHash.toolName, graphDerived: rowByHash.graphDerived };
        const eventByHash = this.eventsByPublicId.get(publicId);
        if (eventByHash) return eventByHash;
      }
    }
    if (toolCallId) {
      const row = this.rowsByPublicId.get(toolCallId) ?? this.rowsByRowId.get(toolCallId);
      if (row) return { publicId: row.publicId, toolName: row.toolName, graphDerived: row.graphDerived };
      const event = this.eventsByPublicId.get(toolCallId);
      if (event) return event;
      if (!isPublicToolCallId(toolCallId)) {
        const byRaw = this.rowsByRawId.get(toolCallId) ?? this.eventsByRawId.get(toolCallId);
        if (byRaw) return { publicId: byRaw.publicId, toolName: byRaw.toolName, graphDerived: byRaw.graphDerived };
      }
    }
    return null;
  }

  private projectContextToolResult(value: Record<string, unknown>, runId: string | null): Record<string, unknown> {
    const toolCallId = typeof value.toolCallId === 'string' ? value.toolCallId : null;
    const sourceId = typeof value.sourceId === 'string' ? value.sourceId : null;
    let info: GraphToolProjectionInfo | GraphEventToolInfo | null = null;
    let safeId: string | null = null;
    let nextSourceId = sourceId;
    if (sourceId?.startsWith('message:')) {
      const candidate = sourceId.slice('message:'.length);
      info = this.rowsByPublicId.get(candidate) ?? this.rowsByRowId.get(candidate) ?? null;
      if (!info) {
        const event = this.eventsByPublicId.get(candidate);
        if (event) {
          info = event;
          if (toolCallId && isPublicToolCallId(toolCallId)) safeId = toolCallId;
          else if (toolCallId) {
            const rawEvent = this.eventsByRawId.get(toolCallId);
            if (rawEvent?.publicId === candidate) safeId = candidate;
          }
        }
      }
      if (!info) return value;
      safeId = safeId ?? info.publicId;
      nextSourceId = `message:${safeId}`;
    } else if (sourceId?.startsWith('call:')) {
      const parsed = parseCallSourceId(sourceId);
      if (!parsed) return value;
      const key = rawCallKey(parsed.assistantMessageId, parsed.rawCallId);
      const row = this.rowsByAssistantRaw.get(key);
      const event = this.eventsByAssistantRaw.get(key);
      if (row) info = row;
      else if (event) info = event;
      else {
        const publicId = builtinToolMessageId(parsed.runId || runId || '', parsed.assistantMessageId, parsed.rawCallId);
        const rowByHash = this.rowsByPublicId.get(publicId);
        const eventByHash = this.eventsByPublicId.get(publicId);
        info = rowByHash ?? eventByHash ?? null;
        if (!info) return value;
      }
      safeId = info.publicId;
      nextSourceId = `message:${safeId}`;
    } else if (toolCallId) {
      const row = this.rowsByPublicId.get(toolCallId) ?? this.rowsByRowId.get(toolCallId);
      if (row) info = row;
      else if (this.eventsByPublicId.has(toolCallId)) info = this.eventsByPublicId.get(toolCallId) ?? null;
      else if (!isPublicToolCallId(toolCallId)) {
        const byRaw = this.rowsByRawId.get(toolCallId) ?? this.eventsByRawId.get(toolCallId);
        if (byRaw) info = byRaw;
      }
      if (!info) return value;
      safeId = info.publicId;
    }
    if (!safeId) return value;
    if (value.toolCallId === safeId && nextSourceId === sourceId) return value;
    return { ...value, toolCallId: safeId, ...(nextSourceId !== sourceId ? { sourceId: nextSourceId } : {}) };
  }

  projectContextStats<T>(rawStats: T, runId: string | null): T {
    if (!rawStats || typeof rawStats !== 'object' || Array.isArray(rawStats)) return rawStats;
    const stats = rawStats as unknown as Record<string, unknown>;
    if (!Array.isArray(stats.toolResults)) return rawStats;
    let changed = false;
    const toolResults = stats.toolResults.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const projected = this.projectContextToolResult(item as Record<string, unknown>, runId);
      if (projected !== item) changed = true;
      return projected;
    });
    return (changed ? { ...stats, toolResults } : rawStats) as T;
  }

  projectEventData<T>(type: string, rawData: T, runIdFromRow: string | null): T {
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) return rawData;
    const data = rawData as Record<string, unknown>;
    const runId = typeof data.runId === 'string' ? data.runId : runIdFromRow;
    if (type === 'context_stats' && data.contextStats && typeof data.contextStats === 'object') {
      const projectedStats = this.projectContextStats(data.contextStats, runId);
      return (projectedStats === data.contextStats ? data : { ...data, contextStats: projectedStats }) as T;
    }
    const toolName = typeof data.toolName === 'string' ? data.toolName : '';
    if (!isGraphScopedTool(toolName)) return rawData;
    const info = this.findForEvent(data, runId);
    const rawCallId = typeof data.toolCallId === 'string' ? data.toolCallId : null;
    let safeId = info?.publicId ?? null;
    if (!safeId && rawCallId) {
      if (isPublicToolCallId(rawCallId)) safeId = rawCallId;
      else if (runId && typeof data.messageId === 'string') safeId = builtinToolMessageId(runId, data.messageId, rawCallId);
    }
    const next: Record<string, unknown> = { ...data };
    let changed = false;
    if (safeId && safeId !== rawCallId) { next.toolCallId = safeId; changed = true; }
    if (toolName === 'graph_read') {
      const args = data.arguments;
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length > 0) {
        next.arguments = {};
        changed = true;
      }
      if ('result' in data && data.result !== undefined) {
        const projectedResult = projectGraphReadResultForPublic(data.result);
        if (JSON.stringify(projectedResult) !== JSON.stringify(data.result)) {
          next.result = projectedResult;
          changed = true;
        }
      }
    }
    if (toolName === 'read_context_source' && 'result' in data && data.result && typeof data.result === 'object' && !Array.isArray(data.result)) {
      const result = data.result as Record<string, unknown>;
      const resultData = result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data as Record<string, unknown> : null;
      const graphDerived = resultData?.redacted === true || info?.graphDerived === true || (!info && looksLikeGraphSourceReadback(resultData));
      if (graphDerived) {
        const projectedResult = redactGraphDerivedResult(result);
        if (JSON.stringify(projectedResult) !== JSON.stringify(result)) {
          next.result = projectedResult;
          changed = true;
        }
      }
    }
    return (changed ? next : data) as T;
  }
}

export async function loadGraphPublicProjection(
  db: GraphProjectionDb,
  conversationId: string,
  options: { includeEvents?: boolean } = {},
): Promise<GraphPublicProjection> {
  const projection = new GraphPublicProjection();
  const graphRows = await db.message.findMany({
    where: {
      conversationId,
      role: 'tool',
      OR: [
        { content: { contains: '"toolName":"graph_read"' } },
        { content: { contains: '"toolName":"read_context_source"' } },
      ],
    },
    select: { id: true, content: true, toolCallId: true },
  }) as GraphProjectionMessageRow[];
  const parsedRows: Array<{ row: GraphProjectionMessageRow; parsed: ParsedToolRow }> = [];
  for (const row of graphRows) {
    const parsed = parseToolRow(row.content);
    if (parsed) parsedRows.push({ row, parsed });
  }
  const assistantIds = [...new Set(parsedRows.flatMap(({ parsed }) => parsed.assistantMessageId ? [parsed.assistantMessageId] : []))];
  const assistantRunIds = new Map<string, string>();
  if (assistantIds.length) {
    const assistants = await db.message.findMany({
      where: { conversationId, role: 'assistant', id: { in: assistantIds } },
      select: { id: true, partsJson: true },
    }) as Array<{ id: string; partsJson: string | null }>;
    for (const assistant of assistants) {
      try {
        const parts = JSON.parse(assistant.partsJson || '[]') as Array<{ type?: string; runId?: string }>;
        const runId = parts.find(part => part.type === 'assistant_citations' && typeof part.runId === 'string')?.runId;
        if (runId) assistantRunIds.set(assistant.id, runId);
      } catch { /* ignore malformed legacy parts */ }
    }
  }
  for (const { row, parsed } of parsedRows) {
    let publicId = parsed.sourceMessageId ?? (isPublicToolCallId(row.id) ? row.id : null);
    if (!publicId && parsed.assistantMessageId && parsed.rawToolCallId) {
      const runId = assistantRunIds.get(parsed.assistantMessageId);
      if (runId) publicId = builtinToolMessageId(runId, parsed.assistantMessageId, parsed.rawToolCallId);
    }
    projection.addRow(row, parsed, publicId ?? row.id);
  }
  if (options.includeEvents && db.agentRunEvent) {
    const graphEvents = await db.agentRunEvent.findMany({
      where: {
        type: { in: ['tool_call', 'tool_result'] },
        run: { conversationId },
        OR: [
          { dataJson: { contains: '"toolName":"graph_read"' } },
          { dataJson: { contains: '"toolName":"read_context_source"' } },
        ],
      },
      select: { runId: true, dataJson: true },
    }) as Array<{ runId: string; dataJson: string }>;
    for (const event of graphEvents) {
      try { projection.addGraphEvent(JSON.parse(event.dataJson), event.runId); } catch { /* ignore malformed legacy event */ }
    }
  }
  projection.finalizeGraphDerived();
  return projection;
}
