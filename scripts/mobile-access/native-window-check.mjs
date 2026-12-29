// Real macOS CloseRequested event, disposable Tauri build and loopback TLS only.
// Never point this at a live endpoint or launch an installed application.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { withDesktopSample } from '../../server/test/fixtures/desktop-upgrade.mjs';
import { buildMobileWeb } from '../build-mobile-web.mjs';
import { buildNativeWindow } from './native-window-build.mjs';
import { networkSite } from './network-flow.mjs';
import { authorizedPage, decodePairingImage } from './pairing-ui.mjs';

const loopback = '127.0.0.1';
const title = '断开连接后，在电脑上记一件事';
let stage = 'preflight';
async function bounded(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Window check timed out')), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function reserve(port) {
  const listener = createServer(socket => socket.destroy()).listen(port, loopback);
  await once(listener, 'listening');
  return { port: listener.address().port, release: () => listener.listening && new Promise(resolve => listener.close(resolve)) };
}

// Only mutate the expiration date in the synthetic workspace, never read a credential.
function sessions(env, expire = false) {
  const db = new DatabaseSync(join(env.DOVUN_DATA_DIR, 'dovun.db'), { readOnly: !expire });
  try {
    db.exec('PRAGMA busy_timeout=2500');
    if (expire) return db.prepare('UPDATE LocalSession SET expiresAt = ? WHERE expiresAt > ?')
      .run('2000-01-01T00:00:00.000Z', new Date().toISOString()).changes;
    return db.prepare('SELECT COUNT(*) AS count FROM LocalSession WHERE expiresAt > ?')
      .get(new Date().toISOString()).count;
  } finally { db.close(); }
}

async function exercise(env, exe, site, port) {
  assert.equal(sessions(env), 0);
  const child = spawn(exe, [], {
    cwd: env.HOME, detached: true, stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
    env: { ...env, CFFIXED_USER_HOME: env.HOME, NODE_EXTRA_CA_CERTS: site.certFile },
  });
  const exited = new Promise(resolve => {
    child.once('error', () => resolve(null));
    child.once('exit', code => resolve(code));
  });
  child.stdin.on('error', () => {});
  const replies = createInterface({ input: child.stdio[3] });
  const lines = replies[Symbol.asyncIterator]();
  const call = async command => {
    child.stdin.write(command + '\n');
    const line = await bounded(lines.next(), 12_000);
    assert.ok(!line.done);
    return JSON.parse(line.value);
  };
  async function until(command, accepted) {
    for (const end = Date.now() + 45_000; Date.now() < end; await wait(160)) {
      const reply = await call(command);
      if (accepted(reply)) return reply;
      assert.ok(command === 'status' || ['loading', 'starting', 'checking'].includes(reply));
    }
    throw Error('Window did not reach the expected state');
  }
  const origin = new URL(site.entry).origin;
  let browser;
  async function openBrowser(relay) {
    browser = await chromium.launchPersistentContext(join(env.HOME, 'browser'), {
      locale: 'zh-CN', viewport: { width: 390, height: 844 },
      args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns',
        '--ignore-certificate-errors-spki-list=' + site.spki],
    });
    await browser.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = browser.pages()[0] ?? await browser.newPage();
    page.setDefaultTimeout(20_000);
    if (relay) await page.addInitScript(() => Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }));
    const sockets = new Set();
    page.on('websocket', ws => {
      const url = new URL(ws.url());
      sockets.add(url.protocol === 'wss:' && url.host === new URL(origin).host && !url.search && !url.hash
        ? url.pathname : 'unexpected');
    });
    return { page, sockets };
  }
  async function checkRead({ page, sockets }, relay) {
    await authorizedPage(page);
    await page.getByText('电脑已连接 · 可新增和完成', { exact: true }).waitFor();
    await page.getByRole('textbox', { name: '新任务标题' }).waitFor();
    await page.getByRole('listitem').filter({ hasText: '核对清单' }).getByText('任务问答', { exact: true }).waitFor();
    assert.ok(page.url() === site.entry);
    assert.ok(sockets.has('/phone/signal') && !sockets.has('unexpected'));
    assert.equal(sockets.has('/phone/pipe'), relay);
    assert.equal(site.usage().bytes > 0, relay);
    assert.equal(site.usage().pairs, relay ? 1 : 0);
  }
  try {
    stage = 'native startup';
    const { pid } = await until('status', s => s.visible && s.pid > 0);
    stage = 'desktop login and settings';
    await until('ready', result => result === 'ready');
    assert.equal(sessions(env), 1);
    stage = 'expired desktop session';
    assert.equal(sessions(env, true), 1);
    assert.equal(sessions(env), 0);
    assert.equal(await call('reload'), 'requested');
    await until('status', s => s.pid === pid && s.visible && sessions(env) === 1);
    await until('open', result => result === 'enabled');
    stage = 'read QR';
    const qr = await until('scan', result => typeof result === 'string' && result.startsWith('<svg'));
    const png = await sharp(Buffer.from(qr), { density: 288 }).png().toBuffer();
    const url = await decodePairingImage(png, site.entry);
    stage = 'browser pairing';
    const first = await openBrowser(false);
    await first.page.goto(url);
    const code = await first.page.locator('.mobile-code').innerText();
    assert.ok(/^\d{6}$/.test(code) && first.page.url() === site.entry);
    assert.equal(await first.page.getByText('核对清单', { exact: true }).count(), 0);
    stage = 'desktop consent';
    await until(code, result => result === 'approved');
    stage = 'direct read';
    await checkRead(first, false);
    assert.equal(await first.page.getByText(title, { exact: true }).count(), 0);
    assert.deepEqual(await call('status'), { pid, visible: true });
    stage = 'CloseRequested';
    assert.equal(await call('close'), 'requested');
    await until('status', s => !s.visible && s.pid === pid);
    await browser.close();
    browser = undefined;
    assert.deepEqual(await call('status'), { pid, visible: false });
    stage = 'new task while hidden';
    execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'),
      fileURLToPath(new URL('./local-task.mjs', import.meta.url))],
    { cwd: env.HOME, env, stdio: 'pipe', timeout: 30_000 });
    assert.deepEqual(await call('status'), { pid, visible: false });
    stage = 'relay read while hidden';
    const next = await openBrowser(true);
    await next.page.goto(site.entry);
    await checkRead(next, true);
    await next.page.getByText(title, { exact: true }).waitFor();
    assert.deepEqual(await call('status'), { pid, visible: false });
    await browser.close();
    browser = undefined;
    stage = 'quit and release port';
    child.stdin.end('quit\n');
    assert.equal(await bounded(exited, 15_000), 0);
    await (await reserve(port)).release();
  } finally {
    await browser?.close().catch(() => {});
    replies.close();
    if (child.pid && child.exitCode === null && !child.signalCode) {
      if (child.stdin.writable) child.stdin.end('quit\n');
      await bounded(exited, 10_000).catch(() => {
        if (child.exitCode === null && !child.signalCode) process.kill(-child.pid, 'SIGKILL');
      });
      await exited;
    }
  }
}

try {
  const resources = process.env.DOVUN_CHECK_MAC_RESOURCES;
  assert.ok(!process.env.DOVUN_CHECK_PHONE_TOKEN_FILE && resources && isAbsolute(resources));
  assert.ok(process.platform === 'darwin' && process.arch === 'arm64');
  await withDesktopSample('documents', async ({ env }) => {
    const socket = await reserve(0);
    let site;
    try {
      stage = 'temporary native build';
      const exe = await buildNativeWindow(env, resources, socket.port);
      stage = 'temporary phone service';
      const output = join(env.HOME, 'phone');
      await buildMobileWeb(output);
      site = await networkSite(env, output, false, 2);
      assert.ok(site.spki && site.certFile && new URL(site.entry).hostname === loopback);
      await socket.release();
      await exercise(env, exe, site, socket.port);
    } finally {
      await socket.release();
      await site?.close();
    }
  });
  console.log('PASS macOS arm64: login, expired session recovery, one QR, direct read, native hide, same server, fresh relay read on browser restart, clean exit');
} catch (error) {
  // Fail closed without disclosing a QR, credential, browser URL or child output.
  const frame = error.stack?.match(/native-window-[a-z]+\.mjs:\d+/)?.[0] ?? '';
  console.error('FAIL native window:', stage, error.name, frame);
  process.exitCode = 1;
}
