// Independent local acceptance preflight for the real browsers used by the
// stage 6 Harness tests. Each browser keeps its own process sandbox, runs on a
// pristine temporary profile/home, and reaches only this run's loopback fixture
// through a loopback deny-by-default proxy.
//
// This deliberately does not use the fail-closed Seatbelt template from
// e2e/run-harness-chromium-preflight.mjs: that profile is applied to Chromium
// itself and aborts it inside LaunchServices registration before the first
// request (captured crash stack in
// docs/dovun-mobile-harness-implementation.md).
//
//   node --test e2e/run-real-browser-preflight.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const marker = 'dovun-real-browser-ready';
const sseMarker = 'dovun-real-browser-sse';
const blockedMarker = 'dovun-loopback-proxy-denied';
const prefix = 'dovun-real-browser-';
const allowedPaths = new Set(['/preflight', '/events', '/redirect']);

function listen(server) {
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => `http://127.0.0.1:${server.address().port}`);
}

async function close(server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

function runEnv(root) {
  return {
    HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TZ: 'UTC', NODE_ENV: 'test',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
}

function ownedRows(root) {
  try {
    return execFileSync('/bin/ps', ['-ax', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
      .split('\n').map(line => line.trim()).filter(Boolean)
      .filter(row => row.includes(root) && !row.includes('run-real-browser-preflight'));
  } catch {
    return [];
  }
}

function ownProcesses(root) {
  try {
    return execFileSync('/usr/bin/pgrep', ['-f', root], { encoding: 'utf8' })
      .trim().split(/\s+/).filter(Boolean).map(Number);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
}

async function killOwned(root) {
  for (const pid of ownProcesses(root)) {
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  const deadline = Date.now() + 2_000;
  while (ownProcesses(root).length && Date.now() < deadline) await delay(40);
}

function guardedProxy(allowedOrigin) {
  const allowed = new URL(allowedOrigin);
  const log = [];
  const deny = (res, host, path) => {
    log.push({ host, path, allowed: false });
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end(blockedMarker);
  };
  const server = createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    let target;
    try { target = new URL(req.url); } catch { target = null; }
    if (!target) return deny(res, 'unparsable', req.url ?? '');
    const pathAllowed = target.origin === allowed.origin && allowedPaths.has(target.pathname)
      && (req.method === 'GET' || req.method === 'HEAD');
    if (!pathAllowed) return deny(res, target.host, target.pathname);
    log.push({ host: target.host, path: target.pathname, allowed: true });
    const upstream = request(target, { method: req.method, headers: { accept: req.headers.accept ?? '*/*' } }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.once('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    upstream.end();
  });
  server.on('connect', (req, socket) => {
    log.push({ host: req.url ?? '', path: 'CONNECT', allowed: false });
    socket.on('error', () => {});
    socket.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n');
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  return { server, log, reset: () => { log.length = 0; } };
}

function cachedChromium() {
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  const bundle = realpathSync(join(cache, 'chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app'));
  const binary = realpathSync(join(bundle, 'Contents/MacOS/Google Chrome for Testing'));
  const version = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
    join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
  return { bundle, binary, version };
}

async function positive(page, allowedOrigin) {
  await page.goto(allowedOrigin + '/preflight', { waitUntil: 'domcontentloaded', timeout: 20_000 });
  assert.equal(await page.textContent('#marker'), marker, 'Browser did not render the allowed fixture page');
  const event = await page.evaluate(async ({ origin }) => await new Promise(resolve => {
    const source = new EventSource(origin + '/events');
    const timer = setTimeout(() => { source.close(); resolve(null); }, 8_000);
    source.onmessage = event => { clearTimeout(timer); source.close(); resolve(event.data); };
  }), { origin: allowedOrigin });
  assert.equal(event, sseMarker, 'Browser did not receive the allowed SSE event');
}

async function negative(page, allowedOrigin, proxy) {
  proxy.reset();
  const direct = await page.goto('http://blocked.invalid/steal', { waitUntil: 'domcontentloaded', timeout: 20_000 })
    .then(response => ({ error: null, status: response?.status() }), error => ({ error, status: null }));
  assert.ok(direct.error || direct.status === 403, 'Browser reached a synthetic external host without the deny-only proxy');
  assert.equal(proxy.log.filter(entry => entry.host === 'blocked.invalid' && entry.path === '/steal' && !entry.allowed).length, 1,
    'Deny-only proxy did not receive exactly one blocked request');
  proxy.reset();
  await page.goto(allowedOrigin + '/redirect', { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
  const redirected = proxy.log.filter(entry => entry.host === 'blocked.invalid' && !entry.allowed);
  assert.ok(redirected.length >= 1, 'A redirect left the deny-only proxy');
  const allowedHost = new URL(allowedOrigin).host;
  const outside = proxy.log.filter(entry => !entry.allowed
    && !entry.host.startsWith('blocked.invalid')
    && !(entry.host === allowedHost && entry.path === '/favicon.ico'));
  assert.deepEqual(outside, [], 'A request left the deny-only proxy for an unexpected host');
  assert.equal(proxy.log.filter(entry => entry.allowed).length, 0,
    'A loopback request unexpectedly left the direct loopback route');
}

async function runEngine(name, type, { root, env, allowedOrigin, proxyOrigin, proxy, launch }) {
  const profile = join(root, name, 'profile');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  assert.deepEqual(readdirSync(profile), [], `The ${name} profile must start empty`);
  const context = await type.launchPersistentContext(profile, {
    ...launch, headless: true, env: { ...env },
    proxy: { server: proxyOrigin, bypass: '127.0.0.1,localhost' },
  });
  const page = context.pages()[0] ?? await context.newPage();
  let result;
  try {
    await positive(page, allowedOrigin);
    assert.ok(lstatSync(profile).isDirectory() && readdirSync(profile).length > 0,
      `${name} did not write into its own temporary profile`);
    const rows = ownedRows(root);
    const noSandbox = rows.filter(row => /(^|\s)--no-sandbox(\s|$)/.test(row));
    assert.deepEqual(noSandbox, [], `${name} ran with --no-sandbox`);
    const sandboxRows = rows.filter(row => row.includes('--seatbelt-client'));
    const helperRows = rows.filter(row => /(^|\s)--type=/.test(row));
    if (name === 'chromium') {
      assert.ok(sandboxRows.length >= 1, 'Chromium spawned no sandboxed helper');
      assert.ok(rows.some(row => row.includes('--type=renderer')), 'Chromium spawned no renderer helper');
    }
    await negative(page, allowedOrigin, proxy);
    result = {
      engine: name, browserVersion: context.browser()?.version() ?? null,
      profile, profileEntries: readdirSync(profile).length,
      processRows: rows.length, helperRows: helperRows.length, sandboxHelperRows: sandboxRows.length,
      deniedRequests: proxy.log.filter(entry => !entry.allowed).length,
      allowedRequests: proxy.log.filter(entry => entry.allowed).length,
      proxyLog: proxy.log,
    };
  } finally {
    await context.close();
    const deadline = Date.now() + 3_000;
    while (ownedRows(root).length && Date.now() < deadline) await delay(40);
    assert.deepEqual(ownedRows(root), [], `${name} descendants survived context close`);
  }
  return result;
}

async function preflight(t) {
  assert.equal(process.platform, 'darwin', 'Run this preflight on macOS');
  assert.equal(process.arch, 'arm64', 'This preflight uses the existing macOS arm64 browser caches');
  const base = realpathSync(tmpdir());
  const root = mkdtempSync(join(base, prefix));
  for (const directory of ['home', 'tmp', 'config', 'xdg-data', 'state', 'cache']) {
    mkdirSync(join(root, directory), { recursive: true, mode: 0o700 });
  }
  const env = runEnv(root);
  const { chromium, webkit } = await import('@playwright/test');
  const chrome = cachedChromium();

  const allowed = createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    if (req.method === 'GET' && req.url === '/preflight') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><p id="marker">${marker}</p>`);
      return;
    }
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`data: ${sseMarker}\n\n`);
      const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': keepalive\n\n'); }, 1_000);
      res.once('close', () => clearInterval(heartbeat));
      return;
    }
    if (req.method === 'GET' && req.url === '/redirect') {
      res.writeHead(307, { Location: 'http://blocked.invalid/redirected' }).end();
      return;
    }
    res.writeHead(404).end();
  });
  let proxy;
  let allowedOrigin;
  let proxyOrigin;
  const results = [];
  try {
    allowedOrigin = await listen(allowed);
    proxy = guardedProxy(allowedOrigin);
    proxyOrigin = await listen(proxy.server);
    t.diagnostic(`fixture root=${root} allowed=${allowedOrigin} proxy=${proxyOrigin}`);
    t.diagnostic(`Chromium cache version=${chrome.version} executable=${chrome.binary} bundle=${chrome.bundle}`);
    t.diagnostic(`Node ${process.version} on ${process.platform}/${process.arch}`);
    results.push(await runEngine('chromium', chromium, {
      root, env, allowedOrigin, proxyOrigin, proxy, t,
      launch: {
        // Playwright passes --no-sandbox unless chromiumSandbox is explicitly
        // true. Keeping it true preserves Chromium's own renderer/GPU sandbox.
        chromiumSandbox: true,
        executablePath: chrome.binary,
        args: [
          '--disable-background-networking', '--disable-component-update', '--disable-sync',
          '--disable-default-apps', '--no-first-run', '--no-default-browser-check',
          '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
          '--disable-features=OptimizationHints,MediaRouter',
        ],
      },
    }));
    results.push(await runEngine('webkit', webkit, {
      root, env, allowedOrigin, proxyOrigin, proxy, t, launch: {},
    }));
    t.diagnostic(JSON.stringify({ root, allowedOrigin, proxyOrigin, results }, null, 2));
  } finally {
    await close(allowed);
    if (proxy) await close(proxy.server);
    await killOwned(root);
    rmSync(root, { recursive: true, force: true });
    assert.ok(!lstatSync(root, { throwIfNoEntry: false }), 'Owned fixture directory must be removed');
  }
}

test('real Chromium and WebKit reach only the owned loopback fixture', { timeout: 180_000 }, preflight);
