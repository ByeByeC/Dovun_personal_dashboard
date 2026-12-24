import { defineConfig, devices } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { databaseFile, hubOrigin, hubPort, tag } from './e2e/bound-desktop-fixture.mjs';

// A bound desktop in the browser: the isolated real fixture of playwright.item23-real.config.ts, plus a
// second local server in Hub mode that the first one is paired to before it starts. The browser talks to
// the bound one only, the way the desktop app does.
const root = process.cwd();
if (process.env.DOVUN_SYNC_URL || process.env.DOVUN_SYNC_TOKEN) {
  throw new Error('The bound desktop fixture requires a shell without Dovun sync credentials');
}
const mockPort = process.env.E2E_MOCK_PORT ?? '4310';
const databaseUrl = `file:${resolve(root, 'e2e/.data', databaseFile)}`;
const apiPort = process.env.E2E_API_PORT ?? '3315';
const uiPort = process.env.E2E_UI_PORT ?? '5475';
// Four loopback ports: the bound server, its Hub, the model and the page. Browsers are not proxied here.
const services = {
  NODE_OPTIONS: '--import=' + pathToFileURL(resolve(root, 'e2e/item23-loopback-only.mjs')).href,
  DOVUN_ITEM23_LOOPBACK_PORTS: [apiPort, hubPort, uiPort, mockPort].join(','),
};
const browserHome = resolve(root, 'test-results', `${tag}-browser-home`);
rmSync(browserHome, { recursive: true, force: true });
mkdirSync(resolve(root, 'e2e/.data', databaseFile + '-workspace'), { recursive: true, mode: 0o700 });
for (const name of ['tmp', 'config', 'cache']) mkdirSync(join(browserHome, name), { recursive: true, mode: 0o700 });
const browserEnv = {
  ...process.env,
  HOME: browserHome, TMPDIR: join(browserHome, 'tmp'),
  XDG_CONFIG_HOME: join(browserHome, 'config'), XDG_CACHE_HOME: join(browserHome, 'cache'),
};
process.env.DOVUN_BOUND_DESKTOP_FIXTURE = '1';
process.env.E2E_MOCK_PORT = mockPort;
process.env.E2E_API_URL = `http://127.0.0.1:${apiPort}`;
process.env.E2E_DATABASE_URL = databaseUrl;
process.env.E2E_HUB_API_URL = hubOrigin;
process.env.E2E_HUB_DATABASE_URL = `file:${resolve(root, 'e2e/.data', `${tag}-hub`, 'dovun.db')}`;
process.env.E2E_UI_URL = `http://127.0.0.1:${uiPort}`;

export default defineConfig({
  testDir: './e2e',
  testMatch: /bound-desktop\.spec\.ts$/,
  globalSetup: './e2e/bound-desktop-setup.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 5_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: `test-results/${tag}`,
  use: {
    baseURL: `http://127.0.0.1:${uiPort}`,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    storageState: { cookies: [{ name: 'dovun_session', value: 'wwa-e2e-owner-session', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Strict' }], origins: [] },
    extraHTTPHeaders: { 'X-CSRF-Token': createHash('sha256').update('csrf:wwa-e2e-owner-session').digest('hex'), Origin: `http://127.0.0.1:${uiPort}` },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], locale: 'zh-CN', launchOptions: { chromiumSandbox: true, env: browserEnv } } },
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
      command: 'node e2e/bound-desktop-services.mjs',
      url: `http://127.0.0.1:${apiPort}/api/v1/auth/session`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: { ...services, E2E_DATABASE_FILE: databaseFile },
    },
    {
      command: `npm run dev -w client -- --host 127.0.0.1 --port ${uiPort}`,
      url: `http://127.0.0.1:${uiPort}`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { ...services, VITE_API_URL: `http://127.0.0.1:${apiPort}` },
    },
  ],
});
