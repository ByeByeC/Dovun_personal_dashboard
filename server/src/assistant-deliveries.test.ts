import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from './infrastructure/prisma.js';
import { ownerActor as owner } from './application/security.js';
import { HARNESS_FEATURE, HARNESS_WORKSPACE_FEATURE } from './node-agent/harness-protocol.js';
import { dropHarnessCacheForTest, leaseHarness, syncHarness } from './application/harness-sessions.js';
import * as harnessSessions from './application/harness-sessions.js';
import { discoverPersonalHarnessProjects, personalDelegation } from './application/personal-delegation.js';
import { activateHubDispatch, processWorkDispatch } from './application/work-dispatch.js';
import { deliveryQuestion } from './application/delivery-question.js';
import { waitingWork } from './application/work-attention.js';
import { deliveryInbox, readDelivery, respondToDelivery } from './application/assistant-deliveries.js';
import { desktopOwnerKeyPair, signDesktopOwnerProof } from './application/desktop-owner-proof.js';
import { desktopDispatchConfirmScope } from './application/desktop-dispatch-trust.js';
import { personalDelegationFacts, personalResponseFacts } from './application/personal-delivery-authority.js';
import { personalRoute, specialistFor } from './personal/assistant-routing.js';
import { timelineFor } from './personal/store.js';
import { revokeWorkspaceGrant } from './personal/workspace-grant.js';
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

async function start(hub = false) {
  // The Hub parks a confirmed delegation for its lease worker instead of running it at once.
  if (hub) vi.stubEnv('DOVUN_SERVER_MODE', '1');
  const { node, confirm } = await prepare();
  const [a, b] = hub ? [await confirm(), await confirm()] : await Promise.all([confirm(), confirm()]);
  expect(a.id).toBe(b.id);
  const id = a.id!;
  const where = { workRequestId: id };
  let parent = await prisma.harnessDispatch.findFirstOrThrow({ where });
  if (hub) {
    expect(a).toMatchObject({ execution: 'awaiting_hub_lease' });
    expect(parent).toMatchObject({ state: 'awaiting_hub_lease', hubLeaseId: null });
    expect(await activateHubDispatch(parent.id)).toBe('activated');
    parent = await prisma.harnessDispatch.findFirstOrThrow({ where });
    expect(parent).toMatchObject({ hubLeaseId: expect.any(String) });
  } else {
    expect(await processWorkDispatch(parent.id)).toBe('waiting');
  }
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
  return { read, id, finish, where, sessionId, sync, lease, node };
}

beforeEach(() => dropHarnessCacheForTest());
afterEach(() => vi.unstubAllEnvs());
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
    let active = 0;
    let maxActive = 0;
    const partial = await discoverPersonalHarnessProjects(async raw => {
      const read = raw as { nodeId: string; harness: string; cursor: null };
      active += 1;
      maxActive = Math.max(maxActive, active);
      reads.push(read);
      expect(read.nodeId).toBe(node.id);
      await prisma.harnessDirectory.create({ data: { nodeId: read.nodeId, path: path + '/' + read.harness, name: '自动项目' } });
      await new Promise(resolve => setTimeout(resolve, 0));
      active -= 1;
      return { nextCursor: null };
    });
    expect(partial).toBe(false);
    expect(maxActive).toBe(1);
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
    expect(preview).toMatchObject({ blocked: 'needs_grant' });
    expect(await prisma.workRequest.count({ where: { sourceKind: 'personal', sourceSnapshotJson: { contains: '"seq":' + seq + ',' } } })).toBe(0);
    await expect(personalDelegation(owner, seq, { line, planHash: 'a'.repeat(64), issuedAt: now() }, true, discover)).rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    expect(discoveries).toBe(1);
  });
  it('offers only the Harnesses that still report the authorized path during partial discovery', async () => {
    const line = (await timelineFor(owner.id)).id;
    const node = await nativeNode(['codex', 'claude']);
    const directory = await prisma.harnessDirectory.create({ data: {
      nodeId: node.id, path: '/tmp/personal-' + randomUUID(), name: '个人原生项目',
    } });
    const refreshId = randomUUID();
    await prisma.harnessReportRefresh.createMany({ data: ['codex', 'claude'].map(harness => ({
      nodeId: node.id, harness, refreshId, complete: false, reportedAt: now(),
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
    const discover = async () => true;
    const preview = await personalDelegation(owner, seq, { line }, false, discover);
    const choices = preview.offers.filter(offer => offer.path === directory.path);
    expect(choices.map(offer => offer.harness).sort()).toEqual(['claude', 'codex']);
    expect('discoveryPartial' in preview ? preview.discoveryPartial : undefined).toBeUndefined();
    expect(await prisma.workRequest.count({ where: { sourceKind: 'personal', sourceSnapshotJson: { contains: '"seq":' + seq + ',' } } })).toBe(0);
    await prisma.harnessPathReport.deleteMany({ where: { nodeId: node.id, path: directory.path } });
    expect(await personalDelegation(owner, seq, { line }, false, discover)).toMatchObject({ blocked: 'outside', offers: [] });
    await prisma.harnessPathReport.createMany({ data: ['codex', 'claude'].map(harness => ({
      nodeId: node.id, harness, path: directory.path, name: directory.name, refreshId,
    })) });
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
    const waiting = async () => (await waitingWork(owner, {})).items.filter(item => item.target.id === id);
    expect(await waiting()).toMatchObject([{ reason: 'question', title: '保留哪一列？', target: { kind: 'delivery', id } }]);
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
    expect(await waiting()).toMatchObject([{ reason: 'delivery', target: { kind: 'delivery', id } }]);
    await respondToDelivery(owner, id, { dispatchId: result.dispatchId, revision: result.revision, action: 'followup', text: '按日期复核' });
    expect(await waiting()).toEqual([]);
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

  it('parks a Hub confirmation for the lease, then keeps the delivery visible and answerable on the Hub', async () => {
    vi.stubEnv('DOVUN_SERVER_MODE', '1');
    const parked = await prepare();
    const discover = async () => false;
    const offers = (await personalDelegation(owner, parked.seq, { line: parked.line }, false, discover)).offers;
    const confirmed = await personalDelegation(owner, parked.seq, {
      line: parked.line, planHash: offers[0]!.planHash, issuedAt: offers[0]!.issuedAt,
    }, true, discover);
    expect(confirmed).toMatchObject({ execution: 'awaiting_hub_lease' });
    // Until the lease worker runs, the delivery already shows on the Hub as waiting for the device.
    expect(await readDelivery(owner, confirmed.id!)).toMatchObject({ phase: 'waiting_device', actions: [] });
    expect((await deliveryInbox(owner, {})).items.map(item => item.id)).toContain(confirmed.id);

    const { read, id, finish, where, sessionId } = await start(true);
    const old = await finish(2, ask);
    dropHarnessCacheForTest();
    const { dispatchId, revision } = await read();
    expect((await read()).phase).toBe('decision');
    const answer = (text: string) => respondToDelivery(owner, id, { dispatchId, revision, action: 'answer', text });
    await old();
    expect((await answer('日期')).replayed).toBe(false);
    expect((await answer('日期')).replayed).toBe(true);
    // The continuation carries its own Hub lease, so the node may lease its command.
    const [parent, answer_] = await prisma.harnessDispatch.findMany({ where, orderBy: { createdAt: 'asc' } });
    expect(parent).toMatchObject({ hubLeaseId: expect.any(String) });
    expect(answer_).toMatchObject({ hubLeaseId: expect.any(String), hubLeaseAt: expect.any(String) });
    await finish(3, '清单含 7 行');
    await old();
    const result = await read();
    expect(result).toMatchObject({ phase: 'result', result: { text: '清单含 7 行', messageId: 'a3' } });
    await respondToDelivery(owner, id, { dispatchId: result.dispatchId, revision: result.revision, action: 'followup', text: '按日期复核' });
    await finish(4, '复核完成');
    expect((await read()).history.map(row => row.text)).toEqual(['日期', '按日期复核']);
    expect((await read()).worker.sessionId).toBe(sessionId);
    expect(await prisma.harnessDispatch.count({ where })).toBe(3);
    expect((await deliveryInbox(owner, {})).items.map(item => item.id)).toContain(id);
    // Nothing but the lease worker activates a parked row: the earlier confirmation is still parked.
    expect(await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: confirmed.id! } }))
      .toMatchObject({ state: 'awaiting_hub_lease', hubLeaseId: null });
  });

  it('keeps a Hub-leased delivery out of an unbound desktop, which is not its authority', async () => {
    const { read, id } = await start();
    await prisma.harnessDispatch.updateMany({ where: { workRequestId: id }, data: { hubLeaseId: randomUUID(), hubLeaseAt: now() } });
    await expect(read()).rejects.toMatchObject({ code: 'DELIVERY_NOT_FOUND' });
    expect((await deliveryInbox(owner, {})).items.map(item => item.id)).not.toContain(id);
  });

  it('lets a relayed desktop confirm only with the signed facts and an approved trust that still stands', async () => {
    vi.stubEnv('DOVUN_SERVER_MODE', '1');
    const { seq, line, preview } = await prepare();
    const discover = async () => false;
    const offer = (await preview()).offers[0]!;
    const body = { line, planHash: offer.planHash, issuedAt: offer.issuedAt };
    const created = () => prisma.workRequest.count({ where: { sourceKind: 'personal', sourceSnapshotJson: { contains: '"seq":' + seq + ',' } } });
    const relayed = (desktopOwner?: { publicKey: string; signedAt: string; signature: string }) =>
      personalDelegation(owner, seq, body, true, discover, { source: 'replica', desktopOwner: desktopOwner && { deviceId: 'synthetic-desktop', ...desktopOwner } });
    // The sync credential and the relay route alone confirm nothing.
    await expect(relayed()).rejects.toMatchObject({ code: 'HUB_OWNER_TRUST_REQUIRED' });
    const keys = desktopOwnerKeyPair();
    const workspaceId = (await timelineFor(owner.id)).workspaceId;
    const signedAt = now();
    const proof = (planHash: string) => ({
      publicKey: keys.publicKey, signedAt,
      signature: signDesktopOwnerProof(keys.privateKey, { ...personalDelegationFacts(line, seq, planHash), workspaceId, ownerId: owner.id, signedAt }),
    });
    await expect(relayed(proof(offer.planHash))).rejects.toMatchObject({ code: 'HUB_OWNER_TRUST_REQUIRED' });
    expect(await created()).toBe(0);
    const trust = await prisma.desktopDispatchTrust.create({ data: {
      workspaceId, deviceId: 'synthetic-desktop', ownerId: owner.id, publicKey: keys.publicKey,
      scopeJson: JSON.stringify([desktopDispatchConfirmScope]), state: 'active', requestedAt: signedAt, approvedAt: signedAt, updatedAt: signedAt,
    } });
    // An approved key still has to sign this exact confirmation.
    await expect(relayed(proof('a'.repeat(64)))).rejects.toMatchObject({ code: 'DESKTOP_OWNER_PROOF_INVALID' });
    await expect(relayed({ ...proof(offer.planHash), publicKey: desktopOwnerKeyPair().publicKey }))
      .rejects.toMatchObject({ code: 'HUB_OWNER_TRUST_REQUIRED' });
    expect(await created()).toBe(0);
    const confirmed = await relayed(proof(offer.planHash));
    expect(confirmed).toMatchObject({ execution: 'awaiting_hub_lease' });
    const dispatch = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: confirmed.id! } });
    expect(JSON.parse(dispatch.authorizationJson).desktopOwner).toMatchObject({ trustId: trust.id, trustRevision: 1 });
    // Asking again about the same delegation is a confirmation too, and needs the same proof.
    expect(await relayed(proof(offer.planHash))).toMatchObject({ id: confirmed.id, offers: [] });
    await expect(relayed()).rejects.toMatchObject({ code: 'HUB_OWNER_TRUST_REQUIRED' });
    await expect(relayed()).rejects.toMatchObject({ code: 'HUB_OWNER_TRUST_REQUIRED' });
    // Revoking the trust before the lease worker runs stops the parked dispatch.
    await prisma.desktopDispatchTrust.update({ where: { id: trust.id }, data: { state: 'revoked', revision: { increment: 1 } } });
    expect(await activateHubDispatch(dispatch.id)).toBe('failed');
    expect(await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatch.id } })).toMatchObject({ state: 'failed', lastError: 'DESKTOP_TRUST_REVOKED' });
    expect(await prisma.workAttempt.count({ where: { requestId: confirmed.id! } })).toBe(0);
  });

  it('confirms a note from a relayed desktop only with the signed facts and an approved trust', async () => {
    vi.stubEnv('DOVUN_SERVER_MODE', '1');
    const line = (await timelineFor(owner.id)).id;
    const title = '转发加入收集箱' + randomUUID();
    const { seq } = await prisma.personalTurn.create({ data: {
      timelineId: line, requestKey: randomUUID(), inputHash: 'test', kind: 'chat', question: '添加任务：' + title,
      status: 'completed', topic: 'delivery:v1', createdAt: now(), updatedAt: now(),
    } });
    const { record } = await personalDelegation(owner, seq, { line });
    const { planHash, issuedAt } = record!;
    const relayed = (desktopOwner?: { publicKey: string; signedAt: string; signature: string }) =>
      personalDelegation(owner, seq, { line, planHash, issuedAt }, true, async () => false,
        { source: 'replica', desktopOwner: desktopOwner && { deviceId: 'synthetic-desktop', ...desktopOwner } });
    const tasks = () => prisma.task.count({ where: { title } });
    const keys = desktopOwnerKeyPair();
    const workspaceId = (await timelineFor(owner.id)).workspaceId;
    const signedAt = now();
    const proof = (hash: string) => ({
      publicKey: keys.publicKey, signedAt,
      signature: signDesktopOwnerProof(keys.privateKey, { ...personalDelegationFacts(line, seq, hash), workspaceId, ownerId: owner.id, signedAt }),
    });
    // Adding a task is the owner's confirmation as well: the sync credential alone confirms nothing.
    await expect(relayed()).rejects.toMatchObject({ code: 'HUB_OWNER_TRUST_REQUIRED' });
    expect(await tasks()).toBe(0);
    await prisma.desktopDispatchTrust.create({ data: {
      workspaceId, deviceId: 'synthetic-desktop', ownerId: owner.id, publicKey: keys.publicKey,
      scopeJson: JSON.stringify([desktopDispatchConfirmScope]), state: 'active', requestedAt: signedAt, approvedAt: signedAt, updatedAt: signedAt,
    } });
    await expect(relayed(proof('a'.repeat(64)))).rejects.toMatchObject({ code: 'DESKTOP_OWNER_PROOF_INVALID' });
    expect(await tasks()).toBe(0);
    expect((await relayed(proof(planHash))).record?.changeId).toBeTruthy();
    expect(await tasks()).toBe(1);
  });

  it('stops a parked delegation at the lease when its workspace grant was revoked or replaced', async () => {
    vi.stubEnv('DOVUN_SERVER_MODE', '1');
    const discover = async () => false;
    const parked = async () => {
      const { seq, line, preview } = await prepare();
      const offer = (await preview()).offers[0]!;
      const confirmed = await personalDelegation(owner, seq, { line, planHash: offer.planHash, issuedAt: offer.issuedAt }, true, discover);
      return { id: confirmed.id!, line, dispatchId: (await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: confirmed.id! } })).id };
    };
    const stopped = async (row: { id: string; dispatchId: string }) => {
      expect(await activateHubDispatch(row.dispatchId)).toBe('failed');
      expect(await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: row.dispatchId } }))
        .toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
      expect(await prisma.workAttempt.count({ where: { requestId: row.id } })).toBe(0);
    };
    const revoked = await parked();
    expect(await revokeWorkspaceGrant(owner, { workspaceId: (await timelineFor(owner.id)).workspaceId, ownerId: owner.id, timelineId: revoked.line }))
      .toEqual({ revoked: true });
    await stopped(revoked);
    // Authorizing another workspace for the same timeline leaves the earlier confirmation behind as well.
    const replaced = await parked();
    await prepare();
    await stopped(replaced);
    // The refusal comes from the grant, not from the lease: a confirmation under the current grant is released.
    const current = await parked();
    expect(await activateHubDispatch(current.dispatchId)).toBe('activated');
  });

  it('ends a queued delegation with the revoked grant once the computer asks for its command', async () => {
    const { read, id, lease, where } = await start(true);
    expect((await read()).phase).not.toBe('failed');
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    // The command never reaches the computer, and the delivery says why instead of waiting to expire.
    expect((await lease())?.commands ?? []).toEqual([]);
    expect(await prisma.harnessDispatch.findFirstOrThrow({ where })).toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
    const ended = await read();
    expect(ended).toMatchObject({ phase: 'failed', actions: ['close'] });
    // What never started is not retried under an authorization that no longer stands.
    await expect(respondToDelivery(owner, id, { dispatchId: ended.dispatchId, revision: ended.revision, action: 'followup', text: '继续' }))
      .rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    await respondToDelivery(owner, id, { dispatchId: ended.dispatchId, revision: ended.revision, action: 'close' });
    expect((await read()).phase).toBe('closed');
  });

  it('keeps the revoked-grant end when the worker is still sending and writes its result late', async () => {
    const { read, id, lease, where } = await start(true);
    const [parent] = await prisma.harnessDispatch.findMany({ where, orderBy: { createdAt: 'asc' } });
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    // The worker has queued the command and is about to record that. The computer asks in between.
    await prisma.harnessDispatch.update({ where: { id: parent.id }, data: { state: 'sending', leaseUntil: new Date(Date.now() + 30_000).toISOString() } });
    expect((await lease())?.commands ?? []).toEqual([]);
    expect(await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: parent.id } }))
      .toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
    // A worker that still writes its own result, as an older one would, does not bring the delegation back.
    await prisma.harnessDispatch.update({ where: { id: parent.id }, data: { state: 'sent', lastError: null } });
    const view = await read();
    expect(view).toMatchObject({ phase: 'failed', actions: ['close'] });
    await expect(respondToDelivery(owner, id, { dispatchId: view.dispatchId, revision: view.revision, action: 'retry' }))
      .rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
  });

  it('ends a delegation with the revoked grant even when its command expired before the computer asked', async () => {
    const { read, id, lease, sessionId } = await start(true);
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    // The computer only comes back after the queue's deadline, so the lease never gets to withhold it.
    const { commandId } = await read();
    await prisma.harnessCommand.update({ where: { sessionId_commandId: { sessionId, commandId } }, data: { expiresAt: '2000-01-01T00:00:00.000Z' } });
    await lease();
    expect(await prisma.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId, commandId } } })).toMatchObject({ status: 'expired' });
    const view = await read();
    expect(view).toMatchObject({ phase: 'failed', actions: ['close'] });
    await expect(respondToDelivery(owner, id, { dispatchId: view.dispatchId, revision: view.revision, action: 'retry' }))
      .rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
  });

  it('withholds and ends a queued delegation on an unbound desktop too once its grant is revoked', async () => {
    const { read, id, lease, where } = await start();
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    expect((await lease())?.commands ?? []).toEqual([]);
    expect(await prisma.harnessDispatch.findFirstOrThrow({ where })).toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
    const view = await read();
    expect(view).toMatchObject({ phase: 'failed', actions: ['close'] });
    await expect(respondToDelivery(owner, id, { dispatchId: view.dispatchId, revision: view.revision, action: 'retry' }))
      .rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
  });

  // `dispatched` is a lease that carried the command out without an answer; `unknown` is the same command
  // after the computer went offline.
  it.each(['dispatched', 'unknown'] as const)('does not call a %s command the computer already took unexecuted when its grant is revoked', async (status) => {
    const { read, id, lease, sync, node, sessionId, where } = await start(true);
    const { commandId } = await read();
    await prisma.harnessCommand.update({
      where: { sessionId_commandId: { sessionId, commandId } }, data: { status, dispatchedAt: now() },
    });
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    // It is not delivered again. The copy already handed out cannot be taken back.
    expect((await lease())?.commands ?? []).toEqual([]);
    expect(await prisma.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId, commandId } } })).toMatchObject({ status });
    expect(await prisma.harnessDispatch.findFirstOrThrow({ where })).not.toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
    // The computer may be running it. The follow-up can be ended, never retried, and it is not called failed.
    const view = await read();
    expect(view).toMatchObject({ phase: status === 'dispatched' ? 'waiting_device' : 'unknown', actions: ['close'] });
    await expect(respondToDelivery(owner, id, { dispatchId: view.dispatchId, revision: view.revision, action: 'retry' }))
      .rejects.toMatchObject({ code: 'DELIVERY_CHANGED' });
    // The answer comes after all: the work was handed over before the revocation and goes on.
    await syncHarness(node, sessionId, { type: 'receipt', commandId, status: 'accepted' });
    await sync(2, [
      { id: 'u2', turnId: 'turn-2', role: 'user', text: 'original', clientCommandId: commandId },
      { id: 'a2', turnId: 'turn-2', role: 'assistant', phase: 'final_answer', text: '整理完成' },
    ], { id: 'turn-2', status: 'completed' });
    expect(await read()).toMatchObject({ phase: 'result', actions: ['followup', 'close'] });
  });

  it('ends the session a withheld start leaves behind, so the computer is free for the next delegation', async () => {
    vi.stubEnv('DOVUN_SERVER_MODE', '1');
    const discover = async () => false;
    const { node, line, location, confirm } = await prepare();
    const grant = await prisma.personalWorkspaceGrant.findFirstOrThrow({ where: { timelineId: line, status: 'active' } });
    const dispatchId = (await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: (await confirm()).id! } })).id;
    // The Hub has created the session and queued its start. The computer has not asked yet.
    expect(await activateHubDispatch(dispatchId)).toBe('activated');
    const parked = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } });
    const sessionId = parked.sessionId!, startCommandId = parked.startCommandId;
    expect(await prisma.harnessSession.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({ status: 'creating', activeNodeId: node.id });
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    expect((await leaseHarness(node.id, node.tokenHash))?.commands ?? []).toEqual([]);
    // The start ends the way an expired one does: the session no longer holds the computer.
    expect(await prisma.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId, commandId: startCommandId } } }))
      .toMatchObject({ status: 'failed', error: '工作区授权已撤销或已变化，未执行' });
    expect(await prisma.harnessSession.findUniqueOrThrow({ where: { id: sessionId } }))
      .toMatchObject({ status: 'failed', activeNodeId: null, error: '工作区授权已撤销或已变化，未执行' });
    expect(await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } }))
      .toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
    // Authorizing the same path again and delegating finds the computer free.
    await prisma.personalWorkspaceGrant.create({ data: {
      timelineId: line, nodeId: node.id, locationId: location.id, path: location.path, projectName: grant.projectName,
      nodeName: node.name, pairingRevision: node.pairingRevision, revision: grant.revision + 1, status: 'active', createdAt: now(),
    } });
    const { seq } = await prisma.personalTurn.create({ data: {
      timelineId: line, requestKey: randomUUID(), inputHash: 'test', kind: 'chat',
      question: (await prisma.personalTurn.findFirstOrThrow({ where: { timelineId: line, topic: 'delivery:v1' }, orderBy: { seq: 'desc' } })).question,
      status: 'completed', topic: 'delivery:v1', createdAt: now(), updatedAt: now(),
    } });
    const offer = (await personalDelegation(owner, seq, { line }, false, discover)).offers[0]!;
    const again = await personalDelegation(owner, seq, { line, planHash: offer.planHash, issuedAt: offer.issuedAt }, true, discover);
    const next = (await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: again.id! } })).id;
    expect(await activateHubDispatch(next)).toBe('activated');
    const released = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: next } });
    expect(released.sessionId).toEqual(expect.any(String));
    expect(released.sessionId).not.toBe(sessionId);
    expect(await prisma.harnessSession.count({ where: { activeNodeId: node.id } })).toBe(1);
  });

  it('ends the session even before the worker has recorded it, and only the session its own start created', async () => {
    vi.stubEnv('DOVUN_SERVER_MODE', '1');
    const { node, line, confirm } = await prepare();
    const dispatchId = (await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: (await confirm()).id! } })).id;
    expect(await activateHubDispatch(dispatchId)).toBe('activated');
    const row = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } });
    // Between creating the session and recording it, the computer asks.
    await prisma.harnessDispatch.update({ where: { id: dispatchId }, data: { sessionId: null } });
    // Another computer's session was created under the delegation's send id, which is not its start.
    const other = await nativeNode();
    const own = await prisma.harnessSession.findUniqueOrThrow({ where: { id: row.sessionId! } });
    const location = await prisma.projectLocation.create({ data: {
      projectId: (await prisma.projectLocation.findUniqueOrThrow({ where: { id: own.locationId } })).projectId,
      nodeId: other.id, path: '/tmp/' + randomUUID(), status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now(),
    } });
    const foreign = await prisma.harnessSession.create({ data: {
      nodeId: other.id, activeNodeId: other.id, locationId: location.id, harness: 'codex', projectName: '合成项目', status: 'creating',
      startCommandId: row.sendCommandId, createdAt: now(), updatedAt: now(),
    } });
    await prisma.harnessCommand.create({ data: {
      sessionId: foreign.id, commandId: row.sendCommandId,
      payload: JSON.stringify({ commandId: row.sendCommandId, operation: 'start', cwd: location.path }),
      createdAt: now(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } });
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    // That computer's lease withholds the look-alike and writes nothing.
    expect((await leaseHarness(other.id, other.tokenHash))?.commands ?? []).toEqual([]);
    expect(await prisma.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId: foreign.id, commandId: row.sendCommandId } } }))
      .toMatchObject({ status: 'queued' });
    expect(await prisma.harnessSession.findUniqueOrThrow({ where: { id: foreign.id } })).toMatchObject({ status: 'creating', activeNodeId: other.id });
    expect(await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } })).not.toMatchObject({ state: 'failed' });
    expect((await leaseHarness(node.id, node.tokenHash))?.commands ?? []).toEqual([]);
    expect(await prisma.harnessSession.findUniqueOrThrow({ where: { id: row.sessionId! } })).toMatchObject({ status: 'failed', activeNodeId: null });
    expect(await prisma.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId: row.sessionId!, commandId: row.startCommandId } } }))
      .toMatchObject({ status: 'failed' });
    // The worker's late record changes nothing about the end.
    await prisma.harnessDispatch.updateMany({ where: { id: dispatchId, sessionId: null }, data: { sessionId: row.sessionId } });
    expect((await readDelivery(owner, row.workRequestId)).phase).toBe('failed');
  });

  it('leaves alone a session another computer created under a delegation start id before it had a session', async () => {
    vi.stubEnv('DOVUN_SERVER_MODE', '1');
    const { line, confirm } = await prepare();
    const dispatchId = (await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: (await confirm()).id! } })).id;
    expect(await activateHubDispatch(dispatchId)).toBe('activated');
    const row = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } });
    const own = await prisma.harnessSession.findUniqueOrThrow({ where: { id: row.sessionId! } });
    const projectId = (await prisma.projectLocation.findUniqueOrThrow({ where: { id: own.locationId } })).projectId;
    // A start id is unique, so this can only stand in for a session that does not exist yet.
    await prisma.harnessCommand.deleteMany({ where: { sessionId: row.sessionId! } });
    await prisma.harnessSession.delete({ where: { id: row.sessionId! } });
    await prisma.harnessDispatch.update({ where: { id: dispatchId }, data: { sessionId: null } });
    const other = await nativeNode();
    const place = await prisma.projectLocation.create({ data: {
      projectId, nodeId: other.id, path: '/tmp/' + randomUUID(), status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now(),
    } });
    const foreign = await prisma.harnessSession.create({ data: {
      nodeId: other.id, activeNodeId: other.id, locationId: place.id, harness: 'codex', projectName: '合成项目', status: 'creating',
      startCommandId: row.startCommandId, createdAt: now(), updatedAt: now(),
    } });
    await prisma.harnessCommand.create({ data: {
      sessionId: foreign.id, commandId: row.startCommandId,
      payload: JSON.stringify({ commandId: row.startCommandId, operation: 'start', cwd: place.path }),
      createdAt: now(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } });
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    // The id is the delegation's own start, but the computer and the location are not its frozen target.
    expect((await leaseHarness(other.id, other.tokenHash))?.commands ?? []).toEqual([]);
    expect(await prisma.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId: foreign.id, commandId: row.startCommandId } } }))
      .toMatchObject({ status: 'queued' });
    expect(await prisma.harnessSession.findUniqueOrThrow({ where: { id: foreign.id } })).toMatchObject({ status: 'creating', activeNodeId: other.id });
    expect(await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } })).not.toMatchObject({ state: 'failed' });
  });

  it('records its send only while the delegation is still sending', async () => {
    const { node, line, confirm } = await prepare();
    const id = (await confirm()).id!;
    const dispatchId = (await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: id } })).id;
    // The session is up, so the next run of the worker gets as far as queueing the send.
    expect(await processWorkDispatch(dispatchId)).toBe('waiting');
    const sessionId = (await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } })).sessionId!;
    const threadId = randomUUID();
    await leaseHarness(node.id, node.tokenHash);
    await syncHarness(node, sessionId, { type: 'receipt', commandId: (await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } })).startCommandId, status: 'accepted' });
    await syncHarness(node, sessionId, { type: 'snapshot', threadId, epoch: 1, seq: 1, view: { messages: [], turn: null, approvals: [], error: null } });
    const queue = harnessSessions.queueHarnessCommand;
    // The grant is revoked and the computer asks between the queueing and the worker's own record.
    const queued = vi.spyOn(harnessSessions, 'queueHarnessCommand').mockImplementationOnce(async (...args) => {
      const receipt = await queue(...args);
      await revokeWorkspaceGrant(owner, { workspaceId: (await timelineFor(owner.id)).workspaceId, ownerId: owner.id, timelineId: line });
      expect((await leaseHarness(node.id, node.tokenHash))?.commands ?? []).toEqual([]);
      return receipt;
    });
    try {
      expect(await processWorkDispatch(dispatchId)).toBe('failed');
    } finally {
      queued.mockRestore();
    }
    expect(await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: dispatchId } }))
      .toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
    expect(await readDelivery(owner, id)).toMatchObject({ phase: 'failed', actions: ['close'] });
  });

  it('withholds a command of another session that carries the delegation id, and ends only the delegation', async () => {
    const { read, lease, where, sessionId } = await start(true);
    const { commandId } = await read();
    // A command is identified by its session and its id. Another computer's session queues one under the
    // same id, which the owner API allows.
    const other = await nativeNode();
    const own = await prisma.harnessSession.findUniqueOrThrow({ where: { id: sessionId } });
    const location = await prisma.projectLocation.create({ data: {
      projectId: (await prisma.projectLocation.findUniqueOrThrow({ where: { id: own.locationId } })).projectId,
      nodeId: other.id, path: '/tmp/' + randomUUID(), status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now(),
    } });
    const foreign = await prisma.harnessSession.create({ data: {
      nodeId: other.id, activeNodeId: other.id, locationId: location.id, harness: 'codex', projectName: '合成项目', status: 'ready', threadId: randomUUID(),
      startCommandId: randomUUID(), createdAt: now(), updatedAt: now(),
    } });
    await prisma.harnessCommand.create({ data: {
      sessionId: foreign.id, commandId, payload: JSON.stringify({ commandId, operation: 'send', text: '合成指令', expectedEpoch: 0 }),
      createdAt: now(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } });
    const timeline = await timelineFor(owner.id);
    await revokeWorkspaceGrant(owner, { workspaceId: timeline.workspaceId, ownerId: owner.id, timelineId: timeline.id });
    // That computer's lease withholds the look-alike. It does not end the delegation or touch that session.
    expect((await leaseHarness(other.id, other.tokenHash))?.commands ?? []).toEqual([]);
    expect(await prisma.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId: foreign.id, commandId } } }))
      .toMatchObject({ status: 'queued' });
    expect(await prisma.harnessSession.findUniqueOrThrow({ where: { id: foreign.id } })).toMatchObject({ status: 'ready', activeNodeId: other.id });
    expect(await prisma.harnessDispatch.findFirstOrThrow({ where })).not.toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
    // The delegation's own computer is the one whose lease ends it.
    expect((await lease())?.commands ?? []).toEqual([]);
    expect(await prisma.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId, commandId } } }))
      .toMatchObject({ status: 'failed', error: '工作区授权已撤销或已变化，未执行' });
    expect(await prisma.harnessDispatch.findFirstOrThrow({ where })).toMatchObject({ state: 'failed', lastError: 'WORKSPACE_GRANT_CHANGED' });
  });

  it('binds a relayed follow-up to the exact action and text it carries', async () => {
    const { read, id, finish } = await start(true);
    const resync = await finish(2, ask);
    dropHarnessCacheForTest();
    const { dispatchId, revision } = await read();
    await resync();
    const keys = desktopOwnerKeyPair();
    const workspaceId = (await timelineFor(owner.id)).workspaceId;
    const signedAt = now();
    const trust = await prisma.desktopDispatchTrust.create({ data: {
      workspaceId, deviceId: 'synthetic-desktop', ownerId: owner.id, publicKey: keys.publicKey,
      scopeJson: JSON.stringify([desktopDispatchConfirmScope]), state: 'active', requestedAt: signedAt, approvedAt: signedAt, updatedAt: signedAt,
    } });
    const relayed = (input: { dispatchId: string; revision: string; action: string; text?: string }) => ({ source: 'replica' as const, desktopOwner: {
      deviceId: 'synthetic-desktop', publicKey: keys.publicKey, signedAt,
      signature: signDesktopOwnerProof(keys.privateKey, { ...personalResponseFacts(id, input), workspaceId, ownerId: owner.id, signedAt }),
    } });
    const answer = { dispatchId, revision, action: 'answer', text: '日期' };
    // A relayed follow-up without any proof is refused like an invalid one, wherever the call comes from.
    await expect(respondToDelivery(owner, id, answer, { source: 'replica', desktopOwner: undefined }))
      .rejects.toMatchObject({ code: 'HUB_OWNER_TRUST_REQUIRED' });
    // The same revision allows several answers. A signature for one of them does not carry another.
    await expect(respondToDelivery(owner, id, { ...answer, text: '地点' }, relayed(answer)))
      .rejects.toMatchObject({ code: 'DESKTOP_OWNER_PROOF_INVALID' });
    await expect(respondToDelivery(owner, id, { ...answer, action: 'close' }, relayed(answer)))
      .rejects.toMatchObject({ code: 'DESKTOP_OWNER_PROOF_INVALID' });
    expect((await read()).phase).toBe('decision');
    expect((await respondToDelivery(owner, id, answer, relayed(answer))).replayed).toBe(false);
    // The continuation keeps the trust of the desktop that confirmed this round.
    const continuation = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: id }, orderBy: { createdAt: 'desc' } });
    expect(continuation.id).not.toBe(dispatchId);
    expect(JSON.parse(continuation.authorizationJson).desktopOwner).toMatchObject({ deviceId: 'synthetic-desktop', trustId: trust.id });
  });

  it('leases a continuation by the trust of the round that confirmed it, not of an earlier desktop', async () => {
    const { read, id, finish, where } = await start(true);
    const resync = await finish(2, ask);
    dropHarnessCacheForTest();
    const { dispatchId, revision } = await read();
    await resync();
    const [parent] = await prisma.harnessDispatch.findMany({ where, orderBy: { createdAt: 'asc' } });
    // The first round was confirmed from a desktop whose trust no longer stands.
    await prisma.harnessDispatch.update({ where: { id: parent.id }, data: { authorizationJson: JSON.stringify({
      ...JSON.parse(parent.authorizationJson), desktopOwner: { deviceId: 'old-desktop', trustId: 'revoked-trust', trustRevision: 1 },
    }) } });
    await respondToDelivery(owner, id, { dispatchId, revision, action: 'answer', text: '日期' });
    const continuation = await prisma.harnessDispatch.findFirstOrThrow({ where: { ...where, id: { not: parent.id } } });
    expect(JSON.parse(continuation.authorizationJson).desktopOwner).toBeUndefined();
    expect(continuation).toMatchObject({ state: 'sent', hubLeaseId: expect.any(String) });
  });
});
