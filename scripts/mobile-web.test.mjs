import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from "ws";
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium, webkit } from '@playwright/test';
import { buildMobileWeb } from './build-mobile-web.mjs';
import { checkOfflineShell } from './mobile-access/shell-check.mjs';

const output = await mkdtemp(join(tmpdir(), 'dovun-mobile-static-'));
const files = new Map();
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const server = createServer((request, response) => {
  const body = files.get(request.url);
  if (!body) return response.writeHead(404).end();
  response.writeHead(200, { 'Content-Type': types[extname(request.url)], 'Cache-Control': 'no-store' });
  response.end(body);
});
let origin;
// No desktop has registered this room. Only its one-use digest may reach signaling.
const signal = new WebSocketServer({ server, path: '/signal' });
const requests = [];
signal.on('connection', socket => socket.once('message', frame => {
  requests.push(JSON.parse(frame.toString()));
  socket.close(4404);
}));

before(async () => {
  await buildMobileWeb(output);
  for (const file of await readdir(output, { recursive: true })) {
    if (file === 'assets') continue;
    const path = file.replaceAll('\\', '/');
    assert.match(path, /^(mobile\.html|mobile-shell\.js|assets\/[a-zA-Z0-9._-]+\.(css|js|svg))$/);
    const content = await readFile(join(output, file));
    assert.equal(/\/api\/(?:v1\/(?:auth|sync|identity)|tasks|topics)|offline-worker\.js|owner-token|bootstrapToken/.test(content.toString()), false);
    files.set('/phone/' + path, content);
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  signal.close();
  server.close();
  await rm(output, { recursive: true, force: true });
});

test('chromium offline shell isolates root, subdirectory, private site and incomplete builds',
  () => checkOfflineShell(output));

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  for (const locale of ['zh-CN', 'en']) test(name + ' ' + locale + ' standalone pairing entry', async () => {
    const zh = locale === 'zh-CN';
    const browser = await engine.launch();
    try {
      const context = await browser.newContext({
        locale, viewport: { width: zh ? 390 : 320, height: 844 }, colorScheme: zh ? 'light' : 'dark',
      });
      const page = await context.newPage();
      const invite = randomBytes(32).toString('hex');
      const entry = origin + '/phone/mobile.html';
      const violations = [];
      page.on('console', msg => violations.push(msg.type()));
      page.on('pageerror', () => violations.push('page error'));
      await context.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin || !files.has(url.pathname) || url.search || request.method() !== 'GET'
            || JSON.stringify(request.headers()).includes(invite)) {
          violations.push('unexpected request');
          return route.abort();
        }
        await route.continue();
      });
      const heading = async text => {
        await page.getByRole('heading', { name: text, level: 1, exact: true }).waitFor({ timeout: 5000 });
        assert.equal(page.url() === entry, true, 'the invitation was not removed');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      };
      const title = zh ? '用手机连接电脑' : 'Connect to your computer';
      await page.goto(entry);
      await heading(title);
      assert.equal(await page.locator('html').getAttribute('lang'), locale);
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), !zh);
      assert.equal(await page.getByRole('listitem').count(), 3);
      assert.equal(await page.locator('a, input, form, iframe').count(), 0);
      const steps = await page.getByRole('list').innerText();
      assert.match(steps, zh ? /确认连接/ : /Confirm connection/);
      assert.doesNotMatch(steps, /访问范围|选择清单|access permissions|choose lists/i);
      assert.match(await page.locator('main').innerText(), zh ? /无需安装/ : /No app to install/);
      assert.match(await page.locator('main').innerText(), zh ? /清除站点数据后，需要重新扫码/ : /Scan again if you switch browsers/);
      await page.locator('summary').click();
      await page.getByText(zh ? /私有网页地址登录/ : /Sign in at your usual private web address/).waitFor();
      // WebKit's screenshot helper injects a stylesheet rejected by the production CSP.
      if (name === 'chromium' && process.env.MOBILE_WEB_SCREENSHOTS) await page.screenshot({
        path: join(process.env.MOBILE_WEB_SCREENSHOTS, name + '-' + locale + '.png'), fullPage: true, caret: 'initial',
      });
      await page.evaluate(() => { location.hash = 'invite=nope'; });
      await heading(zh ? '这个链接无效' : 'This link is invalid');
      await page.goto('about:blank');
      await page.goto(entry + '#invite=' + invite).catch(() => { throw Error('Could not load the mobile entry'); });
      await heading(zh ? '二维码已失效' : 'This QR code has expired');
      const room = createHash('sha256').update(invite).digest('hex');
      assert.equal(JSON.stringify(requests.splice(0)) === JSON.stringify(Array(3).fill({ type: 'dial', room })), true);
      assert.equal(await page.evaluate(token => [
        document.body.innerText, JSON.stringify(history.state), JSON.stringify(localStorage),
        JSON.stringify(sessionStorage), document.cookie,
      ].every(value => !value.includes(token)), invite), true);
      assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
      assert.equal((await context.cookies()).length, 0);
      await page.reload();
      await heading(title);
      assert.deepEqual(violations, []);
    } finally { await browser.close(); }
  });
}
