import { defineConfig } from '@playwright/test';
import base from './playwright.config.js';

/** Isolated synthetic graph assistant acceptance. Ports are supplied as 39811–39813 by the runner. */
export default defineConfig({
  ...base,
  testMatch: /assistant-graph-activity\.spec\.ts$/,
  outputDir: 'test-results/item137-graph',
  timeout: 90_000,
  retries: 0,
  projects: [base.projects![0]],
  webServer: base.webServer!.map(server => ({
    ...server,
    env: server.command?.includes('server/src/index.ts') ? { ...server.env, MEMORY_GRAPH: '1', DOVUN_MEMORY_GRAPH: '1' } : server.env,
  })),
});
