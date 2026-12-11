// Local stage 6 browser acceptance config. It reuses the original Playwright
// Harness suite (e2e/harness-sessions.spec.ts) but pins the run to its own
// ports, its own synthetic SQLite database, and real browsers launched with
// their native isolation. No host or production credential is used.
//
//   E2E_API_PORT=3115 E2E_UI_PORT=5275 E2E_MOCK_PORT=4110 \
//     npx playwright test -c playwright.stage6-browser.config.ts --project=chromium \
//     -g "desktop and phone open and control the same Harness session"
import { defineConfig, devices } from '@playwright/test';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const root = process.cwd();
if (process.env.DOVUN_SYNC_URL || process.env.DOVUN_SYNC_TOKEN) {
  throw new Error('Stage 6 browser acceptance refuses a shell with Dovun sync credentials');
}
const mockPort = process.env.E2E_MOCK_PORT ?? '4110';
const proxyPort = process.env.STAGE6_PROXY_PORT ?? '4210';
const databaseFile = process.env.E2E_DATABASE_FILE ?? 'agent-studio-e2e-stage6.db';
const databaseUrl = `file:${resolve(root, 'e2e/.data', databaseFile)}`;
const apiPort = process.env.E2E_API_PORT ?? '3115';
const uiPort = process.env.E2E_UI_PORT ?? '5275';
const proxy = { server: `http://127.0.0.1:${proxyPort}`, bypass: '127.0.0.1,localhost' };
const browserHome = resolve(root, 'test-results', `stage6-browser-home-${databaseFile}`);
rmSync(browserHome, { recursive: true, force: true });
mkdirSync(join(browserHome, 'tmp'), { recursive: true, mode: 0o700 });
mkdirSync(join(browserHome, 'config'), { recursive: true, mode: 0o700 });
mkdirSync(join(browserHome, 'cache'), { recursive: true, mode: 0o700 });
const browserEnv = {
  ...process.env,
  HOME: browserHome, TMPDIR: join(browserHome, 'tmp'),
  XDG_CONFIG_HOME: join(browserHome, 'config'), XDG_CACHE_HOME: join(browserHome, 'cache'),
};
process.env.E2E_API_URL = `http://127.0.0.1:${apiPort}`;
process.env.E2E_DATABASE_URL = databaseUrl;
process.env.E2E_UI_URL = `http://127.0.0.1:${uiPort}`;

const browserArgs = [
  '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-default-apps', '--no-first-run', '--no-default-browser-check',
  '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--disable-features=OptimizationHints,MediaRouter',
];

export default defineConfig({
  testDir: './e2e',
  testMatch: /harness-sessions\.spec\.ts$/,
  grep: /desktop and phone open and control the same Harness session|compresses a long phone screenshot/,
  globalSetup: './e2e/stage6-browser-setup.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 5_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: `test-results/stage6-${databaseFile}`,
  use: {
    baseURL: `http://127.0.0.1:${uiPort}`,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    storageState: { cookies: [{ name: 'dovun_session', value: 'wwa-e2e-owner-session', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Strict' }], origins: [] },
    extraHTTPHeaders: { 'X-CSRF-Token': createHash('sha256').update('csrf:wwa-e2e-owner-session').digest('hex'), Origin: `http://127.0.0.1:${uiPort}` },
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'], locale: 'zh-CN',
        launchOptions: { chromiumSandbox: true, args: browserArgs, env: browserEnv },
        proxy,
      },
    },
    {
      name: 'webkit-chat',
      use: { ...devices['Desktop Safari'], locale: 'zh-CN', proxy, launchOptions: { env: browserEnv } },
    },
  ],
  webServer: [
    {
      command: 'node e2e/mock-openai.mjs',
      url: `http://127.0.0.1:${mockPort}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { MOCK_OPENAI_PORT: mockPort, MOCK_OPENAI_PERSONAL_CAPTURE: '1' },
    },
    {
      command: 'node e2e/prepare-db.mjs && node --import ./e2e/mock-kimi-code.mjs --import tsx server/src/index.ts',
      url: `http://127.0.0.1:${apiPort}/api/v1/auth/session`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        PORT: apiPort, DOVUN_BIND_HOST: '127.0.0.1', CLIENT_ORIGIN: `http://127.0.0.1:${uiPort}`,
        DATABASE_URL: databaseUrl, E2E_DATABASE_FILE: databaseFile, AGENT_WORKSPACE_ROOT: root,
        DOVUN_DATA_DIR: `${root}/e2e/.data/${databaseFile}-runtime`,
        KNOWLEDGE_STORAGE_ROOT: `${root}/e2e/.data/${databaseFile}-blobs`,
        DOVUN_RUNNER_DIR: `${root}/e2e/.data/${databaseFile}-runner`,
      },
    },
    {
      command: `npm run dev -w client -- --host 127.0.0.1 --port ${uiPort}`,
      url: `http://127.0.0.1:${uiPort}`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { VITE_API_URL: `http://127.0.0.1:${apiPort}` },
    },
    {
      command: 'node e2e/stage6-deny-proxy.mjs',
      url: `http://127.0.0.1:${proxyPort}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { STAGE6_PROXY_PORT: proxyPort },
    },
  ],
});
