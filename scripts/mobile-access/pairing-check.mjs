// Full local path: real desktop SPA + packaged API, decoded SVG, static mobile
// build, isolated signal service, two independent browser stores. No user profiles.
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import express from 'express';
import { chromium, devices, webkit } from 'playwright';
import { createServer as viteServer } from 'vite';
import { authorizedPage, button, fullGrant, limitedPair, pair, scan, upgradePhone } from './pairing-ui.mjs';
import { withDesktopSample } from '../../server/test/fixtures/desktop-upgrade.mjs';
import { withDesktopServer } from '../../server/test/fixtures/desktop-server.mjs';
import { buildMobileWeb } from '../build-mobile-web.mjs';
import { attachSignalService } from './signal-service.mjs';
import { trafficSize } from './traffic-meter.mjs';

const sampleSize = trafficSize(process.argv.slice(2), process.env.DOVUN_CHECK_PHONE_TOKEN_FILE);
const rollback = process.argv.includes('--rollback');
const offline = process.argv.includes('--offline');
const useWebKit = process.argv.includes('--webkit');
const usePixel = process.argv.includes('--pixel');
if (usePixel && useWebKit) throw Error('Choose a single mobile test browser');
const sessions = process.argv.includes('--sessions');
const question = process.argv.includes('--question');
const workspace = process.argv.includes('--workspace');
const automatic = process.argv.includes('--automatic');
const released = process.argv.includes('--public-auto');
if ((automatic || released) && (!workspace || (automatic && released) || process.env.DOVUN_CHECK_PHONE_TOKEN_FILE ||
    (released && !process.env.DOVUN_CHECK_MAC_RESOURCES) ||
    process.argv.slice(2).some(flag => !['--workspace', '--automatic', '--public-auto', '--pixel', '--webkit', '--pipe-first'].includes(flag)))) {
  throw Error('Choose the isolated automatic flow or the packaged public smoke test');
}
const relayRecovery = process.argv.includes('--relay-recovery');
const workspaceStall = workspace && process.argv.includes('--stall');
if (workspaceStall && (process.platform === 'win32' || process.env.DOVUN_CHECK_PHONE_TOKEN_FILE ||
    process.argv.slice(2).some(flag => !['--workspace', '--stall', '--webkit', '--pixel'].includes(flag)))) {
  throw Error('Workspace stall requires an isolated POSIX desktop child');
}
const sameOrigin = process.argv.includes('--same-origin') || (workspace && !released && !process.env.DOVUN_CHECK_PHONE_TOKEN_FILE);
if (workspace && !sampleSize && !workspaceStall && !automatic && !released && process.argv.slice(2).some(flag => !['--workspace', '--network', '--webkit', '--pixel', '--pipe-first', '--previous-device', '--relay-recovery'].includes(flag))) {
  throw Error('Unsupported workspace test flags');
}
if (workspace && process.env.DOVUN_CHECK_PHONE_TOKEN_FILE && (!process.argv.includes('--network') ||
    process.argv.includes('--previous-device'))) throw Error('Public checks require isolated network fixtures');
const reopen = process.argv.includes('--reopen');
const pageUpgrade = process.argv.includes('--page-upgrade');
const registrationChange = process.argv.slice(2).find(flag => flag.startsWith('--registration-change'));
// WebKit may have no usable HTTP loopback candidate. Exercise the actual
// HTTPS + relay route with two disposable phones, never a real registration.
const twoPhoneNetwork = (question || sessions) && process.argv.includes('--network');
if (twoPhoneNetwork && (process.env.DOVUN_CHECK_PHONE_TOKEN_FILE || question === sessions ||
    process.argv.slice(2).some(flag => !['--question', '--sessions', '--network', '--webkit', '--pixel'].includes(flag)))) {
  throw Error('Multi-phone checks require the isolated HTTPS service');
}
if (registrationChange && (process.env.DOVUN_CHECK_PHONE_TOKEN_FILE || process.env.DOVUN_CHECK_MAC_RESOURCES ||
    !['--registration-change=remove', '--registration-change=replace', '--registration-change=damage'].includes(registrationChange) ||
    process.argv.length !== 4 || !process.argv.includes('--network'))) {
  throw Error('Registration changes require an isolated --network flow');
}
if (pageUpgrade && (process.env.DOVUN_CHECK_PHONE_TOKEN_FILE || process.env.DOVUN_CHECK_MAC_RESOURCES ||
    !process.argv.includes('--network') ||
    process.argv.slice(2).some(flag => !['--page-upgrade', '--network', '--webkit', '--pixel'].includes(flag)))) {
  throw Error('Page upgrades require the isolated --network flow');
}
if (reopen && (process.env.DOVUN_CHECK_PHONE_TOKEN_FILE || process.env.DOVUN_CHECK_MAC_RESOURCES ||
    process.argv.slice(2).some(flag => !['--reopen', '--network', '--webkit', '--pixel'].includes(flag)))) {
  throw Error('Reopening an invitation requires isolated browsers and services');
}
if (relayRecovery && (process.env.DOVUN_CHECK_PHONE_TOKEN_FILE || !(workspace || process.argv.includes('--network')) ||
    process.argv.slice(2).some(flag => !['--network', '--workspace', '--relay-recovery', '--webkit', '--pixel'].includes(flag)))) {
  throw Error('Relay recovery requires an isolated --network or --workspace flow');
}
if (sameOrigin && process.env.DOVUN_CHECK_PHONE_TOKEN_FILE) throw Error('Shared-origin checks require isolated services');
if (sameOrigin && process.argv.includes('--cold-start')) throw Error('Choose a single verification flow');
const root = resolve(import.meta.dirname, '../..');
const statusPath = '/api/v1/desktop/mobile-access';

await withDesktopSample('documents', async ({ env, inspect }) => {
  const before = inspect();
  let beforePairing;
  const output = join(env.HOME, 'phone');
  await buildMobileWeb(output);
  const previous = pageUpgrade ? await (await import('./page-upgrade.mjs')).buildPreviousPage(env) : undefined;
  const staticSite = createServer(express().use(express.static(output, { index: false })));
  let relay, turnStopped = false;
  let signal = attachSignalService(staticSite, rollback ? {
    async issueLoopbackRelay(ports) {
      if (turnStopped) return;
      if (relay) await relay.terminate();
      relay = new Worker(new URL('./loopback-turn.mjs', import.meta.url), { workerData: { ports }, env: {}, execArgv: [] });
      return (await once(relay, 'message'))[0];
    },
  } : {});
  async function stopRelay() {
    turnStopped = true;
    assert.ok(relay);
    relay.postMessage('metrics');
    const [usage] = await once(relay, 'message');
    assert.ok(usage.clientIngress > 0 && usage.peerIngress > 0);
    await relay.terminate();
    relay = undefined;
  }
  staticSite.listen(0, '127.0.0.1');
  await once(staticSite, 'listening');
  const network = released ? { entry: 'https://wwa.cby.red/phone/mobile.html', live: true, automatic: true, close() {} }
    : process.argv.includes('--network') || sameOrigin || sampleSize
    ? await (await import('./network-flow.mjs')).networkSite(env, output, sameOrigin, sampleSize, relayRecovery, previous) : undefined;
  const entry = network?.entry ?? 'http://127.0.0.1:' + staticSite.address().port + '/mobile.html';
  const resources = network && process.env.DOVUN_CHECK_MAC_RESOURCES;
  const desktopDist = resources ? join(resources, 'client') : sameOrigin && process.env.DOVUN_CHECK_WEB_DIST;
  const desktopUI = desktopDist ? {
    httpServer: createServer(express().use(express.static(desktopDist))),
    async listen() {
      this.httpServer.listen(0, '127.0.0.1');
      await once(this.httpServer, 'listening');
      console.log(resources ? 'Disposable desktop using the Mac bundle UI, Node and API' : 'Disposable desktop using the production UI');
    },
    async close() {
      this.httpServer.closeAllConnections();
      await new Promise(resolve => this.httpServer.close(resolve));
    },
  } : await viteServer({
    root: join(root, 'client'), envFile: false, logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, open: false },
  });
  let browser, secondBrowser, persistent;
  try {
    await desktopUI.listen();
    const ui = 'http://127.0.0.1:' + desktopUI.httpServer.address().port;
    browser = await chromium.launch({
      args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns',
        ...(workspace && (relayRecovery || workspaceStall) ? ['--ignore-certificate-errors-spki-list=' + network.spki] : [])],
    });
    // Cold-start uses launch() before the normal two-page setup.
    let disconnect = network && process.argv.includes('--unbind')
      ? (await import('./disconnect-check.mjs')).seedDisconnect(env) : undefined;
    if (process.argv.includes('--cold-start')) {
      if (useWebKit || usePixel) throw Error('Cold start uses an isolated Chromium profile');
      const { checkColdStart } = await import('./cold-start.mjs');
      console.log('Mobile web persistent Chromium', browser.version());
      return await checkColdStart({ launch, entry, env });
    }
    if (useWebKit) secondBrowser = await webkit.launch();
    const mobileBrowser = secondBrowser ?? browser;
    console.log('Mobile web', useWebKit ? 'WebKit' : usePixel ? 'Pixel 7' : 'Chromium', mobileBrowser.version());
    const phone = async (directBrowser) => {
      const options = {
        ...(usePixel ? devices['Pixel 7'] : { viewport: { width: offline ? 320 : 390, height: 844 } }),
        ignoreHTTPSErrors: !!network && !network.live && (!network.spki || useWebKit),
        serviceWorkers: (network || offline || rollback) ? 'allow' : 'block', locale: 'zh-CN',
      };
      const context = network && !useWebKit && !directBrowser
        ? persistent = await chromium.launchPersistentContext(join(env.HOME, 'phone-profile'), {
            ...options, args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns',
              ...(network.spki ? ['--ignore-certificate-errors-spki-list=' + network.spki] : [])],
          })
        : await (directBrowser ?? mobileBrowser).newContext(options);
      const p = context.pages()[0] ?? await context.newPage();
      // The WebKit test must allow the full 15s local negotiation window
      // before failing the UI assertion. This never changes app timing.
      p.setDefaultTimeout(workspace ? 24000 : useWebKit ? 25000 : twoPhoneNetwork ? 20000 : 10000);
      await context.route('**/*', route => new URL(route.request().url()).origin === new URL(entry).origin
        ? route.continue() : route.abort());
      return p;
    };
    const a = await phone(), b = network ? null : await phone();
    async function launch(run, pause = '') {
      await withDesktopServer({ ...env, ...(workspace && !network.live && { DOVUN_PAIRED_WEB: '1' }), DOVUN_MOBILE_WEB_URL: network ? '' : entry,
        ...(automatic && { DOVUN_MOBILE_TEST_ORIGIN: network.origin }),
        ...(network?.certFile && { NODE_EXTRA_CA_CERTS: network.certFile }), DOVUN_MOBILE_PAUSE: pause }, ui, async ({ api, issue, whileUnresponsive }) => {
        const context = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' });
        try {
          const response = await context.request.post(api + '/api/v1/auth/session', { data: { bootstrapToken: await issue() } });
          assert.equal(response.status(), 200);
          await context.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.origin !== ui) return route.abort();
            return url.pathname.startsWith('/api/') ? route.continue({ url: api + url.pathname + url.search }) : route.continue();
          });
          const desktop = await context.newPage();
          desktop.setDefaultTimeout(15000);
          await desktop.addInitScript(() => localStorage.setItem('dovun-desktop-shell', '1'));
          await desktop.goto(ui + '/#/settings/mobile-access');
          const state = async () => (await (await context.request.get(api + statusPath)).json()).data;
          const headers = { origin: ui, 'x-csrf-token': (await response.json()).data.csrfToken };
          const owner = async (method, path, data) => {
            const apply = body => context.request.fetch(api + '/api/' + path, { method, headers, data: body });
            let response = await apply(data);
            if (response.status() === 428) {
              const preview = await response.json();
              if (preview.code === 'PREVIEW_REQUIRED') {
                const plan = await owner('POST', 'v1/commands/preview', { commands: preview.details.commands });
                response = await apply({ ...data, previewToken: plan.previewToken });
              }
            }
            assert.ok(response.ok(), method + ' ' + path + ' ' + response.status());
            return (await response.json()).data;
          };
          if (disconnect) {
            // Document load can precede the settings page's first status read.
            // On the shared site, verify both user-visible states across unbind.
            if (sameOrigin) {
              await desktop.getByText(/^这台电脑已绑定私有服务器/).waitFor();
              assert.equal(await button(desktop, '开启并显示二维码').count(), 0);
            }
            await disconnect(context.request, api, headers, state);
            disconnect = undefined;
            await desktop.reload();
            if (sameOrigin) {
              await desktop.getByRole('heading', { name: '手机访问已关闭', exact: true }).waitFor();
              assert.ok(await button(desktop, '开启并显示二维码').isEnabled());
              console.log('PASS private instructions before unbind, desktop pairing enabled after reload');
            }
          }
          await run({ desktop, state, owner, api, whileUnresponsive });
        } finally { await context.close(); }
      }, { resources });
    }
    if (pageUpgrade) {
      const { checkPageUpgrade } = await import('./page-upgrade.mjs');
      return await checkPageUpgrade({ launch, site: network, env, output, phone: a });
    }
    if (reopen) {
      const { checkReopen } = await import('./reopen-flow.mjs');
      return await checkReopen({ launch, entry, phone: a, other: b ?? await phone(mobileBrowser) });
    }
    if ((relayRecovery || workspaceStall) && workspace) {
      const { checkWorkspaceRecovery, checkWorkspaceStall } = await import('./workspace-recovery.mjs');
      const check = workspaceStall ? checkWorkspaceStall : checkWorkspaceRecovery;
      return await check({ launch, env, site: network, phone: a, direct: await phone(browser) });
    }
    if (relayRecovery) {
      const { checkRelayRecovery } = await import('./relay-recovery.mjs');
      return await checkRelayRecovery({ launch, env, site: network, phone: a, direct: await phone(browser) });
    }
    if (workspace) {
      const { workspaceFlow } = await import('./workspace-flow.mjs');
      return await workspaceFlow({ launch, env, site: network, phone: a, reopen: phone, useWebKit });
    }
    if (network?.hub) {
      const { sharedOriginFlow } = await import('./shared-origin-flow.mjs');
      return await sharedOriginFlow({ launch, env, site: network, phone: a, useWebKit, reopen: phone });
    }
    if (twoPhoneNetwork || (!network && (sessions || question))) {
      const run = sessions ? (await import('./session-flow.mjs')).checkSessions : (await import('./question-flow.mjs')).checkQuestion;
      return await run({ launch, pair, entry, phone: a, other: b ?? await phone(mobileBrowser), env, button });
    }
    if (network) {
      const { networkFlow } = await import('./network-flow.mjs');
      return await networkFlow({ launch, env, site: network, phone: a, browser: mobileBrowser, useWebKit, reopen: phone,
        registrationChange: registrationChange?.split('=')[1] });
    }
    if (process.argv.includes('--recovery')) {
      const { checkRecovery } = await import('./recovery-flow.mjs');
      return await checkRecovery({ launch, pair, entry, phone: a, other: b, button,
        interrupt() { signal.close(); },
        restore() { signal = attachSignalService(staticSite); },
      });
    }
    if (process.argv.includes('--storage-check')) {
      return await launch(async ({ desktop, state }) => {
        // A new invitation must neither create a claim nor overwrite an earlier
        // browser identity when key storage cannot be verified.
        await pair(desktop, a, entry, '开启并显示二维码', true);
        const previous = (await state()).devices[0].id;
        await a.goto('about:blank');
        await button(desktop, '添加手机').click();
        const url = await scan(desktop, entry);
        for (const fault of ['quota', 'missing', 'stall']) {
          const tab = await a.context().newPage();
          tab.setDefaultTimeout(10_000);
          try {
            await tab.addInitScript(failure => {
              if (failure === 'stall') {
                const open = IDBFactory.prototype.open;
                IDBFactory.prototype.open = function (...args) {
                  if (args[0] === 'dovun-mobile-v1') return {};
                  return open.apply(this, args);
                };
              }
              const put = IDBObjectStore.prototype.put, get = IDBObjectStore.prototype.get;
              IDBObjectStore.prototype.put = function (...args) {
                if (failure === 'quota' && this.name === 'identity' && args[1] !== 'current') {
                  throw new DOMException('No space', 'QuotaExceededError');
                }
                return put.apply(this, args);
              };
              IDBObjectStore.prototype.get = function (key) {
                return get.call(this, failure === 'missing' && this.name === 'identity' && key !== 'current'
                  ? 'not-stored' : key);
              };
            }, fault);
            await tab.goto(url).catch(() => { throw Error('Cannot open isolated web entry'); });
            if (fault === 'stall') await tab.getByRole('heading', { name: '正在准备配对…' }).waitFor();
            await tab.getByRole('heading', { name: '浏览器还无法保存授权' }).waitFor();
            assert.ok(tab.url() === entry);
            assert.equal(await tab.locator('.mobile-code').count(), 0);
            assert.equal(await tab.getByText('核对清单', { exact: true }).count(), 0);
            const current = await state();
            assert.ok(current.invite && !current.invite.claimId && current.devices.length === 1 &&
              current.devices[0].id === previous);
            assert.equal(await desktop.getByRole('region', { name: '确认手机连接' }).count(), 0);
          } finally { await tab.close(); }
        }
        await a.goto(entry);
        await authorizedPage(a);
        assert.ok(await a.evaluate(() => new Promise((resolve, reject) => {
          const open = indexedDB.open('dovun-mobile-v1');
          open.onerror = reject;
          open.onsuccess = () => {
            const keys = open.result.transaction('identity').objectStore('identity').getAllKeys();
            keys.onerror = reject;
            keys.onsuccess = () => resolve(keys.result.length === 1 && keys.result[0] === 'current');
            open.result.close();
          };
        })));
        await button(desktop, '取消邀请').click();
        await pair(desktop, b, entry, '添加手机', true);
        assert.equal((await state()).devices.length, 2);
        console.log('配对前存储异常、无法读回和超时均无新增申请，保留原浏览器授权');
      });
    }
    if (process.argv.includes('--storage')) {
      return await launch(async ({ desktop, state }) => {
        // Only the identity write fails. The desktop has already approved the claim.
        await a.addInitScript(() => {
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (...args) {
            if (this.name === 'identity' && args[1] === 'current') throw new DOMException('No space', 'QuotaExceededError');
            return put.apply(this, args);
          };
        });
        await pair(desktop, a, entry, '开启并显示二维码', 'blockedStorage');
        assert.equal((await state()).devices.length, 1);
        await a.reload();
        await a.getByRole('heading', { name: '用手机连接电脑' }).waitFor();
        await button(desktop, '撤销授权').click();
        await button(desktop, '确认撤销').click();
        await button(desktop, '撤销授权').waitFor({ state: 'detached' });
        assert.equal((await state()).devices.length, 0);
        await b.addInitScript(() => {
          Object.defineProperty(window, 'indexedDB', {
            get() { throw new DOMException('Unavailable', 'SecurityError'); },
          });
        });
        await b.goto(entry);
        await b.getByRole('heading', { name: '无法保存到浏览器' }).waitFor();
        assert.equal(await b.getByText('核对清单', { exact: true }).count(), 0);
        console.log('站点存储禁用或批准后保存失败时明确提示，不展示任务，原授权可撤销');
      });
    }
    if (process.argv.includes('--stall')) {
      const { checkStall } = await import('./stall-flow.mjs');
      return await checkStall({ launch, pair, entry, phone: a, button, env });
    }
    if (process.argv.includes('--background')) {
      const { checkBackground } = await import('./background-flow.mjs');
      return await checkBackground({ launch, pair, entry, phone: a, button });
    }
    if (rollback) {
      const { checkRollback } = await import('./rollback-flow.mjs');
      return await checkRollback({ launch, pair, entry, phone: a, env, button, stopRelay });
    }
    if (offline) {
      const { checkOffline } = await import('./task-flow.mjs');
      // Playwright WebKit rejects a top-level offline reload before the worker
      // responds. Cut the fixture's actual HTTP and signaling sockets instead.
      // Leave the desktop's existing registration up for the revocation check.
      const reject = socket => socket.destroy();
      async function setOffline(value) {
        if (!useWebKit) return a.context().setOffline(value);
        if (value) {
          staticSite.prependListener('connection', reject);
          staticSite.closeAllConnections();
        } else staticSite.off('connection', reject);
      }
      return await checkOffline({ launch, pair, entry, phone: a, env, button, setOffline });
    }
    await launch(async ({ desktop, state, owner }) => {
      assert.equal((await state()).enabled, false);
      await button(desktop, '开启并显示二维码').waitFor();
      // An ordinary boot advances the scheduled review's coverageThrough field,
      // independently of phone access. Compare exact content from before enabling.
      beforePairing = inspect();
      assert.deepEqual(beforePairing.summary, before.summary);
      await pair(desktop, a, entry, '开启并显示二维码', false);
      assert.equal((await state()).devices.length, 0);
      console.log('拒绝、原二维码重放拦截通过');
      await pair(desktop, a, entry, '添加手机', true);
      await pair(desktop, b, entry, '添加手机', limitedPair(owner));
      const devices = (await state()).devices;
      assert.equal(devices.filter(d => d.online).length, 2);
      fullGrant(devices[0]);
      await a.getByRole('textbox', { name: '新任务标题' }).waitFor();
      assert.equal(await b.getByRole('textbox', { name: '新任务标题' }).count(), 0);
      assert.equal(await b.getByText('任务问答', { exact: true }).count(), 0);
      for (const [index, phone] of [a, b].entries()) {
        assert.ok((await phone.locator('body').innerText()).includes('手机 ' + devices[index].id.slice(0, 8)));
      }
      await desktop.close();
      await a.reload();
      await authorizedPage(a);
      console.log('两台浏览器独立获准，关闭桌面页面仍可读取');
    });
    await launch(async ({ desktop, state }) => {
      const access = await state();
      assert.equal(access.devices.length, 2);
      const tomorrow = new Date(Date.now() + 86_400_000);
      await Promise.all([a.clock.setFixedTime(tomorrow), b.clock.setFixedTime(tomorrow)]);
      await Promise.all([a.reload(), b.reload()]);
      await Promise.all([authorizedPage(a), authorizedPage(b)]);
      fullGrant(access.devices[0]);
      const legacy = access.devices[1];
      assert.ok(!legacy.fullAccess);
      assert.deepEqual(legacy.lists, ['inbox']);
      assert.deepEqual(legacy.writeLists, []);
      assert.deepEqual(legacy.questionLists, []);
      await b.getByText('电脑已连接 · 仅可查看', { exact: true }).waitFor();
      await upgradePhone(desktop, legacy);
      await b.getByText('电脑已连接 · 可新增和完成', { exact: true }).waitFor();
      await b.getByRole('textbox', { name: '新任务标题' }).waitFor();
      await b.getByText('任务问答', { exact: true }).first().waitFor();
      const upgraded = (await state()).devices;
      assert.equal(upgraded.length, 2);
      for (const original of access.devices) {
        const current = upgraded.find(d => d.id === original.id);
        assert.ok(current.online);
        fullGrant(current);
      }
      console.log('旧设备重启不扩权，点击开启完整访问后同一浏览器免扫码升级');
      const first = desktop.getByRole('region', { name: new RegExp(access.devices[0].id.slice(0, 8)) });
      await button(first, '撤销授权').click();
      await button(desktop, '确认撤销').click();
      await a.getByText('暂时无法连接电脑').waitFor();
      await button(b, '刷新').click();
      await authorizedPage(b);
      const live = await state();
      assert.equal(live.devices.length, 1);
      assert.equal(live.devices[0].online, true);
      await a.reload();
      await a.getByText('暂时无法连接电脑').waitFor();
      await button(desktop, '暂停全部').click();
      await b.getByText('暂时无法连接电脑').waitFor();
      await button(desktop, '重新开启').click();
      await b.reload();
      await authorizedPage(b);
      // A browser that retained the public record but lost its signing key must re-pair.
      const { visibility } = await import('./background-flow.mjs');
      await visibility(b, true);
      await b.evaluate(async () => new Promise((resolve, reject) => {
        const req = indexedDB.open('dovun-mobile-v1');
        req.onerror = reject;
        req.onsuccess = () => {
          const tx = req.result.transaction('identity', 'readwrite');
          tx.oncomplete = () => { req.result.close(); resolve(true); };
          tx.onerror = reject;
          const store = tx.objectStore('identity');
          const read = store.get('current');
          read.onsuccess = () => store.put({ ...read.result, keys: {} }, 'current');
        };
      }));
      await visibility(b, false);
      await b.getByText('请重新扫码配对', { exact: true }).waitFor();
      assert.equal(await b.getByText('核对清单', { exact: true }).count(), 0);
      await b.reload();
      await b.getByText('请重新扫码配对', { exact: true }).waitFor();
      assert.equal(await b.getByText('核对清单', { exact: true }).count(), 0);
      await b.evaluate(async () => new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase('dovun-mobile-v1');
        req.onsuccess = resolve; req.onerror = reject;
      }));
      await b.reload();
      await b.getByText('用手机连接电脑', { exact: true }).waitFor();
      console.log('后台重启免扫码、单独撤销、暂停恢复、清除站点身份后重配通过');
    });
    const after = inspect();
    assert.deepEqual(after.summary, before.summary);
    assert.ok(after.witness === beforePairing.witness, 'The original workspace changed during pairing');
  } finally {
    await persistent?.close();
    await network?.close();
    await secondBrowser?.close();
    await browser?.close();
    await desktopUI.close();
    signal.close();
    await relay?.terminate();
    staticSite.closeAllConnections();
    staticSite.close();
  }
});
