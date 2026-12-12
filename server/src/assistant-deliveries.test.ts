import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from './infrastructure/prisma.js';
import { ownerActor as owner } from './application/security.js';
import { HARNESS_FEATURE } from './node-agent/harness-protocol.js';
import { dropHarnessCacheForTest, leaseHarness, syncHarness } from './application/harness-sessions.js';
import { personalDelegation } from './application/personal-delegation.js';
import { processWorkDispatch } from './application/work-dispatch.js';
import { deliveryInbox, deliveryQuestion, readDelivery, respondToDelivery } from './application/assistant-deliveries.js';
import { personalRoute } from './personal/assistant-routing.js';
import { timelineFor } from './personal/store.js';
const now = () => new Date().toISOString();
const ask = JSON.stringify({ dovun: 'decision.v1', question: '保留哪一列？', options: ['日期', '地点'] });

async function prepare() {
  const timeline = await timelineFor(owner.id);
  const line = timeline.id;
  const project = await prisma.project.create({ data: { name: '文档' + randomUUID(), createdAt: now(), updatedAt: now() } });
  const node = await prisma.agentNode.create({ data: {
    name: '合成电脑', tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: 'fixture',
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: now(), createdAt: now(), updatedAt: now(),
  } });
  const addLocation = (nodeId = node.id) => prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: '/tmp/' + randomUUID(), status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now(),
  } });
  const location = await addLocation();
  const { seq } = await prisma.personalTurn.create({ data: {
    timelineId: line, requestKey: randomUUID(), inputHash: 'test', kind: 'chat', question: '请让 Codex 在' + project.name + '项目里整理记录',
    status: 'completed', topic: 'delivery:v1', createdAt: now(), updatedAt: now(),
  } });
  const preview = () => personalDelegation(owner, seq, { line });
  const offer = (await preview()).offers[0]!;
  const confirm = () => personalDelegation(owner, seq, { line, planHash: offer.planHash, issuedAt: offer.issuedAt }, true);
  return { node, location, preview, seq, addLocation, confirm, line };
}

async function start() {
  const { node, confirm } = await prepare();
  const [a, b] = await Promise.all([confirm(), confirm()]);
  expect(a.id).toBe(b.id);
  const id = a.id!;
  const where = { workRequestId: id };
  const parent = await prisma.harnessDispatch.findFirstOrThrow({ where });
  expect(await processWorkDispatch(parent.id)).toBe('waiting');
  const sessionId = (await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: parent.id } })).sessionId!;
  const threadId = randomUUID();
  const lease = () => leaseHarness(node.id, node.tokenHash);
  const sync = (seq: number, messages: object[], turn: object | null) => syncHarness(node, sessionId, {
    type: 'snapshot', threadId, epoch: 1, seq, view: { messages, turn, approvals: [], error: null },
  });
  await lease();
  await sync(1, [], null);
  expect(await processWorkDispatch(parent.id)).toBe('sent');
  const read = () => readDelivery(owner, id);
  const finish = async (seq: number, text: string, status = 'completed') => {
    const { commandId } = await read();
    const turnId = 'turn-' + seq;
    const delivery = await lease();
    expect(delivery?.commands.map(item => item.command.commandId)).toContain(commandId);
    await syncHarness(node, sessionId, { type: 'receipt', commandId, status: 'accepted' });
    const snapshot = () => sync(seq, [
      { id: 'u' + seq, turnId, role: 'user', text: 'original', clientCommandId: commandId },
      { id: 'a' + seq, turnId, role: 'assistant', phase: 'final_answer', text },
    ], { id: turnId, status });
    await snapshot();
    return snapshot;
  };
  return { read, id, finish, where, sessionId, sync, lease };
}

beforeEach(() => dropHarnessCacheForTest());
describe('owner deliveries', () => {
  it('keeps small talk light and recognizes only whole decision envelopes', () => {
    expect(personalRoute('你好')).toBe('chat');
    expect(personalRoute('有哪些助手？')).toBe('directory');
    expect(personalRoute('请让 Codex 整理记录')).toBe('delegate');
    expect(personalRoute('他说“请让 Codex 整理记录”')).toBe('chat');
    expect(deliveryQuestion('示例' + ask)).toBeNull();
    expect(deliveryQuestion(ask.replace('地点', '日期'))).toBeNull();
  });
  it('requires the original timeline and a fresh selection after candidates change', async () => {
    const { confirm, preview, seq, addLocation } = await prepare();
    expect((await preview()).offers).toHaveLength(1);
    await expect(personalDelegation(owner, seq, { line: 'foreign' })).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    const other = await prisma.agentNode.create({ data: {
      name: '另一台电脑', tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: 'fixture',
      capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: now(), createdAt: now(), updatedAt: now(),
    } });
    await addLocation(other.id);
    expect((await preview()).offers).toHaveLength(2);
    await expect(confirm()).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    expect(await prisma.workRequest.count()).toBe(0);
  });
  it('recovers a question from disk, fences conflicting devices and keeps the answer on one thread', async () => {
    const { read, id, finish, where, sessionId } = await start();
    const old = await finish(2, ask);
    dropHarnessCacheForTest();
    const { dispatchId, revision, question, phase } = await read();
    expect(phase).toBe('decision');
    expect(question?.options).toEqual(['日期', '地点']);
    const answer = (text: string) => respondToDelivery(owner, id, { dispatchId, revision, action: 'answer', text });
    await expect(answer('地点')).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    await old();
    await expect(answer('其他')).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    const results = await Promise.allSettled([answer('日期'), answer('地点')]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((await answer('日期')).replayed).toBe(true);
    expect(await prisma.harnessDispatch.count({ where })).toBe(2);
    expect((await read()).worker.sessionId).toBe(sessionId);
    await finish(3, '清单含 7 行');
    await old();
    const result = await read();
    expect(result).toMatchObject({ phase: 'result', result: { text: '清单含 7 行', messageId: 'a3' }, attempt: 2 });
    expect((await deliveryInbox(owner, {})).items[0].id).toBe(id);
    await respondToDelivery(owner, id, { dispatchId: result.dispatchId, revision: result.revision, action: 'followup', text: '按日期复核' });
    await finish(4, '复核完成');
    expect((await read()).history.map(row => row.text)).toEqual(['日期', '按日期复核']);
  });
  it('retries a proven failed turn and ends a question without another send', async () => {
    const { read, id, finish, where } = await start();
    await finish(2, '出错', 'failed');
    const failed = await read();
    expect(failed.phase).toBe('failed');
    await respondToDelivery(owner, id, { dispatchId: failed.dispatchId, revision: failed.revision, action: 'retry' });
    await finish(3, ask);
    const gate = await read();
    await respondToDelivery(owner, id, { dispatchId: gate.dispatchId, revision: gate.revision, action: 'close' });
    expect((await read()).phase).toBe('closed');
    expect(await prisma.harnessDispatch.count({ where })).toBe(2);
  });
});
