import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { button, fullGrant, limitedPair, pair } from './pairing-ui.mjs';

// Disconnect the real HTTPS/WSS service, then admit signaling with no remaining
// relay bytes. Only the isolated server and its private quota file are touched.
export async function checkRelayRecovery({ launch, env, site, phone, direct }) {
  assert.equal(new URL(site.entry).hostname, '127.0.0.1');
  const pending = '中断时添加一次';
  const draft = '留在输入框中';
  const other = '其他清单';
  const otherDraft = '保留在原清单';
  const local = '额度用尽时电脑仍可工作';
  const outage = '协调中断时电脑仍可工作';
  const input = phone.getByRole('textbox', { name: '新任务标题' });
  const row = phone.getByRole('listitem').filter({ hasText: pending });
  const pipe = ws => new URL(ws.url()).pathname === '/phone/pipe';
  let signals = 0, pipes = 0;
  direct.on('websocket', ws => {
    if (pipe(ws)) pipes++;
    else if (new URL(ws.url()).pathname === '/phone/signal') signals++;
  });
  const check = sent => {
    const db = new DatabaseSync(env.DATABASE_URL.slice(5), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=2500');
      const tasks = db.prepare('SELECT title, status FROM tasks WHERE title IN (?, ?, ?)').all(pending, draft, otherDraft);
      assert.equal(tasks.length, sent ? 1 : 0);
      if (sent) assert.ok(tasks[0].title === pending && tasks[0].status === 'todo');
      assert.equal(db.prepare("SELECT count(*) AS n FROM RequestReceipt WHERE actorId LIKE 'mobile:%'").get().n, sent ? 1 : 0);
    } finally { db.close(); }
  };
  let stage = 'pair via encrypted relay';
  try {
    await phone.setViewportSize({ width: 320, height: 760 });
    await phone.emulateMedia({ colorScheme: 'dark' });
    await direct.emulateMedia({ colorScheme: 'light' });
    await phone.addInitScript(() => { Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }); });
    await launch(async ({ desktop, state, owner }) => {
      const topic = await owner('POST', 'topics', { name: other });
      await pair(desktop, phone, site.entry, '开启并显示二维码', true);
      const [device] = (await state()).devices;
      fullGrant(device, ['inbox', topic.id]);
      assert.ok(device.online && site.usage().pairs === 1);
      stage = 'new WSS admission refused before hard limit';
      const usage = site.usage();
      assert.ok(!usage.enabled && usage.reservedBytes >= usage.dailyBytes * 0.9 && usage.bytes < usage.dailyBytes);
      assert.ok(await phone.evaluate(() => new Promise(resolve => {
        const attempt = new WebSocket('wss://' + location.host + '/phone/pipe');
        const timer = setTimeout(() => { resolve(false); attempt.close(); }, 5000);
        attempt.onclose = () => { clearTimeout(timer); resolve(true); };
        attempt.onopen = () => { resolve(false); attempt.close(); };
      })));
      const retained = '暂停新增中继后已有连接仍然可读';
      await owner('POST', 'tasks', { title: retained });
      await phone.getByText(retained, { exact: true }).waitFor();
      assert.ok(site.usage().pairs === 1 && site.usage().bytes > usage.bytes);
      stage = 'parallel read-only WebRTC connection';
      await pair(desktop, direct, site.entry, '添加手机', limitedPair(owner));
      assert.equal(await direct.getByRole('textbox', { name: '新任务标题' }).count(), 0);
      assert.ok(await phone.evaluate(() => document.documentElement.classList.contains('dark')));
      assert.ok(await direct.evaluate(() => document.documentElement.classList.contains('light')));
      const dials = signals;
      assert.ok(dials > 0 && pipes === 0);
      await input.fill(pending);
      await button(phone, other).click();
      assert.equal(await input.inputValue(), '');
      await input.fill(otherDraft);
      const limit = site.usage().reservedBytes;
      assert.ok(limit > 0);
      stage = 'retain unfinished title across service interruption';
      await site.close();
      await button(phone, '重新连接').waitFor();
      assert.equal(await input.inputValue(), otherDraft);
      await button(phone, '收集箱').click();
      assert.equal(await input.inputValue(), pending);
      check(false);
      stage = 'queue locally';
      await button(phone, '添加').click();
      await row.getByText('仅存手机').waitFor();
      assert.equal(await input.inputValue(), '');
      await input.fill(draft);
      check(false);
      stage = 'established direct connection without signaling';
      await owner('POST', 'tasks', { title: outage });
      await button(direct, '刷新').click();
      await direct.getByText(outage, { exact: true }).waitFor();
      assert.ok(signals === dials && pipes === 0);

      stage = 'registration with exhausted relay budget';
      await site.restart(limit);
      assert.equal(site.usage().enabled, false);
      assert.equal(site.usage().bytes, limit);
      const deadline = Date.now() + 20_000;
      while ((await state()).registration && Date.now() < deadline) await delay(150);
      assert.equal((await state()).registration, undefined);
      stage = 'relay refusal';
      const denied = await phone.waitForEvent('websocket', { predicate: pipe, timeout: 20_000 });
      // An expected upgrade refusal raises socketerror before close. Playwright
      // rejects waitForEvent('close') on that error, so check the final state.
      const closedBy = Date.now() + 5000;
      while (!denied.isClosed() && Date.now() < closedBy) await delay(50);
      assert.ok(denied.isClosed());
      assert.equal(site.usage().pairs, 0);
      assert.equal(site.usage().bytes, limit);
      await owner('POST', 'tasks', { title: local });
      stage = 'new direct connection without any relay budget';
      await direct.reload();
      await direct.getByText('电脑已连接 · 仅可查看', { exact: true }).waitFor();
      await direct.getByText(local, { exact: true }).waitFor();
      assert.ok(signals > dials && pipes === 0 && site.usage().bytes === limit);
      await row.getByText('仅存手机').waitFor();
      assert.equal(await input.inputValue(), draft);
      check(false);

      stage = 'automatic reconnect and single delivery';
      await site.restart();
      await row.getByText('电脑已确认').waitFor({ timeout: 110_000 });
      await phone.getByText(local, { exact: true }).waitFor();
      assert.equal(await input.inputValue(), draft);
      assert.ok(site.usage().pairs === 1 && site.usage().bytes > limit);
      const after = await state();
      assert.ok(!after.invite && after.devices.length === 2 && after.devices.every(item => item.online));
      assert.ok(after.devices.some(item => item.id === device.id));
      check(true);
      stage = 'restrict scope while inbox stays writable';
      await button(phone, other).click();
      assert.equal(await input.inputValue(), otherDraft);
      const narrowed = await owner('POST', 'v1/desktop/mobile-access', {
        op: 'restrict', id: device.id, lists: ['inbox'], writeLists: ['inbox'],
      });
      const limited = narrowed.devices.find(item => item.id === device.id);
      assert.ok(!limited.fullAccess);
      assert.deepEqual(limited.lists, ['inbox']);
      assert.deepEqual(limited.writeLists, ['inbox']);
      assert.deepEqual(limited.questionLists, []);
      await button(phone, other).waitFor({ state: 'detached' });
      await phone.getByText(pending, { exact: true }).waitFor();
      assert.equal(await input.inputValue(), '');
      assert.equal(await button(phone, other).count(), 0);
      await input.fill(draft);
      stage = 'reload clears only the unsent title';
      await phone.reload();
      await phone.getByText('电脑已连接 · 可新增和完成', { exact: true }).waitFor();
      await phone.getByText(pending, { exact: true }).waitFor();
      assert.equal(await input.inputValue(), '');
      assert.equal(await button(phone, other).count(), 0);
      check(true);
      console.log('PASS existing and new direct connections, relay outage, exhausted quota, local save, automatic reconnect, per-list drafts, single delivery, scope change and reload');
    });
  } catch (error) {
    console.error('Relay recovery failed:', stage, error.name, error.stack?.match(/relay-recovery\.mjs:(\d+)/)?.[1]);
    throw Error('Isolated relay recovery failed');
  }
}
