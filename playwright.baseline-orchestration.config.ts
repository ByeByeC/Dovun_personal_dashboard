// Stage 1 baseline acceptance for the original orchestration E2E, with the
// same isolated browser entry as the main baseline run.
//
//   npx playwright test -c playwright.baseline-orchestration.config.ts
import { defineConfig, devices } from '@playwright/test';
import { createHash } from 'node:crypto';
import { chromiumLaunchOptions, isolatedBrowserRuntime, loopbackProxy, refuseSyncCredentials } from './e2e/stage1-browser-isolation.js';

const root = process.cwd();
refuseSyncCredentials();
const apiPort = process.env.E2E_API_PORT ?? '3415';
const webPort = process.env.E2E_WEB_PORT ?? '5475';
const mockPort = process.env.MOCK_OPENAI_PORT ?? '4410';
const proxyPort = process.env.DENY_PROXY_PORT ?? '4411';
const databaseFile = process.env.E2E_DATABASE_FILE ?? 'orchestration-baseline.db';
process.env.E2E_API_PORT = apiPort;
process.env.E2E_WEB_PORT = webPort;
process.env.MOCK_OPENAI_PORT = mockPort;
process.env.E2E_DATABASE_URL = `file:../../e2e/.data/${databaseFile}`;
const web = `http://127.0.0.1:${webPort}`;
const { env: browserEnv } = isolatedBrowserRuntime(databaseFile);
const proxy = loopbackProxy(proxyPort);
const chromium = chromiumLaunchOptions(browserEnv);

export default defineConfig({
  testDir: './e2e',
  testMatch: /orchestration.*\.e2e\.ts$/,
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['line']],
  outputDir: `test-results/stage1-${databaseFile}`,
  use: {
    baseURL: web,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    storageState: { cookies: [{ name: 'dovun_session', value: 'wwa-e2e-owner-session', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Strict' }], origins: [] },
    extraHTTPHeaders: { 'X-CSRF-Token': createHash('sha256').update('csrf:wwa-e2e-owner-session').digest('hex'), Origin: web },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], locale: 'zh-CN', launchOptions: chromium, proxy } },
    { name: 'mobile', testMatch: /orchestration-history\.e2e\.ts$/, use: { ...devices['Pixel 7'], locale: 'zh-CN', launchOptions: chromium, proxy } },
  ],
  webServer: [
    { command: 'node e2e/mock-openai.mjs', url: `http://127.0.0.1:${mockPort}/health`, reuseExistingServer: false, timeout: 120_000, env: { MOCK_OPENAI_PORT: mockPort } },
    {
      command: 'node e2e/prepare-db.mjs && node --import tsx server/src/index.ts',
      url: `http://127.0.0.1:${apiPort}/api/v1/auth/session`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        E2E_DATABASE_FILE: databaseFile, PORT: apiPort, CLIENT_ORIGIN: web,
        DATABASE_URL: `file:../../e2e/.data/${databaseFile}`, AGENT_WORKSPACE_ROOT: root,
        DOVUN_DATA_DIR: `${root}/e2e/.data/${databaseFile}-runtime`,
        KNOWLEDGE_STORAGE_ROOT: `${root}/e2e/.data/${databaseFile}-blobs`,
        DOVUN_RUNNER_DIR: `${root}/e2e/.data/${databaseFile}-runner`,
        NODE_OPTIONS: '--max-old-space-size=512',
      },
    },
    { command: `npm run dev -w client -- --port ${webPort} --strictPort`, url: web, reuseExistingServer: false, timeout: 120_000, env: { VITE_API_URL: `http://127.0.0.1:${apiPort}` } },
    {
      command: 'node e2e/loopback-deny-proxy.mjs', url: `http://127.0.0.1:${proxyPort}/health`,
      reuseExistingServer: false, timeout: 30_000, env: { DENY_PROXY_PORT: proxyPort },
    },
  ],
});
