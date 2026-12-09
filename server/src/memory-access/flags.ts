import { runtimeEnv } from '../shared/runtime-env.js';

// Switches for memory-access diagnostics and the recall shadow policy. Both are off unless the
// operator opts in through the environment; there is no settings or UI entry. Nothing here
// changes what is sent to the model.

export type MemoryAccessFlags = { diagnostics: boolean; shadow: boolean; traceTtlHours: number };

export const DEFAULT_TRACE_TTL_HOURS = 24 * 7;
const MIN_TRACE_TTL_HOURS = 1;
const MAX_TRACE_TTL_HOURS = 24 * 30;

const enabled = (value: string | undefined) => value === '1' || value?.toLowerCase() === 'on' || value?.toLowerCase() === 'true';

export function envMemoryAccessFlags(env: NodeJS.ProcessEnv = process.env): MemoryAccessFlags {
  const hours = Number(runtimeEnv('MEMORY_TRACE_TTL_HOURS', env));
  return {
    diagnostics: enabled(runtimeEnv('MEMORY_DIAGNOSTICS', env)),
    shadow: enabled(runtimeEnv('MEMORY_SHADOW', env)),
    traceTtlHours: Number.isFinite(hours) && hours > 0 ? Math.min(MAX_TRACE_TTL_HOURS, Math.max(MIN_TRACE_TTL_HOURS, hours)) : DEFAULT_TRACE_TTL_HOURS,
  };
}

let override: Partial<MemoryAccessFlags> | null = null;

export function memoryAccessFlags(): MemoryAccessFlags {
  return { ...envMemoryAccessFlags(), ...(override ?? {}) };
}

/** Process-level override for tests and ad-hoc diagnosis. Pass null to return to the environment. */
export function setMemoryAccessFlags(patch: Partial<MemoryAccessFlags> | null) {
  override = patch;
}

/** The shadow policy reads the recall record of earlier requests, so it implies recording traces. */
export function memoryTraceEnabled() {
  const flags = memoryAccessFlags();
  return flags.diagnostics || flags.shadow;
}

export function memoryShadowEnabled() {
  return memoryAccessFlags().shadow;
}
