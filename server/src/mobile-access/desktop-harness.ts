import type { AgentNode, HarnessSession, Prisma } from '@prisma/client';
import { z } from 'zod';
import { commandDigest, runSerializedCommand } from '../application/commands.js';
import { supportsHarnessLibrary } from '../application/harness-library.js';
import {
  harnessProjection, harnessSnapshot, MOBILE_HARNESS_PREFIX, queueHarnessCommandInTransaction,
  setMobileHarnessDispatch, supportsHarness,
} from '../application/harness-sessions.js';
import { notifyHarnessNode } from '../application/harness-wake.js';
import { isOnline } from '../application/orchestration/nodes.js';
import { verifyWorkWorkspace } from '../application/work-record-authority.js';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { nativeFailureSummary } from '../node-agent/harness-native-failure.js';
import { harnessCommandSchema, type HarnessCommand, type HarnessSnapshot } from '../node-agent/harness-protocol.js';
import {
  decodeMobileHarnessRequest, harnessError, mobileHarnessResponseSchema, mobileSessionGrantSchema,
  mobileSessionGrantsSchema, mobileSessionOptionSchema, type MobileHarnessRequest, type MobileHarnessResponse,
  type MobileSessionGrant, type MobileSessionOption,
} from './harness-protocol.js';
import { suspended } from './suspension.js';
import { MAX_MOBILE_FRAME_BYTES } from './protocol.js';
import type { Device } from './trust-store.js';

type Db = Prisma.TransactionClient;
type Grant = Readonly<Device> & { sessions?: MobileSessionGrant[] };
type Action = Exclude<MobileHarnessRequest, { op: 'harness.read' | 'harness.receipt' }>;
type Authorizer = (deviceDigest: string, revision: number, session: MobileSessionGrant, workspaceId: string) => boolean;
let authorize: Authorizer | undefined;
export const mobileHarnessDeviceDigest = (workspaceId: string, deviceId: string) => commandDigest([workspaceId, deviceId]);
const actorId = (digest: string) => 'mobile-harness:' + digest;
const receiptSchema = z.object({
  scope: z.literal('mobile-harness-v1'), revision: z.number().int().positive(), browser: z.string(),
  grant: mobileSessionGrantSchema, workspaceId: z.string(), epoch: z.number(), seq: z.number(),
  turnId: z.string().nullable(), commandHash: z.string(), stateHash: z.string(),
}).strict();
type Stored = z.infer<typeof receiptSchema>;
class Refused extends Error {
  constructor(readonly code: Parameters<typeof harnessError>[0] = 'NOT_ALLOWED') { super(code); }
}

async function localWorkspace(tx: Db, workspaceId: string) {
  await verifyWorkWorkspace(workspaceId, tx);
  if (await tx.syncState.findUnique({ where: { id: 'local' }, select: { id: true } })) throw new Refused();
}

// Only an already attached native thread may be selected. Do not index native
// history, attach a session or enable an executor as a side effect of a read.
async function binding(tx: Db, row: HarnessSession, node: AgentNode | null): Promise<MobileSessionOption> {
  if (!row.threadId || !row.cwd || row.archivedAt !== null || row.activeNodeId !== row.nodeId ||
      !node || node.id !== row.nodeId || node.deletedAt !== null || node.status !== 'active') throw new Refused();
  const location = await tx.projectLocation.findUnique({ where: { id: row.locationId }, include: { project: true } });
  const project = location ?? await tx.harnessDirectory.findUnique({ where: { id: row.locationId } });
  if (!project || project.nodeId !== node.id || project.path !== row.cwd ||
      (location && (location.status !== 'verified' || location.project.archivedAt !== null))) throw new Refused();
  if (!isOnline(node) || !supportsHarness(node, row.harness) || (row.library && !supportsHarnessLibrary(node))) {
    throw new Refused('UNAVAILABLE');
  }
  const { id, nodeId, locationId, threadId } = row;
  const projectName = 'project' in project ? project.project.name : project.name;
  return mobileSessionOptionSchema.parse({
    id, nodeId, locationId, threadId, harness: row.harness,
    binding: commandDigest([id, nodeId, node.pairingRevision, row.harness, locationId, location?.projectId,
      location?.fingerprintJson, row.cwd, row.library, threadId, row.startCommandId]),
    title: nativeFailureSummary(row.title || row.nativeTitle || row.harness).slice(0, 160),
    nodeName: nativeFailureSummary(node.name).slice(0, 160), projectName: nativeFailureSummary(projectName).slice(0, 160),
  });
}

function current(row: HarnessSession) {
  const snapshot = harnessSnapshot(row.id);
  if (row.status !== 'ready' || !snapshot || snapshot.epoch !== row.epoch || snapshot.threadId !== row.threadId) {
    throw new Refused('UNAVAILABLE');
  }
  return snapshot;
}

async function resolve(tx: Db, grant: MobileSessionGrant) {
  const row = await tx.harnessSession.findUnique({ where: { id: grant.id } });
  if (!row) throw new Refused();
  const option = await binding(tx, row, await tx.agentNode.findUnique({ where: { id: row.nodeId } }));
  if (grant.binding !== option.binding || grant.nodeId !== row.nodeId || grant.locationId !== row.locationId ||
      grant.threadId !== row.threadId) throw new Refused();
  return { row, option };
}

export async function availableMobileSessions(): Promise<MobileSessionOption[]> {
  const rows = await prisma.harnessSession.findMany({
    where: { activeNodeId: { not: null }, threadId: { not: null }, status: 'ready', archivedAt: null },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
  });
  const result: MobileSessionOption[] = [];
  for (const row of rows) {
    if (!harnessSnapshot(row.id)) continue;
    try {
      const option = await binding(prisma, row, await prisma.agentNode.findUnique({ where: { id: row.nodeId } }));
      current(row);
      result.push(option);
    } catch (error) { if (!(error instanceof Refused)) throw error; }
  }
  return result;
}

export async function validMobileSessions(sessions: MobileSessionGrant[]) {
  try {
    for (const grant of mobileSessionGrantsSchema.parse(sessions)) current((await resolve(prisma, grant)).row);
    return true;
  } catch { return false; }
}

function approvalFor(snapshot: HarnessSnapshot, grant: MobileSessionGrant, cwd: string | null) {
  const { turn, approvals } = snapshot.view;
  if (turn?.status !== 'inProgress') return null;
  const approval = approvals.find(item => item.turnId === turn.id);
  if (!approval || approval.kind === 'question' || approval.kind === 'plan') return null;
  const { kind, options, decisions, canAccept } = approval;
  const id = commandDigest(approval);
  const desktopOnly = { visible: { id, details: '', kind, accept: false, decline: false } };
  // Native prompts often contain the verified working directory on its own
  // line. Do not rewrite paths inside commands or offer approval for redacted,
  // truncated, persistent or special-purpose permission requests.
  if (!grant.approve || (!options && kind === 'permissions') || !approval.details.trim() || approval.details.length > 1200) {
    return desktopOnly;
  }
  const lines = approval.details.split('\n').map(line => line === cwd ? '.' : line);
  if (lines.some(line => nativeFailureSummary(line) !== line.trim())) return desktopOnly;
  const details = lines.join('\n');
  const once = options?.find(option => option.scope === 'once');
  const deny = options?.find(option => option.scope === 'deny');
  const accept = canAccept && (options ? Boolean(once) : !decisions || decisions.includes('accept'));
  const decline = options ? Boolean(deny) : !decisions || decisions.includes('decline');
  if (!accept && !decline) return desktopOnly;
  return { approval, once, deny, visible: { id, details, kind, accept, decline } };
}

function state(row: HarnessSession, option: MobileSessionOption, grant: MobileSessionGrant, requestId: string) {
  const snapshot = current(row);
  const progress = harnessProjection(row.id, row.epoch);
  if (!progress) throw new Refused('UNAVAILABLE');
  const { title, harness, nodeName, projectName } = option;
  const messages = snapshot.view.messages.slice(-4).map(({ role, text }) => ({ role, text: nativeFailureSummary(text) }));
  const response = mobileHarnessResponseSchema.parse({
    v: 1, op: 'harness.state', requestId, sessionId: row.id, title, harness, nodeName, projectName,
    epoch: progress.epoch, seq: progress.seq, turnId: progress.turn?.id ?? null, status: progress.status,
    messages, approval: approvalFor(snapshot, grant, row.cwd)?.visible ?? null,
  });
  if (Buffer.byteLength(JSON.stringify(response)) > MAX_MOBILE_FRAME_BYTES) throw new Refused('FRAME_TOO_LARGE');
  return response;
}

function commandFor(input: Action, grant: MobileSessionGrant, snapshot: HarnessSnapshot, commandId: string, cwd: string | null): HarnessCommand {
  const { turn, approvals, settings, queue } = snapshot.view;
  if (input.epoch !== snapshot.epoch || input.seq !== snapshot.seq || input.turnId !== (turn?.id ?? null)) {
    throw new Refused('REVISION_CONFLICT');
  }
  const base = { commandId, expectedEpoch: input.epoch };
  if (input.op === 'harness.send') {
    if (!grant.send) throw new Refused();
    if (turn?.status === 'inProgress' || turn?.status === 'unknown' || approvals.length || queue?.items.length) {
      throw new Refused('REVISION_CONFLICT');
    }
    return harnessCommandSchema.parse({
      ...base, operation: 'send', text: input.text, ...(settings && { expectedSettingsRevision: settings.revision }),
    });
  }
  if (turn?.status !== 'inProgress') throw new Refused('REVISION_CONFLICT');
  if (input.op === 'harness.stop') {
    if (!grant.stop) throw new Refused();
    return { ...base, operation: 'interrupt', turnId: turn.id };
  }
  if (!grant.approve) throw new Refused();
  const shown = approvalFor(snapshot, grant, cwd);
  if (!shown || !('approval' in shown) || input.approvalId !== shown.visible.id || !shown.visible[input.decision]) {
    throw new Refused('REVISION_CONFLICT');
  }
  const requestId = shown.approval.id;
  const option = input.decision === 'accept' ? shown.once : shown.deny;
  return option ? { ...base, operation: 'choosePermission', requestId, optionId: option.id }
    : { ...base, operation: 'resolveApproval', requestId, decision: input.decision };
}

function stateHash(snapshot: HarnessSnapshot) {
  const { turn, approvals, settings, queue } = snapshot.view;
  return commandDigest([snapshot.threadId, snapshot.epoch, snapshot.seq, turn, approvals, settings, queue]);
}

function stillGranted(digest: string, saved: Stored) {
  return authorize?.(digest, saved.revision, saved.grant, saved.workspaceId) === true;
}

// HTTP leases and relay leases both reach this guard, including retries of
// dispatched commands. No connection token or raw device ID enters a command.
export function setMobileHarnessAuthorizer(check: Authorizer | undefined) {
  authorize = check;
  setMobileHarnessDispatch(check && (async (tx, row, node, command) => {
    try {
      const [digest, requestId] = [command.commandId.slice(MOBILE_HARNESS_PREFIX.length, MOBILE_HARNESS_PREFIX.length + 64),
        command.commandId.slice(MOBILE_HARNESS_PREFIX.length + 65)];
      const receipt = await tx.requestReceipt.findUniqueOrThrow({
        where: { actorId_requestId: { actorId: actorId(digest), requestId } },
      });
      const saved = receiptSchema.parse(JSON.parse(receipt.response));
      if (saved.grant.id !== row.id || saved.commandHash !== commandDigest(command)) return null;
      await localWorkspace(tx, saved.workspaceId);
      if ((await binding(tx, row, node)).binding !== saved.grant.binding) return null;
      return () => {
        try { return !suspended('execution') && stillGranted(digest, saved) && stateHash(current(row)) === saved.stateHash; }
        catch { return false; }
      };
    } catch { return null; }
  }));
}

export async function mobileHarnessFrame(frame: string, device: Grant, valid: () => boolean, workspaceId: string): Promise<MobileHarnessResponse> {
  const input = decodeMobileHarnessRequest(frame);
  if (input.op === 'error') return input;
  const { requestId, sessionId } = input;
  const denied = harnessError('NOT_ALLOWED', requestId);
  const { revision, browser, id } = device;
  const digest = mobileHarnessDeviceDigest(workspaceId, id);
  try {
    const grant = mobileSessionGrantsSchema.parse(device.sessions).find(item => item.id === sessionId);
    if (!grant) return denied;
    const guard = () => {
      if (valid() !== true || device.id !== id || device.revision !== revision || browser !== device.browser ||
          authorize?.(digest, revision, grant, workspaceId) !== true) throw new Refused();
    };
    guard();
    const outcome = await runSerializedCommand(async tx => {
      guard();
      await localWorkspace(tx, workspaceId);
      const { row, option } = await resolve(tx, grant);
      guard();
      if (input.op === 'harness.read') return { response: state(row, option, grant, requestId) };
      const submissionId = input.op === 'harness.receipt' ? input.commandId : requestId;
      const key = { actorId: actorId(digest), requestId: submissionId };
      const commandId = MOBILE_HARNESS_PREFIX + digest + '-' + submissionId;
      const found = await tx.requestReceipt.findUnique({ where: { actorId_requestId: key } });
      const result = (saved: Stored, status: string) => mobileHarnessResponseSchema.parse({
        v: 1, op: 'harness.result', requestId, sessionId, commandId: submissionId,
        epoch: saved.epoch, turnId: saved.turnId, status,
      });
      if (found) {
        const saved = receiptSchema.parse(JSON.parse(found.response));
        if (saved.workspaceId !== workspaceId || saved.revision !== revision || saved.browser !== commandDigest(browser)
            || commandDigest(saved.grant) !== commandDigest(grant)) throw new Refused();
        if (input.op !== 'harness.receipt' && found.requestHash !== commandDigest(input)) throw new Refused('REQUEST_ID_CONFLICT');
        const record = await tx.harnessCommand.findUniqueOrThrow({ where: { sessionId_commandId: { sessionId, commandId } } });
        if (commandDigest(JSON.parse(record.payload)) !== saved.commandHash) throw new Refused();
        const expired = record.status === 'queued' && Date.parse(record.expiresAt) <= Date.now();
        guard();
        return { response: result(saved, expired ? 'expired' : record.status) };
      }
      if (input.op === 'harness.receipt') throw new Refused('NOT_FOUND');
      const snapshot = current(row);
      const command = commandFor(input, grant, snapshot, commandId, row.cwd);
      // Different phones may be looking at the same native request. Its ID
      // already identifies the turn. A new envelope must not decide it again.
      if (command.operation === 'resolveApproval' || command.operation === 'choosePermission') {
        const decided = await tx.harnessCommand.findFirst({
          where: { sessionId, status: { in: ['queued', 'dispatched', 'accepted', 'unknown'] },
            payload: { contains: '"requestId":' + JSON.stringify(command.requestId) } },
          select: { commandId: true },
        });
        if (decided) throw new Refused('REVISION_CONFLICT');
      }
      const saved = receiptSchema.parse({
        scope: 'mobile-harness-v1', workspaceId, revision, browser: commandDigest(browser), grant,
        epoch: input.epoch, seq: input.seq, turnId: input.turnId,
        stateHash: stateHash(snapshot), commandHash: commandDigest(command),
      });
      const { receipt, wakeNodeId } = await queueHarnessCommandInTransaction(tx, sessionId, command);
      if (!wakeNodeId) throw new Refused();
      await tx.requestReceipt.create({ data: {
        ...key, requestHash: commandDigest(input), response: JSON.stringify(saved), createdAt: receipt.createdAt,
      } });
      guard();
      if (stateHash(current(row)) !== saved.stateHash) throw new Refused('REVISION_CONFLICT');
      return { response: result(saved, receipt.status), wakeNodeId };
    });
    guard();
    if (outcome.wakeNodeId) notifyHarnessNode(outcome.wakeNodeId);
    return outcome.response;
  } catch (error) {
    try {
      if (valid() !== true) return denied;
      if (error instanceof Refused) return harnessError(error.code, requestId);
      if (error instanceof DomainError && error.code.startsWith('HARNESS_')) {
        return harnessError(error.code.endsWith('_STALE') ? 'REVISION_CONFLICT' : 'UNAVAILABLE', requestId);
      }
    } catch { /* revoked */ }
    return denied;
  }
}
