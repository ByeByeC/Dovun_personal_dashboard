// End the browser process between visits. Never import cookies, extend an
// invitation or export browser storage. The desktop fixture owns this directory.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { checkTaskReceipts } from './task-receipts.mjs';
import { chromium } from 'playwright';
import { authorizedPage, button, pair } from './pairing-ui.mjs';

export async function checkColdStart({ launch, entry, env }) {
  assert.ok(env.HOME && env.HOME !== process.env.HOME &&
    env.DATABASE_URL.startsWith('file:' + env.HOME.replaceAll('\\', '/') + '/'));
  const profile = mkdtempSync(join(env.HOME, 'cold-phone-'));
  const title = '重开后只交一次';
  const row = page => page.getByRole('listitem').filter({ hasText: title });
  const checkDatabase = sent => checkTaskReceipts(env.DATABASE_URL.slice(5), title, sent);

  async function visit(mode, run) {
    const context = await chromium.launchPersistentContext(profile, {
      locale: 'zh-CN', viewport: { width: 390, height: 844 }, offline: mode === 'offline',
      proxy: { server: 'http://127.0.0.1:1', bypass: '127.0.0.1' },
      args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'],
    });
    try {
      const page = context.pages()[0] ?? await context.newPage();
      page.setDefaultTimeout(15_000);
      await context.route('**/*', route => new URL(route.request().url()).origin === new URL(entry).origin
        ? route.continue() : route.abort());
      if (mode !== 'scan') await page.goto(entry);
      await run(page);
      assert.ok(page.url() === entry);
    } finally { await context.close(); }
  }

  let device;
  await launch(async ({ desktop, state }) => {
    await visit('scan', async phone => {
      await pair(desktop, phone, entry, '开启并显示二维码', 'write');
      await phone.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/mobile-shell.js'));
      device = (await state()).devices[0].id;
    });
  });
  console.log('扫码一次，退出浏览器和电脑后台');
  await visit('offline', async phone => {
    await phone.getByText('暂时无法连接电脑', { exact: true }).waitFor();
    assert.ok(await phone.evaluate(async () => {
      if (!navigator.serviceWorker.controller || navigator.onLine) return false;
      try { await fetch('./reachability', { cache: 'no-store' }); return false; }
      catch { return true; }
    }));
    await phone.getByRole('textbox', { name: '新任务标题' }).fill(title);
    await button(phone, '添加').click();
    await button(phone, '完成「' + title + '」').click();
    await row(phone).locator('.line-through').waitFor();
    await row(phone).getByText('仅存手机').waitFor();
  });
  await visit('offline', async phone => {
    await row(phone).locator('.line-through').waitFor();
    await row(phone).getByText('仅存手机').waitFor();
    await phone.getByText(/^2 项改动/).waitFor();
  });
  checkDatabase(false);
  console.log('断网两次重新启动浏览器，新增和完成仍在队列，电脑没有回执');
  await launch(async ({ desktop, state }) => {
    for (let i = 0; i < 2; i++) {
      await visit('online', async phone => {
        await authorizedPage(phone);
        await row(phone).locator('.line-through').waitFor();
        if (i === 0) await row(phone).getByText('电脑已确认').waitFor();
        const { devices } = await state();
        assert.ok(devices.length === 1 && devices[0].id === device && devices[0].online);
        checkDatabase(true);
      });
    }
    console.log('原设备免重扫补交，再次重开只有一条已完成任务和两条操作回执');
    await button(desktop, '撤销授权').click();
    await button(desktop, '确认撤销').click();
    await button(desktop, '撤销授权').waitFor({ state: 'detached' });
    for (const mode of ['online', 'offline']) {
      await visit(mode, async phone => {
        await phone.getByRole('heading', { name: '暂时无法连接电脑' }).waitFor();
        assert.equal(await row(phone).count(), 0);
        assert.equal((await state()).devices.length, 0);
      });
    }
    checkDatabase(true);
    console.log('浏览器关闭期间撤权，再次联网核验后，在线和离线重开都不显示缓存任务');
  });
}
