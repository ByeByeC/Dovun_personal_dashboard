import type { ModelMessage } from '../agent.js';
import type { ContextOutput } from './context/contracts.js';

export type BranchTarget = { project: string; device: string | null };
export type IntentRequest = (messages: ModelMessage[], signal: AbortSignal) => Promise<unknown>;

/** Branch reads are no longer offered. The question stays an ordinary personal reply. */
export async function proposeBranch(_context: ContextOutput, _request: IntentRequest, _signal: AbortSignal): Promise<BranchTarget | undefined> {
  return undefined;
}

// Consume one completed, non-streaming assistant choice. A transport end alone is insufficient.
export async function readIntentResponse(response: Response): Promise<unknown> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) { void reader.cancel().catch(() => {}); return; }
      parts.push(value);
    }
    const envelope = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (envelope.error || !Array.isArray(envelope.choices) || envelope.choices.length !== 1) return;
    const [choice] = envelope.choices;
    const message = choice?.message;
    if ((choice.index !== undefined && choice.index !== 0) || choice.finish_reason !== 'stop' ||
      message?.role !== 'assistant' || message.refusal || message.tool_calls || message.function_call ||
      typeof message.content !== 'string' || message.content.length > 1200) return;
    try { return JSON.parse(message.content); } catch { return; }
  } finally { reader.releaseLock(); }
}
