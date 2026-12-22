import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { After, AfterAll, BeforeAll, Given, When, Then } from '@cucumber/cucumber';
import { ModelAdapter } from '../../server/src/agent.ts';
import { personalPath } from '../../client/src/components/personal/personal-contract.ts';
import { db, openTurnRenderer, ownerSession, pairMac, processTurn } from '../support/personal.mjs';

let renderer;
BeforeAll({ timeout: 30_000 }, async () => { renderer = await openTurnRenderer(); });
AfterAll(async () => {
  try { await renderer?.close(); } finally { await db.$disconnect(); }
});

async function startChat(project, name) {
  this.owner = await ownerSession();
  this.mac = await pairMac(this.owner, project, name);
  assert.deepEqual(await this.mac.lease(), []);
  this.personal = (route, body) => this.owner(personalPath(route, this.mac.timelineId), body);
}

Given('合成 Mac 在线并共享了项目“{}”', async function (project) { await startChat.call(this, project); });
Given('名为“{}”的合成 Mac 在线并共享了项目“{}”', async function (name, project) {
  await startChat.call(this, project, name);
});

When('我在个人助手里发送“{}”', async function (question) {
  this.question = question;
  this.sendBody = { question, requestKey: randomUUID() };
  const accepted = await this.personal('/send', this.sendBody);
  this.taskId = accepted.taskId;
  this.seq = accepted.seq;
  await processTurn(this.mac.timelineId, this.model);
});

Given('模型按普通聊天回答', function () {
  provider(this, { kind: 'chat' }, '这是普通聊天。');
});

Then('这一轮是已完成的普通聊天，没有读取任务', async function () {
  const turn = await this.personal('/turns/' + this.seq);
  assert.equal(turn.activity.state, 'completed');
  assert.equal(turn.kind, 'chat');
  assert.equal(turn.answer, this.reply);
  assert.equal(turn.grant, undefined);
  const row = renderer.render(turn);
  assert.equal(row.textContent.includes('读取当前 Git 分支'), false);
  assert.equal(Array.from(row.getElementsByTagName('*')).some(el => el.hasAttribute('data-approval-id')), false);
  assert.equal(await db.personalDeviceRead.count({ where: { seq: this.seq } }), 0);
  assert.equal(await db.nodeJob.count({ where: { nodeId: this.mac.id, kind: 'personal_read' } }), 0);
  assert.deepEqual(await this.mac.lease(), []);
});

Given('模型按个人助手收到的能力说明生成示例答复', function () {
  this.model = {
    async personalTurn() {
      return { contextWindow: null, decide: async () => ({ kind: 'chat' }), async *stream(messages) {
        const instructions = messages[0].content;
        if (instructions.includes('read_app_knowledge')) {
          yield { text: '<tool_call>read_app_knowledge</tool_call>' };
        } else if (instructions.includes('不读取 Git 分支') && instructions.includes('确认交办') && instructions.includes('记忆')) {
          yield { text: '我可以记住个人偏好，并在已授权的工作区里交办。授权不读取 Git 分支。' };
        } else {
          yield { text: '我能帮忙。' };
        }
      } };
    },
  };
  this.discovery = [];
  const discovery = this.discovery;
  db.$on('query', event => {
    if (/SELECT.*FROM .*PersonalProjectDirectory/is.test(event.query)) discovery.push(event.query);
  });
});

Then('原轮说明在已授权工作区交办，不承诺读取分支', async function () {
  const turn = await this.personal('/originals/' + this.seq);
  assert.equal(turn.kind, 'chat');
  assert.equal(turn.status, 'completed');
  const text = renderer.render(turn).textContent;
  for (const phrase of ['个人偏好', '已授权的工作区', '不读取 Git 分支']) assert.ok(text.includes(phrase), text);
  assert.equal(text.includes('查共享项目的当前 Git 分支'), false);
  assert.equal(text.includes('你提出读取请求并批准后'), false);
  assert.deepEqual(this.discovery, []);
  assert.equal(turn.grant, undefined);
  assert.equal(await db.personalDeviceRead.count({ where: { seq: this.seq } }), 0);
  assert.equal(await db.nodeJob.count({ where: { nodeId: this.mac.id, kind: 'personal_read' } }), 0);
});

// Only the provider boundary is scripted. Production code builds and validates both requests.
After(function () { if (this.restoreFetch) this.restoreFetch(); });
function provider(world, decision, reply = '我们可以聊春天的花。') {
  const original = globalThis.fetch;
  world.restoreFetch = () => { globalThis.fetch = original; };
  world.reply = reply;
  world.requests = [];
  world.model = new ModelAdapter({ async credentials(identity) {
    assert.equal(identity, 'personal');
    return { baseUrl: 'https://fixture.invalid/v1', model: 'fake-personal', apiKey: 'fixture' };
  } });
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://fixture.invalid/v1/chat/completions');
    const payload = JSON.parse(init.body);
    assert.equal(payload.tools, undefined);
    world.requests.push(payload);
    if (payload.stream === false && typeof decision === 'function') return decision(payload, init.signal);
    if (payload.stream === false) return new Response(JSON.stringify({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(
        payload.messages.at(-1).content.includes('换个话题') ? { kind: 'chat' } : decision) } }],
    }));
    return new Response('data: ' + JSON.stringify({ choices: [{
      index: 0, delta: { content: reply }, finish_reason: 'stop',
    }] }) + '\n\n');
  };
}

Given('模型提议读取该项目在“{}”的分支', async function (device) {
  this.other = await pairMac(this.owner, this.mac.projectName, '另一台', device === 'Mac' ? 'win32' : 'darwin');
  assert.deepEqual(await this.other.lease(), []);
  provider(this, { kind: 'read_branch', request: '帮我查一下', project: this.mac.projectName, device });
});

Given('独立意图判断返回“{}”', function (failure) {
  provider(this, async (_request, signal) => {
    if (failure === '截断') return new Response('{"choices":[{"message":{"role":"assistant","content":"');
    if (failure === '超时') return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
      content: JSON.stringify({ kind: 'execute', project: this.mac.projectName, command: 'git status' }) } }] });
  }, '这次没有取得回退样本的分支读取结果。');
});

Then('普通回复只走一次流式请求，没有读取任务', async function () {
  assert.deepEqual(this.requests.map(r => [r.stream, r.model, r.messages.at(-1).content]), [
    [true, 'fake-personal', this.question],
  ]);
  const turn = await this.personal('/turns/' + this.seq);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.kind, 'chat');
  assert.equal(turn.answer, '这次没有取得回退样本的分支读取结果。');
  assert.equal(turn.grant, undefined);
  assert.equal(await db.nodeJob.count({ where: { nodeId: this.mac.id, kind: 'personal_read' } }), 0);
  assert.deepEqual(await this.mac.lease(), []);
});

Given('模型回答带有协议示例和图片的说明', function () {
  this.literal = '示例中的代码是 `<tool_call>read()</tool_call>`。![插图](https://fixture.invalid/pic) 后文仍是说明。';
  provider(this, { kind: 'chat' }, this.literal);
});

Then('原轮保留完整说明，展示文字且未加载远程图片', async function () {
  const original = await this.personal('/originals/' + this.seq);
  assert.equal(original.answer, this.literal);
  assert.equal(original.kind, 'chat');
  assert.equal(original.grant, undefined);
  const row = renderer.render(original);
  assert.ok(row.textContent.includes('<tool_call>read()</tool_call>'));
  assert.ok(row.textContent.includes('后文仍是说明'));
  assert.equal(row.getElementsByTagName('img').length, 0);
  assert.equal(row.getElementsByTagName('tool_call').length, 0);
  assert.equal(await db.nodeJob.count({ where: { nodeId: this.mac.id } }), 0);
});

Then('两台电脑都没有读取任务，原轮是普通聊天', async function () {
  const turn = await this.personal('/turns/' + this.seq);
  assert.equal(turn.activity.state, 'completed');
  assert.equal(turn.kind, 'chat');
  assert.equal(turn.answer, '我们可以聊春天的花。');
  assert.equal(turn.grant, undefined);
  assert.deepEqual(await this.mac.lease(), []);
  assert.deepEqual(await this.other.lease(), []);
  assert.equal(await db.nodeJob.count({ where: { kind: 'personal_read' } }), 0);
  assert.equal(await db.personalDeviceRead.count({ where: { seq: this.seq } }), 0);
});

Given('上一轮只是讨论查分支的说法和这台 Mac 的项目名', async function () {
  const previous = '我们说的项目叫' + this.mac.projectName + '，在' + this.mac.name + '上。刚才只是在举“帮我查一下”的例子。';
  const ref = { kind: 'read_branch', request: '帮我查一下', project: this.mac.projectName, device: this.mac.name };
  provider(this, async payload => {
    const current = payload.messages.at(-1).content;
    if (current !== previous) {
      const { recent } = JSON.parse(payload.messages[1].content);
      assert.ok(recent.includes(previous));
    }
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
      content: JSON.stringify(current === previous ? { kind: 'chat' } : ref) } }] });
  }, '刚才讨论的项目是' + this.mac.projectName + '。');
  const initial = await this.personal('/send', { question: previous, requestKey: randomUUID() });
  await processTurn(this.mac.timelineId, this.model);
  assert.equal((await this.personal('/turns/' + initial.seq)).kind, 'chat');
});

Then('本轮只回答项目名，没有申请授权', async function () {
  const turn = await this.personal('/turns/' + this.seq);
  assert.equal(turn.kind, 'chat');
  assert.equal(turn.answer, '刚才讨论的项目是' + this.mac.projectName + '。');
  assert.equal(turn.grant, undefined);
  assert.equal(await db.personalDeviceRead.count({ where: { runtimeTaskId: this.taskId } }), 0);
  assert.deepEqual(await this.mac.lease(), []);
});

Given('同项目另一台设备是 Windows，模型漏掉了我指定的电脑', async function () {
  this.other = await pairMac(this.owner, this.mac.projectName, '书桌小白', 'win32');
  await this.other.lease();
  provider(this, { kind: 'read_branch', request: '帮我查一下', project: this.mac.projectName, device: null });
});
