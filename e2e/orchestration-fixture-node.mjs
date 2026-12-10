import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { installProcessTransport } from './harness-process-transport.mjs';

const slot = process.argv[2];
const http = await installProcessTransport(slot);
const root = dirname(process.cwd());
const path = join(root, `node-${slot}.json`);
assert.equal(process.argv[3], path);
const stat = lstatSync(path);
assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600);
const { config, log, delay, gh, decoyPort } = JSON.parse(readFileSync(path, 'utf8'));
assert.equal(config.server, process.env.DOVUN_FIXTURE_ORIGIN);
assert.equal(realpathSync(config.dataDir), config.dataDir);
assert.ok(!lstatSync(join(root, 'data/sync-device.json'), { throwIfNoEntry: false }));
Object.assign(process.env, {
  DOVUN_CODEX_BIN: fileURLToPath(new URL('../server/test/stub-orchestration-cli.mjs', import.meta.url)),
  GIT_ALLOW_PROTOCOL: 'file', GIT_EXEC_PATH: '/Library/Developer/CommandLineTools/usr/libexec/git-core',
  GIT_TEMPLATE_DIR: join(root, 'config'), STUB_LOG: log, STUB_DELAY_MS: delay, DOVUN_ORCH_DECOY_PORT: String(decoyPort),
  ...(gh ? { DOVUN_GH_BIN: gh } : {}),
});
const { NodeAgent } = await import('../server/src/node-agent/agent.ts');
const agent = new NodeAgent(config, http);
const foreignJob = await http(config.server + '/api/v1/node/jobs/foreign-fixture-job/result', {
  method: 'POST', headers: { Authorization: `Node ${config.token}` }, body: '{}',
});
assert.equal(foreignJob.status, 403);
console.log(`Seatbelt NodeAgent fixture config=${path}; dataDir=${config.dataDir}; unknown job denied=403`);
for await (const line of createInterface({ input: process.stdin })) {
  try {
    if (line === 'close') {
      await agent.shutdown('signal');
      console.log('ORCH_FIXTURE_REPLY ok');
      break;
    }
    if (line === 'poll') await agent.pollOnce();
    else if (line === 'idle') await agent.idle();
    else throw new Error('Unknown fixture command');
    console.log('ORCH_FIXTURE_REPLY ok');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log('ORCH_FIXTURE_REPLY ' + message.split(config.token).join('[redacted]').replace(/[\r\n]/g, ' '));
  }
}
process.stdin.destroy();
