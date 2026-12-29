// End-to-end regression with two independent workspaces under one HTTPS origin.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { expect } from '@playwright/test';
import { button, pair } from './pairing-ui.mjs';
import { checkTaskReceipts } from './task-receipts.mjs';

const desktopTask = '从手机补交到电脑';
const privateTask = '仅属于私有网页';
function saved(file, title) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2500');
    return db.prepare('SELECT id, status FROM tasks WHERE title=?').all(title);
  } finally { db.close(); }
}
async function controlled(page, worker) {
  await page.waitForFunction(path => {
    const controller = navigator.serviceWorker.controller;
    return controller && new URL(controller.scriptURL).pathname === path && controller.state === 'activated';
  }, worker);
}
async function reachable(page) {
  return page.evaluate(async () => {
    try { await fetch('./not-cached', { cache: 'no-store' }); return true; }
    catch { return false; }
  });
}
async function signedIn(page) {
  return page.evaluate(async () => {
    const r = await fetch('/api/v1/auth/session', { cache: 'no-store' });
    return r.ok && (await r.json()).data?.authenticated === true;
  });
}

// Both URLs belong to a single origin but need different workers and caches.
// Read the stored responses without opening or recreating any missing cache.
async function checkOfflineEntries(page, phone) {
  const result = await page.evaluate(async phone => {
    const keys = await caches.keys();
    async function check(path, prefix, script) {
      const names = keys.filter(key => key.startsWith(prefix));
      if (names.length !== 1) return names.length ? 'extra-cache' : 'no-cache';
      const entry = new URL(path, location.origin).href;
      const registration = await navigator.serviceWorker.getRegistration(entry);
      if (!registration?.active) return 'no-worker';
      if (registration.active.scriptURL !== location.origin + script) return 'other-worker';
      if (registration.active.state !== 'activated') return 'not-activated';
      const response = await caches.match(entry, { cacheName: names[0] });
      if (!response) {
        // The registration, cache name and response can disappear separately.
        // Classify only, never display a cached URL, a header value or its body.
        if (!await caches.has(names[0])) return 'cache-gone';
        const cache = await caches.open(names[0]);
        const requests = await cache.keys();
        if (!requests.length) return 'empty-cache';
        if (!requests.some(request => request.url === entry)) return 'no-entry';
        if (await cache.match(entry)) return 'direct-match-only';
        return await cache.match(entry, { ignoreVary: true }) ? 'vary-mismatch' : 'unreadable';
      }
      return response.status === 200 && response.headers.get('content-type')?.startsWith('text/html') ? 'ready' : 'html';
    }
    return {
      private: await check('/index.html', 'dovun-shell-', '/offline-worker.js'),
      phone: await check(phone, 'dovun-mobile-shell:' + phone + ':', '/phone/mobile-shell.js'),
    };
  }, phone);
  if (result.private !== 'ready' || result.phone !== 'ready') {
    console.error('Offline entries', result.private, result.phone);
    assert.fail('Offline entries unavailable');
  }
}

// Remove just the bootstrap script from the disposable browser. Do not touch
// the workspace's caches, the device key or the pending operations.
async function dropPhoneScript(page, entry) {
  const script = await page.locator('script[src]').evaluate(node => node.src);
  assert.ok(script.startsWith(new URL('./assets/', entry).href) && script.endsWith('.js'));
  const removed = await page.evaluate(async ({ entry, script }) => {
    const cacheName = (await caches.keys()).find(key => key.startsWith('dovun-mobile-shell:' + entry + ':'));
    if (!cacheName) return false;
    const cache = await caches.open(cacheName);
    return await cache.delete(script) && !await cache.match(script) && !!await cache.match(entry);
  }, { entry, script });
  assert.ok(removed);
}

// Keep the registration and all account storage. Only the private static
// files in the disposable origin are removed, just as on cache eviction.
async function privateFiles(page, empty = false) {
  return page.evaluate(async empty => {
    const names = (await caches.keys()).filter(key => key.startsWith('dovun-shell-'));
    if (names.length !== 1) return 0;
    const cache = await caches.open(names[0]);
    const files = await cache.keys();
    if (!await cache.match('/index.html')) return 0;
    if (empty) await Promise.all(files.map(key => cache.delete(key)));
    return files.length;
  }, empty);
}

export async function sharedOriginFlow({ launch, env, site, phone, useWebKit, reopen }) {
  const { hub, origin, entry } = site;
  assert.ok(!site.live && new URL(entry).hostname === '127.0.0.1');
  const local = env.DATABASE_URL.slice(5);
  let stage = 'open private Web', device, hubId;
  const context = phone.context();
  const unexpected = new Set();
  const watch = page => {
    page.setDefaultTimeout(15_000);
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.protocol === 'https:' && (url.origin !== origin || !url.pathname.startsWith('/phone/'))) {
        unexpected.add(req.resourceType());
      }
    });
  };
  const visit = async () => {
    if (!useWebKit) return reopen();
    return context.newPage();
  };
  async function cachedPage(page, address) {
    const cached = await page.goto(address).catch(error => {
      // Only classify the failure. Browser errors can contain a URL.
      const message = String(error.message);
      const kind = /timed? ?out/i.test(message) ? 'timeout' : /cancel|abort|interrupt/i.test(message) ? 'interrupted'
        : /ssl|certificate/i.test(message) ? 'tls' : /service ?worker|fetchevent|respondwith/i.test(message) ? 'worker'
        : /network|connect|offline|host/i.test(message) ? 'network' : /internal error/i.test(message) ? 'internal'
        : /load failed/i.test(message) ? 'load failed' : /webkiterrordomain/i.test(message) ? 'webkit' : 'unknown';
      stage += ' (' + kind + ')';
      throw error;
    });
    assert.equal(cached?.status(), 200);
  }
  async function signIn(page) {
    const key = page.getByLabel('访问密钥', { exact: true });
    if (!new URL(page.url()).searchParams.has('workspace')) await page.getByText('使用私有服务器登录', { exact: true }).click();
    await key.waitFor();
    assert.equal(new URL(page.url()).origin, origin);
    await expect(page.getByText(privateTask, { exact: true })).toHaveCount(0);
    await key.fill(hub.key);
    await button(page, '进入工作室').click();
    await page.getByRole('textbox', { name: '收集任务名称', exact: true }).waitFor();
    assert.ok(await signedIn(page));
  }
  function row(page) { return page.getByRole('listitem').filter({ hasText: desktopTask }); }
  async function leave(page) {
    if (useWebKit) await page.close();
    else await page.context().close();
  }
  try {
    let rootPage = await context.newPage();
    rootPage.setDefaultTimeout(15_000);
    await rootPage.goto(origin + '/#/inbox');
    await signIn(rootPage);
    stage = 'verify private cache and task';
    await controlled(rootPage, '/offline-worker.js');
    const input = rootPage.getByRole('textbox', { name: '收集任务名称', exact: true });
    await input.fill(privateTask);
    await input.press('Enter');
    await expect.poll(() => saved(hub.file, privateTask).length, { timeout: 15_000 }).toBe(1);
    hubId = saved(hub.file, privateTask)[0].id;
    await rootPage.reload();
    await rootPage.getByTestId('task-row-' + hubId).waitFor();
    assert.ok(await reachable(rootPage));
    await rootPage.close();

    stage = 'uncached phone must never open the private workspace';
    await site.offline(true);
    const first = await context.newPage();
    const cold = await first.goto(entry);
    assert.equal(cold?.status(), 503);
    assert.match(cold.headers()['content-type'], /^text\/plain/);
    assert.equal(cold.headers()['cache-control'], 'no-store');
    await first.getByText(/联网后重新打开/).waitFor();
    assert.equal(await first.locator('script').count(), 0);
    assert.ok(!await reachable(first));
    // A separately supplied old checkout predates private shell repair.
    let privateCount;
    if (!process.env.DOVUN_CHECK_HUB_ROOT) {
      stage = 'empty private shell with login and worker still present';
      privateCount = await privateFiles(first, true);
      assert.ok(privateCount > 1);
      const missing = await first.goto(origin + '/#/inbox');
      assert.equal(missing?.status(), 503);
      assert.match(missing.headers()['content-type'], /^text\/plain/);
      await first.getByText(/工作区.*联网后刷新.*不要清除站点数据/).waitFor();
      assert.equal(await first.locator('script').count(), 0);
      await expect(first.getByText(privateTask)).toHaveCount(0);
    }
    await first.close();
    await site.offline(false);
    rootPage = await context.newPage();
    await rootPage.goto(origin + '/#/inbox');
    await rootPage.getByTestId('task-row-' + hubId).waitFor();
    assert.ok(await signedIn(rootPage));
    if (privateCount) {
      stage = 'recover same-release private files after reopening';
      await expect.poll(() => privateFiles(rootPage), { timeout: 35_000 }).toBe(privateCount);
      console.log('PASS private worker restored all', privateCount, 'files without a new login');
    }
    await rootPage.close();
    console.log('PASS uncached phone stayed outside the private workspace while offline');

    watch(phone);
    await launch(async ({ desktop, state }) => {
      stage = 'pair after private login';
      await pair(desktop, phone, entry, '开启并显示二维码', 'write');
      device = (await state()).devices[0].id;
      assert.equal(phone.url(), entry);
      await expect(phone.getByText(privateTask, { exact: true })).toHaveCount(0);
      stage = 'verify nested phone worker';
      await controlled(phone, '/phone/mobile-shell.js');
      stage = 'verify both cached entries before disconnect';
      await checkOfflineEntries(phone, entry);
      assert.ok(await reachable(phone));
      await leave(phone);
    });

    stage = 'offline fixed page';
    await site.offline(true);
    const offline = await visit();
    watch(offline);
    stage = 'open cached phone entry offline';
    await cachedPage(offline, entry);
    stage = 'verify offline phone controller and data';
    await controlled(offline, '/phone/mobile-shell.js');
    assert.ok(!await reachable(offline));
    await offline.getByText('暂时无法连接电脑', { exact: true }).waitFor();
    await offline.getByRole('textbox', { name: '新任务标题' }).fill(desktopTask);
    await button(offline, '添加').click();
    await button(offline, '完成「' + desktopTask + '」').click();
    // The creation already has the local-only marker before completion commits.
    await row(offline).locator('.line-through').waitFor();
    await row(offline).getByText('仅存手机').waitFor();
    await offline.reload();
    await row(offline).locator('.line-through').waitFor();
    await row(offline).getByText('仅存手机').waitFor();
    await expect(offline.getByText(privateTask, { exact: true })).toHaveCount(0);
    checkTaskReceipts(local, desktopTask, false);
    assert.equal(saved(hub.file, desktopTask).length, 0);
    stage = 'verify both cached entries before private navigation';
    await checkOfflineEntries(offline, entry);
    stage = 'remove just the cached phone script';
    await dropPhoneScript(offline, entry);
    await leave(offline);

    stage = 'offline phone page without startup script';
    const incomplete = await visit();
    watch(incomplete);
    const warning = await incomplete.goto(entry);
    if (warning?.status() === 200) {
      stage += (await incomplete.locator('body').innerText()).trim() ? ' (unexpected content)' : ' (empty page)';
    }
    assert.equal(warning?.status(), 503);
    assert.match(warning.headers()['content-type'], /^text\/plain/);
    assert.equal(warning.headers()['cache-control'], 'no-store');
    await incomplete.getByText(/联网后刷新此页.*先保存.*不要清除站点数据/).waitFor();
    assert.equal(await incomplete.locator('script').count(), 0);
    await expect(incomplete.getByText(privateTask)).toHaveCount(0);
    await expect(incomplete.getByText(desktopTask)).toHaveCount(0);
    stage = 'repair missing phone script with desktop still offline';
    await site.offline(false);
    await incomplete.reload();
    await row(incomplete).getByText('仅存手机').waitFor();
    stage = 'verify repaired phone after going offline again';
    await site.offline(true);
    await incomplete.reload();
    await row(incomplete).locator('.line-through').waitFor();
    await row(incomplete).getByText('仅存手机').waitFor();
    await checkOfflineEntries(incomplete, entry);
    checkTaskReceipts(local, desktopTask, false);
    await leave(incomplete);
    console.log('PASS missing phone script, safe offline notice, verified repair and offline pending task');

    stage = 'private page offline';
    rootPage = await visit();
    rootPage.setDefaultTimeout(15_000);
    await cachedPage(rootPage, origin + '/?workspace=private#/inbox');
    await controlled(rootPage, '/offline-worker.js');
    assert.ok(!await reachable(rootPage));
    await rootPage.getByTestId('task-row-' + hubId).waitFor();
    await expect(rootPage.getByText(desktopTask, { exact: true })).toHaveCount(0);
    await site.offline(false);
    stage = 'renew private login';
    await rootPage.context().clearCookies();
    await rootPage.reload();
    await signIn(rootPage);
    await rootPage.getByTestId('task-row-' + hubId).waitFor();
    await leave(rootPage);
    await launch(async ({ state, owner }) => {
      stage = 'submit after private re-login';
      const online = await visit();
      watch(online);
      const paths = [];
      online.on('websocket', ws => {
        const url = new URL(ws.url());
        paths.push(url.protocol === 'wss:' && url.host === new URL(origin).host && !url.search && !url.hash
          ? url.pathname : 'unexpected');
      });
      await online.addInitScript(() => Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }));
      await online.goto(entry);
      await row(online).getByText('电脑已确认').waitFor();
      await row(online).locator('.line-through').waitFor();
      const active = await state();
      assert.ok(active.devices.length === 1 && active.devices[0].id === device && active.devices[0].online);
      await online.reload();
      await online.getByText('电脑已连接 · 可新增和完成', { exact: true }).waitFor();
      checkTaskReceipts(local, desktopTask, true);
      assert.equal(saved(local, privateTask).length, 0);
      assert.equal(saved(hub.file, desktopTask).length, 0);
      assert.deepEqual(saved(hub.file, privateTask).map(row => row.id), [hubId]);
      assert.ok(paths.includes('/phone/pipe') && paths.every(path => ['/phone/signal', '/phone/pipe'].includes(path)));
      assert.ok(site.usage().bytes > 0);
      stage = 'revoke phone without clearing the Hub';
      await owner('POST', 'v1/desktop/mobile-access', { op: 'revoke', id: device });
      await online.reload();
      await online.getByRole('heading', { name: /暂时无法连接|无法连接|请重新扫码/ }).waitFor();
      await expect(row(online)).toHaveCount(0);
      assert.equal((await state()).devices.length, 0);
      checkTaskReceipts(local, desktopTask, true);
      rootPage = await online.context().newPage();
      await rootPage.goto(origin + '/?workspace=private#/inbox');
      await rootPage.getByTestId('task-row-' + hubId).waitFor();
      assert.ok(await signedIn(rootPage));
      assert.equal(unexpected.size, 0);
    });
    console.log('PASS two workspaces on one HTTPS origin, both offline shells, private login renewed, two receipts for one task, separate revocation');
  } catch (error) {
    // Neither request data nor one-shot invitations should appear in reports.
    const frames = [...String(error.stack).matchAll(/\b(?:shared-origin-flow|pairing-ui)\.mjs:\d+:\d+/g)];
    console.error('Shared-origin verification failed at', stage, error.name, frames.map(frame => frame[0]));
    throw Error('Shared-origin check failed');
  }
}
