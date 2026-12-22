// Stage 1 baseline acceptance: the original Playwright suite on its original
// projects, pinned to this run's ports, synthetic SQLite, and isolated real
// browsers (native sandbox, disposable profile, loopback-only egress).
//
//   npx playwright test -c playwright.baseline.config.ts --project=chromium
import { defineConfig, devices } from '@playwright/test';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  chromiumLaunchOptions, isolatedBrowserRuntime, loopbackProxy, refuseSyncCredentials,
} from './e2e/stage1-browser-isolation.js';

const root = process.cwd();
refuseSyncCredentials();
const mockPort = process.env.E2E_MOCK_PORT ?? '4010';
const proxyPort = process.env.DENY_PROXY_PORT ?? '4020';
const databaseFile = process.env.E2E_DATABASE_FILE ?? 'baseline-stage1.db';
const databaseUrl = `file:${resolve(root, 'e2e/.data', databaseFile)}`;
const apiPort = process.env.E2E_API_PORT ?? '3015';
const uiPort = process.env.E2E_UI_PORT ?? '5175';
process.env.E2E_MOCK_PORT = mockPort;
process.env.E2E_API_URL = `http://127.0.0.1:${apiPort}`;
process.env.E2E_DATABASE_URL = databaseUrl;
process.env.E2E_UI_URL = `http://127.0.0.1:${uiPort}`;
const { env: browserEnv } = isolatedBrowserRuntime(databaseFile);
const proxy = loopbackProxy(proxyPort);
const chromium = chromiumLaunchOptions(browserEnv);
const webkitOptions = { env: browserEnv };

export default defineConfig({
  testDir: './e2e',
  testIgnore: /offline-browser\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  retries: 0,
  reporter: [['line']],
  outputDir: `test-results/stage1-${databaseFile}`,
  globalSetup: './e2e/stage1-browser-setup.ts',
  use: {
    baseURL: `http://127.0.0.1:${uiPort}`,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    storageState: { cookies: [{ name: 'dovun_session', value: 'wwa-e2e-owner-session', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Strict' }], origins: [] },
    extraHTTPHeaders: { 'X-CSRF-Token': createHash('sha256').update('csrf:wwa-e2e-owner-session').digest('hex'), Origin: `http://127.0.0.1:${uiPort}` },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], locale: 'zh-CN', launchOptions: chromium, proxy } },
    { name: 'mobile', use: { ...devices['Pixel 7'], locale: 'zh-CN', launchOptions: chromium, proxy } },
    { name: 'webkit-editor', use: { ...devices['Desktop Safari'], locale: 'zh-CN', launchOptions: webkitOptions, proxy }, testMatch: /task-editor-lightweight|task-detail-editor|task-detail-rich|task-materials|plan-detail-text|plan-task-rail/ },
    { name: 'webkit-html', use: { ...devices['Desktop Safari'], locale: 'zh-CN', launchOptions: webkitOptions, proxy }, testMatch: /assistant-html-blocks/ },
    { name: 'webkit-svg', use: { ...devices['Desktop Safari'], locale: 'zh-CN', launchOptions: webkitOptions, proxy }, testMatch: /svg-chat/ },
    { name: 'webkit-chat', use: { ...devices['Desktop Safari'], locale: 'zh-CN', launchOptions: webkitOptions, proxy }, testMatch: /chat-conversation|composer-(expand|mobile-layout)|harness-sessions|personal-assistant|work-assistant-v7/ },
    { name: 'webkit-controls', use: { ...devices['Desktop Safari'], locale: 'zh-CN', launchOptions: webkitOptions, proxy }, testMatch: /control-surfaces|control-reuse|task-inline|task-save-version|context-usage|reply-style|plan-porcelain/ },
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
      command: 'node e2e/loopback-deny-proxy.mjs',
      url: `http://127.0.0.1:${proxyPort}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { DENY_PROXY_PORT: proxyPort },
    },
  ],
});
