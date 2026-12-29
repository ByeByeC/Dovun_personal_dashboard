// Test the real session gate and packaged server without launching an installed app.
// Playwright intercepts *every* request. Only the fixture's ephemeral port is contacted.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { withDesktopServer } from '../server/test/fixtures/desktop-server.mjs';
import { chromium, webkit } from 'playwright';
import { build } from 'vite';
import { withDesktopSample } from '../server/test/fixtures/desktop-upgrade.mjs';

const origin = 'http://127.0.0.1:47317';
const root = fileURLToPath(new URL('../client/', import.meta.url));
const entry = root + 'session-fixture.tsx';
const bundle = await build({
  root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
  resolve: { alias: { '@': root + 'src' } },
  esbuild: { jsx: 'automatic' },
  plugins: [{
    name: 'session-fixture',
    resolveId: id => id === entry ? id : null,
    load: id => id === entry ? `
      import { createRoot } from 'react-dom/client';
      import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
      import { SessionGate } from '@/components/workspace/SessionGate';
      import { networkApiMutation } from '@/lib/api';
      window.checkSession = () => Promise.allSettled(Array.from({ length: 5 }, () =>
        networkApiMutation('/api/v1/sync/status'))).then(rs => rs.filter(r => r.status === 'rejected').length);
      createRoot(document.getElementById('root')).render(
        <QueryClientProvider client={new QueryClient()}><SessionGate><div id="ready" /></SessionGate></QueryClientProvider>);
    ` : null,
  }],
  build: { write: false, rollupOptions: { input: entry, output: { inlineDynamicImports: true } } },
});
const script = bundle.output.find(asset => asset.isEntry).code;

async function check(engine, api, issue) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block' });
    let registrations = 0, exchanges = 0, fail = false;
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html', body: '<!doctype html><meta charset=utf-8><div id=root></div><script type=module src=/entry.js></script>',
      });
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (!url.pathname.startsWith('/api/')) return route.abort();
      if (url.pathname === '/api/v1/auth/session' && req.method() === 'POST') exchanges++;
      const response = await route.fetch({ url: api + url.pathname + url.search, maxRedirects: 0 });
      await route.fulfill({ response });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.exposeFunction('invokeDesktop', async command => {
      assert.equal(command, 'desktop_session_ticket');
      registrations++;
      if (fail) throw Error('No native connection');
      return issue();
    });
    await page.addInitScript(() => {
      if (localStorage.getItem('browser') !== '1') window.__TAURI__ = { core: { invoke: window.invokeDesktop } };
    });
    const ready = () => page.locator('#ready').waitFor({ state: 'attached' });
    await page.goto(origin + '/?launcher=1');
    await ready();
    assert.equal(page.url(), origin + '/#/today');
    assert.equal(exchanges, 1);
    await page.reload();
    await ready();
    assert.equal(registrations, 1, 'valid sessions must not be renewed');
    await context.clearCookies();
    assert.equal(await page.evaluate(() => window.checkSession()), 5);
    await ready();
    assert.equal(registrations, 2);
    assert.equal(exchanges, 2);
    fail = true;
    await context.clearCookies();
    await page.evaluate(() => window.checkSession());
    const retry = page.getByRole('button', { name: '重新连接本机' });
    await retry.waitFor();
    assert.equal(await page.locator('input').count(), 0);
    fail = false;
    await retry.click();
    await ready();
    assert.equal(registrations, 4);
    assert.equal(exchanges, 3);
    await context.clearCookies();
    await page.evaluate(() => { localStorage.setItem('browser', '1'); localStorage.setItem('dovun-desktop-shell', '1'); });
    await page.reload();
    await page.locator('input[type=password]').waitFor();
    assert.equal(registrations, 4, 'a cached marker cannot invoke the launcher');
    assert.equal(exchanges, 3);
    console.log(engine.name(), browser.version(), '首登、复用、五个并发失效请求、手动重连、普通网页隔离通过');
  } finally { await browser.close(); }
}

await withDesktopSample('empty', async ({ env }) => {
  await withDesktopServer(env, origin, async ({ api, issue }) => {
    for (const engine of [chromium, webkit]) await check(engine, api, issue);
  });
});
