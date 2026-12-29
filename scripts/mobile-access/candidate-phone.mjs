// The current standalone web build talks to a detached, packaged desktop service.
// Only the launcher bridge is supplied by the parent fixture. No installed app.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import { chromium } from 'playwright';
import { buildMobileWeb } from '../build-mobile-web.mjs';
import { attachSignalService } from './signal-service.mjs';
import { authorizedPage, button, fullGrant, pair } from './pairing-ui.mjs';

// Only a validated response from the computer advances the list timestamp.
// Do not count a task displayed from the existing offline projection.
async function lastRead(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const opening = indexedDB.open('dovun-mobile-tasks');
    opening.onerror = opening.onblocked = () => reject(Error('TASK_STORAGE'));
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        const read = db.transaction('active').objectStore('active').get('current');
        read.onerror = () => reject(Error('TASK_READ'));
        read.onsuccess = () => resolve(read.result?.lists?.find(list => list.id === 'inbox')?.updatedAt);
      } catch { reject(Error('TASK_STORAGE')); }
      finally { db.close(); }
    };
  }));
}

export async function withCandidatePhone(scratch, run, { task = false, recovery = false, historical = false } = {}) {
  const output = join(scratch, 'phone');
  await buildMobileWeb(output);
  const server = createServer(express().use(express.static(output, { index: false })));
  let signal = attachSignalService(server);
  let browser;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const origin = 'http://127.0.0.1:' + port;
    const entry = origin + '/mobile.html';
    browser = await chromium.launch({
      env: { HOME: scratch, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: scratch },
      args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns',
        '--disable-background-networking'],
    });
    const phone = await browser.newPage({
      serviceWorkers: task ? 'allow' : 'block', locale: 'zh-CN', viewport: { width: 390, height: 844 },
    });
    phone.setDefaultTimeout(12_000);
    await phone.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    if (task) {
      const { candidateTask } = await import('./candidate-task.mjs');
      return await run({ port, entry, ...candidateTask(phone, entry, historical) });
    }
    await run({ port, entry, async verify(desktop, status, stage) {
      stage(historical ? 'historical read-only pairing' : 'one-click full pairing');
      await desktop.evaluate(() => { location.hash = '/settings/mobile-access'; });
      await pair(desktop, phone, entry, '开启并显示二维码', historical ? 'historical-read' : true);
      const before = await status();
      assert.ok(before.enabled && before.devices.length === 1 && before.devices[0].online);
      const verifyScope = async device => {
        const input = phone.getByRole('textbox', { name: '新任务标题' });
        if (historical) {
          assert.ok(!device.fullAccess);
          assert.deepEqual(device.lists, ['inbox']);
          assert.deepEqual(device.writeLists, []);
          assert.equal(await input.count(), 0);
        } else {
          fullGrant(device);
          await input.waitFor();
          await phone.getByText('任务问答', { exact: true }).first().waitFor();
        }
      };
      await verifyScope(before.devices[0]);
      if (recovery) {
        stage('exhaust signaling retries');
        let dials = 0;
        const count = () => { dials++; };
        phone.on('websocket', count);
        signal.close();
        signal = undefined;
        await desktop.getByText(/正在恢复连接服务/).waitFor();
        const retry = button(desktop, '重试连接');
        await retry.waitFor({ timeout: 80_000 });
        const down = await status();
        assert.ok(down.registration === 'interrupted' && down.devices[0].online);
        const stamp = await lastRead(phone);
        await button(phone, '刷新').click();
        for (let i = 0; i < 60 && await lastRead(phone) === stamp; i++) await wait(50);
        assert.ok(await lastRead(phone) > stamp && dials === 0);
        stage('register from packaged settings');
        signal = attachSignalService(server);
        await retry.click();
        await button(desktop, '添加手机').waitFor();
        const restored = await status();
        assert.ok(!restored.registration && !restored.invite && restored.devices.length === 1 &&
          restored.devices[0].online && restored.devices[0].id === before.devices[0].id && dials === 0);
        phone.off('websocket', count);
      }
      stage('close desktop page');
      await desktop.close();
      assert.equal(desktop.context().pages().length, 0);
      const previous = await lastRead(phone);
      assert.ok(Number.isSafeInteger(previous));
      stage('read after reopening phone');
      await phone.reload();
      await authorizedPage(phone);
      await phone.getByRole('button', { name: '刷新', exact: true }).waitFor();
      const current = await lastRead(phone);
      const access = await status();
      assert.ok(access.enabled && !access.invite && access.devices.length === 1 &&
        access.devices[0].id === before.devices[0].id && access.devices[0].online);
      await verifyScope(access.devices[0]);
      assert.ok(current > previous && current >= await phone.evaluate(() => Math.floor(performance.timeOrigin)));
      stage('read over existing connection without signaling');
      signal.close();
      signal = undefined;
      await phone.getByRole('button', { name: '刷新', exact: true }).click();
      let fresh = current;
      for (let i = 0; i < 60 && fresh === current; i++) {
        await wait(50);
        fresh = await lastRead(phone);
      }
      assert.ok(fresh > current);
      stage('offline copy without signaling');
      await phone.reload();
      await phone.getByText('当前显示上次保存的内容。离线最多查看七天。', { exact: true }).waitFor();
      await authorizedPage(phone);
      assert.equal(await lastRead(phone), fresh);
      assert.equal(await phone.getByRole('button', { name: '刷新', exact: true }).count(), 0);
      console.log(JSON.stringify({
        desktopPageClosed: true, sameDevice: true, freshRead: true, readOnly: historical, fullAccess: !historical,
        directAfterSignalLoss: true, offlineAfterReload: true,
        ...(recovery && { manualRetry: true, originalDirectPreserved: true }),
      }));
    } });
  } finally {
    await browser?.close();
    signal?.close();
    server.closeAllConnections();
    server.close();
  }
}
