// MOBILE_FILES and MOBILE_BUILD come from the independent mobile build.
const entry = new URL('./mobile.html', self.location.href).href;
if (self.registration.scope !== entry) throw Error('Unexpected mobile service worker scope');
const namespace = 'dovun-mobile-shell:' + entry + ':';
const shell = namespace + MOBILE_BUILD;
const files = new Map(MOBILE_FILES.map(([path, hash]) => [new URL(path, entry).href, hash]));
const required = [...files.keys()].filter(url => /\.(js|css)$/.test(url));
const contentTypes = { html: 'text/html', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' };

async function loadStatic([url, expected], signal) {
  const response = await fetch(url, {
    credentials: 'omit', mode: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal,
  });
  if (response.status !== 200 || response.url !== url) throw Error('Mobile asset unavailable');
  const bytes = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const actual = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
  if (actual !== expected) throw Error('Incomplete mobile release');
  // Preserve only build content. Never persist request headers, cookies, personal
  // response metadata, or a site's fallback page served instead of an asset.
  const type = contentTypes[url.split('.').pop()];
  return [url, new Response(bytes, { headers: {
    'Content-Type': type + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  } })];
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const assets = await Promise.all([...files].map(file => loadStatic(file)));
    const cache = await caches.open(shell);
    try {
      await Promise.all(assets.map(([url, response]) => cache.put(url, response)));
    } catch (error) {
      await caches.delete(shell);
      throw error;
    }
  })());
});

// Let previously opened tabs finish on their own release before removing its assets.
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(namespace) && key !== shell).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function repair(cache, url) {
  // Never forward a credentialed navigation or accept another release's HTML.
  const [, response] = await loadStatic([url, files.get(url)], AbortSignal.timeout(8000));
  // A full store should still allow a verified online session.
  if (cache) await cache.put(url, response.clone()).catch(() => {});
  return response;
}

async function serve(url) {
  const cache = await caches.open(shell).catch(() => null);
  const saved = cache && await cache.match(url).catch(() => null);
  if (url !== entry) return saved || repair(cache, url);

  // An intact document alone would boot into a blank page without its script.
  // Check the keys, not the bodies, and leave nonessential images optional.
  const keys = cache && await cache.keys().catch(() => []);
  const present = new Set(keys?.map(key => key.url));
  const missing = required.filter(path => !present.has(path));
  const [document] = await Promise.all([saved || repair(cache, entry), ...missing.map(path => repair(cache, path))]);
  return document;
}

function unavailable() {
  return new Response(
    '手机网页暂时无法离线打开。请联网后刷新此页。仍打不开时，先保存其他页面的输入，关闭所有 Dovun 手机页，再打开固定地址。不要清除站点数据，以免丢失待交任务。\n\n' +
    'The phone page is unavailable offline. Reconnect and refresh. If that fails, save any drafts in other tabs, close all Dovun phone tabs and reopen the bookmarked page. ' +
    'Keep site data to protect pending tasks.',
    { status: 503, headers: {
      'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'", 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    } },
  );
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('authorization') || request.headers.has('range')) return;
  const url = new URL(request.url);
  url.hash = '';
  if (!files.has(url.href)) return;
  if (url.href === entry ? request.mode !== 'navigate' : !['script', 'style', 'image'].includes(request.destination)) return;
  event.respondWith(serve(url.href).catch(unavailable));
});
