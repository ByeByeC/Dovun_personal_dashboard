import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';
import { ownerActor as owner } from '../application/security.js';
import { HARNESS_FEATURE, HARNESS_WORKSPACE_FEATURE } from '../node-agent/harness-protocol.js';
import { requestHarnessRead } from '../application/harness-library.js';
import { indexNativeHarnessThreads } from '../application/harness-sessions.js';
import { replaceHarnessPathReports } from '../application/harness-path-reports.js';
import { timelineFor } from './store.js';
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
  if (complete) await prisma.harnessPathReport.create({ data: { nodeId, harness: 'codex', path, name, refreshId } });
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

  it('rejects a path with no Harness, an incomplete refresh, a stale Harness list, and a bound desktop', async () => {
    const { scope, node, path } = await workspaceNode();
    await expect(approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: node.id, path }))
      .rejects.toMatchObject({ code: 'DISCOVERY_INCOMPLETE' });
    await report(node.id, path, '已上报项目', false);
    await expect(approveWorkspaceGrant(owner, scope, { requestKey: randomUUID(), nodeId: node.id, path }))
      .rejects.toMatchObject({ code: 'DISCOVERY_INCOMPLETE' });
    expect(await listWorkspaceProjects(owner, scope)).toMatchObject({ discoveryPartial: true, items: [] });
    await prisma.harnessReportRefresh.update({ where: { nodeId_harness: { nodeId: node.id, harness: 'codex' } }, data: { complete: true } });
    await prisma.harnessPathReport.create({ data: { nodeId: node.id, harness: 'codex', path, name: '已上报项目', refreshId: randomUUID() } });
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

  it('keeps one active grant per timeline and drops an incomplete report', async () => {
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
    expect(await prisma.harnessPathReport.count({ where: { nodeId: node.id } })).toBe(0);
    expect(await listWorkspaceProjects(owner, scope)).toMatchObject({ discoveryPartial: true, items: [] });
  });

  it('replaces reports only for a complete non-archived index', async () => {
    const { node, path } = await workspaceNode();
    const kept = randomUUID();
    await prisma.harnessPathReport.create({ data: { nodeId: node.id, harness: 'codex', path, name: '旧项目', refreshId: kept } });
    await prisma.harnessReportRefresh.create({ data: { nodeId: node.id, harness: 'codex', refreshId: kept, complete: true, reportedAt: now() } });
    read.mockResolvedValueOnce({ threads: [], projects: [], nextCursor: null } as never);
    await indexNativeHarnessThreads({ nodeId: node.id, archived: true });
    expect(await prisma.harnessPathReport.count({ where: { nodeId: node.id, path } })).toBe(1);
    read.mockRejectedValueOnce(new Error('archived failed'));
    await expect(indexNativeHarnessThreads({ nodeId: node.id, archived: true })).rejects.toThrow('archived failed');
    expect(await prisma.harnessReportRefresh.findUnique({ where: { nodeId_harness: { nodeId: node.id, harness: 'codex' } } })).toMatchObject({ complete: true });
    read.mockResolvedValueOnce({ threads: [], projects: [{ cwd: path, name: '已上报项目' }], nextCursor: 'more' } as never);
    await indexNativeHarnessThreads({ nodeId: node.id });
    expect(await prisma.harnessPathReport.count({ where: { nodeId: node.id } })).toBe(0);
    expect(await prisma.harnessReportRefresh.findUnique({ where: { nodeId_harness: { nodeId: node.id, harness: 'codex' } } })).toMatchObject({ complete: false });
    read.mockResolvedValueOnce({ threads: [{ threadId: 't', title: 't', updatedAt: now(), cwd: path + '/thread', name: '线程' }], projects: [{ cwd: path, name: '已上报项目' }], nextCursor: null } as never);
    await indexNativeHarnessThreads({ nodeId: node.id });
    const paths = (await prisma.harnessPathReport.findMany({ where: { nodeId: node.id } })).map(row => row.path).sort();
    expect(paths).toEqual([path, path + '/thread'].sort());
    expect(await prisma.harnessReportRefresh.findUnique({ where: { nodeId_harness: { nodeId: node.id, harness: 'codex' } } })).toMatchObject({ complete: true });
  });
});
