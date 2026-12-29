import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { withDesktopSample } from '../../server/test/fixtures/desktop-upgrade.mjs';
import { withDesktopServer } from '../../server/test/fixtures/desktop-server.mjs';
import { executor, selectSession } from './session-flow.mjs';
import { fullGrant } from './pairing-ui.mjs';

export async function checkRollback({ launch, pair, entry, phone, env, button, stopRelay }) {
  const previous = '演练前已确认';
  const queued = '暂停期间的手机记录';
  const panel = phone.getByRole('region', { name: '编程会话', exact: true });
  const capture = phone.getByRole('textbox', { name: '新任务标题' });
  const row = title => phone.getByRole('listitem').filter({ hasText: title });
  const add = async title => {
    await capture.fill(title);
    await button(phone, '添加').click();
  };
  const accepted = () => {
    const db = new DatabaseSync(env.DATABASE_URL.slice(5), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=2500');
      return db.prepare('SELECT count(*) AS n FROM harness_commands WHERE status = ?').get('accepted').n;
    }
    finally { db.close(); }
  };
  async function verify(owner, restored) {
    const tasks = await owner('GET', 'tasks?status=all');
    for (const title of [previous, '核对清单', '已核对']) assert.equal(tasks.filter(task => task.title === title).length, 1);
    assert.equal(tasks.filter(task => task.title === queued).length, Number(restored));
    assert.equal(accepted(), 1);
  }
  await launch(async ({ desktop, api, owner, state }) => {
    const { targets, commands, sync, publish } = await executor({ api, owner, env });
    const [session] = targets;
    await pair(desktop, phone, entry, '开启并显示二维码', true);
    fullGrant((await state()).devices[0], ['inbox'], targets);
    await add(previous);
    await row(previous).getByText('电脑已确认').waitFor();
    await button(phone, '编程会话').click();
    await selectSession(phone, '继续会话甲');
    await panel.getByText('甲的原有进度').waitFor();
    await panel.getByRole('textbox', { name: '写下下一步' }).fill('演练前已发送');
    await button(panel, '发送').click();
    await panel.getByText('电脑已排队，等待执行端接收。').waitFor();
    const [sent] = await commands();
    assert.equal(sent.sessionId, session.id);
    assert.equal(sent.command.operation, 'send');
    await sync(session, { type: 'receipt', commandId: sent.command.commandId, status: 'accepted' });
    await publish(session, 2, '演练中的原始执行结果', 'completed');
    await panel.getByText('演练中的原始执行结果').waitFor();
    await verify(owner, false);
    await stopRelay();
    console.log('真实回环 TURN 有双向流量，停转发前电脑已确认任务和一次执行');
  });
  await phone.context().setOffline(true);
  await phone.reload();
  await add(queued);
  await row(queued).getByText('仅存手机').waitFor();
  await launch(async ({ desktop, state, owner }) => {
    await desktop.getByText(/已暂停新配对/).waitFor();
    assert.equal(await button(desktop, '添加手机').count(), 0);
    assert.equal((await state()).devices.length, 1);
    await phone.context().setOffline(false);
    await phone.getByText(/电脑已暂停接收改动/).waitFor();
    await phone.getByText(/电脑已暂停问答和执行/).waitFor();
    await button(phone, '刷新').click();
    await row(queued).getByText('仅存手机').waitFor();
    // After the desktop restart no executor has published a fresh snapshot.
    // The full-access phone must not offer a stale session or send button.
    assert.deepEqual((await state()).devices[0].sessions, []);
    assert.equal(await button(phone, '编程会话').count(), 0);
    assert.equal(await panel.count(), 0);
    await verify(owner, false);
    await owner('POST', 'tasks', { title: '停写时本机可用' });
    await phone.getByText('停写时本机可用', { exact: true }).waitFor();
    await verify(owner, false);
    console.log('停配对、停写、停执行，手机转直连只读，保留原队列和已执行回执，本机仍能新增');
  }, 'execution,writes,pairing');
  await launch(async ({ owner }) => {
    await phone.reload();
    await row(queued).getByText('电脑已确认').waitFor();
    await phone.reload();
    await row(queued).getByText('电脑已确认').waitFor();
    await verify(owner, true);
    console.log('只恢复写入，队列补交一次，重开未重复');
  }, 'execution,pairing');
  await launch(async ({ desktop, owner }) => {
    await button(desktop, '添加手机').waitFor();
    await phone.reload();
    await row(queued).getByText('电脑已确认').waitFor();
    await wait(250);
    await verify(owner, true);
    assert.equal(await phone.getByText(/电脑已暂停/).count(), 0);
    console.log('恢复执行及配对后核实原结果与任务条数，未重新下发');
  });
  await withDesktopSample('hub', async sample => {
    const before = sample.inspect();
    await withDesktopServer({ ...sample.env, DOVUN_MOBILE_PAUSE: 'execution,writes,pairing', DOVUN_MOBILE_WEB_URL: entry },
      undefined, async () => { assert.deepEqual(sample.inspect().summary, before.summary); });
    const after = sample.inspect();
    assert.deepEqual(after.summary, before.summary);
    assert.equal(before.witness === after.witness, true, 'Existing private workspace changed');
    console.log('私有 Hub 样本原内容、绑定、执行端、自动化与同步位置一致');
  });
}
