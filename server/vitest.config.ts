import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [{ find: /^supertest$/, replacement: fileURLToPath(new URL('./test/supertest-stable.ts', import.meta.url)) }],
  },
  test: {
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    // This two-process loopback fixture is a node:test entry (`node --test ...`), not a
    // Vitest suite; it owns its launcher environment and must not be collected here.
    exclude: ['test/work-relay-loopback.test.mjs'],
    setupFiles: ['./test/settle-runs.ts'],
  },
});
