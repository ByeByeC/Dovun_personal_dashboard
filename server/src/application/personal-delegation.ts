import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { personalRoute } from '../personal/assistant-routing.js';
import { assertOwner, type Actor } from './security.js';
import { assertLocalAuthority, assertLocalWorkspace } from './work-activity-results.js';
import { commandDigest, runSerializedCommand } from './commands.js';
import { matchDispatchTargets, dispatchIntentText } from './work-dispatch.js';
import { persistFrozenWorkRequest, resolveTarget, workDispatchText, type FrozenBrief } from './work-requests.js';

const scope = z.object({ line: z.string().min(1).max(200) }).strict();
const confirmation = scope.extend({ planHash: z.string().regex(/^[a-f0-9]{64}$/), issuedAt: z.string().datetime() });
const expired = () => new DomainError('DELIVERY_CHANGED', '目标或确认内容已变化，请刷新核对', 409);
const rule = '只处理本次交代，不得扩大权限。需要本人选择时先停止，将整条最终回复写成 JSON：{"dovun":"decision.v1","question":"问题","options":["选项一","选项二"]}。';
const acceptance = '完成后说明结果、依据和未完成事项。';

export function personalDelegation(actor: Actor, seq: number, raw: unknown, authorize = false) {
  assertOwner(actor);
  assertLocalAuthority();
  const { line } = (authorize ? confirmation : scope).parse(raw);
  const consent = authorize ? confirmation.parse(raw) : null;
  return runSerializedCommand(async tx => {
    const timeline = await tx.personalTimeline.findFirst({ where: { id: line, ownerId: actor.id } });
    if (!timeline) throw expired();
    const workspaceId = timeline.workspaceId;
    await assertLocalWorkspace(tx, actor, workspaceId);
    const turn = await tx.personalTurn.findFirst({ where: { timelineId: line, seq, kind: 'chat', status: 'completed' } });
    if (!turn || turn.topic !== 'delivery:v1'
      || personalRoute(turn.question) !== 'delegate') throw expired();
    const operationId = 'personal-' + commandDigest([workspaceId, line, turn.requestKey]);
    const existing = await tx.workRequest.findUnique({ where: { ownerId_requestId: { ownerId: actor.id, requestId: operationId } } });
    if (existing) {
      if (existing.sourceKind !== 'personal' || (consent && consent.planHash !== existing.requestHash)) throw expired();
      return { id: existing.id, offers: [] };
    }
    const now = new Date().toISOString();
    const issuedAt = consent?.issuedAt ?? now;
    const age = Date.parse(now) - Date.parse(issuedAt);
    if (age < 0 || age >= 600000) throw expired();
    const brief: FrozenBrief = { version: 1, instruction: turn.question, scope: rule, acceptance, attachments: [], truncated: false, capturedAt: issuedAt };
    const sendText = workDispatchText(brief);
    const { targets, namesLocation } = await matchDispatchTargets(tx, dispatchIntentText(turn.question));
    const eligible = targets.filter(target => target.kind === 'project' || namesLocation(target));
    const offers = [];
    for (const candidate of eligible.slice(0, 24)) {
      const target = await resolveTarget(tx, candidate, issuedAt);
      const proof = { kind: 'personal', operationId, workspaceId, ownerId: actor.id, seq, line, issuedAt, sendText,
        target: target.snapshot, candidates: commandDigest(eligible) };
      const planHash = commandDigest(proof);
      if (!consent) {
        offers.push({ planHash, issuedAt, node: candidate.nodeName, project: candidate.projectName,
          harness: candidate.harness, path: candidate.path });
        continue;
      }
      if (consent.planHash !== planHash) continue;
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
      });
      return { id: saved.id, offers: [] };
    }
    if (consent) throw expired();
    return { id: null, sendText, offers, total: eligible.length };
  });
}
