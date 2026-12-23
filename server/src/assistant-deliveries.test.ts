import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from './infrastructure/prisma.js';
import { ownerActor as owner } from './application/security.js';
import { HARNESS_FEATURE, HARNESS_WORKSPACE_FEATURE } from './node-agent/harness-protocol.js';
import { dropHarnessCacheForTest, leaseHarness, syncHarness } from './application/harness-sessions.js';
import { discoverPersonalHarnessProjects, personalDelegation } from './application/personal-delegation.js';
import { processWorkDispatch } from './application/work-dispatch.js';
import { deliveryQuestion } from './application/delivery-question.js';
import { deliveryInbox, readDelivery, respondToDelivery } from './application/assistant-deliveries.js';
import { personalRoute, specialistFor } from './personal/assistant-routing.js';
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
  await prisma.harnessReportRefresh.create({ data: {
    nodeId: node.id, harness: 'codex', refreshId: randomUUID(), complete: true, reportedAt: now(),
  } });
  await prisma.harnessPathReport.create({ data: {
    nodeId: node.id, harness: 'codex', path: location.path, name: project.name, refreshId: randomUUID(),
  } });
  await prisma.personalWorkspaceGrant.updateMany({ where: { timelineId: line, status: 'active' }, data: { status: 'replaced' } });
  await prisma.personalWorkspaceGrant.create({ data: {
    timelineId: line, nodeId: node.id, locationId: location.id, path: location.path, projectName: project.name,
    nodeName: node.name, pairingRevision: node.pairingRevision, revision: 1, status: 'active', createdAt: now(),
  } });
  const { seq } = await prisma.personalTurn.create({ data: {
    timelineId: line, requestKey: randomUUID(), inputHash: 'test', kind: 'chat', question: '请让 Codex 在' + project.name + '项目里整理记录',
    status: 'completed', topic: 'delivery:v1', createdAt: now(), updatedAt: now(),
  } });
  const discover = async () => false;
  const preview = () => personalDelegation(owner, seq, { line }, false, discover);
  const offer = (await preview()).offers[0]!;
  const confirm = () => personalDelegation(owner, seq, { line, planHash: offer.planHash, issuedAt: offer.issuedAt }, true);
  return { node, location, preview, seq, addLocation, confirm, line };
}

async function nativeNode(harnessKinds = ['codex'], lastSeenAt: string | null = now()) {
  return prisma.agentNode.create({ data: {
    name: '原生电脑' + randomUUID(), tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: 'fixture',
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE, harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds }),
    lastSeenAt, createdAt: now(), updatedAt: now(),
  } });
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
  await syncHarness(node, sessionId, { type: 'receipt', commandId: parent.startCommandId, status: 'accepted' });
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
    expect(specialistFor('facts')).toBe('personal');
    expect(specialistFor('study')).toBe('study');
    expect(specialistFor('delegate')).toBe('work');
    expect(personalRoute('你好')).toBe('chat');
    expect(personalRoute('有哪些助手？')).toBe('directory');
    expect(personalRoute('请让 Codex 整理记录')).toBe('delegate');
    expect(personalRoute('他说“请让 Codex 整理记录”')).toBe('chat');
    expect(deliveryQuestion('示例' + ask)).toBeNull();
    expect(deliveryQuestion(ask.replace('地点', '日期'))).toBeNull();
  });
  it('refreshes only the Harnesses reported by online native-project computers', async () => {
    const node = await nativeNode(['codex', 'claude']);
    await nativeNode(['kimi'], '2000-01-01T00:00:00.000Z');
    const reads: { nodeId: string; harness: string; cursor: null }[] = [];
    const path = '/tmp/native-' + randomUUID();
    const partial = await discoverPersonalHarnessProjects(async raw => {
      const read = raw as { nodeId: string; harness: string; cursor: null };
      reads.push(read);
      expect(read.nodeId).toBe(node.id);
      await prisma.harnessDirectory.create({ data: { nodeId: read.nodeId, path: path + '/' + read.harness, name: '自动项目' } });
      return { nextCursor: null };
    });
    expect(partial).toBe(false);
    expect(reads.map(read => read.harness).sort()).toEqual(['claude', 'codex']);
    expect(await prisma.harnessDirectory.count({ where: { nodeId: node.id } })).toBe(2);
  });
  it('marks discovery partial when a Harness fails or has another page', async () => {
    const node = await nativeNode(['codex', 'claude']);
    const reads: string[] = [];
    const partial = await discoverPersonalHarnessProjects(async raw => {
      const read = raw as { nodeId: string; harness: string };
      expect(read.nodeId).toBe(node.id);
      reads.push(read.harness);
      if (read.harness === 'codex') throw new Error('index unavailable');
      return { nextCursor: 'next-page' };
    });
    expect(partial).toBe(true);
    expect(reads.sort()).toEqual(['claude', 'codex']);
  });
  it('offers native projects without named targets and dispatches only the selected Harness after confirmation', async () => {
    const line = (await timelineFor(owner.id)).id;
    const node = await nativeNode(['codex', 'claude']);
    const directory = await prisma.harnessDirectory.create({ data: {
      nodeId: node.id, path: '/tmp/personal-' + randomUUID(), name: '个人原生项目',
    } });
    const { seq } = await prisma.personalTurn.create({ data: {
      timelineId: line, requestKey: randomUUID(), inputHash: 'test', kind: 'chat', question: '请让 Harness 整理记录',
      status: 'completed', topic: 'delivery:v1', createdAt: now(), updatedAt: now(),
    } });
    let discoveries = 0;
    const discover = async () => { discoveries += 1; return true; };
    const preview = await personalDelegation(owner, seq, { line }, false, discover);
    expect(preview.offers).toEqual([]);
    expect(preview).toMatchObject({ blocked: 'discovery', discoveryPartial: true });
    expect(await prisma.workRequest.count({ where: { sourceKind: 'personal', sourceSnapshotJson: { contains: '"seq":' + seq + ',' } } })).toBe(0);
    await expect(personalDelegation(owner, seq, { line, planHash: 'a'.repeat(64), issuedAt: now() }, true, discover)).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    expect(discoveries).toBe(1);
  });
  it('offers only the Harnesses that reported the authorized path', async () => {
    const line = (await timelineFor(owner.id)).id;
    const node = await nativeNode(['codex', 'claude']);
    const directory = await prisma.harnessDirectory.create({ data: {
      nodeId: node.id, path: '/tmp/personal-' + randomUUID(), name: '个人原生项目',
    } });
    const refreshId = randomUUID();
    await prisma.harnessReportRefresh.createMany({ data: ['codex', 'claude'].map(harness => ({
      nodeId: node.id, harness, refreshId, complete: true, reportedAt: now(),
    })) });
    await prisma.harnessPathReport.createMany({ data: ['codex', 'claude'].map(harness => ({
      nodeId: node.id, harness, path: directory.path, name: directory.name, refreshId,
    })) });
    await prisma.personalWorkspaceGrant.create({ data: {
      timelineId: line, nodeId: node.id, locationId: directory.id, path: directory.path, projectName: directory.name,
      nodeName: node.name, pairingRevision: node.pairingRevision, revision: 1, status: 'active', createdAt: now(),
    } });
    const { seq } = await prisma.personalTurn.create({ data: {
      timelineId: line, requestKey: randomUUID(), inputHash: 'test', kind: 'chat', question: '请让 Harness 整理记录',
      status: 'completed', topic: 'delivery:v1', createdAt: now(), updatedAt: now(),
    } });
    const discover = async () => false;
    const preview = await personalDelegation(owner, seq, { line }, false, discover);
    const choices = preview.offers.filter(offer => offer.path === directory.path);
    expect(choices.map(offer => offer.harness).sort()).toEqual(['claude', 'codex']);
    expect('discoveryPartial' in preview ? preview.discoveryPartial : undefined).toBeUndefined();
    expect(await prisma.workRequest.count({ where: { sourceKind: 'personal', sourceSnapshotJson: { contains: '"seq":' + seq + ',' } } })).toBe(0);
    const offer = choices.find(choice => choice.harness === 'claude')!;
    const confirmed = await personalDelegation(owner, seq, { line, planHash: offer.planHash, issuedAt: offer.issuedAt }, true, discover);
    const request = await prisma.workRequest.findUniqueOrThrow({ where: { id: confirmed.id! } });
    expect(JSON.parse(request.targetJson)).toMatchObject({
      nodeId: node.id, locationId: directory.id, path: directory.path, kind: 'directory', harness: 'claude',
    });
  });
  it('creates a single inbox task even when two confirmations race and a response is lost', async () => {
    const line = (await timelineFor(owner.id)).id;
    const title = '归还图书' + randomUUID();
    const { seq } = await prisma.personalTurn.create({ data: {
      timelineId: line, requestKey: randomUUID(), inputHash: 'test', kind: 'chat', question: '添加任务：' + title,
      status: 'completed', topic: 'delivery:v1', createdAt: now(), updatedAt: now(),
    } });
    const { record } = await personalDelegation(owner, seq, { line });
    const { planHash, issuedAt } = record!;
    const confirm = () => personalDelegation(owner, seq, { line, planHash, issuedAt }, true);
    expect(await prisma.task.count({ where: { title } })).toBe(0);
    const [first, second] = await Promise.all([confirm(), confirm()]);
    expect(first.record?.changeId).toBeTruthy();
    expect(second.record?.changeId).toBe(first.record?.changeId);
    expect((await confirm()).record?.changeId).toBe(first.record?.changeId);
    expect(await prisma.task.count({ where: { title } })).toBe(1);
  });
  it('keeps another computer from changing the authorized offer and drops a stale confirmation', async () => {
    const { confirm, preview, seq, addLocation, node, line } = await prepare();
    const first = await preview();
    expect(first.offers).toHaveLength(1);
    await expect(personalDelegation(owner, seq, { line: 'foreign' })).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    const other = await prisma.agentNode.create({ data: {
      name: '另一台电脑', tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: 'fixture',
      capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: now(), createdAt: now(), updatedAt: now(),
    } });
    await addLocation(other.id);
    const again = await preview();
    expect(again.offers).toHaveLength(1);
    expect(again.offers[0]).toMatchObject({
      node: first.offers[0].node, project: first.offers[0].project, harness: first.offers[0].harness, path: first.offers[0].path,
    });
    await prisma.agentNode.update({ where: { id: node.id }, data: { pairingRevision: 2 } });
    expect(await preview()).toMatchObject({ blocked: 'pairing', offers: [] });
    await expect(confirm()).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    await prisma.agentNode.update({ where: { id: node.id }, data: { pairingRevision: 1 } });
    const current = await prisma.personalWorkspaceGrant.findFirstOrThrow({ where: { timelineId: line, status: 'active' } });
    await prisma.personalWorkspaceGrant.update({ where: { id: current.id }, data: { status: 'replaced' } });
    await prisma.personalWorkspaceGrant.create({ data: {
      timelineId: line, nodeId: node.id, locationId: current.locationId, path: current.path, projectName: current.projectName,
      nodeName: current.nodeName, pairingRevision: 1, revision: current.revision + 1, status: 'active', createdAt: now(),
    } });
    const renewed = await preview();
    expect(renewed.offers).toHaveLength(1);
    expect(renewed.offers[0].planHash).not.toBe(first.offers[0].planHash);
    await expect(confirm()).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    expect(await prisma.workRequest.count({ where: { sourceKind: 'personal', sourceSnapshotJson: { contains: '"seq":' + seq + ',' } } })).toBe(0);
  });
  it('stops a named Harness that did not report the authorized path', async () => {
    const { seq, line } = await prepare();
    const { seq: named } = await prisma.personalTurn.create({ data: {
      timelineId: line, requestKey: randomUUID(), inputHash: 'test', kind: 'chat', question: '请让 Claude Code 整理记录',
      status: 'completed', topic: 'delivery:v1', createdAt: now(), updatedAt: now(),
    } });
    const discover = async () => false;
    const preview = await personalDelegation(owner, named, { line }, false, discover);
    expect(preview).toMatchObject({ blocked: 'outside', offers: [] });
    await expect(personalDelegation(owner, named, { line, planHash: 'b'.repeat(64), issuedAt: now() }, true, discover))
      .rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    expect(seq).toBeGreaterThan(0);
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
    const { history } = await read();
    expect(history.map(row => row.text)).toEqual(['日期', '按日期复核']);
    expect(history.map(row => row.proof?.text)).toEqual(['保留哪一列？', '清单含 7 行']);
  });
  it('fences a changed live turn and a new device pairing without consuming the decision', async () => {
    const { id, read, sync, finish, sessionId, where } = await start();
    await finish(2, ask);
    const gate = await read();
    const answer = () => respondToDelivery(owner, id, { action: 'answer', dispatchId: gate.dispatchId, revision: gate.revision, text: '日期' });
    await sync(3, [], { id: 'unrelated', status: 'completed' });
    await expect(answer()).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    await sync(4, [], { id: 'turn-2', status: 'completed' });
    const session = await prisma.harnessSession.findUniqueOrThrow({ where: { id: sessionId } });
    await prisma.agentNode.update({ where: { id: session.nodeId }, data: { pairingRevision: { increment: 1 } } });
    await expect(answer()).rejects.toMatchObject({ code: 'PAIRING_CHANGED' });
    expect(await prisma.harnessDispatch.count({ where })).toBe(1);
    expect((await read()).history).toEqual([]);
    await prisma.workAttemptFinalResult.updateMany({ where: { sessionId }, data: { text: '被改过的答案' } });
    expect(await read()).toMatchObject({ phase: 'awaiting_result', actions: [], result: null });
  });
  it('requests one interrupt for the live turn and waits for the native outcome', async () => {
    const { read, id, finish, lease, sync } = await start();
    await finish(2, '中间信息', 'inProgress');
    const running = await read();
    expect(running.phase).toBe('running');
    expect(running.result).toBeNull();
    const input = { action: 'interrupt', dispatchId: running.dispatchId, revision: running.revision };
    await respondToDelivery(owner, id, input);
    expect((await read()).phase).toBe('stopping');
    expect((await respondToDelivery(owner, id, input)).replayed).toBe(true);
    expect((await lease())?.commands.map(row => row.command.operation)).toEqual(['interrupt']);
    await sync(3, [{ id: 'user', turnId: 'turn-2', role: 'user', text: 'original', clientCommandId: running.commandId }],
      { id: 'turn-2', status: 'interrupted' });
    expect((await read()).phase).toBe('interrupted');
    expect((await read()).actions).toContain('retry');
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
