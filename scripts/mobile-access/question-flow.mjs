import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { fullGrant, limitedPair } from './pairing-ui.mjs';

export async function checkQuestion({ launch, pair, entry, phone, other, button }) {
  const requests = [];
  const answer = '受控模型已整理这条任务';
  const question = '只整理这条任务';
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const value = JSON.parse(body);
    if (!value.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    }
    requests.push(value);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: answer } }] }) + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const row = phone.getByRole('listitem').filter({ hasText: '核对清单' });
  const input = row.getByRole('textbox', { name: '输入问题' });
  const ask = () => row.getByText('任务问答', { exact: true }).click();
  const compose = page => page.getByRole('textbox', { name: '新任务标题' });
  let task, current, legacy;
  try {
    await launch(async ({ desktop, owner, state }) => {
      await pair(desktop, phone, entry, '开启并显示二维码', true);
      await compose(phone).waitFor();
      assert.equal(await phone.getByRole('region', { name: '编程会话' }).count(), 0);
      await pair(desktop, other, entry, '添加手机', limitedPair(owner, { questionLists: ['inbox'] }));
      [current, legacy] = (await state()).devices;
      fullGrant(current);
      assert.equal(await compose(other).count(), 0);
      const oldRow = other.getByRole('listitem').filter({ hasText: '核对清单' });
      await oldRow.getByText('任务问答', { exact: true }).click();
      await oldRow.getByRole('textbox', { name: '输入问题' }).fill('旧浏览器的未发草稿');
      await ask();
      assert.equal(await input.inputValue(), '');
      await input.fill(question);
      await button(row, '发送问题').click();
      await row.getByText(/请在电脑配置可用的工作模型/).waitFor();
      assert.equal(requests.length, 0);
      await owner('PATCH', 'settings', {
        baseUrl: 'http://127.0.0.1:' + mock.address().port + '/v1',
        model: 'fixture', apiKey: randomBytes(24).toString('hex'),
      });
      task = (await owner('GET', 'tasks?status=all')).find(item => item.title === '核对清单');
      await phone.reload();
      await ask();
      assert.equal(await input.inputValue(), question);
      assert.equal(requests.length, 0);
      await row.getByRole('checkbox', { name: /同时发送/ }).check();
      await button(row, '发送问题').click();
      await row.getByText(answer, { exact: true }).waitFor();
      assert.equal(requests.length, 1);
      const payload = JSON.stringify(requests[0]);
      assert.ok(payload.includes(question) && payload.includes('保留这条备注') && payload.includes('核对清单'));
      assert.ok(!/交接文档|已核对|tools|tool_calls/.test(payload));
      assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      console.log('新手机默认可问答和写入，旧手机仅问答，无模型不出站、重开保留草稿、勾选备注后单次发送通过');
    });
    await launch(async ({ owner, state }) => {
      await phone.reload();
      await ask();
      await row.getByText(answer, { exact: true }).waitFor();
      const data = await owner('GET', 'v1/desktop/tasks/' + task.id + '/question');
      assert.equal(data.answers.length, 1);
      assert.equal(data.answers[0].answer, answer);
      assert.equal(requests.length, 1);
      assert.equal(await row.getByRole('checkbox', { name: /同时发送/ }).isChecked(), false);
      console.log('电脑后台重启、手机与桌面原任务找回答案，未重发、未默认勾选备注');
      const topic = await owner('POST', 'topics', { name: '配对后新建的清单' });
      await owner('POST', 'tasks', { title: '新清单的第一条任务', topicId: topic.id });
      await Promise.all([phone.reload(), other.reload()]);
      await button(phone, '配对后新建的清单').click();
      await phone.getByText('新清单的第一条任务', { exact: true }).waitFor();
      await phone.getByText('任务问答', { exact: true }).waitFor();
      await compose(phone).waitFor();
      await other.getByText('电脑已连接 · 仅可查看', { exact: true }).waitFor();
      const after = (await state()).devices;
      assert.equal(after.length, 2);
      fullGrant(after.find(d => d.id === current.id), ['inbox', topic.id]);
      const kept = after.find(d => d.id === legacy.id);
      assert.ok(kept.online && !kept.fullAccess);
      for (const key of ['lists', 'writeLists', 'questionLists', 'sessions']) assert.deepEqual(kept[key], legacy[key]);
      assert.equal(await compose(other).count(), 0);
      assert.doesNotMatch(await other.locator('body').innerText(), /配对后新建的清单|新清单的第一条任务/);
      assert.equal(requests.length, 1);
      console.log('重连后完整访问自动纳入新清单，旧设备不扩权');
      for (let i = 3; i < 38; i++) await owner('POST', 'topics', { name: '清单' + i });
      const last = await owner('POST', 'topics', { name: '最后一张清单' });
      await phone.reload();
      const picker = phone.getByRole('combobox', { name: '切换清单' });
      await picker.selectOption({ label: '最后一张清单' }, { timeout: 30_000 });
      assert.equal(await picker.locator('option').count(), 38);
      const expanded = (await state()).devices.find(item => item.id === current.id);
      assert.ok(expanded.lists.includes(last.id) && expanded.writeLists.includes(last.id) && expanded.questionLists.includes(last.id));
      assert.equal(await button(phone, '下个清单').isDisabled(), true);
      await compose(phone).fill('这份草稿留在最后一张清单');
      await picker.selectOption({ label: '配对后新建的清单' });
      await phone.getByText('新清单的第一条任务', { exact: true }).waitFor();
      assert.equal(await compose(phone).inputValue(), '');
      await picker.selectOption({ label: '最后一张清单' });
      assert.equal(await compose(phone).inputValue(), '这份草稿留在最后一张清单');
      assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      console.log('38 张清单的完整访问、末端按钮和按清单保留草稿通过');
      await owner('POST', 'topics/' + last.id + '/archive', { expectedRevision: last.revision });
      await picker.locator('option').filter({ hasText: '最后一张清单' }).waitFor({ state: 'detached' });
      await picker.selectOption({ label: '配对后新建的清单' });
      await phone.getByText('新清单的第一条任务', { exact: true }).waitFor();
      const active = (await state()).devices.find(item => item.id === current.id);
      assert.ok(active.online && active.fullAccess && active.lists.length === 37 && !active.lists.includes(last.id));
      console.log('在线归档清单，原手机自动更新且仍可访问其他任务');
    });
  } finally { mock.closeAllConnections(); mock.close(); }
}
