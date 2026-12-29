// Two disposable, separately paired browsers. Never send the QR or any
// workspace credential to a reporter, even if an assertion fails.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { expect } from '@playwright/test';
import { button, scan } from './pairing-ui.mjs';
import { checkTaskReceipts } from './task-receipts.mjs';
import { listTimestamp, waitForSnapshot } from './traffic-flow.mjs';

function observe(page) {
  const attempts = { signal: 0, pipe: [], private: 0 };
  page.on('websocket', ws => {
    const path = new URL(ws.url()).pathname;
    if (path === '/phone/signal') attempts.signal++;
    if (path === '/phone/pipe') attempts.pipe.push(performance.now());
  });
  page.on('request', req => {
    if (new URL(req.url()).pathname.startsWith('/api/')) attempts.private++;
  });
  return attempts;
}

async function inbox(page) {
  await page.waitForFunction(() => !document.body.hasAttribute('data-workspace-locked') && !location.hash.includes('invite'));
  await page.evaluate(() => { location.hash = '#/inbox'; });
  await page.getByRole('textbox', { name: '收集任务名称', exact: true }).waitFor();
}

async function pair(desktop, page, entry, label) {
  await button(desktop, label).click();
  await page.goto(await scan(desktop, entry));
  const digits = await page.locator('.mobile-code').innerText();
  assert.ok(/^\d{6}$/.test(digits) && page.url() === entry);
  const claim = desktop.getByRole('region', { name: '确认手机连接' });
  await claim.getByText(digits, { exact: true }).waitFor();
  await button(claim, '确认连接').click();
  await inbox(page);
}

const row = (page, task) => page.getByTestId('task-row-' + task.id)
  .getByRole('button', { name: task.title, exact: true });

function count(file, title) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2500');
    return db.prepare('SELECT count(*) AS n FROM tasks WHERE title=?').get(title).n;
  } finally { db.close(); }
}

function isolated({ env, site }) {
  const entry = new URL('/', site.entry).href;
  const file = env.DATABASE_URL.slice(5);
  assert.ok(!site.live && !process.env.DOVUN_CHECK_PHONE_TOKEN_FILE && new URL(entry).hostname === '127.0.0.1');
  assert.ok(site.hub && env.HOME !== process.env.HOME && file.startsWith(env.HOME + '/'));
  return { entry, file };
}

async function openBoth({ desktop, phone, direct, state, entry, rtc, relay, site }) {
  assert.ok((await state()).entryUrl === entry);
  await pair(desktop, phone, entry, '开启并显示二维码');
  await waitForSnapshot(() => phone.evaluate(listTimestamp, { count: 2 }), 0);
  await pair(desktop, direct, entry, '添加手机');
  const before = (await state()).devices;
  assert.ok(before.length === 2 && before.every(device => device.online && device.workspaceAccess));
  assert.ok(rtc.signal && !rtc.pipe.length && relay.pipe.length && site.usage().pairs === 1);
  return before;
}

function checkDevices(before, after) {
  assert.ok(!after.invite && after.devices.length === 2 && before.every(old =>
    after.devices.some(device => device.id === old.id && device.workspaceAccess && device.online)));
}

// Only the disposable child may be suspended. The Mac, its network and both
// browser engines continue running, so this does not establish OS wake support.
export async function checkWorkspaceStall({ launch, env, site, phone, direct }) {
  const { entry, file } = isolated({ env, site });
  const relay = observe(phone), rtc = observe(direct);
  const queued = '临时电脑未响应时离线记下并完成';
  const local = '桌面恢复后首次保存的任务';
  let stage = 'pair both browsers';
  try {
    await phone.addInitScript(() => Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }));
    await launch(async ({ desktop, state, whileUnresponsive }) => {
      const before = await openBoth({ desktop, phone, direct, state, entry, rtc, relay, site });
      await desktop.evaluate(() => { location.hash = '#/inbox'; });
      const capture = desktop.getByPlaceholder('下一步要做什么？');
      await capture.fill(local);
      const started = performance.now();
      let offlineMs;
      await whileUnresponsive(async () => {
        stage = 'reopen root while desktop is unresponsive';
        await phone.goto('about:blank');
        await phone.goto(entry, { waitUntil: 'domcontentloaded' });
        await button(phone, '查看离线任务').click({ timeout: 35_000 });
        offlineMs = Math.round(performance.now() - started);
        stage = 'queue offline capture and completion';
        await phone.getByRole('textbox', { name: '新任务标题' }).fill(queued);
        await button(phone, '添加').click();
        const draft = phone.getByRole('listitem').filter({ hasText: queued });
        await draft.getByText('仅存手机', { exact: true }).waitFor();
        await button(draft, '完成「' + queued + '」').click();
        await draft.getByLabel('已完成', { exact: true }).waitFor();
        await phone.getByText(/^2 项改动还没有确认/).waitFor();
        await wait(Math.max(0, 42_000 - (performance.now() - started)));
        checkTaskReceipts(file, queued, false);
        assert.equal(count(file, local), 0);
      });
      stage = 'save from desktop on resume, existing page recovers unattended';
      const resume = performance.now();
      await capture.press('Enter');
      await desktop.getByText(local, { exact: true }).first().waitFor();
      const localMs = Math.round(performance.now() - resume);
      await direct.getByRole('button', { name: local, exact: true }).waitFor({ timeout: 75_000 });
      const originalTabMs = Math.round(performance.now() - resume);
      // The offline tab has left the connection screen. Only the initially
      // direct tab could have a live pipe. A failed dial alone is not usage.
      const beforeReopen = site.usage();
      assert.ok(beforeReopen.pairs <= 1 && !beforeReopen.pending);
      stage = 'reopen root and flush the original queue once';
      await phone.goto('about:blank');
      const reopen = performance.now();
      await phone.goto(entry);
      await inbox(phone);
      await phone.getByRole('button', { name: local, exact: true }).waitFor();
      checkTaskReceipts(file, queued, true);
      const relayMs = Math.round(performance.now() - reopen);
      stage = 'second reload without duplicate writes';
      await phone.reload();
      await inbox(phone);
      await phone.getByRole('button', { name: local, exact: true }).waitFor();
      checkTaskReceipts(file, queued, true);
      checkDevices(before, await state());
      assert.equal(count(file, local), 1);
      assert.equal(count(site.hub.file, local) + count(site.hub.file, queued), 0);
      assert.equal(relay.private + rtc.private, 0);
      assert.ok(site.usage().pairs >= 1 && relay.pipe.length > 1);
      console.log('PASS workspace stalled desktop, original tab recovery, offline add and complete delivered once', {
        pauseMs: Math.round(resume - started), offlineMs, localMs, originalTabMs, relayMs,
        fallbackDials: rtc.pipe.length, activePipesBeforeReopen: beforeReopen.pairs,
      });
    });
  } catch (error) {
    console.error('Workspace stall failed', stage, error.name, {
      relayDials: relay.pipe.length, directDials: rtc.signal, fallback: rtc.pipe.length, private: relay.private + rtc.private,
    });
    throw Error('Isolated workspace stall failed');
  }
}

export async function checkWorkspaceRecovery({ launch, env, site, phone, direct }) {
  const { entry, file } = isolated({ env, site });
  assert.ok(site.faults);
  const relay = observe(phone), rtc = observe(direct);
  const poll = check => expect.poll(check, { timeout: 25_000, intervals: [100, 200, 300] });
  const offline = phone.getByRole('heading', { name: '暂时连不上电脑' });
  let stage = 'pair both browsers';
  try {
    await phone.addInitScript(() => Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }));
    await launch(async ({ desktop, owner, state }) => {
      async function save(title) {
        const task = await owner('POST', 'tasks', { title });
        assert.equal(count(file, title), 1);
        assert.equal(count(site.hub.file, title), 0);
        return task;
      }
      const before = await openBoth({ desktop, phone, direct, state, entry, rtc, relay, site });

      stage = 'pause new relay pairs, keep existing pair';
      site.faults.pauseNew();
      const paused = site.usage();
      assert.ok(!paused.enabled && paused.bytes < paused.dailyBytes && paused.pairs === 1);
      const first = await save('暂停新增中继后已有手机仍能读取');
      await Promise.all([row(phone, first).waitFor(), row(direct, first).waitFor()]);
      assert.ok(site.usage().bytes > paused.bytes);

      stage = 'new relay refused, automatic backoff';
      const prior = relay.pipe.length;
      await phone.reload();
      await offline.waitFor();
      await button(phone, '重新连接').waitFor();
      await button(phone, '查看离线任务').waitFor();
      await poll(() => relay.pipe.length).toBeGreaterThanOrEqual(prior + 3);
      const [a, b, c] = relay.pipe.slice(prior);
      assert.ok(b - a >= 1400 && c - b >= 2900);
      const limit = site.usage().reservedBytes;
      assert.ok(limit > 0 && site.usage().pairs === 0 && !site.usage().pending);
      const dials = rtc.signal;

      stage = 'coordination unavailable, same direct connection reads new data';
      await site.faults.stop();
      await poll(async () => (await state()).registration).toBe('retrying');
      const outage = await save('协调服务停机期间在电脑保存');
      await row(direct, outage).waitFor();
      assert.equal(rtc.signal, dials);
      assert.equal(rtc.pipe.length, 0);

      stage = 'restore signaling with zero remaining quota';
      await site.faults.restart(limit);
      await poll(async () => (await state()).registration).toBeUndefined();
      const denied = relay.pipe.length;
      await poll(() => relay.pipe.length).toBeGreaterThan(denied);
      await offline.waitFor();
      const empty = site.usage();
      assert.ok(!empty.enabled && !empty.pairs && !empty.pending && empty.bytes === limit && empty.dailyBytes === limit);
      const fresh = await save('中继额度用完时在电脑保存');
      await direct.reload();
      await inbox(direct);
      await row(direct, fresh).waitFor();
      assert.ok(rtc.signal > dials && !rtc.pipe.length && site.usage().bytes === limit);

      stage = 'same page reconnects automatically, both original devices retained';
      await site.faults.restart();
      await row(phone, fresh).waitFor({ timeout: 75_000 });
      await row(phone, outage).waitFor();
      await poll(() => site.usage().pairs).toBe(1);
      assert.ok(site.usage().bytes > limit);
      checkDevices(before, await state());
      assert.equal(relay.private + rtc.private, 0);
      console.log('PASS workspace relay pause, direct continuity, exhausted quota, new direct read, automatic relay recovery',
        { retryMs: [Math.round(b - a), Math.round(c - b)], exhaustedBytes: limit });
    });
  } catch (error) {
    console.error('Workspace recovery failed', stage, error.name, {
      relayDials: relay.pipe.length, directDials: rtc.signal, fallback: rtc.pipe.length, private: relay.private + rtc.private,
    });
    throw Error('Isolated workspace recovery failed');
  }
}
