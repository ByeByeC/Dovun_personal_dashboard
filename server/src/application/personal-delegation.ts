import { z } from 'zod';
import { HARNESS_TEXT_LIMIT } from '../node-agent/harness-protocol.js';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { personalRecord, personalRoute } from '../personal/assistant-routing.js';
import { assertOwner, type Actor } from './security.js';
import { assertWorkAuthority, assertWorkAuthorityScope } from './work-activity-results.js';
import { CommandService, commandDigest, runSerializedCommand } from './commands.js';
import { isServerMode } from './desktop-paths.js';
import { desktopOwnerFacts, verifyDesktopOwnerConfirmation } from './desktop-owner-confirmation.js';
import { personalDelegationFacts, type PersonalDeliveryAuthority } from './personal-delivery-authority.js';
import { personalWorkspaceCandidates } from '../personal/workspace-grant.js';
import { persistFrozenWorkRequest, resolveTarget, workDispatchText, type FrozenBrief } from './work-requests.js';
import { isOnline } from './orchestration/nodes.js';
import { indexNativeHarnessThreads } from './harness-sessions.js';
import { nodeHarnesses, supportsHarnessWorkspace } from './harness-library.js';

const scope = z.object({ line: z.string().min(1).max(200) }).strict();
const confirmation = scope.extend({ planHash: z.string().regex(/^[a-f0-9]{64}$/), issuedAt: z.string().datetime() });
const expired = () => new DomainError('DELIVERY_CHANGED', '目标或确认内容已变化，请刷新核对', 409);
const rule = '只处理本次交代，不得扩大权限。需要本人选择时先停止，将整条最终回复写成 JSON：{"dovun":"decision.v1","question":"问题","options":["选项一","选项二"]}。';
const acceptance = '完成后说明结果、依据和未完成事项。';

/** Refresh only the Harnesses actually reported by online, native-project-capable executors. */
export async function discoverPersonalHarnessProjects(index: typeof indexNativeHarnessThreads = indexNativeHarnessThreads) {
  const nodes = await prisma.agentNode.findMany({ where: { status: 'active', deletedAt: null } });
  const reads = nodes.filter(node => isOnline(node) && supportsHarnessWorkspace(node)).flatMap(node =>
    nodeHarnesses(node).map(harness => ({ nodeId: node.id, harness, cursor: null })));
  let partial = false;
  for (const read of reads) {
    try {
      if ((await index(read)).nextCursor) partial = true;
    } catch {
      partial = true;
    }
  }
  return partial;
}

async function shouldDiscoverPersonalTargets(actor: Actor, line: string, seq: number) {
  const timeline = await prisma.personalTimeline.findFirst({ where: { id: line, ownerId: actor.id } });
  if (!timeline) return false;
  const turn = await prisma.personalTurn.findFirst({ where: { timelineId: line, seq, kind: 'chat', status: 'completed' } });
  if (!turn || turn.topic !== 'delivery:v1' || personalRecord(turn.question) || personalRoute(turn.question) !== 'delegate') return false;
  const operationId = 'personal-' + commandDigest([timeline.workspaceId, line, turn.requestKey]);
  return !await prisma.workRequest.findUnique({ where: { ownerId_requestId: { ownerId: actor.id, requestId: operationId } }, select: { id: true } });
}

export async function personalDelegation(
  actor: Actor, seq: number, raw: unknown, authorize = false,
  discover: typeof discoverPersonalHarnessProjects = discoverPersonalHarnessProjects,
  relayed?: PersonalDeliveryAuthority,
  ) {
  assertOwner(actor);
  assertWorkAuthority();
  // On the Hub a confirmed delegation parks for the lease worker instead of running straight away.
  const hub = relayed?.source === 'replica' ? relayed : isServerMode() ? { source: 'hub-owner' as const } : undefined;
  const { line } = (authorize ? confirmation : scope).parse(raw);
  const consent = authorize ? confirmation.parse(raw) : null;
  const discoveryPartial = !consent && await shouldDiscoverPersonalTargets(actor, line, seq)
    ? await discover() : false;
  const result = await runSerializedCommand(async tx => {
    const timeline = await tx.personalTimeline.findFirst({ where: { id: line, ownerId: actor.id } });
    if (!timeline) throw expired();
    const workspaceId = timeline.workspaceId;
    await assertWorkAuthorityScope(tx, actor, workspaceId);
    // A relayed confirmation proves itself on every branch, before any write or replay.
    const confirmed = (planHash: string) => hub?.source === 'replica'
      ? verifyDesktopOwnerConfirmation(tx, hub.desktopOwner, { ...personalDelegationFacts(line, seq, planHash), workspaceId, ownerId: actor.id })
      : null;
    const turn = await tx.personalTurn.findFirst({ where: { timelineId: line, seq, kind: 'chat', status: 'completed' } });
    if (!turn || turn.topic !== 'delivery:v1') throw expired();
    const operationId = 'personal-' + commandDigest([workspaceId, line, turn.requestKey]);
    const record = personalRecord(turn.question);
    if (record) {
      const issuedAt = consent?.issuedAt ?? new Date().toISOString();
      const planHash = commandDigest([actor.id, operationId, record, issuedAt]);
      const receipt = await tx.requestReceipt.findUnique({ where: { actorId_requestId: { actorId: actor.id, requestId: operationId } } });
      const age = Date.now() - Date.parse(issuedAt);
      if (consent && (consent.planHash !== planHash || age < 0 || !receipt && age >= 600000)) throw expired();
      if (receipt && receipt.requestHash !== commandDigest([record])) throw expired();
      const changeId = receipt && JSON.parse(receipt.response).result?.changeId;
      if (receipt && !changeId) throw expired();
      if (consent) await confirmed(planHash);
      return { record, operationId, workspaceId, issuedAt, planHash, changeId: changeId as string | null };
    }
    if (personalRoute(turn.question) !== 'delegate') throw expired();
    const existing = await tx.workRequest.findUnique({ where: { ownerId_requestId: { ownerId: actor.id, requestId: operationId } } });
    if (existing) {
      if (existing.sourceKind !== 'personal' || (consent && consent.planHash !== existing.requestHash)) throw expired();
      if (consent) await confirmed(existing.requestHash);
      return { id: existing.id, offers: [] };
    }
    const now = new Date().toISOString();
    const issuedAt = consent?.issuedAt ?? now;
    const age = Date.parse(now) - Date.parse(issuedAt);
    if (age < 0 || age >= 600000) throw expired();
    const brief: FrozenBrief = { version: 1, instruction: turn.question, scope: rule, acceptance, attachments: [], truncated: false, capturedAt: issuedAt };
    const sendText = workDispatchText(brief);
    if (sendText.length > HARNESS_TEXT_LIMIT) throw new DomainError('BRIEF_TOO_LONG', '交代超过 Harness 单次发送上限，请拆分后再派发', 409);
    const picked = await personalWorkspaceCandidates(tx, { timelineId: line, question: turn.question, discoveryPartial });
    if ('blocked' in picked) {
      if (consent) throw expired();
      return { id: null, offers: [], blocked: picked.blocked, ...(picked.discoveryPartial ? { discoveryPartial: true } : {}) };
    }
    const { grant, harnesses } = picked;
    const offers = [];
    for (const harness of harnesses) {
      let target;
      try {
        target = await resolveTarget(tx, { nodeId: grant.nodeId, locationId: grant.locationId, harness }, issuedAt);
      } catch { continue; }
      if (target.snapshot.path !== grant.path || target.snapshot.pairingRevision !== grant.pairingRevision) continue;
      const proof = { kind: 'personal', operationId, workspaceId, ownerId: actor.id, seq, line, issuedAt, sendText,
        target: target.snapshot, candidates: commandDigest(harnesses),
        workspaceGrant: { id: grant.id, revision: grant.revision } };
      const planHash = commandDigest(proof);
      if (!consent) {
        offers.push({ planHash, issuedAt, node: String(target.snapshot.nodeName ?? grant.nodeName), project: grant.projectName,
          harness, path: grant.path });
        continue;
      }
      if (consent.planHash !== planHash) continue;
      const desktopProof = hub?.source === 'replica' ? hub.desktopOwner : undefined;
      const desktopTrust = await confirmed(planHash);
      const plan = await tx.harnessDispatchPlan.create({ data: {
        ownerId: actor.id, operationId, workspaceId, conversationId: '', sourceMessageId: '',
        planHash, inputJson: JSON.stringify(proof), targetJson: JSON.stringify(target.snapshot), createdAt: issuedAt,
        expiresAt: new Date(Date.parse(issuedAt) + 600000).toISOString(), usedAt: now,
      } });
      const contentHash = commandDigest(turn.question);
      const saved = await persistFrozenWorkRequest(tx, actor, {
        requestId: operationId, source: { kind: 'personal', seq }, tracking: 'direct', target,
        brief: { instruction: turn.question, scope: rule, acceptance },
      }, planHash, {
        kind: 'personal', sourceTaskId: null, sourceConversationId: null, sourceMessageId: null, revision: null, topicId: null,
        snapshot: { kind: 'personal', timelineId: line, seq, contentHash, capturedAt: issuedAt }, dto: { contentHash },
      }, target, brief, null, {
        operationId, workspaceId, authorizationId: plan.id, authorizationHash: planHash, authorizedAt: now,
        deferExecution: Boolean(hub),
        ...(hub ? { authorizationFacts: {
          planHash, sourceBinding: null, continuation: null,
          ...(desktopTrust && desktopProof ? { desktopOwner: desktopOwnerFacts(desktopProof, desktopTrust) } : {}),
        } } : {}),
      });
      return { id: saved.id, offers: [], ...(hub ? { execution: 'awaiting_hub_lease' as const } : {}) };
    }
    if (consent) throw expired();
    if (!offers.length) return { id: null, offers: [], blocked: 'pairing' as const };
    return { id: null, sendText, offers, total: offers.length };
  });
  if (!result.record) return result;
  const { record, operationId, workspaceId, issuedAt, planHash } = result;
  let changeId = result.changeId;
  if (consent && !changeId) {
    const saved = await new CommandService().submit(actor, { requestId: operationId, commands: [record] }, {
      beforePersist: async tx => {
        await assertWorkAuthorityScope(tx, actor, workspaceId);
        const turn = await tx.personalTurn.findFirst({ where: { timelineId: line, seq, topic: 'delivery:v1', status: 'completed' } });
        if (!turn || commandDigest(personalRecord(turn.question)) !== commandDigest(record)) throw expired();
      },
    });
    changeId = saved.changeId;
  }
  return { id: null, offers: [], record: { kind: record.kind, ...record.input, changeId, issuedAt, planHash } };
}
