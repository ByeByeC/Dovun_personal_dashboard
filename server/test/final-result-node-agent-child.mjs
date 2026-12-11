import { NodeAgent } from '../src/node-agent/agent.js';

const config = JSON.parse(process.env.DOVUN_CHILD_NODE_CONFIG ?? '{}');
const agent = new NodeAgent(config);
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await agent.shutdown('signal').catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
(async () => {
  while (!stopping) {
    await agent.pollOnce(2000).catch((error) => console.error('[child]', error instanceof Error ? error.message : error));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
})().catch((error) => { console.error('[child]', error); process.exit(1); });
