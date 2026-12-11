import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { isServerMode } from '../application/desktop-paths.js';
import { isReplicaRequest } from '../application/replica-identity.js';
import { getActor, ownerMiddleware } from '../application/security.js';
import { activeSyncBinding } from '../application/sync-replica.js';
import { syncWorkspaceIdentity } from '../application/sync-log.js';
import { harnessLiveTurnStatus } from '../application/harness-sessions.js';
import { createWorkActivity, listWorkActivities, promoteWorkActivity, readWorkActivity, readWorkActivityLegacyHistory } from '../application/work-activities.js';
import { workActivityCancellationService } from '../application/work-activity-cancellation.js';
import { workActivityCoreEvidence } from '../application/work-activity-core-evidence.js';
import { readLiveActivityArtifact, type LiveArtifactOptions } from '../application/work-activity-live-artifacts.js';
import { recordWorkActivityReview, workActivityCompletionService } from '../application/work-activity-review.js';
import { DomainError } from '../domain/task.js';

const route = (action: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try { res.json({ data: await action(req), error: null }); } catch (error) { next(error); }
};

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

export function createWorkActivitiesRouter(options: LiveArtifactOptions = {}) {
  const router = Router();
  router.use(ownerMiddleware);
  router.use((req, _res, next) => {
    // Activity records are local until the workspace authority and owner relay are defined.
    if (isServerMode() || isReplicaRequest(req) || activeSyncBinding()) {
      return next(new DomainError('WORK_ACTIVITY_LOCAL_ONLY', '工作活动目前仅支持未绑定的本机工作区', 409));
    }
    next();
  });
  router.get('/', route((req) => listWorkActivities(getActor(req), req.query)));
  router.post('/', route((req) => createWorkActivity(getActor(req), req.body)));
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
  router.post('/:id/promote', route((req) => {
    z.object({}).strict().parse(req.body ?? {});
    return promoteWorkActivity(getActor(req), String(req.params.id));
  }));
  router.post('/:id/reviews', route(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    return recordWorkActivityReview(actor, workspaceId, req.body, readResult);
  }));
  router.post('/:id/cancel', route(async (req) => {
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
  router.post('/:id/completion/preview', route(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    const { approval, completion } = completionParts(req);
    return workActivityCompletionService(workspaceId, readResult, approval).preview(actor, completion);
  }));
  router.post('/:id/completion/confirm', route(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    const { approval, previewToken, completion } = completionParts(req);
    return workActivityCompletionService(workspaceId, readResult, approval).confirm(actor, completion, previewToken);
  }));
  router.post('/:id/completion/proposals/:proposalId/approve', route(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    return workActivityCompletionService(workspaceId, readResult, 'proposal')
      .approve(actor, String(req.params.proposalId), req.body);
  }));
  router.post('/:id/completion/proposals/:proposalId/reject', route(async (req) => {
    const actor = getActor(req);
    const { workspaceId, readResult } = await evidenceFor(actor, String(req.params.id));
    return workActivityCompletionService(workspaceId, readResult, 'proposal')
      .reject(actor, String(req.params.proposalId), req.body);
  }));
  return router;
}

export const workActivitiesRouter = createWorkActivitiesRouter();
