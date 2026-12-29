// Run with node --import tsx scripts/mobile-access/pairing-check.mjs --sessions.
// Simulate only the executor's native index, snapshots and receipts. All
// consent, data-channel frames and leases use the product paths.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import {
  HARNESS_FEATURE, HARNESS_LIBRARY_FEATURE, HARNESS_WORKSPACE_FEATURE,
} from '../../server/src/node-agent/harness-protocol.ts';
import { NODE_PROTOCOL_VERSION } from '../../server/src/node-agent/protocol.ts';
import { fullGrant, limitedPair } from './pairing-ui.mjs';

async function until(check, description) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await wait(80);
  }
  throw Error('Timeout waiting for ' + description);
}

export async function executor({ api, owner, env, deferThird = false }) {
  assert.match(api, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(new URL(api).port, '47317');
  assert.ok(env.HOME && env.HOME !== process.env.HOME && env.DATABASE_URL.startsWith('file:' + env.HOME + '/'));
  const { node, token } = await owner('POST', 'nodes', { name: '会话测试电脑' });
  const post = async (path, body) => {
    const response = await fetch(api + '/api/v1/node/' + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: {
        Authorization: 'Node ' + token, 'content-type': 'application/json',
        'X-Dovun-Node-Features': HARNESS_FEATURE, 'X-Dovun-Harness-Library': HARNESS_LIBRARY_FEATURE,
        'X-Dovun-Harness-Workspace': HARNESS_WORKSPACE_FEATURE,
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, 'Executor route failed: ' + path);
    return (await response.json()).data;
  };
  const lease = () => post('lease', {
    capabilities: {
      platform: 'darwin', version: 'fixture', protocol: NODE_PROTOCOL_VERSION, providers: [], allowedRoots: [],
      harnessSessions: HARNESS_FEATURE, harnessLibrary: HARNESS_LIBRARY_FEATURE,
      harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: ['codex'],
    }, activeJobIds: [], max: 0,
  });
  await lease();
  const threads = ['继续会话甲', '只读会话乙', '未授权会话丙'].map((title, index) => ({
    name: '合成项目' + index, title, threadId: randomUUID(),
    cwd: join(env.HOME, 'fixture-project-' + index), updatedAt: new Date().toISOString(),
  }));
  await Promise.all([
    owner('POST', 'v1/harness-sessions/native/index', { nodeId: node.id, harness: 'codex' }),
    until(async () => (await lease()).harnessReads?.find(item => item.kind === 'index'), 'native index')
      .then(task => post('harness-library/' + task.id, { threads, nextCursor: null })),
  ]);
  const { sessions } = await owner('GET', 'v1/harness-sessions');
  const targets = threads.map(thread => sessions.find(s => s.nodeId === node.id && s.threadId === thread.threadId));
  assert.ok(targets.every(Boolean));
  const sync = (session, data) => post('harness-sessions/' + session.id + '/sync', data);
  const publish = (session, seq, text, status = null, approvals = []) => sync(session, {
    type: 'snapshot', threadId: session.threadId, epoch: 1, seq,
    view: {
      messages: [{ id: 'assistant', role: 'assistant', turnId: 'turn-a', text }],
      turn: status && { id: 'turn-a', status }, approvals, error: null,
    },
  });
  for (const [index, session] of targets.entries()) {
    if (deferThird && index === 2) continue;
    await publish(session, 1, ['甲的原有进度', '乙的只读进度', '丙的保密进度'][index]);
  }
  const commands = async () => ((await lease()).harnesses ?? []).flatMap(item => item.commands);
  return { targets, publish, sync, commands };
}

export async function selectSession(page, name) {
  const panel = page.getByRole('region', { name: '编程会话', exact: true });
  await panel.getByRole('button', { name: /^切换会话/ }).click();
  const choices = page.getByRole('region', { name: '切换会话' });
  await choices.getByRole('button', { name: new RegExp(name) }).click();
}

export async function checkSessions({ launch, pair, entry, phone, other, env, button }) {
  await phone.setViewportSize({ width: 320, height: 780 });
  await other.setViewportSize({ width: 320, height: 780 });
  await launch(async ({ api, desktop, state, owner }) => {
    const { targets: [a, b, c], publish, commands, sync } = await executor({ api, owner, env, deferThird: true });
    await pair(desktop, phone, entry, '开启并显示二维码', true);
    const [device] = (await state()).devices;
    fullGrant(device, ['inbox'], [a, b]);
    await publish(c, 1, '丙的保密进度');
    const available = await owner('GET', 'v1/desktop/mobile-access/sessions');
    assert.deepEqual(available.map(s => s.id).sort(), [a.id, b.id, c.id].sort());
    const sessions = [a, b].map((target, index) => {
      const { id, nodeId, locationId, threadId, binding } = available.find(s => s.id === target.id);
      return { id, nodeId, locationId, threadId, binding, send: !index, stop: !index, approve: !index };
    });
    await pair(desktop, other, entry, '添加手机', limitedPair(owner, { sessions }));
    const legacy = (await state()).devices.find(item => item.id !== device.id);
    await button(other, '编程会话').click();
    const oldPanel = other.getByRole('region', { name: '编程会话', exact: true });
    const oldDraft = oldPanel.getByRole('textbox', { name: '写下下一步' });
    const switchTo = async name => {
      await oldPanel.getByRole('button', { name: /^切换会话/ }).click();
      const choices = other.getByRole('region', { name: '切换会话' });
      assert.doesNotMatch(await choices.innerText(), /未授权会话丙|合成项目2|丙的保密进度/);
      assert.equal(await choices.locator('button[aria-current]').count(), 2);
      await choices.getByRole('button', { name: new RegExp(name) }).click();
    };
    await oldPanel.getByText('甲的原有进度').waitFor();
    await oldDraft.fill('仅旧设备可见的草稿');
    await until(() => button(oldPanel, '发送').isEnabled(), 'draft persistence');
    await switchTo('只读会话乙');
    await oldPanel.getByText('乙的只读进度').waitFor();
    assert.equal(await oldDraft.count(), 0);
    assert.equal(await button(oldPanel, '发送').count(), 0);
    assert.equal(await other.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await switchTo('继续会话甲');
    await oldPanel.getByText('甲的原有进度').waitFor();
    assert.equal(await oldDraft.inputValue(), '仅旧设备可见的草稿');
    assert.deepEqual(await commands(), []);
    console.log('旧设备在 320px 切换两条原会话，第三条不可见，只读权限和草稿隔离通过');

    await phone.reload();
    await phone.getByRole('textbox', { name: '新任务标题' }).fill('未提交的手机任务');
    assert.equal(await button(phone, '任务').getAttribute('aria-pressed'), 'true');
    await button(phone, '编程会话').click();
    const panel = phone.getByRole('region', { name: '编程会话', exact: true });
    const text = name => panel.getByText(name, { exact: true });
    const draft = panel.getByRole('textbox', { name: '写下下一步' });
    await selectSession(phone, '未授权会话丙');
    await text('丙的保密进度').waitFor();
    const after = (await state()).devices;
    fullGrant(after.find(item => item.id === device.id), ['inbox'], [a, b, c]);
    assert.deepEqual(after.find(item => item.id === legacy.id).sessions, sessions);
    await selectSession(phone, '继续会话甲');
    await text('甲的原有进度').waitFor();
    assert.equal(await draft.inputValue(), '');
    await draft.fill('请继续核对甲');
    await until(() => button(panel, '发送').isEnabled(), 'draft persistence');
    await button(phone, '任务').click();
    assert.equal(await phone.getByRole('textbox', { name: '新任务标题' }).inputValue(), '未提交的手机任务');
    await button(phone, '编程会话').click();
    assert.equal(await draft.inputValue(), '请继续核对甲');
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await selectSession(phone, '只读会话乙');
    await text('乙的只读进度').waitFor();
    assert.equal(await draft.inputValue(), '');
    await selectSession(phone, '继续会话甲');
    await text('甲的原有进度').waitFor();
    assert.equal(await draft.inputValue(), '请继续核对甲');
    const oldDevice = desktop.getByRole('region', { name: '手机 ' + legacy.id.slice(0, 8), exact: true });
    await button(oldDevice, '撤销授权').click();
    await button(desktop, '确认撤销').click();
    await until(async () => (await state()).devices.length === 1, 'old device revocation');
    await other.getByRole('heading', { name: '暂时无法连接电脑' }).waitFor();
    console.log('新配对无需选权限，重连后自动可见第三条会话，未影响旧设备授权');

    const issued = new Set();
    async function take(operation) {
      const deliveries = await until(async () => {
        const rows = await commands();
        return rows.length && rows;
      }, operation);
      assert.equal(deliveries.length, 1);
      const [{ sessionId, command }] = deliveries;
      assert.equal(sessionId, a.id);
      assert.equal(command.operation, operation);
      assert.equal(command.expectedEpoch, 1);
      assert.equal(issued.has(command.commandId), false);
      issued.add(command.commandId);
      return command;
    }
    const accept = command => sync(a, { type: 'receipt', commandId: command.commandId, status: 'accepted' });
    const accepted = () => text('执行端已受理。请查看会话进度确认执行结果。').waitFor();
    await button(panel, '发送').click();
    const sent = await take('send');
    assert.equal(sent.text, '请继续核对甲');
    // Reload while delivery is unconfirmed: the browser may only query the
    // original receipt. A second submission would appear on the next lease.
    await phone.reload();
    await button(phone, '编程会话').click();
    await text('已交给执行端，等待确认。').waitFor();
    await accept(sent);
    await publish(a, 2, '甲正在执行', 'inProgress', [{
      id: 'native-question', turnId: 'turn-a', kind: 'command', details: '核对样本文件',
      canAccept: true, decisions: ['accept', 'decline', 'acceptForSession'],
    }]);
    await button(panel, '核对原操作').click();
    await accepted();
    await text('核对样本文件').waitFor();
    assert.equal(await draft.inputValue(), '');
    assert.deepEqual(await commands(), []);
    console.log('手机发言、待回执时刷新、原指令回查且不重复执行通过');

    await button(panel, '允许').click();
    await button(panel, '取消').click();
    assert.deepEqual(await commands(), []);
    await button(panel, '允许').click();
    await button(panel, '仅允许这一次').click();
    const approved = await take('resolveApproval');
    assert.equal(approved.requestId, 'native-question');
    assert.equal(approved.decision, 'accept');
    await accept(approved);
    await publish(a, 3, '审批后继续执行', 'inProgress');
    await accepted();
    await text('审批后继续执行').waitFor();
    await button(panel, '停止本轮').click();
    const stopped = await take('interrupt');
    assert.equal(stopped.turnId, 'turn-a');
    await accept(stopped);
    await publish(a, 4, '甲已结束', 'interrupted');
    await accepted();
    await text('甲已结束').waitFor();
    assert.equal(issued.size, 3);
    const detail = await owner('GET', 'v1/harness-sessions/' + a.id + '?timeline=1');
    assert.equal(detail.snapshot.threadId, a.threadId);
    assert.equal(detail.snapshot.view.turn.status, 'interrupted');
    console.log('取消审批不投递，二次确认只批准本次，停止命中原生轮次通过');

    await draft.fill('撤销前尚未交付');
    await button(panel, '发送').click();
    await text('电脑已排队，等待执行端接收。').waitFor();
    await button(desktop, '撤销授权').click();
    await button(desktop, '确认撤销').click();
    await until(async () => !(await state()).devices.length, 'device revocation');
    assert.deepEqual(await commands(), []);
    const db = new DatabaseSync(env.DATABASE_URL.slice(5), { readOnly: true });
    try {
      // The lease and revocation can briefly hold the fixture's SQLite lock.
      // Wait on this read-only verifier, never replay an executor command.
      db.exec('PRAGMA busy_timeout=2500');
      const rows = db.prepare('SELECT sessionId, status, dispatchedAt, payload FROM harness_commands').all();
      assert.equal(rows.every(row => row.sessionId === a.id), true);
      assert.deepEqual(rows.filter(row => row.status === 'accepted').map(row => JSON.parse(row.payload).operation).sort(),
        ['interrupt', 'resolveApproval', 'send']);
      assert.equal(rows.length, 4);
      assert.equal(rows.some(row => row.status === 'rejected' && row.dispatchedAt === null), true);
    } finally { db.close(); }
    await phone.reload();
    await phone.getByRole('heading', { name: '暂时无法连接电脑' }).waitFor();
    assert.equal(await panel.count(), 0);
    assert.equal((await owner('GET', 'v1/harness-sessions')).nodes.length, 1);
    console.log('撤销后未交付指令被阻止，重新载入不再显示会话，执行端未增加');
  });
}
