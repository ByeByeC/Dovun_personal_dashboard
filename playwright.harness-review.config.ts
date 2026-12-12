// The direct-chat suite shares the isolated database guard, deny proxy and browser
// profiles with stage 6; set E2E_* ports and database when running concurrently.
import { defineConfig, devices } from '@playwright/test';
import isolated from './playwright.stage6-browser.config.js';

export default defineConfig(isolated, {
  testMatch: /harness-(sessions|entry|recovery-ui|review)\.spec\.ts$/,
  grep: /.*/,
  projects: [
    { ...isolated.projects![0], name: 'chromium' },
    { ...isolated.projects![1], name: 'webkit-chat', testMatch: /harness-(sessions|review)\.spec\.ts$/ },
    { name: 'mobile', testMatch: /harness-(review|recovery-ui)\.spec\.ts$/,
      use: { ...isolated.projects![0].use, ...devices['Pixel 7'], locale: 'zh-CN' } },
  ],
});
