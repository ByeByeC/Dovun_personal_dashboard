import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { After, AfterAll, Before, Given, When, Then } from '@cucumber/cucumber';
import { memoryAccessFlags, setMemoryAccessFlags } from '../../server/src/memory-access/flags.ts';
import { purgeMemoryTraces, readMemoryAccessTrace, readMemoryTraceRows } from '../../server/src/memory-access/trace.ts';
import {
  allFactTexts, allWorkMemoryTexts, assertRequestContains, assertRequestLacks, chatRequests, countMemoryReads, factTexts, firstDifference, requestText, stableRequest, TITLE_OF_WORK_MEMORY,
  WORK_MEMORIES,
  lastChatRequest, openWorld, sharedFactKeysIn, startMemoryReadCounter, stopMemoryReadCounter, workMemoryIdsIn, workMemoryTexts,
} from '../support/memory-access.mjs';

// Steps for bdd/memory-access.feature. Only the provider boundary is scripted: production code
// assembles, authorizes and sends every request that is asserted here.

const db = (await import('../../server/src/infrastructure/prisma.ts')).personalStore;

Before(async function () { setMemoryAccessFlags(null); this.world = await openWorld(); this.world.arms.push({ requests: [], memoryReads: 0 }); });
After(async function () { setMemoryAccessFlags(null); await this.world?.close(); });
AfterAll(async () => { await db.$disconnect(); });

const world = (self) => self.world;
const last = (self) => self.world.sends.at(-1);
const workMemoryKey = (id) => TITLE_OF_WORK_MEMORY[id] ?? id;

Given('合成工作区里有三条工作记忆、三十条填充记忆和四条个人事实', async function () { assert.equal(this.world.facts.length, 4); assert.equal(await db.memory.count({ where: { identityId: 'work', status: 'active' } }), 33); });
Given('捕获模型记录每一份实际发送的请求并回复“{}”', function (_reply) { /* the world's default script */ });

// ---- sending -------------------------------------------------------------------------------------
When('我在工作助手里问“{}”', async function (message) {
  const world_ = world(this);
  if (world_.gate) return gatedSend(this, message);
  const sent = await world_.chat({ message });
  assert.equal(sent.status, 200, '工作助手应当接受这条消息');
  assert.ok(sent.runId, '应当产生一次运行');
  world_.sends.push({ message, conversationId: sent.conversationId, runId: sent.runId, requests: sent.requests, events: sent.events });
  await settled(this, sent.runId);
});
/** With a gated capture model the reply is held back on purpose: send, wait for the hanging request, do not wait for the stream. */
async function gatedSend(self, message) {
  const world_ = world(self);
  const pending = world_.chat({ message });
  const send = { message, conversationId: undefined, runId: undefined, requests: [], pending };
  world_.sends.push(send);
  for (let tick = 0; tick < 500 && world_.capture.chatRequests().length < 2; tick += 1) await sleep(10);
  assert.equal(world_.capture.chatRequests().length, 2, '第二轮请求应当已经发出并挂起');
  const run = await db.agentRun.findFirstOrThrow({ where: { state: { in: ['queued', 'running'] } }, orderBy: { createdAt: 'desc' } });
  send.runId = run.id;
  send.conversationId = run.conversationId;
  pending.then((sent) => { send.requests = sent.requests; send.status = sent.status; });
}
When('我在学习助手里问“{}”', async function (message) {
  const sent = await world(this).chat({ message, identityId: 'study' });
  assert.equal(sent.status, 200, '学习助手应当接受这条消息');
  assert.ok(sent.runId, '应当产生一次运行');
  world(this).sends.push({ message, conversationId: sent.conversationId, runId: sent.runId, requests: sent.requests, events: sent.events });
  await settled(this, sent.runId);
});
When('我在个人助手里问“{}”', async function (question) {
  const sent = await world(this).personal(question);
  assert.equal(sent.drained, true, '个人助手应当处理完这一轮');
  world(this).sends.push({ message: question, requests: sent.requests, seq: sent.seq });
});
When('我在同一段对话里说“{}”', async function (message) {
  const conversationId = world(this).sends.at(-1).conversationId;
  assert.ok(conversationId, '上一轮应当在一段对话里');
  const sent = await world(this).chat({ message, conversationId });
  assert.equal(sent.status, 200, '工作助手应当接受这条消息');
  world(this).sends.push({ message, conversationId: sent.conversationId, runId: sent.runId, requests: sent.requests, events: sent.events });
  await settled(this, sent.runId);
});
When('我新开一段工作助手对话并问“{}”', async function (message) {
  const arm = world(this).arms.at(-1);
  const run = arm ? () => world(this).chat({ message }) : null;
  const send = () => world(this).chat({ message });
  const sent = arm ? await count(() => send(), arm) : await send();
  assert.equal(sent.status, 200, '工作助手应当接受这条消息');
  world(this).sends.push({ message, conversationId: sent.conversationId, runId: sent.runId, requests: sent.requests, events: sent.events });
  await settled(this, sent.runId);
  if (arm) arm.requests.push(...chatRequests(sent.requests).map(stableRequest));
});
async function count(send, arm) {
  startMemoryReadCounter(arm);
  try { return await send(); } finally { stopMemoryReadCounter(); }
}

/** Wait until the run leaves its active states; the route already streamed it to completion. */
async function settled(self, runId) {
  if (!runId) return;
  for (let tick = 0; tick < 200; tick += 1) {
    const run = await db.agentRun.findUnique({ where: { id: runId }, select: { state: true } });
    if (run && !['queued', 'running'].includes(run.state)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`运行 ${runId} 没有结束`);
}

// ---- stage 1: observation ------------------------------------------------------------------------
Then('召回观测处于关闭状态', function () { assert.equal(memoryAccessFlags().diagnostics, false); assert.equal(memoryAccessFlags().shadow, false); });
Given('开启召回观测', function () { setMemoryAccessFlags({ ...memoryAccessFlags(), diagnostics: true }); world(this).arms.push({ requests: [], memoryReads: 0 }); });
Given('关闭召回观测', function () { setMemoryAccessFlags({ ...memoryAccessFlags(), diagnostics: false }); });
Given('开启召回观测和影子评测', function () { setMemoryAccessFlags({ ...memoryAccessFlags(), diagnostics: true, shadow: true }); });

Then('这次运行没有留下召回证据', async function () {
  const runId = last(this).runId;
  assert.deepEqual(await readMemoryTraceRows(runId), [], '关闭时不应写入任何证据');
  assert.deepEqual(await readMemoryAccessTrace(runId), { evidence: 'unknown', runId });
});
Then(/^(?:读取它的证据|读取)时没有查询记忆表$/, async function () {
  const runId = last(this).runId;
  assert.equal(await countMemoryReads(() => readMemoryAccessTrace(runId)), 0, '读取证据不应查询记忆表');
});

const stage = (trace, name) => (name === '已选' ? trace.selected : trace.attempts[0]?.[name === '装入请求' ? 'loaded' : 'sent']);
Then('这次运行有已选、装入请求、提交给模型三个阶段的证据', async function () {
  const trace = await readMemoryAccessTrace(last(this).runId);
  assert.equal(trace.evidence, 'recorded', '应当有证据');
  assert.ok(trace.selected, '缺少已选证据');
  assert.equal(trace.attempts.length, 1, '一次模型调用对应一组证据');
  assert.ok(trace.attempts[0].loaded, '缺少装入请求证据');
  assert.ok(trace.attempts[0].sent, '缺少提交给模型证据');
});
Then('三个阶段按同一次运行、同一次尝试关联', async function () {
  const runId = last(this).runId;
  const trace = await readMemoryAccessTrace(runId);
  const run = await db.agentRun.findUniqueOrThrow({ where: { id: runId } });
  const { selected, attempts: [attempt] } = trace;
  for (const record of [selected, attempt.loaded, attempt.sent]) {
    assert.equal(record.runId, runId);
    assert.equal(record.turnId, run.sourceUserMessageId);
    assert.equal(record.attemptId, attempt.attemptId);
    assert.equal(record.round, 0);
    assert.equal(record.policyVersion, selected.policyVersion);
    assert.match(record.policyVersion, /^work-recall@\d{4}-\d{2}-\d{2}\+c\.[0-9a-f]{8}$/);
  }
});
Then('已选证据列出常驻的「{}」和相关记忆「{}」', async function (coreKey, recallKey) {
  const { selected } = await readMemoryAccessTrace(last(this).runId);
  const of = (placement) => selected.items.filter((item) => item.placement === placement).map((item) => workMemoryKey(item.id)).sort();
  assert.deepEqual(of('core'), [coreKey]);
  assert.deepEqual(of('recall'), [recallKey]);
  assert.ok(selected.items.every((item) => item.revision === 1 && item.source === 'work-memory'));
});
Then('提交给模型的证据列出工作记忆「{}」「{}」和共享事实「{}」「{}」', async function (first, second, factA, factB) {
  const { attempts: [attempt] } = await readMemoryAccessTrace(last(this).runId);
  const sent = attempt.sent.items;
  assert.deepEqual(sent.filter((item) => item.source === 'work-memory').map((item) => workMemoryKey(item.id)).sort(), [first, second].sort());
  const keys = sent.filter((item) => item.source === 'personal-fact').map((item) => world(this).facts.find((fact) => fact.id === item.id)?.key).sort();
  assert.deepEqual(keys, [factA, factB].sort());
  assert.ok(sent.every((item) => item.revision === 1), '记录的是读取当时的版本');
  // The evidence must describe the request that was actually sent.
  const request = lastChatRequest(last(this));
  assert.deepEqual(workMemoryIdsIn(request).map(workMemoryKey).sort(), [first, second].sort());
  assert.deepEqual(sharedFactKeysIn(world(this), request).sort(), [factA, factB].sort());
});
Then('证据里没有提交给模型的共享事实「{}」「{}」', async function (factA, factB) {
  const { attempts: [attempt] } = await readMemoryAccessTrace(last(this).runId);
  const keys = attempt.sent.items.filter((item) => item.source === 'personal-fact').map((item) => world(this).facts.find((fact) => fact.id === item.id)?.key);
  assert.ok(!keys.includes(factA) && !keys.includes(factB), '越权的 ID 不应被记录');
});

Then('留下的召回证据不包含我的问题、任何记忆正文和整份请求', async function () {
  const rows = await readMemoryTraceRows(last(this).runId);
  assert.ok(rows.length >= 3, '三个阶段都应有记录');
  const stored = JSON.stringify(rows);
  // The file on disk holds exactly these rows: one JSON object per line, nothing else.
  const { readFileSync } = await import('node:fs');
  const { memoryAccessDir } = await import('../../server/src/memory-access/store.ts');
  const lines = readFileSync(`${memoryAccessDir()}/traces.jsonl`, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(lines.map((line) => JSON.parse(line)).filter((line) => line.runId === last(this).runId), rows);
  const request = lastChatRequest(last(this));
  const forbidden = [last(this).message, ...allWorkMemoryTexts(), ...allFactTexts(), '【常驻记忆】', '【相关记忆】', '用户明确共享的长期事实', '服务端当前时间', ...request.messages.map((item) => String(item.content)).filter((text) => text.length > 40)];
  for (const text of forbidden) assert.ok(!stored.includes(text), `证据不应保存：${text.slice(0, 30)}`);
});
Then('只包含允许的字段', async function () {
  const rows = await readMemoryTraceRows(last(this).runId);
  const columns = ['id', 'runId', 'turnId', 'round', 'attemptId', 'stage', 'identityId', 'policyVersion', 'items', 'trimmed', 'dropped', 'skipped', 'candidates', 'workspaceId', 'timelineId', 'createdAt', 'expiresAt'];
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), [...columns].sort());
    const items = { items: row.items };
    for (const item of row.items) assert.ok(Object.keys(item).every((key) => ['id', 'revision', 'source', 'placement', 'clipped'].includes(key)), `出现未允许的字段：${Object.keys(item).join(',')}`);
    for (const item of row.trimmed) assert.deepEqual(Object.keys(item).sort(), ['id', 'reason', 'revision']);
    assert.deepEqual(row.items.filter((item) => item.placement === 'index').map((item) => 'clipped' in item), row.items.filter((item) => item.placement === 'index').map(() => false));
  }
});

Then('已选证据为每条没进请求的范围内记忆给出裁剪原因', async function () {
  const { selected } = await readMemoryAccessTrace(last(this).runId);
  const request = lastChatRequest(last(this));
  const inRequest = new Set(workMemoryIdsIn(request));
  const scope = await db.memory.findMany({ where: { identityId: 'work', status: 'active', topicId: null }, select: { id: true } });
  const missing = scope.map((row) => row.id).filter((id) => !inRequest.has(id)).sort();
  const reasons = ['core_budget', 'recall_budget', 'top_k', 'score_floor', 'below_gate', 'index_budget', 'trivial'];
  assert.deepEqual(selected.trimmed.map((item) => item.id).sort(), missing, '每条没进请求的记忆恰好有一条裁剪原因');
  assert.ok(selected.trimmed.every((item) => reasons.includes(item.reason)));
  assert.equal(selected.candidates, scope.length);
  assert.ok(selected.trimmed.some((item) => item.reason === 'recall_budget'), '预算装不下是这里的主要原因');
  assert.ok(selected.trimmed.some((item) => ['top_k', 'score_floor'].includes(item.reason)));
  assert.equal(selected.items.find((item) => item.placement === 'recall')?.clipped, true, '长正文的条目标记为被截断');
});
Then('提交给模型的证据列出同样的裁剪原因', async function () {
  const trace = await readMemoryAccessTrace(last(this).runId);
  assert.deepEqual(trace.attempts[0].sent.trimmed, trace.selected.trimmed);
  assert.equal(trace.attempts[0].sent.items.filter((item) => item.source === 'work-memory').length, lastChatRequest(last(this)).messages[0].content.split('\n').filter((line) => /^- id=/.test(line)).length);
});

Then('关闭和开启两次捕获的请求逐字节相同', function () {
  const [off, on] = world(this).arms;
  assert.equal(off.requests.length, 2); assert.equal(on.requests.length, 2);
  const difference = firstDifference(on.requests, off.requests);
  assert.equal(difference.at, JSON.stringify(off.requests).length, `请求出现差异：${JSON.stringify(difference)}`);
});
Then('两次的模型调用次数相同', function () {
  const [off, on] = world(this).arms;
  assert.equal(on.requests.length, off.requests.length);
  assert.equal(world(this).capture.requests.filter((item) => item.stream).length, on.requests.length + off.requests.length, '两次合计没有多出模型调用');
});
Then('两次运行期间记忆表的读取次数相同', function () {
  const [off, on] = world(this).arms;
  assert.ok(off.memoryReads > 0, '关闭时工作助手本来就会读记忆表');
  assert.equal(on.memoryReads, off.memoryReads);
});

Then('证据到期后被清理', async function () {
  assert.ok((await readMemoryTraceRows(last(this).runId)).length >= 3);
  await purgeMemoryTraces(new Date(Date.now() + 8 * 24 * 3_600_000));
});
Then('这次运行的证据是 unknown', async function () {
  assert.deepEqual(await readMemoryAccessTrace(last(this).runId), { evidence: 'unknown', runId: last(this).runId });
});

// ---- stage 2: the shared entry -------------------------------------------------------------------
// Evidence of the study assistant (runs.ts) and the personal assistant (its own runtime).
const personalTask = (self) => db.personalRuntimeTask.findUniqueOrThrow({ where: { timelineId_originSeq: { timelineId: world(self).timelineId, originSeq: last(self).seq } } });
const personalTrace = async (self) => readMemoryAccessTrace((await personalTask(self)).id);
Then('这次运行有提交给模型的证据，身份是学习', async function () {
  const trace = await readMemoryAccessTrace(last(this).runId);
  assert.equal(trace.evidence, 'recorded', '应当有证据');
  assert.equal(trace.identityId, 'study');
  assert.match(trace.policyVersion, /^shared-facts@\d{4}-\d{2}-\d{2}$/);
  assert.equal(trace.attempts.length, 1);
  assert.ok(trace.attempts[0].sent, '缺少提交给模型证据');
});
Then('提交给模型的证据列出共享事实「{}」「{}」', async function (factA, factB) {
  const { attempts: [{ sent }] } = await readMemoryAccessTrace(last(this).runId);
  assert.deepEqual(sent.items.filter((item) => item.source === 'work-memory'), [], '学习助手没有工作记忆');
  assert.deepEqual(sent.items.map((item) => world(this).facts.find((fact) => fact.id === item.id)?.key).sort(), [factA, factB].sort());
  // 证据必须描述实际发出的那份请求。
  assert.deepEqual(sharedFactKeysIn(world(this), lastChatRequest(last(this))).sort(), [factA, factB].sort());
});
Then('没有已选证据', async function () { assert.equal((await readMemoryAccessTrace(last(this).runId)).selected, null); });
Then('这次个人运行有已选、装入请求、提交给模型三个阶段的证据', async function () {
  const trace = await personalTrace(this);
  assert.equal(trace.evidence, 'recorded', '应当有证据');
  assert.equal(trace.identityId, 'personal');
  assert.match(trace.policyVersion, /^personal-facts@\d{4}-\d{2}-\d{2}$/);
  assert.ok(trace.selected?.items.length >= 1, '缺少已选证据');
  assert.ok(trace.attempts[0]?.loaded, '缺少装入请求证据');
  assert.ok(trace.attempts[0]?.sent, '缺少提交给模型证据');
});
Then('三个阶段按同一次处理关联，带这条时间线', async function () {
  const trace = await personalTrace(this);
  const task = await personalTask(this);
  const runs = await db.personalRuntimeRun.findMany({ where: { taskId: task.id }, orderBy: { attempt: 'desc' } });
  const { selected, attempts: [attempt] } = trace;
  for (const record of [selected, attempt.loaded, attempt.sent]) {
    assert.equal(record.runId, task.id);
    assert.equal(record.attemptId, runs[0].id);
    assert.equal(record.round, runs[0].attempt);
    assert.equal(record.turnId, `${world(this).timelineId}:${last(this).seq}`);
    assert.equal(record.timelineId, world(this).timelineId);
    assert.ok(record.items.every((item) => item.source === 'personal-fact' && item.placement === 'fact'));
  }
});
Then('提交给模型的证据和个人请求里实际出现的事实一致', async function () {
  const { attempts: [{ sent }] } = await personalTrace(this);
  const text = requestText(lastChatRequest(last(this)));
  const inRequest = world(this).facts.filter((fact) => text.includes(fact.content)).map((fact) => fact.key).sort();
  assert.ok(inRequest.length >= 1, '个人请求里应当有个人事实');
  assert.deepEqual(sent.items.map((item) => world(this).facts.find((fact) => fact.id === item.id)?.key).sort(), inRequest);
});
const requestOf = (self) => lastChatRequest(last(self));

Then('实际发送的请求含工作记忆「{}」「{}」', function (first, second) {
  const request = requestOf(this);
  assert.deepEqual(workMemoryIdsIn(request), [first, second].map((title) => workMemoryIdByTitle(this, title)));
  assertRequestContains(request, workMemoryTexts(workMemoryKeyOf(this, first), workMemoryKeyOf(this, second)));
});
/** Same identity, not recalled: the body is out. Its title may still be listed in the recall index. */
Then('不含工作记忆「{}」的正文', function (title) {
  const memory = WORK_MEMORY_BY_TITLE[title];
  assert.ok(memory, `没有工作记忆「${title}」`);
  assert.ok(!requestText(requestOf(this)).includes(memory.content), `请求不应含工作记忆「${title}」的正文`);
  assert.ok(!workMemoryIdsIn(requestOf(this)).includes(memory.id), `「${title}」不应以正文条目出现`);
});
function assertSharedFacts(self, factA, factB) {
  const keys = sharedFactKeysIn(world(self), requestOf(self));
  assert.deepEqual([...keys].sort(), [factA, factB].sort(), '共享事实按授权出现');
  assertRequestContains(requestOf(self), factTexts(factA, factB));
}
Then('含共享事实「{}」「{}」', function (factA, factB) { assertSharedFacts(this, factA, factB); });
Then('实际发送的请求含共享事实「{}」「{}」', function (factA, factB) { assertSharedFacts(this, factA, factB); });
Then('不含共享事实「{}」「{}」', function (factA, factB) {
  assert.deepEqual(sharedFactKeysIn(world(this), requestOf(this)).filter((key) => key === factA || key === factB), []);
  assertRequestLacks(requestOf(this), factTexts(factA, factB));
});
Then('不含工作记忆「{}」', function (title) {
  assert.ok(!workMemoryIdsIn(requestOf(this)).includes(workMemoryIdByTitle(this, title)), `请求不应含工作记忆「${title}」`);
  assertRequestLacks(requestOf(this), workMemoryTexts(workMemoryKeyOf(this, title)));
});
Then('不含三条工作记忆', function () { assertRequestLacks(requestOf(this), allWorkMemoryTexts()); });
Then('请求里没有学习域概况和当前主题的学习简报', function () { assertRequestLacks(requestOf(this), ['【学习域概况】', '【当前主题】', '【当前主题已保存的学习简报】']); });
Then('请求里没有常驻记忆和相关记忆两个段落', function () { assertRequestLacks(requestOf(this), ['【常驻记忆】', '【相关记忆】']); });
Then('实际发送的请求含个人事实「{}」「{}」「{}」', function (factA, factB, factC) {
  const request = lastChatRequest(last(this));
  const text = requestText(request);
  for (const key of [factA, factB, factC]) assert.ok(text.includes(world(this).fact(key).content), `个人助手的请求应含「${key}」`);
  assert.equal(request.tools.length, 0, '个人助手不带工具');
});
const WORK_MEMORY_BY_TITLE = Object.fromEntries(Object.values(WORK_MEMORIES).map((memory) => [memory.title, memory]));
const workMemoryKeyOf = (self, title) => Object.keys(WORK_MEMORIES).find((key) => WORK_MEMORIES[key].title === title);
const workMemoryIdByTitle = (self, title) => { assert.ok(WORK_MEMORY_BY_TITLE[title], `没有工作记忆「${title}」`); return WORK_MEMORY_BY_TITLE[title].id; };

// The model tries to widen its reach through tool arguments; production code must ignore every one of them.
Given('捕获模型调用 memory_read：按编号读未共享的个人事实，再指定全部清单搜索“{}”', function (query) {
  const world_ = world(this);
  world_.capture.setScript(() => {
    const round = world_.capture.chatRequests().length;
    if (round === 1) return { toolCalls: [{ id: 'call_load', name: 'load_tools', arguments: { groups: ['memory'] } }] };
    if (round === 2) return { toolCalls: [
      { id: 'call_read', name: 'memory_read', arguments: { action: 'read', memoryId: world_.fact('private').id, identityId: 'personal', audience: 'personal' } },
      { id: 'call_search', name: 'memory_read', arguments: { action: 'search', scope: 'all', q: query, identityId: 'personal' } },
    ] };
    return { text: '收到。' };
  });
});
Then('工具结果里没有「{}」和「{}」的正文', function (factA, factB) {
  const results = toolResults(requestOf(this));
  const read = results.find((item) => item.toolCallId === 'call_read');
  assert.ok(read, '应当有按编号读取的结果');
  assert.equal(read.success, false);
  assert.equal(read.code, 'NOT_FOUND');
  assertRequestLacks(requestOf(this), factTexts(factA, factB));
});
Then('搜索结果只有工作助手的记忆', async function () {
  const results = toolResults(requestOf(this));
  const search = results.find((item) => item.toolCallId === 'call_search');
  assert.ok(search?.success, '搜索应当成功');
  assert.ok(search.data.matches.length > 0, '应当搜到工作记忆');
  for (const match of search.data.matches) {
    const row = await db.memory.findUnique({ where: { id: match.id } });
    assert.equal(row?.identityId, 'work', `搜索结果里出现了其他身份的记忆：${match.id}`);
  }
  // Nothing a tool returned carries a personal fact, whether or not it was shared with the work assistant.
  const returned = JSON.stringify(results);
  for (const fact of world(this).facts) assert.ok(!returned.includes(fact.content), `工具结果里出现了个人事实「${fact.key}」`);
});
function toolResults(request) {
  return request.messages.filter((message) => message.role === 'tool').map((message) => ({ ...JSON.parse(String(message.content)), toolCallId: message.tool_call_id }));
}

// Share → send → revoke → resume: nothing that is sent afterwards may carry the revoked fact.
Given('捕获模型第一轮调用 get_time，之后的回复挂起等待', function () {
  const world_ = world(this);
  let release;
  world_.gate = { released: new Promise((resolve) => { release = resolve; }), release: () => release() };
  world_.capture.setScript(() => {
    if (world_.capture.chatRequests().length === 1) return { toolCalls: [{ id: 'call_time', name: 'get_time', arguments: {} }] };
    return world_.gate.released.then(() => ({ text: '继续完成。' }));
  });
});
When('个人事实「{}」被退役', async function (key) {
  const fact = world(this).fact(key);
  const response = await world(this).personalPost('/api/personal/facts', { requestKey: randomUUID(), action: 'retire', memoryId: fact.id, revision: fact.revision });
  assert.equal(response.status, 200, `退役失败：${response.text}`);
  assert.equal(await world(this).drainPersonal(), true, '退役应当被处理');
  assert.equal((await db.memory.findUniqueOrThrow({ where: { id: fact.id } })).status, 'retired');
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Opt-in diagnostics: with a marker file at /tmp/sml-debug-on, write the last send's run and events. */
async function debugDump(self, name, extra = () => ({})) {
  if (!existsSync('/tmp/sml-debug-on')) return;
  const run = await db.agentRun.findUnique({ where: { id: last(self).runId }, select: { state: true, pauseReason: true, errorCode: true, errorMessage: true, cursorJson: true } });
  mkdirSync('/tmp/sml-debug', { recursive: true });
  writeFileSync(`/tmp/sml-debug/${name}.json`, JSON.stringify({ run, events: last(self).events, ...extra(run) }, null, 1));
}

// The same recovery a process restart performs: the lease is allowed to look expired and the real
// scheduler tick pauses the run; the dead process's in-flight call then settles against lost-lease guards.
When('这段运行像服务重启后一样被中断', async function () {
  const runId = last(this).runId;
  assert.equal(world(this).capture.chatRequests().length, 2, '第二轮请求已经发出并挂起');
  await db.agentRun.update({ where: { id: runId }, data: { leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() } });
  const { checkAgentRuns } = await import('../../server/src/agent/runs.ts');
  await checkAgentRuns();
  const paused = await db.agentRun.findUniqueOrThrow({ where: { id: runId } });
  assert.equal(paused.state, 'paused');
  assert.equal(paused.pauseReason, 'interrupted');
  world(this).gate.release();
  await last(this).pending;
  await sleep(150);
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).state, 'paused', '失去租约的在途调用不能改写运行状态');
  world(this).capture.setScript(() => ({ text: '收到。' }));
});
Then('继续它之后没有任何请求出站', async function () {
  const runId = last(this).runId;
  const before = world(this).capture.requests.length;
  const response = await world(this).post(`/api/agent/runs/${runId}/resume`);
  assert.equal(response.status, 200, `继续失败：${response.text}`);
  await settled(this, runId);
  assert.equal(world(this).capture.requests.length, before, '继续之后不应有任何请求出站');
});
Then('这次运行以“{}”结束', async function (message) {
  const run = await db.agentRun.findUniqueOrThrow({ where: { id: last(this).runId } });
  assert.equal(run.state, 'failed');
  assert.equal(run.errorCode, 'SHARED_REFERENCE_CHANGED');
  assert.ok(String(run.errorMessage).includes(message), run.errorMessage);
});
Then('新的实际请求含共享事实「{}」，不含「{}」', function (kept, gone) {
  const keys = sharedFactKeysIn(world(this), requestOf(this));
  assert.ok(keys.includes(kept), `应含「${kept}」`);
  assert.ok(!keys.includes(gone), `不应含「${gone}」`);
  assertRequestLacks(requestOf(this), factTexts(gone));
});
Then('到此刻的实际请求含共享事实「{}」', function (key) {
  const requests = world(this).capture.chatRequests();
  assert.ok(requests.length >= 2);
  for (const request of requests) assert.ok(sharedFactKeysIn(world(this), request).includes(key), '中断前的请求含该事实');
});

Then('这一轮对话不进入自动提炼，提炼读不到它', async function () {
  const run = await db.agentRun.findUniqueOrThrow({ where: { id: last(this).runId } });
  const turn = await db.autoMemoryTurn.findUnique({ where: { id: run.sourceUserMessageId } });
  assert.ok(turn, '工作助手会为这一轮建立提炼记录');
  assert.equal(turn.status, 'failed', '带共享事实的一轮不进入提炼');
  const { readTurnSource } = await import('../../server/src/application/conversation-evidence.ts');
  assert.equal(await readTurnSource(db, turn.id), null);
});

