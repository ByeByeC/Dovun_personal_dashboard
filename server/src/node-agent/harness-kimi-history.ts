import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { asObject } from './harness-codex.js';
import { KIMI_HOME } from './harness-kimi-client.js';
import { nativeFailureSummary } from './harness-native-failure.js';

export type KimiRecordedTurn = { input: string; status?: 'failed' | 'interrupted'; error?: string };

export function kimiUserText(value: unknown) {
  return typeof value === 'string' && value.trim() && !/^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(value)
    ? value : '';
}

/** ACP replays messages but omits turn.ended. Read its native main-agent wire journal without taking a session lock. */
export async function readKimiRecordedTurns(sessionId: string, cwd: string) {
  if (!/^[\w-]{1,180}$/.test(sessionId)) return [];
  const root = join(KIMI_HOME(), 'sessions');
  const workspaces = await readdir(root, { withFileTypes: true }).catch(() => []);
  const candidates = await Promise.all(workspaces.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const path = join(root, entry.name, 'session_' + sessionId, 'agents', 'main', 'wire.jsonl');
    const info = await stat(path).catch(() => null);
    return info?.isFile() && info.size <= 64 * 1024 * 1024 ? path : undefined;
  }));
  const paths = candidates.filter((path): path is string => path !== undefined);
  if (paths.length !== 1) return [];
  return readWire(paths[0]!, cwd).catch(() => []);
}

async function readWire(path: string, cwd: string) {
  const turns: KimiRecordedTurn[] = [];
  const byId = new Map<number, KimiRecordedTurn>();
  let workspace: string | undefined;
  const stream = createReadStream(path);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row: Record<string, unknown>;
      try { row = asObject(JSON.parse(line)); }
      catch { continue; }
      if (row.type === 'environment.set_binding' && typeof row.cwd === 'string') workspace ??= row.cwd;
      if (typeof row.turnId !== 'number') continue;
      if (row.type === 'turn.prompt') {
        const parts = Array.isArray(row.input) ? row.input.map(asObject) : [];
        const input = parts.filter((part) => part.type === 'text').map((part) => kimiUserText(part.text)).join('');
        if (!input) continue;
        const turn = { input };
        turns.push(turn);
        byId.set(row.turnId, turn);
      } else if (row.type === 'turn.ended') {
        const turn = byId.get(row.turnId);
        if (!turn) continue;
        byId.delete(row.turnId);
        if (row.reason === 'failed') {
          turn.status = 'failed';
          turn.error = nativeFailureSummary(row.error);
        } else if (row.reason === 'cancelled') turn.status = 'interrupted';
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (workspace && await realpath(workspace).catch(() => null) !== cwd) return [];
  return turns;
}
