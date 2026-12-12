import { defineConfig, devices } from '@playwright/test';
import { mkdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// Browser isolation from e3a904b, with a separate workspace and item 23 test selection.
const root = process.cwd();
if (process.env.DOVUN_SYNC_URL || process.env.DOVUN_SYNC_TOKEN) {
  throw new Error('Item 23 browser acceptance requires a shell without Dovun sync credentials');
}
const mockPort = process.env.E2E_MOCK_PORT ?? '4310';
const proxyPort = process.env.STAGE6_PROXY_PORT ?? '4410';
const databaseFile = process.env.E2E_DATABASE_FILE ?? 'item23-browser.db';
if (databaseFile !== basename(databaseFile) || !/^item23-[a-z0-9-]+\.db$/.test(databaseFile)) {
  throw new Error('Item 23 browser acceptance requires its own synthetic SQLite filename');
}
const databaseUrl = `file:${resolve(root, 'e2e/.data', databaseFile)}`;
const apiPort = process.env.E2E_API_PORT ?? '3315';
const uiPort = process.env.E2E_UI_PORT ?? '5475';
const services = {
  NODE_OPTIONS: '--import=' + pathToFileURL(resolve(root, 'e2e/item23-loopback-only.mjs')).href,
  DOVUN_ITEM23_LOOPBACK_PORTS: [apiPort, uiPort, mockPort, proxyPort].join(','),
};
const proxy = { server: `http://127.0.0.1:${proxyPort}`, bypass: '127.0.0.1,localhost' };
const browserHome = resolve(root, 'test-results', `item23-browser-home-${databaseFile}`);
rmSync(browserHome, { recursive: true, force: true });
mkdirSync(resolve(root, 'e2e/.data', databaseFile + '-workspace'), { recursive: true, mode: 0o700 });
mkdirSync(join(browserHome, 'tmp'), { recursive: true, mode: 0o700 });
mkdirSync(join(browserHome, 'config'), { recursive: true, mode: 0o700 });
mkdirSync(join(browserHome, 'cache'), { recursive: true, mode: 0o700 });
const browserEnv = {
  ...process.env,
  HOME: browserHome, TMPDIR: join(browserHome, 'tmp'),
  XDG_CONFIG_HOME: join(browserHome, 'config'), XDG_CACHE_HOME: join(browserHome, 'cache'),
};
process.env.DOVUN_ITEM23_REAL_FIXTURE = '1';
process.env.E2E_MOCK_PORT = mockPort;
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
  testMatch: /(?:personal-assistant|assistant-deliveries|work-activities|item23-real-navigation|item23-owner-actions|work-source-continuity|chat-conversation-navigation|harness-dispatch-authorization)\.spec\.ts$/,
  globalSetup: './e2e/stage6-browser-setup.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 5_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: `test-results/item23-${databaseFile}`,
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
      name: 'mobile',
      use: {
        ...devices['Pixel 7'], locale: 'zh-CN',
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
      env: { ...services, MOCK_OPENAI_PORT: mockPort, MOCK_OPENAI_PERSONAL_CAPTURE: '1' },
    },
    {
      command: databaseFile.startsWith('item23-restart-')
        ? 'node e2e/prepare-db.mjs && node e2e/assistant-restart.mjs'
        : 'node e2e/prepare-db.mjs && node --import ./e2e/mock-kimi-code.mjs --import tsx server/src/index.ts',
      url: `http://127.0.0.1:${apiPort}/api/v1/auth/session`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...services, PORT: apiPort, DOVUN_SERVER_MODE: '0', DOVUN_BIND_HOST: '127.0.0.1', CLIENT_ORIGIN: `http://127.0.0.1:${uiPort}`,
        DATABASE_URL: databaseUrl, E2E_DATABASE_FILE: databaseFile, AGENT_WORKSPACE_ROOT: resolve(root, 'e2e/.data', databaseFile + '-workspace'),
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
      env: { ...services, VITE_API_URL: `http://127.0.0.1:${apiPort}` },
    },
    {
      command: 'node e2e/stage6-deny-proxy.mjs',
      url: `http://127.0.0.1:${proxyPort}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { ...services, STAGE6_PROXY_PORT: proxyPort },
    },
  ],
});
