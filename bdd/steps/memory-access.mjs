import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { After, AfterAll, Before, Given, When, Then } from '@cucumber/cucumber';
import { memoryAccessFlags, setMemoryAccessFlags } from '../../server/src/memory-access/flags.ts';
import { disableAdjustment, listAdjustments, listPending, rollbackAdjustment } from '../../server/src/memory-access/adjustment.ts';
import { readShadowRecords } from '../../server/src/memory-access/shadow.ts';
import { purgeMemoryTraces, readMemoryAccessTrace, readMemoryTraceRows } from '../../server/src/memory-access/trace.ts';
import {
  allFactTexts, allWorkMemoryTexts, assertRequestContains, assertRequestLacks, chatRequests, countMemoryReads, factTexts, firstDifference, requestText, stableRequest, TITLE_OF_WORK_MEMORY,
  PERSONAL_FACTS, WORK_MEMORIES,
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
Given('关闭召回观测和影子评测', function () { setMemoryAccessFlags({ ...memoryAccessFlags(), diagnostics: false, shadow: false }); });

Then('问项目自己的连接主数据库文件在哪，状态目录就在它旁边', async function () {
  // Ask the database itself, not the store's arithmetic: PRAGMA database_list names the main file.
  const [main] = await db.$queryRawUnsafe('PRAGMA database_list');
  const { memoryAccessDir } = await import('../../server/src/memory-access/store.ts');
  assert.equal(main.name, 'main');
  assert.ok(main.file && isAbsolute(main.file), `主数据库应当是一个磁盘上的文件：${main.file}`);
  assert.equal(memoryAccessDir(), join(dirname(main.file), 'memory-access', basename(main.file)));
});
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
  const columns = ['id', 'runId', 'turnId', 'round', 'attemptId', 'stage', 'identityId', 'policyVersion', 'items', 'trimmed', 'dropped', 'skipped', 'candidates', 'verified', 'withheld', 'workspaceId', 'timelineId', 'createdAt', 'expiresAt'];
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
Then('开启观测多出的记忆表读取，恰好是每份带记忆行的证据核对一次授权', async function () {
  const [off, on] = world(this).arms;
  assert.ok(off.memoryReads > 0, '关闭时工作助手本来就会读记忆表');
  // Evidence taken from a request costs one indexed read per record, to confirm that what the request
  // still carries is readable now. Nothing else reads: the difference is exactly the number of such records.
  const sends = world(this).sends.slice(2);
  assert.equal(sends.length, 2, '开启之后发出两轮');
  let checked = 0;
  for (const send of sends) {
    const rows = (await readMemoryTraceRows(send.runId)).filter((row) => row.stage !== 'selected');
    assert.equal(rows.length, 2, '每轮各有一条「装入请求」和一条「提交给模型」');
    for (const row of rows) { assert.equal(row.withheld, 0, '这个场景里没有被扣下的编号'); assert.ok(row.verified >= 1, '请求里有记忆行，就核对过'); checked += 1; }
  }
  assert.equal(on.memoryReads - off.memoryReads, checked, '多出的读取恰好是核对授权的次数');
});

Then('证据到期后被清理', async function () {
  assert.ok((await readMemoryTraceRows(last(this).runId)).length >= 3);
  await purgeMemoryTraces(new Date(Date.now() + 8 * 24 * 3_600_000));
});
Then('这次运行的证据是 unknown', async function () {
  assert.deepEqual(await readMemoryAccessTrace(last(this).runId), { evidence: 'unknown', runId: last(this).runId });
});
Then('用刚才那份请求再记一次提交给模型的证据，里面没有它的编号', async function () {
  const { memoryAccessDir } = await import('../../server/src/memory-access/store.ts');
  const { traceMemorySent } = await import('../../server/src/memory-access/trace.ts');
  const target = WORK_MEMORY_BY_TITLE['数据库备份窗口'];
  const runId = `bdd-withheld-${randomUUID()}`;
  // The request was assembled while the memory was active; the record is written after it was retired.
  await traceMemorySent({ runId, turnId: 'turn_1', round: 0, attemptId: 'attempt_1', identityId: 'work', topicId: null, workspaceId: null, request: lastChatRequest(last(this)).messages, sharedFacts: [] });
  const stored = readFileSync(`${memoryAccessDir()}/traces.jsonl`, 'utf8').split('\n').filter((line) => line.includes(runId));
  assert.equal(stored.length, 1, '应当恰好写入一条出站证据');
  assert.ok(!stored[0].includes(target.id), '被退役的记忆的编号不应落盘');
  const [row] = await readMemoryTraceRows(runId);
  assert.equal(row.withheld, 1, '被扣下的只记数量');
  assert.equal(row.verified, 1, '常驻的「改动先确认」核对后保留');
  assert.deepEqual(row.items.map((item) => item.id), [WORK_MEMORY_BY_TITLE['改动先确认'].id]);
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
function assertBodyAbsent(self, title) {
  const memory = WORK_MEMORY_BY_TITLE[title];
  assert.ok(memory, `没有工作记忆「${title}」`);
  assert.ok(!requestText(requestOf(self)).includes(memory.content), `请求不应含工作记忆「${title}」的正文`);
  assert.ok(!workMemoryIdsIn(requestOf(self)).includes(memory.id), `「${title}」不应以正文条目出现`);
}
Then('不含工作记忆「{}」的正文', function (title) { assertBodyAbsent(this, title); });
Then('实际发送的请求不含工作记忆「{}」的正文', function (title) { assertBodyAbsent(this, title); });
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

// ---- stage 3: natural correction and the shadow policy ---------------------------------------------
const SIMILAR_QUESTION = '下个月的改造事项怎么排';

/** Sends `message` in a new conversation and returns the run's shadow records. */
async function askInNewConversation(self, message, input = {}) {
  const sent = await world(self).chat({ message, ...input });
  assert.equal(sent.status, 200, '工作助手应当接受这条消息');
  world(self).sends.push({ message, conversationId: sent.conversationId, runId: sent.runId, requests: sent.requests, events: sent.events });
  await settled(self, sent.runId);
  return readShadowRecords(sent.runId);
}

Then('没有生成调整建议', async function () { assert.deepEqual(await listAdjustments(), []); });
Then('没有待诊断记录', function () { assert.deepEqual(listPending(), []); });
function assertPending(self, reason) {
  const rows = listPending();
  assert.equal(rows.length, 1, '应恰好有一条待诊断记录');
  assert.equal(rows[0].reason, reason);
  // Identifiers and a reason only: no question, no memory text, no request.
  assert.deepEqual(Object.keys(rows[0]).sort(), ['conversationId', 'correctionUserMessageId', 'createdAt', 'expiresAt', 'id', 'originalUserMessageId', 'reason']);
  const correction = world(self).sends.at(-1);
  assert.ok(!JSON.stringify(rows).includes(correction.message), '待诊断记录不应保存纠正内容');
}
Then('有一条待诊断记录，原因是没有当时的召回记录', function () { assertPending(this, 'no_recall_record'); });
Then('有一条待诊断记录，原因是来源已不可访问', function () { assertPending(this, 'source_unavailable'); });
Then('有一条待诊断记录，原因是当时就在请求里', function () { assertPending(this, 'already_in_request'); });

const targetOf = (self, title) => WORK_MEMORY_BY_TITLE[title].id;
function assertGenerated(self, title, kind) {
  return (async () => {
    const adjustments = (await listAdjustments()).filter((item) => item.targetId === targetOf(self, title));
    assert.equal(adjustments.length, 1, `应恰好生成一条针对「${title}」的建议`);
    const adjustment = adjustments[0];
    assert.equal(adjustment.kind, kind);
    assert.equal(adjustment.status, 'shadow');
    assert.equal(adjustment.version, 1);
    assert.deepEqual(adjustment.scenario, { identityId: 'work', topicId: null, page: self.page ?? 'inbox', section: null });
    assert.equal(adjustment.ownerId, 'local-owner', '建议属于本机所有者');
    assert.equal(adjustment.workspaceId, await registeredWorkspace(), '建议记下做出它的那个已登记的工作区');
    if (kind === 'rerank') assert.deepEqual(adjustment.terms, [], '重排建议不带扩展词');
    else assert.ok(adjustment.terms.length >= 2 && adjustment.terms.length <= 8, '扩展词数量有上下限');
  })();
}
Then('生成了针对「{}」的查询扩展建议', function (title) { return assertGenerated(this, title, 'query_expansion'); });
Then('生成了针对「{}」的重排建议', function (title) { return assertGenerated(this, title, 'rerank'); });

Then('建议带原问题、当时的召回记录和当前有权访问的来源三样证据', async function () {
  const [adjustment] = await listAdjustments();
  const [original, correction] = world(this).sends;
  const originalRun = await db.agentRun.findUniqueOrThrow({ where: { id: original.runId } });
  const correctionRun = await db.agentRun.findUniqueOrThrow({ where: { id: correction.runId } });
  const { evidence } = adjustment;
  // 1. The question that was being corrected.
  assert.equal(evidence.originalUserMessageId, originalRun.sourceUserMessageId);
  assert.equal(evidence.correctionUserMessageId, correctionRun.sourceUserMessageId);
  assert.equal(evidence.conversationId, original.conversationId);
  // 2. The recall record of the request that answered it: the very model attempt, and the target was not in it.
  const trace = await readMemoryAccessTrace(original.runId);
  assert.equal(evidence.originalAttemptId, trace.attempts[0].attemptId);
  assert.ok(!trace.attempts[0].sent.items.some((item) => item.id === adjustment.targetId), '那条记忆当时没有进入请求');
  assert.match(evidence.policyVersion, /^work-recall@\d{4}-\d{2}-\d{2}\+c\.[0-9a-f]{8}$/);
  // 3. A source the work assistant can read in this situation right now.
  const target = await db.memory.findUniqueOrThrow({ where: { id: adjustment.targetId } });
  assert.equal(target.identityId, 'work');
  assert.equal(target.status, 'active');
  assert.equal(target.topicId, null);
  assert.equal(target.revision, adjustment.targetRevision);
});

Then('这两轮实际发送的请求和未开启时逐字节相同', async function () {
  const flags = memoryAccessFlags();
  const [first, second] = world(this).sends;
  const on = world(this).sends.map((send) => chatRequests(send.requests).map(stableRequest));
  const off = [];
  setMemoryAccessFlags(null);
  const reference = await openWorld();
  try {
    const firstSent = await reference.chat({ message: first.message });
    await settled(this, firstSent.runId);
    off.push(chatRequests(firstSent.requests).map(stableRequest));
    const secondSent = await reference.chat({ message: second.message, conversationId: firstSent.conversationId });
    await settled(this, secondSent.runId);
    off.push(chatRequests(secondSent.requests).map(stableRequest));
  } finally {
    await reference.close();
    setMemoryAccessFlags(flags);
  }
  assert.equal(on.flat().length, off.flat().length);
  const difference = firstDifference(on.flat(), off.flat());
  assert.equal(difference.at, JSON.stringify(off.flat()).length, `请求出现差异：${JSON.stringify(difference)}`);
});

When('工作记忆「{}」被退役', async function (title) {
  const memory = WORK_MEMORY_BY_TITLE[title];
  const row = await db.memory.findUniqueOrThrow({ where: { id: memory.id } });
  const response = await world(this).request('PATCH', `/api/v1/knowledge/memories/${memory.id}`, { expectedVersion: row.revision, status: 'retired' });
  assert.equal(response.status, 200, `退役失败：${response.text}`);
  assert.equal((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).status, 'retired');
});

const RIVALS = Array.from({ length: 6 }, (_, index) => `syn-wm-rival-${index + 1}`);
const TWIN = 'syn-wm-twin';
/** Six memories that match the question better than the target, so the target passes the gate but is cut; and one that only shares the words of the target's title. Adding the title's words to the query brings this one in; moving the target up does not. */
Given('另有六条都比「{}」更贴合问题的记忆，还有一条只和它标题相近', async function (title) {
  const target = WORK_MEMORY_BY_TITLE[title];
  await db.memory.createMany({ data: [
    ...RIVALS.map((id, index) => ({
      id, identityId: 'work', kind: 'fact', title: `周方案写法${index + 1}`,
      content: `这周的方案怎么写：第${index + 1}种，先列提纲再动笔`, importance: 3, topicId: null, status: 'active', origin: 'manual',
      createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
    })),
    { id: TWIN, identityId: 'work', kind: 'fact', title: '汇报呈现习惯', content: '汇报材料要先列要点，再展开说明', importance: 3, topicId: null, status: 'active', origin: 'manual', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' },
  ] });
  // The target itself stays exactly as the fixture created it.
  assert.equal((await db.memory.findUniqueOrThrow({ where: { id: target.id } })).content, target.content);
});
Then('实际请求里的相关记忆依次是那六条里贴合问题的前五条', function () {
  const ids = workMemoryIdsIn(lastChatRequest(last(this)));
  assert.deepEqual(ids.slice(1), RIVALS.slice(0, 5), '相关记忆按贴合程度排序，目标、标题相近的那条和第六条都不在请求里');
});
Then('这组样例分得开两种做法：把目标标题词拼进查询会带进标题相近的那条，重排不会', async function () {
  // A property of this sample, checked on the selection itself: with the target's title words added to the
  // question, the memory that only shares that title gets in; with the target moved up, it does not.
  const { memoryScopeFor, selectWorkMemory } = await import('../../server/src/memory-access/entry.ts');
  const { termsOf } = await import('../../server/src/memory-access/lexicon.ts');
  const target = WORK_MEMORY_BY_TITLE['方案呈现习惯'];
  const question = last(this).message;
  const scope = memoryScopeFor({ identityId: 'work' });
  const ids = (memory) => memory.stats.recallIds;
  const byWords = await selectWorkMemory(scope, { userText: `${question} ${termsOf(target.title).join(' ')}` });
  const byRerank = await selectWorkMemory(scope, { userText: question, promoteFirst: target.id });
  assert.ok(ids(byWords).includes(TWIN), '把目标标题词拼进查询，会带进标题相近的那条');
  assert.ok(!ids(byRerank).includes(TWIN), '重排只把目标排到最前，不带进标题相近的那条');
  assert.deepEqual(ids(byRerank), [target.id, ...RIVALS.slice(0, 4)]);
});
Then('旁路候选只把目标排到最前、挤掉原本的最后一条，没有带进标题相近的那条', function () {
  const [record] = readShadowRecords(last(this).runId);
  assert.deepEqual(record.candidateIds, [WORK_MEMORY_BY_TITLE['改动先确认'].id, WORK_MEMORY_BY_TITLE['方案呈现习惯'].id, ...RIVALS.slice(0, 4)]);
  assert.deepEqual(record.candidateAdded, [WORK_MEMORY_BY_TITLE['方案呈现习惯'].id]);
  assert.ok(!JSON.stringify(record).includes(TWIN), '把目标排到前面，不会把标题相近的那条带进来');
});
Then('已选证据里「{}」过了门槛，只是被裁掉', async function (title) {
  const { selected } = await readMemoryAccessTrace(last(this).runId);
  // In the pool: the selection ranked it and only a cut kept its body out (the top K, the score floor or the recall budget).
  const cut = selected.trimmed.find((item) => item.id === targetOf(this, title))?.reason;
  assert.ok(['top_k', 'score_floor', 'recall_budget'].includes(cut), `目标应过了门槛但被裁掉，实际是 ${cut}`);
  assert.ok(!selected.items.some((item) => item.id === targetOf(this, title) && item.placement !== 'index'), '目标的正文没有被选中');
});

Then('「{}」的建议有两版，第二版指向第一版', async function (title) {
  const chain = (await listAdjustments()).filter((item) => item.targetId === targetOf(this, title)).sort((left, right) => left.version - right.version);
  assert.equal(chain.length, 2, '同一场景、同一目标的建议应有两版');
  assert.deepEqual(chain.map((item) => item.version), [1, 2]);
  assert.equal(chain[1].previousId, chain[0].id);
  assert.notDeepEqual(chain[0].terms, chain[1].terms, '两次纠正的扩展词不同');
  assert.deepEqual(chain[0].trigger.anchors, chain[1].trigger.anchors, '原问题相同，触发词相同');
});
When('关闭第二版建议', async function () {
  const latest = (await listAdjustments()).sort((left, right) => right.version - left.version)[0];
  assert.equal(latest.version, 2);
  const { ownerActor } = await import('../../server/src/application/security.ts');
  const { registeredWorkspaceId } = await import('../../server/src/memory-access/entry.ts');
  const disabled = await disableAdjustment(latest.id, { ownerId: ownerActor.id, workspaceId: await registeredWorkspaceId() });
  assert.equal(disabled.status, 'disabled');
  world(this).closed = latest;
});
Then('之后再遇到同类问题时不使用它', async function () {
  const records = await askInNewConversation(this, SIMILAR_QUESTION);
  assert.deepEqual(records, [], '关闭之后不再旁路比较');
  assert.ok(!requestText(lastChatRequest(last(this))).includes(WORK_MEMORIES.style.content));
});
When('把第二版退回第一版', async function () {
  const { ownerActor } = await import('../../server/src/application/security.ts');
  const { registeredWorkspaceId } = await import('../../server/src/memory-access/entry.ts');
  const result = await rollbackAdjustment(world(this).closed.id, { ownerId: ownerActor.id, workspaceId: await registeredWorkspaceId() });
  assert.equal(result.rolledBack.status, 'rolled_back');
  assert.equal(result.effective?.version, 1, '退回后生效的是第一版');
});
Then('生效的是第一版', async function () {
  const records = await askInNewConversation(this, SIMILAR_QUESTION);
  assert.equal(records.length, 1);
  assert.equal(records[0].version, 1);
  const first = (await listAdjustments()).find((item) => item.version === 1);
  assert.equal(records[0].adjustmentId, first.id);
});
Then('三条工作记忆和四条个人事实的内容、版本和共享范围都没有变化', async function () {
  for (const memory of Object.values(WORK_MEMORIES)) {
    const row = await db.memory.findUniqueOrThrow({ where: { id: memory.id } });
    assert.equal(row.content, memory.content); assert.equal(row.title, memory.title); assert.equal(row.kind, memory.kind);
    assert.equal(row.revision, 1); assert.equal(row.status, 'active'); assert.equal(row.importance, memory.importance);
  }
  for (const fact of world(this).facts) {
    const expected = PERSONAL_FACTS.find((item) => item.key === fact.key);
    const row = await db.memory.findUniqueOrThrow({ where: { id: fact.id } });
    assert.equal(row.content, expected.content); assert.equal(row.revision, 1); assert.equal(row.status, 'active');
    const access = await db.personalFactAccess.findUniqueOrThrow({ where: { memoryId: fact.id } });
    assert.equal(access.work, expected.audiences.includes('work')); assert.equal(access.study, expected.audiences.includes('study'));
  }
});
When('我在学习助手的同一段对话里说“{}”', async function (message) {
  const conversationId = last(this).conversationId;
  assert.ok(conversationId, '上一轮应当在一段对话里');
  const sent = await world(this).chat({ message, conversationId });
  assert.equal(sent.status, 200, '学习助手应当接受这条消息');
  assert.equal(await db.conversation.findUniqueOrThrow({ where: { id: conversationId } }).then((row) => row.identityId), 'study');
  world(this).sends.push({ message, conversationId: sent.conversationId, runId: sent.runId, requests: sent.requests, events: sent.events });
  await settled(this, sent.runId);
});
When('我在另一个页面的新对话里问“{}”', async function (message) {
  const records = await askInNewConversation(this, message, { page: 'focus' });
  world(this).pageRecords = records;
});
Then('这次运行没有旁路记录', function () { assert.deepEqual(readShadowRecords(last(this).runId), [], '别的场景里的问题不触发这条建议'); });
Then('旁路记录属于这次运行的同一次尝试', function () {
  const stats = last(this).events.find((item) => item.event === 'context_stats')?.data?.contextStats;
  assert.ok(stats?.attemptId, '运行应记录尝试编号');
  for (const record of readShadowRecords(last(this).runId)) assert.equal(record.attemptId, stats.attemptId);
});

Then('实际发送的请求里有工作记忆「{}」的正文', function (title) {
  const memory = WORK_MEMORY_BY_TITLE[title];
  assert.ok(workMemoryIdsIn(requestOf(this)).includes(memory.id), `请求应含工作记忆「${title}」的正文`);
  assertRequestContains(requestOf(this), [memory.content]);
});
Then('这次运行旁路记录了“基线未命中、候选命中”', function () {
  const records = readShadowRecords(last(this).runId);
  assert.equal(records.length, 1, '一条生效的建议对应一条旁路记录');
  assert.equal(records[0].baselineHit, false, '基线（实际请求）没有命中');
  assert.equal(records[0].candidateHit, true, '旁路候选命中');
  assert.equal(records[0].unauthorized, false, '候选没有引入无权访问的来源');
  assert.equal(records[0].runId, last(this).runId);
});
Then('旁路记录的建议类型是重排', function () { assert.equal(readShadowRecords(last(this).runId)[0].kind, 'rerank'); });
Then('旁路记录只有编号和判断，不含问题、正文和请求', function () {
  const stored = JSON.stringify(readShadowRecords(last(this).runId));
  for (const text of [last(this).message, ...allWorkMemoryTexts(), ...allFactTexts(), '【常驻记忆】', '【相关记忆】', '用户明确共享的长期事实']) {
    assert.ok(!stored.includes(text), `旁路记录不应保存：${text.slice(0, 30)}`);
  }
  assert.deepEqual(Object.keys(readShadowRecords(last(this).runId)[0]).sort(), [
    'adjustmentId', 'attemptId', 'baselineHit', 'candidateAdded', 'candidateAddedCount', 'candidateHit', 'candidateIds', 'createdAt', 'expiresAt', 'id', 'kind', 'ms',
    'policyVersion', 'reason', 'runId', 'scenario', 'targetId', 'unauthorized', 'version', 'withheld', 'workspaceId',
  ]);
});
Then('这段对话只调用了一次模型', function () {
  assert.equal(last(this).requests.length, 1, '旁路比较不调用模型');
  assert.equal(last(this).requests[0].stream, true);
});

// ---- stage 3, review MEMORY-CR-4f4975a: ownership, unavailable targets, expiry while off -----------------
const SUGGESTION_STAMP = '2026-11-01T00:00:00.000Z';
/** The workspace registered on this machine, as the run pipeline reads it. */
async function registeredWorkspace() {
  const { registeredWorkspaceId } = await import('../../server/src/memory-access/entry.ts');
  return registeredWorkspaceId();
}
/** Writes suggestions straight into the store, as a correction would have left them, with the ownership each one was made under. */
async function leaveSuggestions(adjustments) {
  const { openDocument } = await import('../../server/src/memory-access/store.ts');
  const base = {
    scenario: { identityId: 'work', topicId: null, page: 'inbox', section: null }, targetId: WORK_MEMORY_BY_TITLE['方案呈现习惯'].id, targetRevision: 1,
    kind: 'query_expansion', terms: ['结论', '习惯', '先给'], trigger: { anchors: ['改造', '事项'], minHits: 2 },
    evidence: { conversationId: 'conversation', originalUserMessageId: 'question', correctionUserMessageId: 'correction', originalAttemptId: 'attempt', policyVersion: 'policy' },
    version: 1, previousId: null, status: 'shadow', createdAt: SUGGESTION_STAMP, updatedAt: SUGGESTION_STAMP,
  };
  openDocument('adjustments.json', { schemaVersion: 1, adjustments: [] }).write({ schemaVersion: 1, adjustments: adjustments.map((adjustment) => ({ ...base, ...adjustment })) });
}
Given('建议文件里有别的所有者和别的工作区留下的建议', async function () {
  await leaveSuggestions([{ id: 'bdd-other-owner', ownerId: 'someone-else', workspaceId: null }, { id: 'bdd-other-workspace', ownerId: 'local-owner', workspaceId: 'ws-not-this-machine' }]);
  assert.equal((await listAdjustments()).length, 2);
});
Given('建议文件里再留一条本机所有者、在这个工作区留下的建议', async function () {
  const { ownerActor } = await import('../../server/src/application/security.ts');
  const workspaceId = await registeredWorkspace();
  assert.ok(workspaceId && workspaceId !== 'ws-not-this-machine', '这个工作区登记的编号与前面两条建议的都不同');
  await leaveSuggestions([
    { id: 'bdd-other-owner', ownerId: 'someone-else', workspaceId }, { id: 'bdd-other-workspace', ownerId: ownerActor.id, workspaceId: 'ws-not-this-machine' },
    { id: 'bdd-mine', ownerId: ownerActor.id, workspaceId },
  ]);
  assert.equal((await listAdjustments()).length, 3);
});
Then('这次运行的旁路记录只记原因，没有目标的编号', async function () {
  const { memoryAccessDir } = await import('../../server/src/memory-access/store.ts');
  const target = WORK_MEMORY_BY_TITLE['方案呈现习惯'];
  const records = readShadowRecords(last(this).runId);
  assert.equal(records.length, 1, '建议本身仍然生效，留下一条记录');
  assert.equal(records[0].reason, 'target_unavailable', '记录只说明目标现在不可用');
  assert.equal(records[0].targetId, null);
  assert.equal(records[0].candidateHit, false);
  assert.equal(records[0].baselineHit, false);
  assert.deepEqual(records[0].candidateIds, []);
  assert.deepEqual(records[0].candidateAdded, []);
  // Read the file itself: a retired memory's identifier is nowhere in what was persisted.
  const stored = readFileSync(`${memoryAccessDir()}/shadow.jsonl`, 'utf8').split('\n').filter((line) => line.includes(last(this).runId));
  assert.equal(stored.length, 1);
  assert.ok(!stored[0].includes(target.id), '已退役的目标不记编号');
});

/** State files as they are on disk: contents, or null when the file does not exist. */
async function stateFiles() {
  const { memoryAccessDir } = await import('../../server/src/memory-access/store.ts');
  const read = (name) => { const file = `${memoryAccessDir()}/${name}`; return existsSync(file) ? readFileSync(file, 'utf8') : null; };
  return { traces: read('traces.jsonl'), shadow: read('shadow.jsonl'), adjustments: read('adjustments.json') };
}
const DAY = 24 * 3_600_000;
When('调度清理在记录到期前跑过', async function () {
  const { maybePurgeMemoryTraces } = await import('../../server/src/memory-access/trace.ts');
  const { maybePurgeShadowState } = await import('../../server/src/memory-access/shadow.ts');
  const at = new Date(Date.now() + 1 * DAY);
  maybePurgeMemoryTraces(at);
  maybePurgeShadowState(at);
  world(this).kept = await stateFiles();
});
Then('已有的证据、建议和旁路记录一条不少', async function () {
  assert.equal(memoryAccessFlags().diagnostics, false); assert.equal(memoryAccessFlags().shadow, false);
  const before = world(this).kept;
  assert.equal(before.traces.split('\n').filter(Boolean).length, 9, '三轮各三条证据');
  assert.equal(before.shadow.split('\n').filter(Boolean).length, 1, '一条旁路记录');
  assert.equal(JSON.parse(before.adjustments).adjustments.length, 1, '一条建议');
  assert.deepEqual(await stateFiles(), before, '到期之前，清理不动任何文件');
});
When('调度清理在证据到期之后、旁路记录到期之前跑过', async function () {
  const { maybePurgeMemoryTraces } = await import('../../server/src/memory-access/trace.ts');
  const { maybePurgeShadowState } = await import('../../server/src/memory-access/shadow.ts');
  const at = new Date(Date.now() + 8 * DAY);
  maybePurgeMemoryTraces(at);
  maybePurgeShadowState(at);
});
Then('到期的证据从文件里删除，旁路记录和建议还在', async function () {
  const after = await stateFiles();
  assert.equal(after.traces, null, '到期的证据被物理删除');
  assert.equal(after.shadow, world(this).kept.shadow, '旁路记录还没到期，原样保留');
  assert.equal(after.adjustments, world(this).kept.adjustments, '建议文件不动');
});
When('调度清理在旁路记录到期之后跑过', async function () {
  const { maybePurgeMemoryTraces } = await import('../../server/src/memory-access/trace.ts');
  const { maybePurgeShadowState } = await import('../../server/src/memory-access/shadow.ts');
  const at = new Date(Date.now() + 31 * DAY);
  maybePurgeMemoryTraces(at);
  maybePurgeShadowState(at);
});
Then('旁路记录从文件里删除，建议文件一个字节都没变', async function () {
  const after = await stateFiles();
  assert.equal(after.shadow, null, '到期的旁路记录被物理删除');
  assert.equal(after.adjustments, world(this).kept.adjustments, '建议文件一个字节都没变');
});

// ---- review MEMORY-CR-b2a878f: the last word on what a record names is the authorization read right before it is written
const HITTING_QUESTION = '我的方案呈现习惯是什么';
const entered = (memory) => [...memory.stats.coreIds, ...memory.stats.recallIds];
Given('建议文件里只有一条本机所有者、在这个工作区留下的建议', async function () {
  const { ownerActor } = await import('../../server/src/application/security.ts');
  // Triggered by words of a question whose request itself recalls the target: only then can the record's two hits be true.
  await leaveSuggestions([{ id: 'bdd-mine', ownerId: ownerActor.id, workspaceId: await registeredWorkspace(), terms: ['结论', '步骤'], trigger: { anchors: ['方案', '呈现', '习惯'], minHits: 2 } }]);
  assert.equal((await listAdjustments()).length, 1);
});
/** The suggestion this file leaves is set off by the question the comparison is given: without that, no record is written at all and the case would prove nothing. */
async function assertTriggeredBy(question) {
  const { triggeredBy } = await import('../../server/src/memory-access/adjustment.ts');
  assert.ok((await listAdjustments()).some((adjustment) => triggeredBy(adjustment, question)), `这个问题应当触发这条建议，否则不会有旁路记录：${question}`);
}
/** The shadow rows written for one run, as they lie on disk. Fails saying so when there is none, instead of reading a file that does not exist. */
async function storedShadowRows(runId) {
  const shadow = (await stateFiles()).shadow;
  assert.ok(shadow, `这一次比较应当写入旁路记录（运行 ${runId}）`);
  return shadow.split('\n').filter((line) => line.includes(runId));
}
When('旁路比较选完候选之后工作记忆「{}」被退役', async function (title) {
  const { compareShadowSuggestions } = await import('../../server/src/memory-access/shadow.ts');
  const { memoryScopeFor, registeredWorkspaceId, selectWorkMemory } = await import('../../server/src/memory-access/entry.ts');
  const target = WORK_MEMORY_BY_TITLE[title];
  const scope = memoryScopeFor({ identityId: 'work' });
  const runId = `bdd-revoked-midway-${randomUUID()}`;
  world(this).midway = { runId, target };
  await assertTriggeredBy(HITTING_QUESTION);
  const baseline = await selectWorkMemory(scope, { userText: HITTING_QUESTION });
  assert.ok(entered(baseline).includes(target.id), '这个样例里，请求本身带上了目标');
  await compareShadowSuggestions({
    runId, attemptId: 'attempt-1', scenario: { identityId: 'work', topicId: null, page: 'inbox', section: null },
    scope, question: HITTING_QUESTION, baseline, workspaceId: await registeredWorkspaceId(),
    // The real selection; the target is retired after the candidate was chosen and before the record is written.
  }, async (inner, input) => {
    const memory = await selectWorkMemory(inner, input);
    assert.ok(entered(memory).includes(target.id), '这个样例里，旁路候选在目标还有授权时带上了它');
    await db.memory.update({ where: { id: target.id }, data: { status: 'retired' } });
    return memory;
  });
});
Then('这次比较写入的旁路记录只记原因，没有目标的编号和命中', async function () {
  const { runId, target } = world(this).midway;
  // Read the row as it was persisted, not the merged view.
  const stored = await storedShadowRows(runId);
  assert.equal(stored.length, 1, '这一次比较恰好写入一行');
  assert.equal((await db.memory.findUniqueOrThrow({ where: { id: target.id } })).status, 'retired', '目标确实已经退役');
  assert.ok(!stored[0].includes(target.id), '已经失去授权的目标不记编号');
  assert.ok(!stored[0].includes(target.content.slice(0, 12)), '也不记正文');
  const [record] = readShadowRecords(runId);
  assert.equal(record.reason, 'target_unavailable', '记录只说明目标现在不可用');
  assert.equal(record.targetId, null);
  assert.equal(record.baselineHit, false, '不记命中');
  assert.equal(record.candidateHit, false, '不记命中');
  assert.deepEqual(record.candidateIds, []);
  assert.deepEqual(record.candidateAdded, []);
});
Given('建议文件里只有一条本机所有者、在这个工作区留下的建议，触发词和扩展词换成了与目标无关的', async function () {
  const { ownerActor } = await import('../../server/src/application/security.ts');
  await leaveSuggestions([{ id: 'bdd-mine-unrelated', ownerId: ownerActor.id, workspaceId: await registeredWorkspace(), terms: ['天气'], trigger: { anchors: ['天气'], minHits: 1 } }]);
  assert.equal((await listAdjustments()).length, 1);
});
When('旁路比较被一个带不回目标的问题触发', async function () {
  const { compareShadowSuggestions } = await import('../../server/src/memory-access/shadow.ts');
  const { memoryScopeFor, registeredWorkspaceId, selectWorkMemory } = await import('../../server/src/memory-access/entry.ts');
  const message = '今天天气怎么样';
  await assertTriggeredBy(message);
  const scope = memoryScopeFor({ identityId: 'work' });
  const runId = `bdd-still-readable-${randomUUID()}`;
  world(this).readable = { runId };
  // The ordinary selection, for the request and for the candidate alike; nothing changes while the comparison runs.
  await compareShadowSuggestions({
    runId, attemptId: 'attempt-1', scenario: { identityId: 'work', topicId: null, page: 'inbox', section: null },
    scope, question: message, baseline: await selectWorkMemory(scope, { userText: message }), workspaceId: await registeredWorkspaceId(),
  });
});
Then('这次比较写入的旁路记录带着目标的编号，基线和候选都未命中', async function () {
  const { runId } = world(this).readable;
  const target = WORK_MEMORY_BY_TITLE['方案呈现习惯'];
  assert.equal((await db.memory.findUniqueOrThrow({ where: { id: target.id } })).status, 'active', '目标一直有授权');
  // Read the row as it was persisted, not the merged view.
  const stored = await storedShadowRows(runId);
  assert.equal(stored.length, 1, '这一次比较恰好写入一行');
  assert.ok(stored[0].includes(`"targetId":"${target.id}"`), '目标仍有授权，记录照常带它的编号');
  const [record] = readShadowRecords(runId);
  assert.equal(record.reason, null, '不是因为目标不可用');
  assert.equal(record.targetId, target.id);
  assert.equal(record.baselineHit, false, '请求本身没有命中');
  assert.equal(record.candidateHit, false, '候选也没有把它带进来');
  assert.ok(record.candidateIds.length > 0 && !record.candidateIds.includes(target.id), '这个样例里候选选出了别的记忆，却没有带回目标');
  assert.equal(record.unauthorized, false);
});

