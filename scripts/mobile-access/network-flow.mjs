// Use the usual QR, consent UI, packaged desktop backend and real browser storage.
// Only withDesktopSample may provide HOME. No installed app, live data or accounts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, chmod, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TrustStore } from '../../server/src/mobile-access/trust-store.ts';
import { startPilotServer, readPilotToken } from './pilot-server.mjs';
import { button, pair } from './pairing-ui.mjs';
import { checkTaskReceipts } from './task-receipts.mjs';

export async function networkSite(env, staticDir, shared = false, sampleSize, recovery = false, previous) {
  assert.ok(env.HOME !== process.env.HOME && env.DOVUN_DATA_DIR.startsWith(env.HOME + '/'));
  const dir = join(env.HOME, '.config', 'dovun');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'mobile-endpoint.json');
  const installation = TrustStore.installation(env.DOVUN_DATA_DIR);
  const live = process.env.DOVUN_CHECK_PHONE_TOKEN_FILE;
  if ((shared || sampleSize || recovery || previous) && live) throw Error('Local fixture requires isolated services');
  if (previous && (shared || sampleSize || recovery)) throw Error('Choose one isolated network flow');
  if (live) {
    const entry = 'https://wwa.cby.red/phone/mobile.html';
    const token = await readPilotToken(live);
    await writeFile(file, JSON.stringify({ web: entry, installation, token }), { mode: 0o600 });
    return { entry, live: true, close() {} };
  }
  const keyFile = join(env.HOME, 'tls.key'), certFile = join(env.HOME, 'tls.pem');
  const desktopTokenFile = join(env.HOME, 'registration');
  const token = randomBytes(32).toString('hex');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  await chmod(keyFile, 0o600);
  await writeFile(desktopTokenFile, token, { mode: 0o600 });
  const options = { staticDir, desktopTokenFile, origin: 'https://127.0.0.1:0',
    tls: { certFile, keyFile }, pipe: { quotaFile: join(env.HOME, 'quota'), dailyBytes: sampleSize ? 104857600 : 4_000_000 } };
  const automatic = process.argv.includes('--automatic');
  if (automatic) {
    assert.ok(shared && !recovery && !previous && !sampleSize);
    options.publicAccess = { quotaFile: join(env.HOME, 'public-quota'), dailyBytes: 4_000_000 };
  }
  // Only in the recovery fixture, the first 64 KiB reservation crosses 90%.
  // The pair that made the reservation must still be able to finish approval.
  const initial = recovery
    ? { ...options, pipe: { ...options.pipe, dailyBytes: 70_000, pauseAt90: true } }
    : options;
  let site = shared || sampleSize ? await (await import('./shared-origin-site.mjs')).sharedOriginSite(env, options,
    { measure: !!sampleSize, withHub: shared, recovery, gzipAssets: process.argv.includes('--gzip-assets') })
    : previous ? await previous.startPilotServer({ ...options, staticDir: previous.staticDir })
    : await startPilotServer(initial);
  const entry = site.origin + '/phone/mobile.html';
  if (automatic) return { ...site, entry, certFile, automatic: true };
  await writeFile(file, JSON.stringify({ web: entry, installation, token }), { mode: 0o600 });
  if ((recovery && !shared) || previous) return {
    entry, certFile, usage: () => site.usage(), close: () => site.close(),
    spki: previous && (await import('./shared-origin-site.mjs')).fixtureCertificatePin(await readFile(certFile)),
    // Keep the TLS identity, port and on-disk quota ledger across actual service restarts.
    async restart(dailyBytes = options.pipe.dailyBytes) {
      await site.close();
      site = await startPilotServer({ ...options, origin: site.origin, port: site.port,
        pipe: { ...options.pipe, dailyBytes, pauseAt90: recovery } });
    },
  };
  return { ...site, entry, certFile, sampleSize };
}

export async function networkFlow({ launch, env, site, phone, browser, useWebKit, reopen, registrationChange }) {
  const { entry } = site;
  const title = '手机完成后从固定地址重开';
  const pipeFirst = process.argv.includes('--pipe-first');
  const trial = site.meter ? (await import('./traffic-flow.mjs')).trafficTrial(env, site, pipeFirst) : undefined;
  let stage = 'start', device, registration;
  const events = [];
  const context = phone.context();
  function track(page) {
    page.setDefaultTimeout(20_000);
    page.on('websocket', ws => {
      const url = new URL(ws.url());
      if (url.protocol !== 'wss:' || url.host !== new URL(entry).host || url.search || url.hash) events.push('unexpected');
      events.push(url.pathname);
    });
  }
  track(phone);
  const query = (sql, ...args) => {
    const db = new DatabaseSync(env.DATABASE_URL.slice(5), { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=2500'); return db.prepare(sql).all(...args); }
    finally { db.close(); }
  };
  const saved = () => query('SELECT status FROM tasks WHERE title=?', title).map(row => row.status);
  // Exercise the fallback independently of WAN characteristics. No mock WebSocket.
  const noIce = page => page.addInitScript(() => { Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }); });
  try {
    await launch(async ({ desktop, state }) => {
      stage = 'entry';
      const before = await state();
      assert.ok(before.entryUrl === entry && !before.enabled);
      if (pipeFirst) await noIce(phone);
      stage = 'QR and consent';
      await pair(desktop, phone, entry, '开启并显示二维码', 'write');
      const ready = await state();
      assert.ok(ready.enabled && ready.devices.length === 1 && ready.devices[0].online);
      device = ready.devices[0].id;
      assert.equal(await phone.getByText(/只读网络试验|WSS 中继/).count(), 0);
      assert.ok((await phone.locator('body').innerText()).includes(device.slice(0, 8)));
      assert.ok(events.includes('/phone/signal'));
      const path = events.includes('/phone/pipe') ? 'pipe' : 'rtc';
      if (pipeFirst) assert.equal(path, 'pipe');
      await trial?.record('pair', phone);
      console.log('First authorization and authenticated read via', path);
      stage = 'create';
      await phone.getByRole('textbox', { name: '新任务标题' }).fill(title);
      await button(phone, '添加').click();
      await phone.getByRole('listitem').filter({ hasText: title }).getByText('电脑已确认', { exact: true }).waitFor();
      assert.deepEqual(saved(), ['todo']);
      await trial?.record('create', phone);
      if (useWebKit) await phone.close();
      else await context.close();
    });
    const next = useWebKit ? await context.newPage() : await reopen();
    track(next);
    events.length = 0;
    const relay = !trial || pipeFirst;
    if (relay) await noIce(next);
    const delayed = process.argv.includes('--delayed');
    if (delayed) {
      stage = 'reopen while desktop unavailable';
      await next.goto(entry);
      await next.getByText(title, { exact: true }).waitFor();
      // The previous 3/6/12 second retry budget cannot cover this outage.
      await new Promise(resolve => setTimeout(resolve, 35_000));
    }
    await launch(async ({ state, owner }) => {
      stage = 'reopen without QR';
      if (!delayed) await next.goto(entry);
      assert.equal(next.url(), entry);
      await next.getByText('电脑已连接 · 可新增和完成', { exact: true }).waitFor({ timeout: delayed ? 110_000 : 20_000 });
      if (delayed) console.log('PASS same foreground page reconnected after extended desktop outage');
      assert.ok(events.includes('/phone/signal') && !events.includes('unexpected'));
      assert.equal(events.includes('/phone/pipe'), relay);
      const after = await state();
      assert.ok(after.devices.length === 1 && after.devices[0].online && after.devices[0].id === device && !after.invite);
      assert.equal(await next.getByText(/只读网络试验|WSS 中继/).count(), 0);
      assert.ok((await next.locator('body').innerText()).includes(device.slice(0, 8)));
      await trial?.record('reopen', next);
      if (registrationChange) {
        stage = 'registration changed during a live session';
        assert.ok(!site.live && !site.meter && !process.env.DOVUN_CHECK_PHONE_TOKEN_FILE &&
          !process.env.DOVUN_CHECK_MAC_RESOURCES && env.HOME !== process.env.HOME &&
          env.DOVUN_DATA_DIR.startsWith(env.HOME + '/') && new URL(entry).hostname === '127.0.0.1');
        const file = join(env.HOME, '.config/dovun/mobile-endpoint.json');
        registration = { file, original: await readFile(file) };
        if (registrationChange === 'remove') await unlink(file);
        else if (registrationChange === 'damage') await writeFile(file, '{');
        else if (registrationChange === 'replace') await writeFile(file, JSON.stringify({
          installation: TrustStore.installation(env.DOVUN_DATA_DIR), web: entry, token: randomBytes(32).toString('hex'),
        }));
        else assert.fail('Unknown registration change');
        // An owner status request can stop the service. Try the already-open
        // phone's write before asking the desktop about its current status.
        await button(next, '完成「' + title + '」').click();
        await button(next, '重新连接').waitFor();
        assert.deepEqual(saved(), ['todo']);
        const status = await state();
        assert.ok(!status.enabled && !status.invite);
        assert.deepEqual(saved(), ['todo']);
        assert.equal(query("SELECT id FROM RequestReceipt WHERE actorId LIKE 'mobile:%'").length, 1);
        console.log('PASS registration', registrationChange, 'while connected, task unchanged on desktop');
        return;
      }
      stage = 'complete after new registration';
      await button(next, '完成「' + title + '」').click();
      await next.getByRole('listitem').filter({ hasText: title }).locator('.line-through').waitFor();
      await next.getByRole('listitem').filter({ hasText: title }).getByText('电脑已确认', { exact: true }).waitFor();
      assert.deepEqual(saved(), ['done']);
      if (!site.live && relay) assert.ok(site.usage().bytes > 0);
      await trial?.record('complete', next);
      stage = 'reload after completion';
      await next.reload();
      await next.getByText('电脑已连接 · 可新增和完成', { exact: true }).waitFor();
      assert.deepEqual(saved(), ['done']);
      assert.equal(query('SELECT id FROM sync_devices').length, 0);
      await trial?.record('reload', next);
      stage = 'revocation';
      await owner('POST', 'v1/desktop/mobile-access', { op: 'revoke', id: device });
      await next.reload();
      await next.getByRole('heading', { name: /暂时无法连接|无法连接|请重新扫码/ }).waitFor();
      assert.equal(await next.getByText(title, { exact: true }).count(), 0);
      assert.equal((await state()).devices.length, 0);
      trial?.finish(title);
      console.log('PASS', browser.version(), useWebKit ? 'WebKit' : 'Chromium', site.live ? 'public' : 'isolated',
        'one scan, saved identity, desktop restart,', relay ? 'encrypted relay,' : 'direct,', 'write, completion, revoke');
    });
    if (registrationChange) {
      stage = 'restore original registration with the desktop stopped';
      await writeFile(registration.file, registration.original, { mode: 0o600 });
      registration.original.fill(0);
      await launch(async ({ state }) => {
        stage = 'resume original grant and submit pending completion once';
        await next.reload();
        await next.getByText('电脑已连接 · 可新增和完成', { exact: true }).waitFor();
        const restored = await state();
        assert.ok(restored.devices.length === 1 && restored.devices[0].online &&
          restored.devices[0].id === device && !restored.invite);
        const row = next.getByRole('listitem').filter({ hasText: title });
        await row.locator('.line-through').waitFor();
        await row.getByText('电脑已确认', { exact: true }).waitFor();
        checkTaskReceipts(env.DATABASE_URL.slice(5), title, true);
        await next.reload();
        await next.getByText('电脑已连接 · 可新增和完成', { exact: true }).waitFor();
        checkTaskReceipts(env.DATABASE_URL.slice(5), title, true);
        console.log('PASS restored after', registrationChange, 'same device, one creation and one completion, no rescan');
      });
    }
  } catch (error) {
    console.error('Network flow failed:', stage, error.name, String(error.stack).split('\n').filter(line => line.includes('disconnect-check.mjs')).map(line => line.split('disconnect-check.mjs').pop()), events.filter(e => ['/phone/signal', '/phone/pipe'].includes(e)));
    throw Error('Mobile network verification failed');
  } finally { registration?.original.fill(0); }
}
