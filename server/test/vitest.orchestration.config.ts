import { join } from 'node:path';
import { mergeConfig } from 'vitest/config';
import base from '../vitest.config.js';

const root = process.env.DOVUN_ORCH_FIXTURE_ROOT;
if (!root) throw new Error('Use run-orchestration-isolated.mjs to start this fixture');

export default mergeConfig(base, {
  envDir: root,
  cacheDir: join(root, 'cache'),
  server: { host: '127.0.0.1', hmr: false },
  test: {
    include: ['src/orchestration.test.ts', 'src/orchestration-phase2.test.ts'],
    pool: 'threads',
  },
});
