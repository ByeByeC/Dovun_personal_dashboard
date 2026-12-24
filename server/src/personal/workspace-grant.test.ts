import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { messagesTokens } from '../agent/context-budget.js';
import { ownerActor as owner } from '../application/security.js';
import { HARNESS_FEATURE, HARNESS_WORKSPACE_FEATURE } from '../node-agent/harness-protocol.js';
import { requestHarnessRead } from '../application/harness-library.js';
import { indexNativeHarnessThreads } from '../application/harness-sessions.js';
import { replaceHarnessPathReports } from '../application/harness-path-reports.js';
import { timelineFor } from './store.js';
import type { WorkspaceBlockReason, WorkspaceStatus } from './context/contracts.js';
import { readWorkspaceStatus, workspaceGrantKey } from './workspace-status.js';
import { approveWorkspaceGrant, listWorkspaceProjects, revokeWorkspaceGrant } from './workspace-grant.js';
import * as replica from '../application/sync-replica.js';

vi.mock('../application/harness-library.js', async () => {
  const actual = await vi.importActual<typeof import('../application/harness-library.js')>('../application/harness-library.js');
  return { ...actual, requestHarnessRead: vi.fn() };
});

const now = () => new Date().toISOString();
const read = vi.mocked(requestHarnessRead);

async function workspaceNode() {
  const timeline = await timelineFor(owner.id);
  const scope = { ownerId: timeline.ownerId, workspaceId: timeline.workspaceId, timelineId: timeline.id };
  const node = await prisma.agentNode.create({ data: {
    name: '授权电脑', tokenHash: randomUUID(), status: 'active', platform: 'darwin', version: '1.2.3',
    capabilitiesJson: JSON.stringify({
      harnessSessions: HARNESS_FEATURE, harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: ['codex'],
    }),
    lastSeenAt: now(), createdAt: now(), updatedAt: now(),
  } });
  const path = '/tmp/granted-' + randomUUID();
  const directory = await prisma.harnessDirectory.create({ data: { nodeId: node.id, path, name: '已上报项目' } });
  return { scope, node, path, directory };
}

async function report(nodeId: string, path: string, name: string, complete = true) {
  const refreshId = randomUUID();
  await prisma.harnessReportRefresh.create({ data: {
    nodeId, harness: 'codex', refreshId, complete, reportedAt: now(),
  } });
  await prisma.harnessPathReport.create({ data: { nodeId, harness: 'codex', path, name, refreshId } });
}

beforeEach(() => { read.mockReset(); });

describe('workspace grant', () => {
  it('approves, replaces and revokes one current workspace', async () => {
    const { scope, node, path } = await workspaceNode();
    await report(node.id, path, '已上报项目');
    const body = { requestKey: randomUUID(), nodeId: node.id, path, harnesses: ['codex' as const] };
    const first = await approveWorkspaceGrant(owner, scope, body);
    const replay = await approveWorkspaceGrant(owner, scope, body);
    expect(replay.seq).toBe(first.seq);
    expect(replay.question).toBe('授权工作区');
    expect(replay.answer).toBe(`${node.name} · 已上报项目\n${path}`);
    expect(await prisma.personalWorkspaceGrant.count({ where: { timelineId: scope.timelineId, status: 'active' } })).toBe(1);
    await expect(approveWorkspaceGrant(owner, scope, { ...body, path: path + '-other' })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    const replaced = await approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: node.id, path });
    expect(replaced.seq).not.toBe(first.seq);
    expect(await prisma.personalWorkspaceGrant.count({ where: { timelineId: scope.timelineId, status: 'active' } })).toBe(1);
    expect(await prisma.personalWorkspaceGrant.findFirst({ where: { timelineId: scope.timelineId, status: 'active' } })).toMatchObject({ revision: 2 });
    expect(await revokeWorkspaceGrant(owner, scope)).toEqual({ revoked: true });
    expect(await prisma.personalWorkspaceGrant.count({ where: { timelineId: scope.timelineId, status: 'active' } })).toBe(0);
    const listed = await listWorkspaceProjects(owner, scope);
    expect(listed.discoveryPartial).toBe(false);
    expect(listed.grant).toBeNull();
    expect(listed.items).toEqual([expect.objectContaining({ nodeId: node.id, path, harnesses: ['codex'], nodeVersion: '1.2.3' })]);
  });

  it('rejects a path with no Harness, a stale Harness list, and a bound desktop', async () => {
    const { scope, node, path } = await workspaceNode();
    await expect(approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: node.id, path }))
      .rejects.toMatchObject({ code: 'HARNESS_UNREPORTED' });
    await report(node.id, path, '已上报项目', false);
    expect(await listWorkspaceProjects(owner, scope)).toMatchObject({
      discoveryPartial: true,
      items: expect.arrayContaining([expect.objectContaining({ nodeId: node.id, path, harnesses: ['codex'] })]),
    });
    await prisma.harnessReportRefresh.update({ where: { nodeId_harness: { nodeId: node.id, harness: 'codex' } }, data: { complete: true } });
    await expect(approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: node.id, path: path + '/missing' }))
      .rejects.toMatchObject({ code: 'HARNESS_UNREPORTED' });
    await expect(approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: node.id, path, harnesses: ['claude'] }))
      .rejects.toMatchObject({ code: 'DISCOVERY_CHANGED' });
    const beforeBound = await prisma.personalWorkspaceGrant.count({ where: { timelineId: scope.timelineId } });
    expect(await prisma.personalWorkspaceGrant.count({ where: { timelineId: scope.timelineId, status: 'active' } })).toBe(0);
    const binding = vi.spyOn(replica, 'activeSyncBinding').mockReturnValue({ url: 'https://example.invalid', token: 'secret' } as NonNullable<ReturnType<typeof replica.activeSyncBinding>>);
    await expect(approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: node.id, path }))
      .rejects.toMatchObject({ code: 'WORK_ACTIVITY_LOCAL_ONLY' });
    binding.mockRestore();
    expect(await prisma.personalWorkspaceGrant.count({ where: { timelineId: scope.timelineId } })).toBe(beforeBound);
    expect(await prisma.personalWorkspaceGrant.count({ where: { timelineId: scope.timelineId, status: 'active' } })).toBe(0);
  });

  it('keeps one active grant per timeline and authorizes a partial first page', async () => {
    const { scope, node, path } = await workspaceNode();
    const base = {
      timelineId: scope.timelineId, nodeId: node.id, locationId: node.id, path, projectName: '已上报项目',
      nodeName: node.name, pairingRevision: 1, status: 'active', createdAt: now(),
    };
    await prisma.personalWorkspaceGrant.create({ data: { ...base, revision: 1 } });
    await expect(prisma.personalWorkspaceGrant.create({ data: { ...base, revision: 2 } })).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    await prisma.$transaction(tx => replaceHarnessPathReports(tx, {
      nodeId: node.id, harness: 'codex', complete: false, projects: [], threads: [{ cwd: path, name: '已上报项目' }],
      refreshId: randomUUID(), reportedAt: now(),
    }));
    expect(await prisma.harnessPathReport.count({ where: { nodeId: node.id } })).toBe(1);
    expect(await listWorkspaceProjects(owner, scope)).toMatchObject({
      discoveryPartial: true,
      items: expect.arrayContaining([expect.objectContaining({ nodeId: node.id, path })]),
    });
    await approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: node.id, path, harnesses: ['codex'] });
    expect(await prisma.personalWorkspaceGrant.findFirstOrThrow({ where: { timelineId: scope.timelineId, status: 'active' } })).toMatchObject({ path });
  });

  it('keeps partial pages, accumulates continuations and preserves them after a later failure', async () => {
    const { node, path } = await workspaceNode();
    const kept = randomUUID();
    const refresh = { nodeId_harness: { nodeId: node.id, harness: 'codex' } };
    await prisma.harnessPathReport.create({ data: { nodeId: node.id, harness: 'codex', path, name: '旧项目', refreshId: kept } });
    await prisma.harnessReportRefresh.create({ data: { nodeId: node.id, harness: 'codex', refreshId: kept, complete: true, reportedAt: now() } });
    read.mockResolvedValueOnce({ threads: [], projects: [], nextCursor: null } as never);
    await indexNativeHarnessThreads({ nodeId: node.id, archived: true });
    expect(await prisma.harnessPathReport.count({ where: { nodeId: node.id, path } })).toBe(1);
    read.mockRejectedValueOnce(new Error('archived failed'));
    await expect(indexNativeHarnessThreads({ nodeId: node.id, archived: true })).rejects.toThrow('archived failed');
    expect(await prisma.harnessReportRefresh.findUnique({ where: refresh })).toMatchObject({ complete: true });

    read.mockResolvedValueOnce({ threads: [], projects: [{ cwd: path, name: '已上报项目' }], nextCursor: 'more' } as never);
    await indexNativeHarnessThreads({ nodeId: node.id });
    expect((await prisma.harnessPathReport.findMany({ where: { nodeId: node.id } })).map(row => row.path)).toEqual([path]);
    expect(await prisma.harnessReportRefresh.findUnique({ where: refresh })).toMatchObject({ complete: false });

    read.mockResolvedValueOnce({
      threads: [{ threadId: 't', title: 't', updatedAt: now(), cwd: path + '/thread', name: '线程' }],
      projects: [{ cwd: path, name: '已上报项目' }], nextCursor: 'last',
    } as never);
    await indexNativeHarnessThreads({ nodeId: node.id, cursor: 'more' });
    expect(await prisma.harnessPathReport.count({ where: { nodeId: node.id } })).toBe(2);
    expect(await prisma.harnessReportRefresh.findUnique({ where: refresh })).toMatchObject({ complete: false });

    read.mockRejectedValueOnce(new Error('continuation failed'));
    await expect(indexNativeHarnessThreads({ nodeId: node.id, cursor: 'last' })).rejects.toThrow('continuation failed');
    expect(await prisma.harnessPathReport.count({ where: { nodeId: node.id } })).toBe(2);
    expect(await prisma.harnessReportRefresh.findUnique({ where: refresh })).toMatchObject({ complete: false });

    read.mockResolvedValueOnce({
      threads: [{ threadId: 't2', title: 't2', updatedAt: now(), cwd: path + '/thread', name: '线程' }],
      projects: [{ cwd: path, name: '已上报项目' }], nextCursor: null,
    } as never);
    await indexNativeHarnessThreads({ nodeId: node.id, cursor: 'last' });
    const paths = (await prisma.harnessPathReport.findMany({ where: { nodeId: node.id } })).map(row => row.path).sort();
    expect(paths).toEqual([path, path + '/thread'].sort());
    expect(await prisma.harnessReportRefresh.findUnique({ where: refresh })).toMatchObject({ complete: true });
  });
});

describe('workspace status', () => {
  const stale = () => new Date(Date.now() - 10 * 60_000).toISOString();
  async function computer(name: string, data: { lastSeenAt?: string | null; status?: string; kinds?: string[] } = {}) {
    const stamp = now();
    return prisma.agentNode.create({ data: {
      name, tokenHash: randomUUID(), status: data.status ?? 'active', platform: 'darwin', version: 'fixture',
      capabilitiesJson: JSON.stringify({
        harnessSessions: HARNESS_FEATURE, harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: data.kinds ?? ['codex'],
      }),
      lastSeenAt: stamp, createdAt: stamp, updatedAt: stamp,
      ...(data.lastSeenAt === undefined ? {} : { lastSeenAt: data.lastSeenAt }),
    } });
  }
  type Live = Extract<WorkspaceStatus, { available: true }>;
  const blockTokens = (status: WorkspaceStatus) =>
    messagesTokens([{ role: 'user', content: JSON.stringify({ kind: 'workspace-status', ...status }) }]);
  // The status lists every paired computer, so earlier cases in this file must not show up in it.
  beforeEach(async () => {
    await prisma.agentNode.updateMany({ where: { deletedAt: null }, data: { deletedAt: now() } });
    // Earlier cases leave legacy computer reads on the shared timeline, and they take room in the recent list.
    await prisma.personalRuntimeTask.deleteMany({});
    await prisma.personalTurn.deleteMany({ where: { kind: 'device' } });
  });

  it('reports each computer by its real connection and says exactly what blocks delegation', async () => {
    const tag = randomUUID().slice(0, 8);
    const timeline = await timelineFor(owner.id);
    const scope = { ownerId: timeline.ownerId, workspaceId: timeline.workspaceId, timelineId: timeline.id };
    const read = () => prisma.$transaction(tx => readWorkspaceStatus(tx, owner, scope));
    const key = () => prisma.$transaction(tx => workspaceGrantKey(tx, timeline.id));
    await revokeWorkspaceGrant(owner, scope);
    const online = await computer(tag + '-在线');
    const offline = await computer(tag + '-离线', { lastSeenAt: stale(), kinds: ['zcode', 'claude'] });
    const unknown = await computer(tag + '-未知', { lastSeenAt: null });
    const revoked = await computer(tag + '-撤销', { status: 'revoked' });
    // One legacy computer read that the computer never explained.
    const legacy = await prisma.personalTurn.create({ data: {
      timelineId: timeline.id, requestKey: randomUUID(), inputHash: 'hash', kind: 'device', topic: '', question: '读取分支',
      status: 'failed', createdAt: now(), updatedAt: now(),
    } });
    await prisma.personalRuntimeTask.create({ data: {
      id: 'task-' + legacy.seq, ownerId: timeline.ownerId, workspaceId: timeline.workspaceId, timelineId: timeline.id,
      rootEventId: 'event-' + legacy.seq, originSeq: legacy.seq, inputKind: 'read', inputJson: '{}', state: 'failed',
      reasonCode: 'READ_FAILED', revision: 1, checkpointJson: JSON.stringify({
        version: 1, revision: 1, taskId: 'task-' + legacy.seq, scope, rootEventId: 'event-' + legacy.seq, originSeq: legacy.seq,
        stage: 'settle', goalRef: { kind: 'turn', seq: legacy.seq }, wait: null, action: null, sourceRefs: [],
      }),
    } });

    const before = await read();
    expect(before.grant).toBeNull();
    expect(before.status).toMatchObject({ available: true, canDelegate: false, reason: 'no_grant', note: '尚未授权工作区', grant: null });
    const mine = (status: Live) => status.computers.filter(item => item.name.startsWith(tag));
    expect(mine(before.status as Live).map(({ name, connection }) => [name, connection])).toEqual([
      [online.name, 'online'], [offline.name, 'offline'], [unknown.name, 'unknown'], [revoked.name, 'revoked'],
    ]);
    expect(mine(before.status as Live).find(item => item.name === offline.name)?.harnesses).toEqual(['zcode', 'claude']);
    expect(JSON.stringify(before)).not.toContain(online.id);
    expect(JSON.stringify(before)).not.toContain(online.tokenHash);

    const path = '/tmp/status-' + tag;
    await prisma.harnessDirectory.create({ data: { nodeId: online.id, path, name: '状态项目' } });
    await report(online.id, path, '状态项目');
    await approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: online.id, path });
    const granted = await read();
    const first = await prisma.personalWorkspaceGrant.findFirstOrThrow({ where: { timelineId: timeline.id, status: 'active' } });
    expect(granted.grant).toBe(`${first.id}:${first.revision}`);
    expect(granted.status).toMatchObject({
      available: true, canDelegate: true, reason: null, note: null,
      grant: { computer: online.name, project: '状态项目', path, revision: first.revision, harnesses: ['codex'] },
      recent: [{ seq: legacy.seq, kind: 'read', state: 'failed', detail: '电脑未提供进一步的失败原因' }],
    });
    // The identity follows the grant only: a heartbeat is not a change.
    expect(await key()).toBe(granted.grant);
    await prisma.agentNode.update({ where: { id: online.id }, data: { lastSeenAt: now() } });
    expect(await key()).toBe(granted.grant);

    const blocked = async (reason: WorkspaceBlockReason, note: string) => {
      expect((await read()).status).toMatchObject({ canDelegate: false, reason, note });
    };
    await prisma.agentNode.update({ where: { id: online.id }, data: { lastSeenAt: stale() } });
    await blocked('computer_offline', '授权的电脑不在线，或配对已变化');
    await prisma.agentNode.update({ where: { id: online.id }, data: { lastSeenAt: now() } });
    const refresh = { nodeId_harness: { nodeId: online.id, harness: 'codex' } };
    await prisma.harnessReportRefresh.update({ where: refresh, data: { complete: false } });
    expect((await read()).status).toMatchObject({ canDelegate: true, reason: null, note: null });
    await prisma.harnessReportRefresh.update({ where: refresh, data: { complete: true } });
    await prisma.harnessPathReport.deleteMany({ where: { nodeId: online.id, path } });
    await blocked('path_unreported', '授权的路径已没有 Harness 上报');
    expect((await read()).status).toMatchObject({ grant: expect.objectContaining({ harnesses: [] }) });

    // A new grant is a new identity, and the status never leaves its own workspace.
    await prisma.harnessPathReport.create({ data: { nodeId: online.id, harness: 'codex', path, name: '状态项目', refreshId: randomUUID() } });
    await approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: online.id, path });
    expect(await key()).not.toBe(granted.grant);
    expect((await read()).status).toMatchObject({ canDelegate: true, grant: expect.objectContaining({ revision: first.revision + 1 }) });
    await expect(prisma.$transaction(tx => readWorkspaceStatus(tx, owner, { ...scope, workspaceId: 'another-workspace' })))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('explains a failed delegation and caps long lists inside the status budget', async () => {
    const tag = randomUUID().slice(0, 8);
    const timeline = await timelineFor(owner.id);
    const scope = { ownerId: timeline.ownerId, workspaceId: timeline.workspaceId, timelineId: timeline.id };
    for (let index = 0; index < 8; index += 1) await computer(`${tag}-${index}`);
    const target = JSON.stringify({ nodeName: '状态执行端', path: '/tmp/status-work' });
    const delegations = [
      ['failed', 'failed', 'NODE_OFFLINE', 40], ['pending', 'pending_session', null, 41],
      ['offline', 'failed', 'HARNESS_OFFLINE', 42], ['raw', 'failed', null, 43],
    ] as const;
    for (const [suffix, state, error, seq] of delegations) {
      const id = `status-${tag}-${suffix}`;
      const at = now();
      await prisma.workRequest.create({ data: {
        id, tracking: 'direct', ownerId: owner.id, requestId: id, requestHash: 'a'.repeat(64), sourceKind: 'personal',
        sourceSnapshotJson: JSON.stringify({ kind: 'personal', seq }),
        briefJson: JSON.stringify({ instruction: '梳理这个仓库的分支', attachments: [], capturedAt: at }), briefHash: 'b'.repeat(64),
        targetNodeId: 'status-node', targetLocationId: 'status-location', targetHarness: 'codex', targetJson: target,
        groupId: id, createdAt: at,
      } });
      await prisma.harnessDispatch.create({ data: {
        workRequestId: id, ownerId: owner.id, conversationId: '', sourceMessageId: '', targetJson: target, requestHash: 'a'.repeat(64),
        briefHash: 'b'.repeat(64), workspaceId: timeline.workspaceId, authorizedAt: at, startCommandId: id + '-start',
        sendCommandId: id + '-send', state, lastError: error, createdAt: at, updatedAt: at,
      } });
    }
    // The computer reported a failure in its own words, with a path and an address in them.
    await prisma.harnessSession.create({ data: {
      id: `status-${tag}-session`, startCommandId: `status-${tag}-raw-start`, nodeId: 'status-node', locationId: 'status-location',
      projectName: tag, status: 'failed', error: '打开 /Users/synthetic/secret 失败 https://example.invalid/x?token=abc',
      createdAt: now(), updatedAt: now(),
    } });
    await prisma.harnessDispatch.updateMany({ where: { startCommandId: `status-${tag}-raw-start` }, data: { sessionId: `status-${tag}-session` } });
    const { status } = await prisma.$transaction(tx => readWorkspaceStatus(tx, owner, scope));
    expect(status.available).toBe(true);
    if (!status.available) throw new Error('unreachable');
    const total = await prisma.agentNode.count({ where: { deletedAt: null, status: { in: ['active', 'revoked'] } } });
    expect(status.computers).toHaveLength(Math.min(total, 6));
    expect(status.truncated).toBe(total > 6);
    expect(status.recent.filter(item => item.kind === 'delegation')).toEqual([
      // A reason this side wrote is explained. Anything else, a code it does not know or what the computer
      // reported in its own words, becomes a plain statement: that text stays on the owner's card.
      { seq: 40, kind: 'delegation', state: 'failed', harness: 'codex', task: '梳理这个仓库的分支', detail: '派发在发送前停止' },
      { seq: 41, kind: 'delegation', state: 'waiting_device', harness: 'codex', task: '梳理这个仓库的分支' },
      { seq: 42, kind: 'delegation', state: 'failed', harness: 'codex', task: '梳理这个仓库的分支', detail: '电脑离线或配对已变化' },
      { seq: 43, kind: 'delegation', state: 'failed', harness: 'codex', task: '梳理这个仓库的分支', detail: '执行端报告执行失败' },
    ]);
    expect(JSON.stringify(status.recent)).not.toMatch(/secret|example\.invalid|token=|abc|打开|synthetic/);
    expect(blockTokens(status)).toBeLessThanOrEqual(560);
  });

  // `dispatched` is a lease that carried the command out without an answer; `unknown` is the same command
  // after the computer went offline.
  it.each(['dispatched', 'unknown'] as const)('tells the model to wait for a %s command the computer already took, not that it was not executed', async (handed) => {
    const tag = randomUUID().slice(0, 8);
    const timeline = await timelineFor(owner.id);
    const scope = { ownerId: timeline.ownerId, workspaceId: timeline.workspaceId, timelineId: timeline.id };
    const target = JSON.stringify({ nodeName: '状态执行端', path: '/tmp/status-work' });
    const id = `status-${tag}-handed`, at = now();
    const seq = handed === 'dispatched' ? 7 : 8;
    await prisma.workRequest.create({ data: {
      id, tracking: 'direct', ownerId: owner.id, requestId: id, requestHash: 'a'.repeat(64), sourceKind: 'personal',
      sourceSnapshotJson: JSON.stringify({ kind: 'personal', seq }),
      briefJson: JSON.stringify({ instruction: '梳理这个仓库的分支', attachments: [], capturedAt: at }), briefHash: 'b'.repeat(64),
      targetNodeId: 'status-node', targetLocationId: 'status-location', targetHarness: 'codex', targetJson: target,
      groupId: id, createdAt: at,
    } });
    await prisma.harnessSession.create({ data: {
      id: id + '-session', startCommandId: id + '-start', nodeId: 'status-node', locationId: 'status-location',
      projectName: tag, status: 'ready', threadId: tag, createdAt: at, updatedAt: at,
    } });
    // The plan was built on a grant that is no longer the active one.
    await prisma.harnessDispatchPlan.create({ data: {
      id: id + '-plan', ownerId: owner.id, workspaceId: timeline.workspaceId, conversationId: '', sourceMessageId: '',
      targetJson: target, operationId: id, inputJson: JSON.stringify({ kind: 'personal', line: timeline.id, workspaceGrant: { id: 'gone', revision: 1 } }),
      planHash: 'c'.repeat(64), createdAt: at, expiresAt: at,
    } });
    await prisma.harnessDispatch.create({ data: {
      workRequestId: id, ownerId: owner.id, conversationId: '', sourceMessageId: '', targetJson: target, requestHash: 'a'.repeat(64),
      briefHash: 'b'.repeat(64), workspaceId: timeline.workspaceId, authorizedAt: at, authorizationId: id + '-plan',
      authorizationHash: 'c'.repeat(64), startCommandId: id + '-start', sendCommandId: id + '-send', sessionId: id + '-session',
      state: 'sent', createdAt: at, updatedAt: at,
    } });
    // A lease carried the command out and the computer has not answered.
    await prisma.harnessCommand.create({ data: {
      sessionId: id + '-session', commandId: id + '-send', status: handed, dispatchedAt: at,
      payload: JSON.stringify({ commandId: id + '-send', operation: 'send', text: '梳理这个仓库的分支' }), createdAt: at,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } });
    const { status } = await prisma.$transaction(tx => readWorkspaceStatus(tx, owner, scope));
    if (!status.available) throw new Error('unreachable');
    expect(status.recent.filter(item => item.seq === seq)).toEqual([{
      seq, kind: 'delegation', state: handed === 'dispatched' ? 'waiting_device' : 'unknown', harness: 'codex', task: '梳理这个仓库的分支',
      detail: '工作区授权已撤销或已变化，不会再重试；指令可能已交给电脑，结果待核实',
    }]);
  });
});
