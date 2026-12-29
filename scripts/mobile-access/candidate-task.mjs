// Exercise the installed format from a detached candidate. The browser sees
// only its authorized projection. Only this verifier reads the temporary DB.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from '@playwright/test';
import { button, fullGrant, pair } from './pairing-ui.mjs';

export function candidateTask(phone, entry, historical) {
  let stage, device, initial, database;
  const row = phone.getByRole('listitem');
  const confirmed = row.getByText('电脑已确认', { exact: true });
  const local = row.getByText('仅存手机', { exact: true });

  function state() {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=2500');
      const tasks = db.prepare('SELECT id,title,description,due_date,topic_id,status,revision FROM tasks').all();
      assert.equal(tasks.length, 1);
      const receipts = db.prepare("SELECT response FROM RequestReceipt WHERE actorId LIKE 'mobile:%'").all();
      return { task: tasks[0], receipts: receipts.map(item => JSON.parse(item.response)) };
    } finally { db.close(); }
  }
  function checkGrant(access) {
    assert.ok(access.enabled && access.devices.length === 1 && !access.invite);
    assert.equal(access.devices[0].id, device);
    if (!historical) return fullGrant(access.devices[0]);
    assert.ok(!access.devices[0].fullAccess);
    assert.deepEqual(access.devices[0].lists, ['inbox']);
    assert.deepEqual(access.devices[0].writeLists, ['inbox']);
    assert.deepEqual(access.devices[0].questionLists, []);
    assert.deepEqual(access.devices[0].sessions, []);
  }
  function checkSaved() {
    const { task, receipts } = state();
    assert.deepEqual({ ...task }, { ...initial, status: 'done', revision: initial.revision + 1 });
    assert.equal(receipts.length, 1);
    const [receipt] = receipts;
    assert.equal(receipt.internalScope, 'mobile-task-v1');
    assert.equal(receipt.taskId, initial.id);
    assert.equal(receipt.revision, task.revision);
    assert.equal(receipt.listId, 'inbox');
  }
  async function projection() {
    await row.getByText(initial.title, { exact: true }).waitFor();
    await row.getByText(initial.due_date, { exact: true }).waitFor();
    assert.equal((await phone.locator('body').innerText()).includes(initial.description), false);
    assert.equal(await row.count(), 1);
  }
  return {
    checkGrant, checkSaved,
    async verify(desktop, status, mark, { data, id }) {
      stage = step => mark('first task ' + step);
      stage('original record');
      assert.ok(/^\/private\/tmp\/dovun-upgrade-[\w-]+\/Application Support\/dovun$/.test(data));
      database = join(data, 'dovun.db');
      initial = state().task;
      assert.ok(id && initial.id === id && initial.status === 'todo' && initial.due_date && initial.description);
      stage('scan and confirm connection');
      await desktop.evaluate(() => { location.hash = '/settings/mobile-access'; });
      await pair(desktop, phone, entry, '开启并显示二维码', historical ? 'historical-write' : true, initial.title);
      await projection();
      await confirmed.waitFor();
      await phone.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/mobile-shell.js'));
      const access = await status();
      device = access.devices[0].id;
      checkGrant(access);
      assert.ok(access.devices[0].online);
      await desktop.close();
    },
    async offline() {
      stage('offline shell');
      await phone.context().setOffline(true);
      await phone.reload();
      await button(phone, '重新连接').waitFor();
      assert.ok(await phone.evaluate(() => !navigator.onLine &&
        navigator.serviceWorker.controller?.scriptURL.endsWith('/mobile-shell.js')));
      await projection();
      stage('complete without desktop');
      await button(phone, '完成「' + initial.title + '」').click();
      await local.waitFor();
      await phone.reload();
      await local.waitFor();
      await projection();
      await row.locator('.line-through').waitFor();
      assert.equal(await confirmed.count(), 0);
      assert.deepEqual(state(), { task: initial, receipts: [] });
    },
    async resume(desktop, status) {
      stage('automatic resubmission');
      await phone.context().setOffline(false);
      await confirmed.waitFor({ timeout: 25_000 });
      await row.locator('.line-through').waitFor();
      assert.equal(await local.count(), 0);
      await projection();
      checkSaved();

      stage('desktop completion');
      // The isolated desktop bridge blocks EventSource. Check the status
      // after a reload as well as the receipt, without assuming live push.
      await desktop.reload({ waitUntil: 'domcontentloaded' });
      await button(desktop, '收集箱').click();
      const taskRow = desktop.getByTestId('task-row-' + initial.id);
      await desktop.getByText('已完成 · 1', { exact: true }).click();
      await expect(taskRow).toContainText(initial.title);
      await expect(taskRow.getByRole('checkbox', { name: '重开任务：' + initial.title })).toBeChecked();

      stage('same device after reload');
      await phone.reload();
      await button(phone, '刷新').waitFor();
      await confirmed.waitFor();
      await projection();
      await row.locator('.line-through').waitFor();
      const access = await status();
      checkGrant(access);
      assert.ok(access.devices[0].online);
      checkSaved();
    },
  };
}
