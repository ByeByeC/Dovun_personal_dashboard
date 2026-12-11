import { defineConfig, devices } from '@playwright/test';

// The main e2e config also globs this file; the spec only runs under this dedicated fixture.
process.env.DOVUN_HUB_TRUST_SPEC = '1';

// A browser-only Hub trust acceptance: the spec launches its own isolated loopback Hub and
// uses a real Chromium context for the owner cookie/CSRF calls. No shared webServer.
export default defineConfig({
  testDir: './e2e',
  testMatch: /item23-hub-trust-browser\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 5_000 },
  retries: 0,
  reporter: [['list']],
  use: {
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], locale: 'zh-CN' } }],
});
