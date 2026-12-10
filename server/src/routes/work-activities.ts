import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { isServerMode } from '../application/desktop-paths.js';
import { isReplicaRequest } from '../application/replica-identity.js';
import { getActor, ownerMiddleware } from '../application/security.js';
import { activeSyncBinding } from '../application/sync-replica.js';
import { createWorkActivity, listWorkActivities, promoteWorkActivity, readWorkActivity, readWorkActivityLegacyHistory } from '../application/work-activities.js';
import { DomainError } from '../domain/task.js';

const route = (action: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  res.json({ data: await action(req), error: null });
};

export const workActivitiesRouter = Router();
workActivitiesRouter.use(ownerMiddleware);
workActivitiesRouter.use((req, _res, next) => {
  // Activity records are local until the workspace authority and owner relay are defined.
  if (isServerMode() || isReplicaRequest(req) || activeSyncBinding()) {
    return next(new DomainError('WORK_ACTIVITY_LOCAL_ONLY', '工作活动目前仅支持未绑定的本机工作区', 409));
  }
  next();
});
workActivitiesRouter.get('/', route((req) => listWorkActivities(getActor(req), req.query)));
workActivitiesRouter.post('/', route((req) => createWorkActivity(getActor(req), req.body)));
workActivitiesRouter.get('/:id', route((req) => readWorkActivity(getActor(req), String(req.params.id))));
workActivitiesRouter.get('/:id/legacy-history', route((req) => {
  z.object({}).strict().parse(req.query);
  return readWorkActivityLegacyHistory(getActor(req), String(req.params.id));
}));
workActivitiesRouter.post('/:id/promote', route((req) => {
  z.object({}).strict().parse(req.body ?? {});
  return promoteWorkActivity(getActor(req), String(req.params.id));
}));
