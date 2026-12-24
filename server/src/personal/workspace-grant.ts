import { Prisma, type AgentNode, type PersonalWorkspaceGrant } from '@prisma/client';
import { z } from 'zod';
import { dispatchIntentText } from '../application/dispatch-intent.js';
import { nodeHarnesses, supportsHarnessWorkspace } from '../application/harness-library.js';
import { isOnline } from '../application/orchestration/nodes.js';
import type { Actor } from '../application/security.js';
import { assertWorkAuthority, assertWorkAuthorityScope } from '../application/work-activity-results.js';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { harnessKind, harnessNames, type HarnessKind } from '../node-agent/harness-protocol.js';
import { inputDigest } from './runtime/encoding.js';
import type { Scope } from './runtime/contracts.js';
import { indexText, publicTurn } from './store.js';

export const GRANT_QUESTION = '授权工作区';
const approveBody = z.object({
  requestKey: z.string().uuid(),
  nodeId: z.string().min(1),
  path: z.string().min(1),
  harnesses: z.array(harnessKind).optional(),
}).strict();

export type WorkspaceBlock = 'needs_grant' | 'discovery' | 'outside' | 'pairing';
export type WorkspaceCandidates =
  | { blocked: WorkspaceBlock; discoveryPartial?: boolean }
  | { grant: PersonalWorkspaceGrant; harnesses: HarnessKind[] };

function namedValue(text: string, value: string) {
  if (!value.trim()) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9_./-])${escaped}(?=$|[^a-z0-9_./-])`, 'i').test(text);
}

function sameSet(left: readonly string[], right: readonly string[]) {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function onlineWorkspaceNodes(nodes: AgentNode[]) {
  return nodes.filter(node => node.deletedAt == null && isOnline(node) && supportsHarnessWorkspace(node) && nodeHarnesses(node).length > 0);
}

export async function currentGrant(tx: Prisma.TransactionClient, timelineId: string) {
  return tx.personalWorkspaceGrant.findFirst({ where: { timelineId, status: 'active' } });
}

function grantView(row: PersonalWorkspaceGrant | null) {
  if (!row) return null;
  return {
    id: row.id, revision: row.revision, nodeId: row.nodeId, nodeName: row.nodeName,
    path: row.path, projectName: row.projectName, pairingRevision: row.pairingRevision,
  };
}

async function locationFor(tx: Prisma.TransactionClient, nodeId: string, path: string) {
  const registered = await tx.projectLocation.findFirst({
    where: { nodeId, path, status: 'verified', project: { archivedAt: null } },
    include: { project: true }, orderBy: { id: 'asc' },
  });
  if (registered) return { locationId: registered.id, projectName: registered.project.name };
  const directory = await tx.harnessDirectory.findFirst({ where: { nodeId, path } });
  if (directory) return { locationId: directory.id, projectName: directory.name };
  return null;
}

async function refreshComplete(tx: Prisma.TransactionClient, nodes: AgentNode[]) {
  for (const node of nodes) {
    const kinds = nodeHarnesses(node);
    const refreshes = await tx.harnessReportRefresh.findMany({ where: { nodeId: node.id, harness: { in: kinds } } });
    if (kinds.some(kind => !refreshes.some(row => row.harness === kind && row.complete))) return false;
  }
  return true;
}

export async function reportedHarnesses(tx: Prisma.TransactionClient, node: AgentNode, path: string) {
  const kinds = nodeHarnesses(node);
  const reports = await tx.harnessPathReport.findMany({ where: { nodeId: node.id, path, harness: { in: kinds } } });
  return kinds.filter(kind => reports.some(row => row.harness === kind));
}

/** Paths a Harness reported in this complete refresh. An incomplete computer is not an authorizable list. */
export async function listWorkspaceProjects(actor: Actor, scope: Scope) {
  assertWorkAuthority();
  return prisma.$transaction(async tx => {
    await assertWorkAuthorityScope(tx, actor, scope.workspaceId);
    const grant = grantView(await currentGrant(tx, scope.timelineId));
    const nodes = onlineWorkspaceNodes(await tx.agentNode.findMany({ where: { status: 'active', deletedAt: null } }));
    if (!await refreshComplete(tx, nodes)) return { discoveryPartial: true, items: [], grant };
    const items = [];
    for (const node of nodes) {
      const kinds = nodeHarnesses(node);
      const reports = await tx.harnessPathReport.findMany({ where: { nodeId: node.id, harness: { in: kinds } } });
      const byPath = new Map<string, HarnessKind[]>();
      for (const report of reports) {
        const harness = harnessKind.safeParse(report.harness).data;
        if (!harness || !kinds.includes(harness)) continue;
        const list = byPath.get(report.path) ?? [];
        if (!list.includes(harness)) list.push(harness);
        byPath.set(report.path, list);
      }
      for (const [path, harnesses] of byPath) {
        const location = await locationFor(tx, node.id, path);
        if (!location || !harnesses.length) continue;
        items.push({
          id: location.locationId, nodeId: node.id, nodeName: node.name, nodeVersion: node.version,
          locationId: location.locationId, path, projectName: location.projectName, harnesses: harnesses.sort(),
        });
      }
    }
    items.sort((a, b) => a.nodeName.localeCompare(b.nodeName) || a.path.localeCompare(b.path));
    return { discoveryPartial: false, items, grant };
  });
}

async function resolveAuthorizable(tx: Prisma.TransactionClient, body: z.infer<typeof approveBody>) {
  const nodes = onlineWorkspaceNodes(await tx.agentNode.findMany({ where: { status: 'active', deletedAt: null } }));
  if (!await refreshComplete(tx, nodes)) throw new DomainError('DISCOVERY_INCOMPLETE', '这次刷新不完整，不能授权', 409);
  const node = nodes.find(item => item.id === body.nodeId);
  if (!node) throw new DomainError('HARNESS_UNREPORTED', '这条路径没有 Harness 上报', 409);
  const harnesses = await reportedHarnesses(tx, node, body.path);
  if (!harnesses.length) throw new DomainError('HARNESS_UNREPORTED', '这条路径没有 Harness 上报', 409);
  if (body.harnesses && !sameSet(body.harnesses, harnesses)) {
    throw new DomainError('DISCOVERY_CHANGED', '这次刷新已变化，请重新选择', 409);
  }
  const location = await locationFor(tx, node.id, body.path);
  if (!location) throw new DomainError('HARNESS_LOCATION', '请选择这次刷新里上报的项目', 409);
  return { node, harnesses, ...location, path: body.path };
}

function digestBody(body: z.infer<typeof approveBody>) {
  return inputDigest({
    nodeId: body.nodeId, path: body.path,
    harnesses: body.harnesses ? [...body.harnesses].sort() : null,
  });
}

/** Approve one workspace for this timeline. A later approval replaces the previous active grant. */
export async function approveWorkspaceGrant(actor: Actor, scope: Scope, raw: unknown) {
  assertWorkAuthority();
  const body = approveBody.parse(raw);
  const hash = digestBody(body);
  try {
    return await prisma.$transaction(async tx => {
      await assertWorkAuthorityScope(tx, actor, scope.workspaceId);
      const existing = await tx.personalTurn.findUnique({
        where: { timelineId_requestKey: { timelineId: scope.timelineId, requestKey: body.requestKey } },
      });
      if (existing) {
        if (existing.inputHash !== hash || existing.question !== GRANT_QUESTION) {
          throw new DomainError('REQUEST_CONFLICT', '这次批准和上次提交不一致', 409);
        }
        return publicTurn(existing);
      }
      const resolved = await resolveAuthorizable(tx, body);
      const previous = await currentGrant(tx, scope.timelineId);
      const max = await tx.personalWorkspaceGrant.aggregate({
        where: { timelineId: scope.timelineId }, _max: { revision: true },
      });
      const revision = (max._max.revision ?? 0) + 1;
      if (previous) await tx.personalWorkspaceGrant.update({ where: { id: previous.id }, data: { status: 'replaced' } });
      const now = new Date().toISOString();
      await tx.personalWorkspaceGrant.create({ data: {
        timelineId: scope.timelineId, nodeId: resolved.node.id, locationId: resolved.locationId,
        path: resolved.path, projectName: resolved.projectName, nodeName: resolved.node.name,
        pairingRevision: resolved.node.pairingRevision, revision, status: 'active', createdAt: now,
      } });
      const answer = `${resolved.node.name} · ${resolved.projectName}\n${resolved.path}`;
      const turn = await tx.personalTurn.create({ data: {
        timelineId: scope.timelineId, requestKey: body.requestKey, inputHash: hash, kind: 'chat', topic: '',
        question: GRANT_QUESTION, answer, status: 'completed', updatedAt: now, createdAt: now,
      } });
      await indexText(tx, turn, turn.question);
      await indexText(tx, turn, turn.answer);
      return publicTurn(turn);
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      if (String(error.message).includes('PersonalWorkspaceGrant_one_active')) {
        throw new DomainError('GRANT_CONFLICT', '授权已变化，请重试', 409);
      }
      const again = await prisma.personalTurn.findUnique({
        where: { timelineId_requestKey: { timelineId: scope.timelineId, requestKey: body.requestKey } },
      });
      if (again && again.inputHash === hash && again.question === GRANT_QUESTION) return publicTurn(again);
      throw new DomainError('REQUEST_CONFLICT', '这次批准和上次提交不一致', 409);
    }
    throw error;
  }
}

export async function revokeWorkspaceGrant(actor: Actor, scope: Scope) {
  assertWorkAuthority();
  return prisma.$transaction(async tx => {
    await assertWorkAuthorityScope(tx, actor, scope.workspaceId);
    const grant = await currentGrant(tx, scope.timelineId);
    if (!grant) return { revoked: false };
    await tx.personalWorkspaceGrant.update({ where: { id: grant.id }, data: { status: 'revoked' } });
    return { revoked: true };
  });
}

async function namesOutside(tx: Prisma.TransactionClient, text: string, grant: PersonalWorkspaceGrant) {
  const nodes = await tx.agentNode.findMany({ where: { status: 'active', deletedAt: null } });
  if (nodes.some(node => node.id !== grant.nodeId && (namedValue(text, node.id) || namedValue(text, node.name)))) return true;
  const complete = await tx.harnessReportRefresh.findMany({ where: { complete: true } });
  const fresh = new Set(complete.map(row => `${row.nodeId}\0${row.harness}`));
  const reports = await tx.harnessPathReport.findMany();
  return reports.some(report => {
    if (!fresh.has(`${report.nodeId}\0${report.harness}`) || report.path === grant.path) return false;
    return namedValue(text, report.path)
      || (report.name !== grant.projectName && report.name !== grant.nodeName && namedValue(text, report.name));
  });
}

/** Harnesses that still report the current grant. A partial refresh is not a candidate set. */
export async function personalWorkspaceCandidates(tx: Prisma.TransactionClient, input: {
  timelineId: string; question: string; discoveryPartial: boolean;
}): Promise<WorkspaceCandidates> {
  if (input.discoveryPartial) return { blocked: 'discovery', discoveryPartial: true };
  const grant = await currentGrant(tx, input.timelineId);
  if (!grant) return { blocked: 'needs_grant' };
  const node = await tx.agentNode.findFirst({ where: { id: grant.nodeId, status: 'active', deletedAt: null } });
  const supported = node ? nodeHarnesses(node) : [];
  if (!node || !isOnline(node) || node.pairingRevision !== grant.pairingRevision || !supported.length) {
    return { blocked: 'pairing' };
  }
  if (!await refreshComplete(tx, [node])) return { blocked: 'discovery', discoveryPartial: true };
  const reported = await reportedHarnesses(tx, node, grant.path);
  const text = dispatchIntentText(input.question);
  const named = harnessKind.options.filter(kind => namedValue(text, kind) || namedValue(text, harnessNames[kind]));
  if (named.some(kind => !reported.includes(kind)) || !reported.length || await namesOutside(tx, text, grant)) {
    return { blocked: 'outside' };
  }
  const harnesses = named.length ? reported.filter(kind => named.includes(kind)) : reported;
  return harnesses.length ? { grant, harnesses } : { blocked: 'outside' };
}
