import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';

// A stalled test backend is not a sleeping Mac. The browser, coordinator and
// local network keep running, so an in-flight write can outlive its channel.
export async function checkStall({ launch, pair, entry, phone, button, env }) {
  const title = '电脑暂停响应时添加';
  const row = phone.getByRole('listitem').filter({ hasText: title });
  await launch(async ({ desktop, state, owner, api, whileUnresponsive }) => {
    await pair(desktop, phone, entry, '开启并显示二维码', 'write');
    const [original] = (await state()).devices;
    assert.ok(original.online);
    await desktop.evaluate(() => { location.hash = '#/inbox'; });
    const capture = desktop.getByPlaceholder('下一步要做什么？');
    const after = '电脑恢复后本机仍能保存';
    await capture.fill(after);
    await capture.focus();
    const confirmed = row.getByText('电脑已确认');
    const input = phone.getByRole('textbox', { name: '新任务标题' });
    await input.fill(title);
    let dials = 0;
    phone.on('websocket', () => { dials++; });
    await whileUnresponsive(async () => {
      const start = Date.now();
      await button(phone, '添加').click();
      await row.getByText('正在补交').waitFor();
      assert.equal(await confirmed.count(), 0);
      await row.getByText('仅存手机').waitFor({ timeout: 39_000 });
      await button(phone, '重新连接').waitFor();
      await wait(Math.max(0, 42_000 - (Date.now() - start)));
      assert.equal(await confirmed.count(), 0);
      assert.ok(dials > 0);
      assert.ok(env.DATABASE_URL.startsWith('file:' + env.HOME + '/'));
      const db = new DatabaseSync(env.DATABASE_URL.slice(5), { readOnly: true });
      try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE title = ?').get(title).n, 0); }
      finally { db.close(); }
      console.log('后台暂停响应超过 40 秒，手机提交未获确认，临时电脑库没有写入');
    });
    const start = Date.now();
    // Use the actual desktop capture control as the first user action on
    // resume. No warm-up request and no replay of an ambiguous POST.
    await capture.press('Enter');
    await desktop.getByText(after, { exact: true }).first().waitFor();
    console.log('桌面收集箱恢复后首次回车已显示新任务', { elapsedMs: Date.now() - start });
    const ready = await fetch(api + '/api/v1/desktop/mobile-access', {
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    await ready.body?.cancel();
    assert.equal(ready.status, 401);
    console.log('恢复后独立请求仍需身份验证', { elapsedMs: Date.now() - start });
    await confirmed.waitFor({ timeout: 40_000 });
    const confirmedMs = Date.now() - start;
    await phone.getByText(after, { exact: true }).waitFor();
    console.log('同一手机恢复后收到电脑确认和新任务', { confirmedMs, elapsedMs: Date.now() - start, dials });
    await phone.reload();
    await confirmed.waitFor();
    const tasks = await owner('GET', 'tasks?status=all');
    assert.equal(tasks.filter(task => task.title === title).length, 1);
    assert.equal(tasks.filter(task => task.title === after).length, 1);
    const result = await state();
    assert.equal(result.devices.length, 1);
    assert.ok(result.devices[0].id === original.id && result.devices[0].online);
    assert.equal(result.invite, undefined);
    console.log('重开网页无需扫码，授权未变，电脑只有一条提交记录');
  });
}
