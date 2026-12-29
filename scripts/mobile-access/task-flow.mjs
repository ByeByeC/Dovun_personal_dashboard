import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { limitedPair } from './pairing-ui.mjs';

export async function checkOffline({ launch, pair, entry, phone, env, button, setOffline }) {
  // Outside the worker's cacheable assets. An HTTP 404 means the origin
  // answered. Check the same request both before and after cutting access.
  const checkOrigin = async connected => {
    const status = await phone.evaluate(async () => {
      try { return (await fetch('./reachability', { cache: 'no-store' })).status; }
      catch { return null; }
    });
    assert.equal(status, connected ? 404 : null, 'Unexpected static origin reachability');
  };
  async function reopenDisconnected() {
    await checkOrigin(true);
    await setOffline(true);
    await phone.reload();
    assert.ok(await phone.evaluate(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/mobile-shell.js')));
    await checkOrigin(false);
  }
  const text = name => phone.getByText(name, { exact: true });
  const row = title => phone.getByRole('listitem').filter({ hasText: title });
  const add = async title => {
    await phone.getByRole('textbox', { name: '新任务标题' }).fill(title);
    await button(phone, '添加').click();
    await text(title).waitFor();
  };
  const complete = title => button(phone, '完成「' + title + '」').click();
  const query = (sql, ...params) => {
    assert.ok(env.DATABASE_URL.startsWith('file:' + env.HOME + '/'));
    const db = new DatabaseSync(env.DATABASE_URL.slice(5), { readOnly: true });
    try {
      // The desktop process can briefly hold the write lock just after a
      // receipt. Wait on this read-only connection, never retry a task write.
      db.exec('PRAGMA busy_timeout = 2500');
      return db.prepare(sql).all(...params);
    } finally { db.close(); }
  };
  const saved = title => query('SELECT status FROM tasks WHERE title = ?', title).map(row => row.status);
  const day = await phone.evaluate(() => {
    const now = new Date();
    return new Date(now.valueOf() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  });
  const next = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  const newTitle = '离线写入后立即完成';
  let hidden, stale, deleted, moved;
  await launch(async ({ desktop, owner }) => {
    hidden = await owner('POST', 'topics', { name: '手机不可见' });
    await owner('POST', 'tasks', { topicId: hidden.id, title: '保密安排', dueDate: day });
    await owner('POST', 'tasks', { title: '跨日安排', scheduledStart: day + 'T23:30', scheduledEnd: next + 'T01:00' });
    // The moved task must leave this historical device's authorized scope.
    await pair(desktop, phone, entry, '开启并显示二维码', limitedPair(owner, { writeLists: ['inbox'] }));
    await phone.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/mobile-shell.js'));
    await button(phone, '今天').click();
    await text('1 条任务').waitFor();
    await text('跨日安排').waitFor();
    await phone.getByLabel('按日期查看').fill(next);
    await text('跨日安排').waitFor();
    await button(phone, '全部').click();
    const search = phone.getByRole('searchbox');
    await search.fill('保密');
    await text('0 条任务').waitFor();
    await search.fill('');
    await text('3 条任务').waitFor();
    await owner('POST', 'tasks', { topicId: hidden.id, title: '保密更新' });
    stale = await owner('POST', 'tasks', { title: '电脑将修改' });
    deleted = await owner('POST', 'tasks', { title: '电脑将删除' });
    moved = await owner('POST', 'tasks', { title: '电脑将移走' });
    await text('6 条任务').waitFor();
    assert.equal(/保密|手机不可见|交接文档|保留这条备注/.test(await phone.locator('body').innerText()), false);
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    console.log('窄屏搜索、今天和跨日、授权外任务、文档及实时更新通过');
    await add('在线新增');
    await row('在线新增').getByText('电脑已确认').waitFor();
    await complete('在线新增');
    await row('在线新增').locator('.line-through').waitFor();
    await row('在线新增').getByText('电脑已确认').waitFor();
    assert.deepEqual(saved('在线新增'), ['done']);
    console.log('在线新增和完成已在电脑核对');
  });
  await reopenDisconnected();
  await text('暂时无法连接电脑').waitFor();
  await add(newTitle);
  await complete(newTitle);
  await row(newTitle).locator('.line-through').waitFor();
  for (const title of ['电脑将修改', '电脑将删除', '电脑将移走']) {
    await complete(title);
    await row(title).locator('.line-through').waitFor();
  }
  await phone.getByText(/^5 项改动/).waitFor();
  await phone.reload();
  await row(newTitle).getByText('仅存手机').waitFor();
  await row(newTitle).locator('.line-through').waitFor();
  assert.deepEqual(saved(newTitle), []);
  console.log('站点不可达和电脑退出时新增、连续完成并刷新，电脑尚无记录');
  await launch(async ({ desktop, state, owner }) => {
    await owner('PATCH', 'tasks/' + stale.id, { expectedRevision: stale.revision, title: '电脑新版本' });
    await owner('DELETE', 'tasks/' + deleted.id, { expectedRevision: deleted.revision });
    await owner('PATCH', 'tasks/' + moved.id, { expectedRevision: moved.revision, topicId: hidden.id, title: '移走后保密' });
    await setOffline(false);
    await row(newTitle).getByText('电脑已确认').waitFor();
    await text('电脑新版本').first().waitFor();
    await phone.getByText(/电脑上的任务有了变化/).waitFor();
    assert.deepEqual(saved(newTitle), ['done']);
    assert.deepEqual(saved('电脑新版本'), ['todo']);
    assert.deepEqual(saved('移走后保密'), ['todo']);
    assert.equal(/电脑将删除|电脑将移走|移走后保密/.test(await phone.locator('body').innerText()), false);
    assert.equal(query('SELECT id FROM sync_devices').length, 0);
    assert.equal((await state()).devices.length, 1);
    await button(phone, '放弃这次改动').first().click();
    await button(phone, '取消').click();
    await button(phone, '放弃这次改动').nth(2).waitFor();
    assert.equal(await button(phone, '放弃这次改动').count(), 3);
    await button(phone, '放弃这次改动').first().click();
    await button(phone, '确认放弃').click();
    await phone.waitForFunction(() => [...document.querySelectorAll('button')].filter(b => b.textContent === '放弃这次改动').length === 2);
    await phone.reload();
    await row(newTitle).getByText('电脑已确认').waitFor();
    assert.deepEqual(saved(newTitle), ['done']);
    console.log('原设备重验、依赖补交、三种冲突、回执与未注册同步设备通过');
    // Revoke while the browser is offline. Missing rooms alone are inconclusive.
    await reopenDisconnected();
    await text('暂时无法连接电脑').waitFor();
    await add('撤销不得补交');
    await button(desktop, '撤销授权').click();
    await button(desktop, '确认撤销').click();
    for (let i = 0; i < 30 && (await state()).devices.length; i++) await wait(100);
    assert.equal((await state()).devices.length, 0);
    await setOffline(false);
    await phone.getByRole('heading', { name: '暂时无法连接电脑' }).waitFor();
    assert.deepEqual(saved('撤销不得补交'), []);
    await reopenDisconnected();
    await phone.getByRole('heading', { name: '暂时无法连接电脑' }).waitFor();
    assert.equal(await text(newTitle).count(), 0);
    assert.equal(await phone.evaluate(async () => {
      const db = await new Promise(resolve => {
        const open = indexedDB.open('dovun-mobile-tasks');
        open.onsuccess = () => resolve(open.result);
      });
      const read = db.transaction('sealed').objectStore('sealed').getAll();
      const result = await new Promise(resolve => { read.onsuccess = () => resolve(read.result); });
      db.close();
      return result.some(item => item.queue.some(change => change.title === '撤销不得补交'));
    }), true);
    console.log('离线撤权后未提交、未泄漏缓存，未交输入隔离保留');
  });
}
