import { createHash } from 'node:crypto';

export function builtinToolMessageId(runId: string, assistantMessageId: string, toolCallId: string) {
  return `tool_${createHash('sha256').update(`${runId}:${assistantMessageId}:${toolCallId}`).digest('hex').slice(0, 24)}`;
}

/** Tools whose public calls/results share the graph privacy boundary. */
export function isGraphScopedTool(name: string | null | undefined) {
  return name === 'graph_read' || name === 'read_context_source';
}
