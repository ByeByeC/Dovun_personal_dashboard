// Test-only parent of the isolated API. Only its own child can be restarted.
// Never signal a PID from a file or expose a restart endpoint in the application.
import { spawn } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const { E2E_DATABASE_FILE: file, PORT: port } = process.env;
const path = resolve('e2e/.data', file ?? '');
if (!/^item23-restart-[a-z0-9-]+\.db$/.test(file) || process.env.DATABASE_URL !== 'file:' + path
    || process.env.DOVUN_DATA_DIR !== path + '-runtime' || process.env.DOVUN_SERVER_MODE !== '0'
    || process.env.DOVUN_SYNC_URL || process.env.DOVUN_SYNC_TOKEN || process.env.DOVUN_BIND_HOST !== '127.0.0.1'
    || !process.env.DOVUN_ITEM23_LOOPBACK_PORTS?.split(',').includes(port)) throw new Error('Expected isolated restart fixture');
const signal = path + '.restart';
const ready = path + '.ready';
for (const marker of [signal, ready]) rmSync(marker, { force: true });
let child;
let stopping = false;
for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => {
  stopping = true;
  child?.kill('SIGTERM');
});
while (!stopping) {
  child = spawn(process.execPath, ['--import', './e2e/mock-kimi-code.mjs', '--import', 'tsx', 'server/src/index.ts'],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = once(child, 'exit');
  let up = false;
  for (let n = 0; n < 300 && !stopping && child.exitCode === null; n++) {
    try {
      await fetch('http://127.0.0.1:' + port + '/api/v1/auth/session', { signal: AbortSignal.timeout(1000) });
      up = true;
      break;
    } catch { await delay(100); }
  }
  if (!up && !stopping) { child.kill(); throw new Error('Isolated API failed to start'); }
  writeFileSync(ready, String(child.pid));
  while (!stopping && !existsSync(signal) && child.exitCode === null && child.signalCode === null) await delay(100);
  if (!stopping && !existsSync(signal)) throw new Error('Unexpected API exit');
  rmSync(signal, { force: true });
  rmSync(ready, { force: true });
  child.kill('SIGTERM');
  await exited;
}
