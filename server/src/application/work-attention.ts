import { createHash } from 'node:crypto';
import type { WaitingItem } from '../domain/workspace-discovery.js';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { deliveryHead } from './assistant-deliveries.js';
import { isServerMode } from './desktop-paths.js';
import { assertOwner, type Actor } from './security.js';
import { workActivityGroupWhere } from './work-activities.js';
import { finalResultMatches, readStoredFinalResult } from './work-activity-final-result.js';
import { assertWorkAuthority, assertWorkAuthorityScope } from './work-activity-results.js';
import { attentionPage, attentionParams } from './workspace-attention.js';

// Read through the same authority as the original work records, including on a
// bound desktop. Never infer a result from a finished command or a thread badge.
export async function waitingWork(actor: Actor, raw: unknown) {
  assertOwner(actor);
  assertWorkAuthority();
  const params = attentionParams.parse(raw);
  return prisma.$transaction(
    async (tx) => {
      const workspace = await tx.syncWorkspace.findUnique({
        where: { id: 'workspace' },
        select: { workspaceId: true },
      });
      const items: WaitingItem[] = [];
      if (!workspace) return attentionPage(items, params);
      const { workspaceId } = workspace;
      await assertWorkAuthorityScope(tx, actor, workspaceId);
      const requests = await tx.workRequest.findMany({
        where: {
          ownerId: actor.id,
          nextRequests: { none: {} },
          attempts: { some: { finalResult: { isNot: null }, reviews: { none: {} } } },
          OR: [
            { tracking: 'activity' },
            {
              tracking: 'direct',
              dispatches: {
                some: {
                  workspaceId,
                  authorizedAt: { not: null },
                  responseJson: null,
                  ...(isServerMode() ? {} : { hubLeaseId: null }),
                },
              },
            },
          ],
        },
        select: {
          id: true,
          tracking: true,
          groupId: true,
          createdAt: true,
          sourceKind: true,
          sourceTaskId: true,
          sourceConversationId: true,
          sourceMessageId: true,
          targetHarness: true,
          briefJson: true,
          attempts: {
            orderBy: { sequence: 'desc' },
            take: 1,
            select: {
              id: true,
              sessionId: true,
              commandId: true,
              nativeThreadId: true,
              nativeTurnId: true,
              reviews: { select: { id: true }, take: 1 },
            },
          },
        },
      });
      for (const request of requests) {
        const attempt = request.attempts[0];
        if (!attempt || attempt.reviews.length) continue;
        if (request.tracking === 'direct') {
          try {
            const { view } = await deliveryHead(tx, actor, request.id);
            if (!view.result || !(view.actions.includes('answer') || view.actions.includes('followup'))) continue;
            items.push({
              reason: view.phase === 'decision' ? 'question' : 'delivery',
              title: view.question?.question ?? view.instruction.slice(0, 130),
              detail: view.question ? view.instruction.slice(0, 130) : undefined,
              since: view.updatedAt,
              context: view.worker.harness,
              target: { kind: 'delivery', id: view.id },
            });
          } catch (error) {
            if (!(error instanceof DomainError) || error.code !== 'DELIVERY_NOT_FOUND') throw error;
          }
          continue;
        }
        const { id: attemptId, sessionId, commandId, nativeThreadId, nativeTurnId } = attempt;
        if (!sessionId || !commandId || !nativeThreadId || !nativeTurnId) continue;
        const result = await readStoredFinalResult(tx, attemptId);
        if (
          !result ||
          !finalResultMatches(result, { attemptId, sessionId, commandId, nativeThreadId, nativeTurnId }) ||
          createHash('sha256').update(result.text).digest('hex') !== result.contentHash
        )
          continue;
        const group = await tx.workRequest.findMany({
          where: { ...workActivityGroupWhere(actor.id, request), tracking: 'activity' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { id: true, previousRequestId: true },
        });
        const predecessors = new Set(group.map((r) => r.previousRequestId));
        const current = group.filter((r) => !predecessors.has(r.id));
        if (current.length !== 1 || current[0].id !== request.id) continue;
        items.push({
          reason: 'review',
          title: String(JSON.parse(request.briefJson).instruction ?? '').slice(0, 130),
          since: result.observedAt,
          context: request.targetHarness,
          target: { kind: 'activity', id: group[0].id },
        });
      }
      return attentionPage(items, params);
    },
    { timeout: 10000 },
  );
}
