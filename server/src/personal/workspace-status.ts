import type { AgentNode, Prisma } from '@prisma/client';
import { messagesTokens } from '../agent/context-budget.js';
import { deliveryHead } from '../application/assistant-deliveries.js';
import { receiptDetails } from '../application/work-requests.js';
import { nodeHarnesses } from '../application/harness-library.js';
import { isOnline } from '../application/orchestration/nodes.js';
import type { Actor } from '../application/security.js';
import type {
  ContextScope, WorkspaceActivity, WorkspaceBlockReason, WorkspaceComputer, WorkspaceStatus, WorkspaceStatusRead,
} from './context/contracts.js';
import { assertScope } from './runtime/authority.js';
import { activity } from './runtime/projection.js';
import { currentGrant, personalWorkspaceCandidates, reportedHarnesses, type WorkspaceBlock as GrantBlock } from './workspace-grant.js';

const COMPUTER_LIMIT = 6;
const RECENT_LIMIT = 4;
/** Leaves room for the JSON envelope under the context builder's status budget. */
const STATUS_TOKENS = 560;
const blockReason: Record<GrantBlock, WorkspaceBlockReason> = {
  needs_grant: 'no_grant', pairing: 'computer_offline', discovery: 'discovery_incomplete', outside: 'path_unreported',
};
const blockNote: Record<WorkspaceBlockReason, string> = {
  no_grant: '尚未授权工作区',
  computer_offline: '授权的电脑不在线，或配对已变化',
  discovery_incomplete: '电脑的 Harness 列表这次刷新不完整',
  path_unreported: '授权的路径已没有 Harness 上报',
};
const readFailure: Record<string, string> = {
  READ_FAILED: '电脑未提供进一步的失败原因',
  LOCAL_SCOPE_CHANGED: '授权的目录在电脑上已变化',
  GRANT_EXPIRED: '授权已过期',
  UNSAFE_RESULT: '读取结果未通过安全检查，未采用',
  CANCELLED: '读取已取消',
};
/** Why a delegation stopped on this side, in the words the model can repeat. */
const dispatchFailure: Record<string, string> = {
  WORKSPACE_GRANT_CHANGED: '工作区授权已撤销或已变化',
  DESKTOP_TRUST_REVOKED: '这台桌面的确认许可已撤销',
  HUB_OWNER_TRUST_REQUIRED: '这台桌面还没有确认许可',
  DISPATCH_PLAN_CHANGED: '派发方案与确认时不一致',
  DISPATCH_AUTHORIZATION_MISSING: '派发授权不完整',
  DISPATCH_SOURCE_CHANGED: '派发来源已变化',
  DISPATCH_TARGET_CHANGED: '派发位置已变化或未验证',
  HARNESS_OFFLINE: '电脑离线或配对已变化',
  DISPATCH_LEASE_DENIED: '服务器复核未通过',
  DISPATCH_LEASE_REQUIRED: '派发缺少服务器租约',
  SESSION_CREATE_FAILED: '执行会话没能建立',
  WORKSPACE_CHANGED: '工作区身份已变化', PAIRING_CHANGED: '电脑配对已变化', NODE_REVOKED: '电脑连接已撤销',
};
const stopped = '派发在发送前停止';
const unexplained = '执行端报告执行失败';
const grantChangedPending = '工作区授权已撤销或已变化，不会再重试；指令可能已交给电脑，结果待核实';
const rank: Record<WorkspaceComputer['connection'], number> = { online: 0, offline: 1, unknown: 2, revoked: 3 };

const clip = (value: string, max: number) => {
  const chars = Array.from(value.trim());
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
};

function connection(node: AgentNode, now: number): WorkspaceComputer['connection'] {
  if (node.status !== 'active') return 'revoked';
  if (!node.lastSeenAt) return 'unknown';
  return isOnline(node, now) ? 'online' : 'offline';
}

/** The grant identity a context was built with. It changes only when the owner authorizes or revokes. */
export async function workspaceGrantKey(tx: Prisma.TransactionClient, timelineId: string) {
  const grant = await currentGrant(tx, timelineId);
  return grant ? `${grant.id}:${grant.revision}` : null;
}

type LiveStatus = Extract<WorkspaceStatus, { available: true }>;

/** Keep the block inside its budget by dropping recent rows first, then the least connected computers. */
function fit(status: LiveStatus): LiveStatus {
  const measure = (value: LiveStatus) =>
    messagesTokens([{ role: 'user', content: JSON.stringify({ kind: 'workspace-status', ...value }) }]);
  for (const [computers, recent] of [[COMPUTER_LIMIT, RECENT_LIMIT], [COMPUTER_LIMIT, 2], [3, 2], [2, 0]]) {
    const candidate: LiveStatus = {
      ...status, computers: status.computers.slice(0, computers),
      recent: status.recent.slice(Math.max(0, status.recent.length - recent)),
      truncated: status.truncated || status.computers.length > computers || status.recent.length > recent,
    };
    if (measure(candidate) <= STATUS_TOKENS) return candidate;
  }
  return { ...status, computers: [], recent: [], truncated: true };
}

/**
 * The workspace as the process running it sees it right now: paired computers, the active grant and
 * what was recently read or delegated. Nothing here is a stored record the model could cite.
 */
export async function readWorkspaceStatus(tx: Prisma.TransactionClient, actor: Actor, scope: ContextScope): Promise<WorkspaceStatusRead> {
  await assertScope(tx, scope);
  const now = Date.now();
  const nodes = await tx.agentNode.findMany({ where: { deletedAt: null, status: { in: ['active', 'revoked'] } } });
  const computers = nodes.map(node => ({
    name: clip(node.name, 24), connection: connection(node, now), lastSeenAt: node.lastSeenAt, harnesses: nodeHarnesses(node),
  })).sort((a, b) => rank[a.connection] - rank[b.connection] || a.name.localeCompare(b.name));
  const grant = await currentGrant(tx, scope.timelineId);
  const candidates = await personalWorkspaceCandidates(tx, { timelineId: scope.timelineId, question: '', discoveryPartial: false });
  const grantNode = grant && nodes.find(node => node.id === grant.nodeId && node.status === 'active');

  const recent: WorkspaceActivity[] = [];
  // Legacy computer reads. New ones are no longer queued, so these rows only explain earlier results.
  const reads = await tx.personalTurn.findMany({
    where: { timelineId: scope.timelineId, kind: 'device' }, orderBy: { seq: 'desc' }, take: RECENT_LIMIT,
  });
  const tasks = reads.length ? await tx.personalRuntimeTask.findMany({
    where: { timelineId: scope.timelineId, originSeq: { in: reads.map(row => row.seq) } },
  }) : [];
  const bySeq = new Map(tasks.map(task => [task.originSeq, task]));
  for (const row of reads) {
    const task = bySeq.get(row.seq);
    if (!task) continue;
    const current = activity(task);
    const detail = current.state === 'failed'
      ? readFailure[current.reasonCode ?? ''] ?? `失败原因 ${current.reasonCode ?? '未知'}` : undefined;
    recent.push({ seq: row.seq, kind: 'read', state: current.state, ...(detail && { detail }) });
  }
  const delegations = await tx.workRequest.findMany({
    where: { ownerId: actor.id, sourceKind: 'personal', dispatches: { some: { workspaceId: scope.workspaceId } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 12,
  });
  for (const request of delegations) {
    if (recent.filter(item => item.kind === 'delegation').length >= RECENT_LIMIT) break;
    let snapshot: { seq?: unknown; timelineId?: unknown } = {};
    try { snapshot = JSON.parse(request.sourceSnapshotJson); } catch { /* A row without a sequence cannot be placed on the timeline. */ }
    if (typeof snapshot.seq !== 'number') continue;
    // Rows older than the timeline field stay visible; a newer row names the timeline it belongs to.
    if (typeof snapshot.timelineId === 'string' && snapshot.timelineId !== scope.timelineId) continue;
    let head;
    try { head = await deliveryHead(tx, actor, request.id); }
    catch (error) {
      // A delivery without an authorized dispatch in this workspace is not a delivery to report.
      if ((error as { code?: unknown }).code === 'DELIVERY_NOT_FOUND') continue;
      throw error;
    }
    const { view, dispatch, receipt, grantEnded, command } = head;
    // The card shows the full reason to the owner; the model sits behind another boundary. It gets a
    // reason this side wrote, and otherwise a plain statement that the computer reported a failure.
    // What a computer or a library reported in its own words never leaves for the model.
    const lastError = dispatch.lastError ? dispatchFailure[dispatch.lastError] ?? stopped : null;
    const own = receipt.detail && Object.values(receiptDetails).includes(receipt.detail) ? receipt.detail : null;
    // A command a lease already handed over may be running, so the model is told to wait for its answer
    // and never that it was not executed.
    const handed = grantEnded && ['waiting_device', 'unknown'].includes(view.phase)
      && !!command && ['dispatched', 'unknown'].includes(command.status);
    const detail = handed ? grantChangedPending
      : ['failed', 'expired', 'interrupted'].includes(view.phase)
      ? clip([...new Set([
        view.phase === 'failed' ? grantEnded ? dispatchFailure.WORKSPACE_GRANT_CHANGED : lastError ?? (own ?? unexplained) : null,
        view.phase !== 'failed' ? own : null,
      ].filter((item): item is string => !!item))].join('；'), 160)
      : undefined;
    recent.push({
      seq: snapshot.seq, kind: 'delegation', state: view.phase, harness: request.targetHarness,
      task: clip(view.instruction, 24), ...(detail && { detail }),
    });
  }
  recent.sort((a, b) => a.seq - b.seq);

  const reason: WorkspaceBlockReason | null = 'grant' in candidates ? null : blockReason[candidates.blocked];
  return {
    grant: grant ? `${grant.id}:${grant.revision}` : null,
    status: fit({
      available: true, observedAt: new Date(now).toISOString(), truncated: false, computers,
      grant: grant && {
        computer: clip(grant.nodeName, 24), project: clip(grant.projectName, 48), path: clip(grant.path, 100),
        revision: grant.revision,
        harnesses: 'grant' in candidates ? candidates.harnesses : grantNode ? await reportedHarnesses(tx, grantNode, grant.path) : [],
      },
      canDelegate: !reason, reason, note: reason ? blockNote[reason] : null, recent,
    }),
  };
}
