import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright';
import { RTCPeerConnection } from 'werift';
import { readProbe, PROBE_TASK_ID } from '../../server/src/mobile-access/read-probe.ts';
import { withDesktopSample } from '../../server/test/fixtures/desktop-upgrade.mjs';
import { coordinate } from './local-coordinator.mjs';

const script = buildSync({
  entryPoints: [fileURLToPath(new URL('./browser-probe.mjs', import.meta.url))],
  bundle: true, platform: 'browser', format: 'iife', globalName: 'mobileProbe', write: false,
}).outputFiles[0].contents;

async function transfer(browser, mode) {
  const started = performance.now();
  const desktop = new RTCPeerConnection({
    iceServers: [], iceUseDefaultStunServer: false,
    iceInterfaceAddresses: { udp4: '127.0.0.1' }, iceUseIpv6: false,
  });
  const channel = desktop.createDataChannel('dovun-mobile');
  channel.onmessage = ({ data }) => channel.send(JSON.stringify(readProbe(data)));
  let relay, signal, page, timer, rejected;
  const fail = mode === 'quota' || mode === 'refused';
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('连接试验超时 ' + mode)), 15_000);
  });
  const wait = action => Promise.race([action, timeout]);
  try {
    const { iceUseDefaultStunServer, iceServers: configured } = desktop.getConfiguration();
    assert.ok(iceUseDefaultStunServer === false && configured.length === 0, '试验禁止使用公共 ICE 服务');
    await wait(desktop.setLocalDescription(await wait(desktop.createOffer())));
    const { type, sdp } = desktop.localDescription;
    const candidates = sdp.split('\r\n').filter(line => line.startsWith('a=candidate:'));
    assert.ok(candidates.length && candidates.every(line => line.split(' ')[4] === '127.0.0.1'), '电脑只能使用回环候选');
    const iceServers = [];
    if (mode !== 'direct') {
      const ports = candidates.map(line => Number(line.split(' ')[5]));
      relay = new Worker(new URL('./loopback-turn.mjs', import.meta.url), {
        workerData: { ports, failure: fail && mode }, env: {}, execArgv: [],
      });
      const [credentials] = await wait(once(relay, 'message'));
      iceServers.push(credentials);
      relay.on('message', result => { if (result.rejected) rejected = result.rejected; });
    }
    signal = await coordinate({
      script, offer: { type, sdp }, iceServers, onAnswer: answer => desktop.setRemoteDescription(answer),
    });
    const { origin, ticket } = signal;
    page = await wait(browser.newPage({ serviceWorkers: 'block', isMobile: true, hasTouch: true }));
    let offlineOffers = 0;
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!signal && url.pathname === '/offer') offlineOffers++;
      return url.origin === origin ? route.continue() : route.abort();
    });
    await wait(page.goto(origin));
    const result = await wait(page.evaluate(ticket => mobileProbe.connect(ticket), ticket));
    assert.equal(result.connected, !fail);
    if (fail) {
      assert.equal(rejected, mode === 'quota' ? 486 : 403);
      assert.equal(result.iceError, rejected);
      assert.notEqual(channel.readyState, 'open');
      console.log(JSON.stringify({ mode, rejected, iceError: result.iceError }));
      return;
    }
    const replay = await wait(page.evaluate(async ticket =>
      (await fetch('/offer', { method: 'POST', headers: { 'X-Probe-Ticket': ticket } })).status, ticket));
    assert.equal(replay, 403);

    const read = () => wait(page.evaluate(id => mobileProbe.read(id), PROBE_TASK_ID));
    const { task, ...stats } = await read();
    const firstReadMs = Math.round(performance.now() - started);
    const direct = ['host', 'prflx'];
    assert.ok(mode === 'relay' ? stats.local === 'relay' : direct.includes(stats.local));
    assert.ok(direct.includes(stats.remote));
    assert.equal(stats.state, 'succeeded');
    assert.ok(stats.received > 0 && stats.sent > 0);
    signal.close();
    signal = null;
    const offlineSince = performance.now();
    const failed = await wait(page.evaluate(ticket => mobileProbe.connect(ticket), ticket));
    assert.deepEqual(failed, { connected: false, reason: 'SIGNAL_UNAVAILABLE', attempts: 3 });
    assert.equal(offlineOffers, failed.attempts);
    assert.ok(performance.now() - offlineSince >= 290, '协调服务中断时应有两次退避等待');
    assert.deepEqual((await read()).task, task, '协调服务离线时已有通道应可用');
    let ingress;
    if (relay) {
      relay.postMessage('metrics');
      [ingress] = await wait(once(relay, 'message'));
      assert.ok(ingress.clientIngress > 0 && ingress.peerIngress > 0);
    }
    await wait(desktop.close());
    assert.ok(await wait(page.evaluate(() => mobileProbe.closed())));
    console.log(JSON.stringify({ mode, ...stats, firstReadMs, ingress, retriesAfterShutdown: failed.attempts - 1 }));
    return task;
  } finally {
    clearTimeout(timer);
    signal?.close();
    await Promise.allSettled([page?.close(), desktop.close(), relay?.terminate()]);
  }
}

await withDesktopSample('documents', async ({ env, inspect }) => {
  const before = inspect();
  const browser = await chromium.launch({
    env: { HOME: env.HOME, PATH: env.PATH, TMPDIR: env.TMPDIR, SystemRoot: env.SystemRoot },
    args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  try {
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, chromium: browser.version() }));
    const direct = await transfer(browser, 'direct');
    const relayed = await transfer(browser, 'relay');
    assert.deepEqual(direct, relayed);
    await transfer(browser, 'refused');
    await transfer(browser, 'quota');
  } finally {
    await browser.close();
  }
  assert.ok(inspect().witness === before.witness, '本地样本在试验期间发生变化');
  const taskCheck = fileURLToPath(new URL('./local-task.mjs', import.meta.url));
  execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), taskCheck], {
    env, cwd: env.HOME, stdio: 'pipe', timeout: 30_000,
  });
  assert.deepEqual(inspect().summary, { ...before.summary, tasks: before.summary.tasks + 1 });
  console.log('直连和强制中继返回同一条模拟任务。拒绝转发和配额耗尽时未打开通道。关闭后本机样本仍可新增任务。');
});
