import { Router } from 'express';
import { z } from 'zod';
import { getActor, ownerMiddleware } from '../application/security.js';
import { createWorkActivity, listWorkActivities, promoteWorkActivity, readWorkActivity, readWorkActivityLegacyHistory } from '../application/work-activities.js';
import { workRecordRoute as route } from './work-record-route.js';

export const workActivitiesRouter = Router();
workActivitiesRouter.use(ownerMiddleware);
workActivitiesRouter.get('/', route((req) => listWorkActivities(getActor(req), req.query)));
workActivitiesRouter.post('/', route((req) => createWorkActivity(getActor(req), req.body), { localWriteOnly: true }));
workActivitiesRouter.get('/:id/legacy-history', route((req) => {
  z.object({}).strict().parse(req.query);
  return readWorkActivityLegacyHistory(getActor(req), String(req.params.id));
}));
workActivitiesRouter.get('/:id', route((req) => readWorkActivity(getActor(req), String(req.params.id))));
workActivitiesRouter.post('/:id/promote', route((req) => {
  z.object({}).strict().parse(req.body ?? {});
  return promoteWorkActivity(getActor(req), String(req.params.id));
}, { localWriteOnly: true }));
