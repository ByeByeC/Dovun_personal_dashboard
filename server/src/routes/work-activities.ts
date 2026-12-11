import { Router, type Request } from 'express';
import { z } from 'zod';
import { getActor, ownerMiddleware } from '../application/security.js';
import { syncWorkspaceIdentity } from '../application/sync-log.js';
import { harnessLiveTurnStatus } from '../application/harness-sessions.js';
import {
  authorizeWorkActivityPlan, createWorkActivity, createWorkActivityPlan, listWorkActivities, promoteWorkActivity,
  readWorkActivity, readWorkActivityLegacyHistory, readWorkActivityPlan,
} from '../application/work-activities.js';
import { workActivityCancellationService } from '../application/work-activity-cancellation.js';
import { workActivityCoreEvidence } from '../application/work-activity-core-evidence.js';
import { readLiveActivityArtifact, type LiveArtifactOptions } from '../application/work-activity-live-artifacts.js';
import { recordWorkActivityReview, workActivityCompletionService } from '../application/work-activity-review.js';
import { workRecordRoute as route } from './work-record-route.js';

async function evidenceFor(actor: ReturnType<typeof getActor>, activityId: string) {
  const { workspaceId } = await syncWorkspaceIdentity();
  const adapter = workActivityCoreEvidence(actor, workspaceId, activityId);
  return { workspaceId, readResult: adapter.readResult };
}

const completionBody = z.object({
  // Approval policy is selected by the activity entry, outside the frozen review payload.
  approval: z.enum(['owner_confirmation', 'proposal']).default('owner_confirmation'),
  previewToken: z.string().min(1).optional(),
}).passthrough();

function completionParts(req: Request) {
  const { approval, previewToken, ...completion } = completionBody.parse(req.body);
  return { approval, previewToken, completion };
}

const writeRoute = (action: (req: Request) => Promise<unknown>) => route(action, { localWriteOnly: true });

export function createWorkActivitiesRouter(options: LiveArtifactOptions = {}) {
  const router = Router();
  router.use(ownerMiddleware);
  router.get('/', route((req) => listWorkActivities(getActor(req), req.query)));
  router.post('/', writeRoute((req) => createWorkActivity(getActor(req), req.body)));
  // Plan creation/read never sends. Only the explicit authorize POST creates the one outbox row.
  router.post('/:requestId/plans', writeRoute((req) => createWorkActivityPlan(getActor(req), String(req.params.requestId), req.body)));
  router.get('/plans/:planId', route((req) => readWorkActivityPlan(getActor(req), String(req.params.planId))));
  router.post('/plans/:planId/authorize', writeRoute((req) => authorizeWorkActivityPlan(getActor(req), String(req.params.planId), req.body)));
  router.get('/:id/attempts/:attemptId/artifacts/:nativeId', route(async (req) => {
    const query = z.object({ resultId: z.string().regex(/^[A-Za-z0-9._-]{1,200}$/) }).strict().parse(req.query);
    const attemptId = z.string().regex(/^[A-Za-z0-9._-]{1,200}$/).parse(String(req.params.attemptId));
    const nativeId = z.string().regex(/^[a-f0-9]{64}$/).parse(String(req.params.nativeId));
    const { workspaceId } = await syncWorkspaceIdentity();
    const result = await readLiveActivityArtifact(getActor(req), workspaceId, {
      activityId: String(req.params.id), attemptId, resultId: query.resultId, nativeId,
    }, options);
    return result.status === 'available'
      ? { status: 'available', artifact: result.artifact, content: result.bytes.toString('base64'), encoding: 'base64' }
      : result;
  }));
  router.get('/:id', route((req) => readWorkActivity(getActor(req), String(req.params.id))));
  router.get('/:id/legacy-history', route((req) => {
    z.object({}).strict().parse(req.query);
    return readWorkActivityLegacyHistory(getActor(req), String(req.params.id));
  }));
  router.post('/:id/promote', writeRoute((req) => {
    z.object({}).strict().parse(req.body ?? {});
    return promoteWorkActivity(getActor(req), String(req.params.id));
  }));
  router.post('/:id/reviews', writeRoute(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    return recordWorkActivityReview(actor, workspaceId, req.body, readResult);
  }));
  router.post('/:id/cancel', writeRoute(async (req) => {
    const actor = getActor(req);
    const { workspaceId } = await evidenceFor(actor, String(req.params.id));
    const adapter = workActivityCoreEvidence(actor, workspaceId, String(req.params.id), {
      readLiveTurn: async (_tx, execution) => {
        const status = harnessLiveTurnStatus(execution.sessionId, execution.epoch, execution.nativeTurnId);
        return status ? { execution, status } : null;
      },
    });
    return workActivityCancellationService(adapter.readTurn).request(actor, workspaceId, req.body);
  }));
  router.post('/:id/completion/impact', writeRoute(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    const { approval, completion } = completionParts(req);
    return workActivityCompletionService(workspaceId, readResult, approval).impact(actor, completion);
  }));
  router.post('/:id/completion/preview', writeRoute(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    const { approval, completion } = completionParts(req);
    return workActivityCompletionService(workspaceId, readResult, approval).preview(actor, completion);
  }));
  router.post('/:id/completion/confirm', writeRoute(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    const { approval, previewToken, completion } = completionParts(req);
    return workActivityCompletionService(workspaceId, readResult, approval).confirm(actor, completion, previewToken);
  }));
  router.post('/:id/completion/proposals/:proposalId/approve', writeRoute(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    return workActivityCompletionService(workspaceId, readResult, 'proposal')
      .approve(actor, String(req.params.proposalId), req.body);
  }));
  router.post('/:id/completion/proposals/:proposalId/reject', writeRoute(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    return workActivityCompletionService(workspaceId, readResult, 'proposal')
      .reject(actor, String(req.params.proposalId), req.body);
  }));
  return router;
}

export const workActivitiesRouter = createWorkActivitiesRouter();
