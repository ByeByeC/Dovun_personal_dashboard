// Opt-in, single computer. Real browser and a local private interface for ICE.
// All pages and WSS stay on loopback. No external STUN, TURN or workspace.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID, X509Certificate, createHash } from 'node:crypto';
import { mkdtemp, writeFile, chmod, readFile, rm } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, devices, webkit } from 'playwright';
import sharp from 'sharp';
import jsQR from 'jsqr';
import { visibility } from './background-flow.mjs';
import { buildMobileWeb } from '../build-mobile-web.mjs';
import { startPilotServer } from './pilot-server.mjs';
import { summarizeNetwork } from './network-summary.mjs';
import { retryIfInterrupted, sampleOnly, showInvitation, withReadOnlyTrial } from './pilot-desktop.mjs';
import { PIPE_PATH } from '../../server/src/mobile-access/signaling.ts';

const udp4 = Object.values(networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal &&
  /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(item.address))?.address;
if (!udp4) throw Error('NO_PRIVATE_HOST_INTERFACE');
const delayedRead = process.argv.includes('--delayed-read');
const manual = process.argv.includes('--manual-recovery');
const outage = manual || process.argv.includes('--outage');
const pipe = process.argv.includes('--wss');
const pixel = process.argv.includes('--pixel');
const english = process.argv.includes('--en');
if ((pipe && (outage || delayedRead)) || (english && !pipe) || (pixel && process.argv.includes('--webkit'))) {
  throw Error('INCOMPATIBLE_PILOT_OPTIONS');
}
const scratch = await mkdtemp(join(tmpdir(), 'dovun-pilot-check-'));
const staticDir = join(scratch, 'static');
const desktopTokenFile = join(scratch, 'desktop');
const keyFile = join(scratch, 'key.pem');
const certFile = join(scratch, 'cert.pem');
let browser, server, stage = 'fixtures';
try {
  const listId = 'pilot-sample';
  for (const req of [
    { op: 'tasks.list', listId: 'inbox' },
    { op: 'task.submit', command: { action: 'create', listId, title: 'not allowed' } },
    { op: 'question.ask', taskId: 'pilot-read', expectedRevision: 1, question: 'not allowed' },
  ]) {
    assert.equal((await sampleOnly(JSON.stringify({ ...req, v: 1, requestId: randomUUID() }),
      { lists: [listId] }, () => true)).code, 'NOT_ALLOWED');
  }
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  await chmod(keyFile, 0o600);
  const ca = await readFile(certFile);
  const pin = createHash('sha256').update(new X509Certificate(ca).publicKey.export({ format: 'der', type: 'spki' })).digest('base64');
  await writeFile(desktopTokenFile, randomBytes(32).toString('hex'), { mode: 0o600 });
  await buildMobileWeb(staticDir);
  server = await startPilotServer({ staticDir, desktopTokenFile, origin: 'https://127.0.0.1:0', tls: { certFile, keyFile },
    ...(pipe && { forceWss: true, pipe: { quotaFile: join(scratch, 'trial-quota'), dailyBytes: 1024 ** 2 } }) });
  const webUrl = server.origin + (pipe ? PIPE_PATH : '/mobile.html');
  const useWebKit = process.argv.includes('--webkit');
  browser = useWebKit ? await webkit.launch() : await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + pin] });
  console.log('Mobile web', useWebKit ? 'WebKit' : 'Chromium', browser.version());
  // WebKit has no Chromium SPKI flag. Only this ephemeral browser context may
  // load the fixture with a test certificate. Never change system trust.
  const page = await browser.newPage({ ...(pixel ? devices['Pixel 7'] : { viewport: { width: 390, height: 844 } }),
    locale: english ? 'en-US' : 'zh-CN',
    ignoreHTTPSErrors: useWebKit, serviceWorkers: useWebKit ? 'block' : 'allow' });
  let wire;
  if (pipe) {
    page.on('websocket', socket => {
      if (new URL(socket.url()).pathname !== '/phone/pipe') return;
      // The first frame in each direction (dial / ready) stays at the server.
      // Keep only byte counts from the browser inspector, independent of the app.
      const counts = { sent: 0, received: 0 };
      wire = counts;
      for (const [event, key] of [['framesent', 'sent'], ['framereceived', 'received']]) {
        let first = true;
        socket.on(event, ({ payload }) => {
          if (!first) counts[key] += Buffer.byteLength(payload);
          first = false;
        });
      }
    });
  }
  const allowedOrigin = server.origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === allowedOrigin
    ? route.continue() : route.abort());
  page.setDefaultTimeout(21_000);
  const desktop = await browser.newPage({ offline: true });
  await withReadOnlyTrial({ webUrl, desktopTokenFile, ca, udp4, pipe }, async trial => {
    stage = 'QR';
    await showInvitation(desktop, trial.status().invite);
    const image = await desktop.getByRole('img').screenshot();
    const { data, info } = await sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const found = jsQR(new Uint8ClampedArray(data), info.width, info.height);
    assert.ok(found?.data === trial.status().invite.url);
    stage = 'HTTPS/WSS';
    await page.goto(found.data);
    assert.ok(page.url() === webUrl);
    if (pipe) assert.ok(await page.evaluate(() => typeof RTCPeerConnection === 'function'));
    stage = 'confirmation';
    await page.locator('.mobile-code').waitFor();
    const invitation = trial.status().invite;
    assert.ok(invitation.code && invitation.code === await page.locator('.mobile-code').innerText());
    await trial.confirm(invitation.claimId);
    stage = 'read-only sample';
    let beforeReload = 0;
    let forwarded = 0;
    const readings = [];
    for (let i = 0; i < 2; i++) {
      if (pipe) await page.emulateMedia({ colorScheme: i ? 'dark' : 'light' });
      if (i) {
        stage = 'reopen without invitation';
        if (delayedRead) {
          // Hold just the first fresh read while keeping the saved list intact.
          await page.addInitScript(() => {
            const send = RTCDataChannel.prototype.send;
            RTCDataChannel.prototype.send = function (frame) {
              if (typeof frame === 'string' && frame.includes('"op":"tasks.list"')) {
                RTCDataChannel.prototype.send = send;
                window.releaseRead = () => send.call(this, frame);
                return;
              }
              return send.call(this, frame);
            };
          });
        }
        await page.reload();
        if (delayedRead) {
          stage = 'cached content counted before a fresh response';
          await page.waitForFunction(() => typeof window.releaseRead === 'function');
          await wait(700);
          assert.equal(trial.reads(), beforeReload);
          assert.equal(await page.getByText('只读样本 · 看一眼今天的计划').count(), 0);
          assert.equal(await page.getByText(/只读网络试验 · 查看本次连接/).count(), 0);
          await page.evaluate(() => window.releaseRead());
        }
      }
      await page.getByText('只读样本 · 看一眼今天的计划').waitFor();
      assert.equal(await page.getByRole('textbox', { name: english ? 'New task title' : '新任务标题' }).count(), 0);
      const details = page.getByText(english ? /Read-only network trial/ : /只读网络试验 · 查看本次连接/);
      await details.click();
      if (pipe) {
        stage = 'WSS trial counters';
        const panel = page.locator('details').filter({ has: details });
        const row = panel.getByText(english ? /WSS relay/ : /WSS 中继/);
        await row.waitFor();
        assert.ok((await details.boundingBox()).height >= 44);
        const { devices } = trial.status();
        assert.equal(devices.length, 1);
        assert.ok(!(await page.locator('body').innerText()).includes(devices[0].id.slice(0, 8)));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        assert.ok(trial.reads() > beforeReload);
        const usage = server.usage();
        assert.equal(usage.pairs, 1);
        const delta = usage.bytes - forwarded;
        assert.ok(delta > 0 && delta < usage.reservedBytes);
        assert.ok(wire.sent > 0 && wire.received > 0);
        assert.equal(wire.sent + wire.received, delta);
        await page.waitForFunction(({ pattern, sent, received }) => {
          const text = document.querySelector('details[open]')?.textContent ?? '';
          const match = new RegExp(pattern).exec(text);
          return match && Number(match[1]) === sent && Number(match[2]) === received;
        }, { pattern: english ? /Sent (\d+) bytes and received (\d+)/.source : /发送 (\d+) 字节，接收 (\d+)/.source, ...wire });
        assert.equal(server.usage().bytes, usage.bytes);
        assert.equal(await panel.getByText(/未分类|unclassified/).count(), 0);
        const elapsed = Number(/(\d+) (?:毫秒|ms)/.exec(await row.innerText())?.[1]);
        assert.ok(Number.isSafeInteger(elapsed));
        const step = i ? '原授权重开' : '首读';
        readings.push({ 尝试: [{ 步骤: step, 路径: '中继', 毫秒: elapsed, 失败: null }],
          读数: { 发送: wire.sent, 接收: wire.received } });
        console.log('WSS 只读样本', step, elapsed, 'ms', '发送', wire.sent, '接收', wire.received, '转发增量', delta);
        beforeReload = trial.reads();
        forwarded = usage.bytes;
        continue;
      }
      assert.equal(await page.getByText(/WSS 中继/).count(), 0);
      await page.getByText(/当前路径为直连/).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      if (i) {
        assert.ok(trial.reads() > beforeReload, 'Offline copy cannot prove reconnection');
        if (delayedRead) {
          const report = await page.getByText(/当前路径为直连/).innerText();
          const elapsed = Number(/(\d+) 毫秒/.exec(report)?.[1]);
          assert.ok(elapsed >= 700);
          console.log('缓存未提前结束计时，本次读取的等待时间已计入');
        }
        console.log('协调恢复后同一浏览器刷新，原只读授权重连成功');
        continue;
      }
      console.log('隔离 HTTPS 页面扫码及 WSS 协调成功，实际选中同机直连，只读样本可见');
      stage = 'existing direct connection while WSS is down';
      // Give the original registration time to become stable. Keep the
      // coordinator down beyond the entire 15.75 s rapid retry window.
      if (outage) await wait(10_500);
      const { port, origin } = server;
      await server.close();
      const previous = trial.reads();
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      for (let n = 0; n < 50 && trial.reads() === previous; n++) await wait(50);
      assert.ok(trial.reads() > previous);
      console.log('关闭 HTTPS 与协调，已有直连刷新仍能收到新读请求');
      stage = 'foreground direct read while coordination is down';
      const beforeResume = trial.reads();
      await visibility(page, true);
      await visibility(page, false);
      for (let n = 0; n < 50 && trial.reads() === beforeResume; n++) await wait(50);
      assert.ok(trial.reads() > beforeResume);
      await page.getByText(/当前路径为直连/).waitFor();
      console.log('协调关闭时切回前台，已有通道核对权限并重新读取');
      if (outage) {
        await wait(18_000);
        assert.equal(trial.status().registration, 'retrying');
        const beforeLongOutageRead = trial.reads();
        await page.getByRole('button', { name: '刷新', exact: true }).click();
        for (let n = 0; n < 50 && trial.reads() === beforeLongOutageRead; n++) await wait(50);
        assert.ok(trial.reads() > beforeLongOutageRead);
        console.log('协调中断超过 18 秒后原直连仍可刷新');
      }
      if (manual) {
        stage = 'bounded retry exhaustion';
        for (let n = 0; n < 280 && trial.status().registration === 'retrying'; n++) await wait(200);
        assert.equal(trial.status().registration, 'interrupted');
      }
      stage = 'coordination restored';
      server = await startPilotServer({ staticDir, desktopTokenFile, port, origin, tls: { certFile, keyFile } });
      if (manual) {
        stage = 'local manual retry';
        const controller = new AbortController();
        const retry = answer => retryIfInterrupted(trial, { question: async () => answer }, controller.signal);
        const before = trial.status();
        await retry('yes');
        assert.deepEqual(trial.status(), before);
        await retry('retry');
        assert.equal(trial.status().registration, 'retrying');
        assert.equal(trial.status().invite, undefined);
        assert.deepEqual(trial.status().devices, before.devices);
        console.log('已停止自动重试，隔离电脑明确重试后保留原授权');
      }
      for (let n = 0; n < 100 && trial.status().registration; n++) await wait(200);
      assert.equal(trial.status().registration, undefined);
      beforeReload = trial.reads();
      stage = 'reconnect after coordination outage';
    }
    if (pipe) {
      const summary = summarizeNetwork({ 设备: '同机演练', 场景: '强制中继', 转发方式: 'WSS', 连接: readings,
        转发端出站字节: null, 同口径账单字节: null });
      assert.equal(summary.首读.核实中继比例, 1);
      assert.equal(summary.原授权重开.核实中继比例, 1);
      assert.equal(summary.浏览器.中继发送 + summary.浏览器.中继接收, forwarded);
    }
  });
} catch {
  console.error('隔离试验未通过 · ' + stage);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.close();
  await rm(scratch, { recursive: true, force: true });
}
