import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const out = process.argv[2];
const { ODW_RUN_ID: runId, ODW_RUN_STATE: state } = process.env;
if (!out || !isAbsolute(out) || !/^\d{8}-\d{6}-[a-f0-9]{6}$/.test(runId ?? '') ||
    !['done', 'failed', 'stopped', 'waiting'].includes(state)) {
  throw new Error('Invalid ODW notification');
}
// Local handoff only: never copy prompt, shell output, or external URLs.
const id = `${runId}-${randomUUID()}`;
const temp = join(out, `.${id}.tmp`);
await writeFile(temp, JSON.stringify({ runId, state, receivedAt: new Date().toISOString() }) + '\n', { mode: 0o600, flag: 'wx' });
await rename(temp, join(out, `${id}.json`));
