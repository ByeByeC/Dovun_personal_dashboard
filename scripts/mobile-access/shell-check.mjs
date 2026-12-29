// The fixture hosts a private site, two mobile builds and an incomplete release
// on the same random loopback origin. The app's actual JS and worker are unmodified.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { chromium, expect } from '@playwright/test';

const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };

export async function checkOfflineShell(output) {
  const privateIndex = '<title>Private</title>';
  const integrity = [privateIndex, 'private site'].map(body => 'sha256-' + createHash('sha256').update(body).digest('base64'));
  const privateWorker = "const SHELL = 'dovun-shell-old', ASSETS = ['/index.html', '/private-probe'];\n"
    + 'const INTEGRITY = ' + JSON.stringify(integrity) + ';\n'
    + await readFile(new URL('../../client/offline-worker.js', import.meta.url), 'utf8');
  const script = await readFile(join(output, 'mobile-shell.js'), 'utf8');
  const manifest = JSON.parse(script.match(/^const MOBILE_FILES = (.+);$/m)[1]);
  const build = script.match(/^const MOBILE_BUILD = "([a-f0-9]{64})";$/m)[1];
  const files = new Map([['mobile-shell.js', script]]);
  for (const [name, digest] of manifest) {
    assert.match(name, /^(mobile\.html|assets\/[a-zA-Z0-9._-]+\.(css|js|svg))$/);
    const body = await readFile(join(output, name));
    assert.equal(createHash('sha256').update(body).digest('hex'), digest);
    files.set(name, body);
  }
  let offline = false, wrongPath;
  let corrupt;
  const corrupted = new Promise(resolve => { corrupt = resolve; });
  let credentialedPrefetch = false;
  let privateRepair = false;
  const precached = new Set();
  const server = createServer((req, res) => {
    if (offline) return req.socket.destroy();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Synthetic-Private', 'do-not-cache');
    if (privateRepair && req.headers['sec-fetch-mode'] === 'same-origin') {
      if (req.headers.cookie || req.headers.referer || req.headers.authorization) credentialedPrefetch = true;
      precached.add(req.url);
    }
    if (req.url === wrongPath) {
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<script>window.wrong = true</script>private fallback');
    }
    if (req.url === '/index.html' || req.url === '/private.html') {
      return res.writeHead(200, { 'content-type': 'text/html' }).end(privateIndex);
    }
    if (req.url === '/private-probe') return res.end('private site');
    if (req.url === '/private-worker.js') return res.writeHead(200, { 'content-type': mime['.js'] }).end(privateWorker);
    if (req.method !== 'GET' || req.headers.authorization || req.url.includes('?') ||
        ['/api/fixture', '/signal', '/mcp'].includes(req.url)) return res.end('dynamic');
    const name = req.url.replace(/^\/(?:phone\/|broken\/)?/, '');
    if (!files.has(name)) return res.writeHead(404).end();
    // The private worker also forwards the initial credentialed document navigation.
    if (req.headers['sec-fetch-dest'] === 'empty' && req.headers['sec-fetch-mode'] === 'same-origin') {
      precached.add(req.url);
      if (req.headers.cookie || req.headers.referer) credentialedPrefetch = true;
      if (req.url === '/broken/mobile.html') {
        corrupt();
        return res.writeHead(200, { 'content-type': 'text/html' }).end('unexpected private fallback');
      }
    }
    res.writeHead(200, { 'content-type': mime[extname(name)] }).end(files.get(name));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const prefix = 'dovun-mobile-shell:' + origin;
  const shell = base => prefix + base + 'mobile.html:';
  const stores = ['dovun-shell-old', 'dovun-files-elsewhere', 'dovun-offline-client-scopes'];
  let browser;
  try {
    browser = await chromium.launch({ env: { HOME: output, PATH: process.env.PATH, TMPDIR: output, SystemRoot: process.env.SystemRoot } });
    const context = await browser.newContext({ locale: 'en', isMobile: true, viewport: { width: 390, height: 844 } });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addCookies([{ name: 'synthetic-private', value: 'not-a-credential', url: origin }]);
    const privatePage = await context.newPage();
    await privatePage.goto(origin + '/private.html');
    await privatePage.evaluate(async names => {
      await navigator.serviceWorker.register('/private-worker.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      for (const name of names) await caches.open(name);
    }, [...stores, shell('/') + 'old', shell('/phone/') + 'old']);
    await privatePage.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/private-worker.js'));
    const names = async () => (await privatePage.evaluate(() => caches.keys())).sort();

    const load = async (page, base, reload = false) => {
      const url = origin + base + 'mobile.html';
      const response = reload ? await page.reload() : await page.goto(url);
      if (offline) assert.ok(response.fromServiceWorker());
      await page.getByRole('heading', { name: 'Connect to your computer', exact: true }).waitFor({ timeout: 5000 });
      assert.ok(await page.evaluate(() => document.styleSheets.length > 0), 'Offline CSS was not loaded');
      if (base === '/broken/') return;
      await page.waitForFunction(url => navigator.serviceWorker.controller?.scriptURL === url,
        origin + base + 'mobile-shell.js', { timeout: 5000 });
      assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.scope), url);
    };

    const root = await context.newPage();
    const nested = await context.newPage();
    await load(root, '/');
    assert.deepEqual(await names(), [...stores, shell('/') + build, shell('/phone/') + 'old'].sort());
    await load(nested, '/phone/');
    assert.deepEqual(await names(), [...stores, shell('/') + build, shell('/phone/') + build].sort());
    assert.equal(credentialedPrefetch, false);
    for (const base of ['/', '/phone/']) {
      for (const [name] of manifest) assert.ok(precached.has(base + name), 'Missing precache request');
    }
    assert.equal(await privatePage.evaluate(async () => (await fetch('/private-probe')).text()), 'private site');
    for (const path of ['/private.html', '/api/fixture', '/signal', '/mcp', '/phone/other.html']) {
      assert.equal(await privatePage.evaluate(async path =>
        (await navigator.serviceWorker.getRegistration(path))?.active?.scriptURL, path), origin + '/private-worker.js');
    }

    const dynamic = await root.evaluate(async () => Promise.all([
      fetch('/api/fixture'), fetch('/signal'), fetch('/mcp'),
      fetch('/mobile.html?session=synthetic'), fetch('/mobile.html', { method: 'POST' }),
      fetch('/mobile.html', { headers: { authorization: 'Bearer synthetic' } }),
    ].map(async response => (await response).text())));
    assert.deepEqual(dynamic, Array(6).fill('dynamic'));
    for (const base of ['/', '/phone/']) {
      const contents = await privatePage.evaluate(async name => {
        const cache = await caches.open(name);
        return Promise.all((await cache.keys()).map(async key => {
          const entry = await cache.match(key);
          if (entry.headers.has('x-synthetic-private') || key.headers.has('authorization') || key.headers.has('cookie')) {
            throw Error('Private metadata stored in the mobile shell');
          }
          const hash = await crypto.subtle.digest('SHA-256', await entry.arrayBuffer());
          return [key.url, Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')];
        }));
      }, shell(base) + build);
      assert.deepEqual(contents.sort(), manifest.map(([name, hash]) => [origin + base + name, hash]).sort());
    }

    // Negative control: a dynamic fallback during precache must not become an offline document.
    const broken = await context.newPage();
    await load(broken, '/broken/');
    let timer;
    try {
      await Promise.race([corrupted, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Corrupt response was never requested')), 5000);
      })]);
    } finally { clearTimeout(timer); }
    await expect.poll(() => broken.evaluate(async () => (await navigator.serviceWorker.getRegistrations())
      .some(reg => reg.scope.endsWith('/broken/mobile.html'))), { timeout: 5000 }).toBe(false);
    assert.deepEqual(await names(), [...stores, shell('/') + build, shell('/phone/') + build].sort());
    await broken.close();

    // Disable the transport as well as the browser's network. The private app and API
    // have no fallback in this test and must remain inaccessible from the mobile shell.
    offline = true;
    await context.setOffline(true);
    await load(root, '/', true);
    await load(nested, '/phone/', true);
    assert.ok(await root.evaluate(async () => {
      for (const path of ['/api/fixture', '/signal', '/mcp', '/private.html', '/mobile.html?query=1']) {
        try { await fetch(path); return false; } catch { /* offline */ }
      }
      return true;
    }));
    await root.close();
    await nested.close();
    for (const base of ['/', '/phone/']) {
      const reopened = await context.newPage();
      await load(reopened, base);
      await reopened.close();
    }
    // The registration and browser identity can outlive a static cache entry.
    // The app cannot show an error itself if the missing file is its script.
    const cacheName = shell('/phone/') + build;
    const has = name => privatePage.evaluate(async ([key, url]) =>
      !!await caches.match(url, { cacheName: key }), [cacheName, '/phone/' + name]);
    const drop = name => privatePage.evaluate(async ([key, url]) =>
      (await caches.open(key)).delete(url), [cacheName, '/phone/' + name]);
    const unavailable = async () => {
      const page = await context.newPage();
      const response = await page.goto(origin + '/phone/mobile.html');
      assert.equal(response.status(), 503);
      assert.equal(response.headers()['cache-control'], 'no-store');
      assert.match(response.headers()['content-type'], /^text\/plain/);
      assert.equal(response.headers()['content-security-policy'], "default-src 'none'");
      assert.match(await page.locator('body').innerText(), /联网后刷新此页.*先保存.*不要清除站点数据.*refresh.*reopen/is);
      assert.equal(await page.locator('script').count(), 0);
      assert.equal(await page.evaluate(() => !!window.wrong), false);
      await page.close();
    };
    for (const [name] of manifest.filter(([name]) => /\.(?:js|css|html)$/.test(name))) {
      assert.ok(await drop(name));
      await unavailable();
      assert.ok(!await has(name));
      offline = false;
      await context.setOffline(false);
      wrongPath = '/phone/' + name;
      await unavailable();
      assert.ok(!await has(name));
      wrongPath = undefined;
      precached.clear();
      const recovered = await context.newPage();
      await load(recovered, '/phone/');
      assert.deepEqual([...precached], ['/phone/' + name]);
      assert.equal(credentialedPrefetch, false);
      assert.ok(await has(name));
      offline = true;
      await context.setOffline(true);
      await load(recovered, '/phone/', true);
      await recovered.close();
    }
    // An optional icon must not block offline work. Losing this whole cache
    // must not borrow the sibling build's files, even at the same origin.
    const withoutCache = await context.newPage();
    const icon = manifest.find(([name]) => name.endsWith('.svg'));
    if (icon) assert.ok(await drop(icon[0]));
    await load(withoutCache, '/phone/');
    assert.ok(await privatePage.evaluate(key => caches.delete(key), cacheName));
    await unavailable();
    await load(withoutCache, '/');
    offline = false;
    await context.setOffline(false);
    await load(withoutCache, '/phone/');
    offline = true;
    await context.setOffline(true);
    await load(withoutCache, '/phone/', true);
    assert.equal(credentialedPrefetch, false);
    assert.deepEqual(await names(), [...stores, shell('/') + build, cacheName].sort());
    await withoutCache.close();
    assert.equal(await privatePage.evaluate(async () => (await fetch('/private-probe')).text()), 'private site');

    // A private cache may be empty while the more specific mobile worker is
    // still healthy. Recover only on a clean visit to the private home.
    await privatePage.evaluate(async () => {
      const cache = await caches.open('dovun-shell-old');
      await Promise.all((await cache.keys()).map(key => cache.delete(key)));
    });
    const home = await context.newPage();
    const index = origin + '/index.html';
    const notice = await home.goto(index);
    assert.equal(notice.status(), 503);
    assert.equal(notice.headers()['cache-control'], 'no-store');
    assert.match(await home.locator('body').innerText(), /工作区.*联网后刷新.*不要清除站点数据/);
    assert.equal(await home.locator('script').count(), 0);
    await load(home, '/phone/');
    offline = false;
    await context.setOffline(false);
    privateRepair = true;
    precached.clear();
    // Digest mismatch for a sibling asset must not partially populate the cache.
    wrongPath = '/private-probe';
    await home.goto(index);
    await expect(home).toHaveTitle('Private');
    const size = () => privatePage.evaluate(async () => (await (await caches.open('dovun-shell-old')).keys()).length);
    await expect.poll(() => precached.size).toBe(2);
    assert.equal(await size(), 0);
    wrongPath = undefined;
    await home.reload();
    await expect.poll(size).toBe(2);
    assert.deepEqual([...precached].sort(), ['/index.html', '/private-probe']);
    assert.equal(credentialedPrefetch, false);
    offline = true;
    await context.setOffline(true);
    await home.reload();
    await expect(home).toHaveTitle('Private');
    assert.equal(await home.evaluate(async () => (await fetch('/private-probe')).text()), 'private site');
    await load(home, '/phone/');
    await home.close();
  } finally {
    await browser?.close();
    server.close();
    server.closeAllConnections();
  }
}
