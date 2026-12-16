import { defineConfig, devices } from '@playwright/test';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const root = process.cwd();
const mockPort = '4033';
const databaseFile = 'task-editor-live-e2e.db';
const databaseUrl = `file:${resolve(root, 'e2e/.data', databaseFile)}`;
const apiPort = '3033';
const uiPort = '5188';
process.env.E2E_API_URL = `http://127.0.0.1:${apiPort}`;
process.env.E2E_DATABASE_URL = databaseUrl;
process.env.E2E_UI_URL = `http://127.0.0.1:${uiPort}`;

export default defineConfig({
  testDir: './e2e',
  testMatch: /task-editor-live\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${uiPort}`,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    storageState: { cookies: [{ name: 'dovun_session', value: 'wwa-e2e-owner-session', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Strict' }], origins: [] },
    extraHTTPHeaders: { 'X-CSRF-Token': createHash('sha256').update('csrf:wwa-e2e-owner-session').digest('hex'), Origin: `http://127.0.0.1:${uiPort}` },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], locale: 'zh-CN' } }],
  webServer: [
    {
      command: 'node e2e/mock-openai.mjs',
      url: `http://127.0.0.1:${mockPort}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { MOCK_OPENAI_PORT: mockPort },
    },
    {
      command: 'node e2e/prepare-db.mjs && node --import ./e2e/mock-kimi-code.mjs --import tsx server/src/index.ts',
      url: `http://127.0.0.1:${apiPort}/api/v1/auth/session`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { PORT: apiPort, DOVUN_BIND_HOST: '127.0.0.1', DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '', DOVUN_SERVER_MODE: '0', CLIENT_ORIGIN: `http://127.0.0.1:${uiPort}`, DATABASE_URL: databaseUrl, E2E_DATABASE_FILE: databaseFile, AGENT_WORKSPACE_ROOT: root, DOVUN_DATA_DIR: `${root}/e2e/.data/${databaseFile}-runtime`, KNOWLEDGE_STORAGE_ROOT: `${root}/e2e/.data/${databaseFile}-blobs`, DOVUN_RUNNER_DIR: `${root}/e2e/.data/${databaseFile}-runner` },
    },
    {
      command: `npm run dev -w client -- --host 127.0.0.1 --port ${uiPort}`,
      url: `http://127.0.0.1:${uiPort}`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { VITE_API_URL: `http://127.0.0.1:${apiPort}`, VITE_DOVUN_INTERNAL_ENTRY_MARKDOWN: '1' },
    },
  ],
});
