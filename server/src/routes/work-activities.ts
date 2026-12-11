import { Router, type NextFunction, type Request, type Response } from 'express';
import { getActor, ownerMiddleware } from '../application/security.js';
import { authorizeWorkActivityPlan, createWorkActivityPlan, readWorkActivityPlan } from '../application/work-activities.js';

const route = (action: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try { res.json({ data: await action(req), error: null }); } catch (error) { next(error); }
};

/**
 * Owner-only server contract for an existing tracked activity. Creating a plan or reading it
 * never sends; only the explicit authorize POST creates the one outbox row for that action.
 */
export const workActivitiesRouter = Router();
workActivitiesRouter.use('/work-activities', ownerMiddleware);
workActivitiesRouter.post('/work-activities/:requestId/plans', route((req) => createWorkActivityPlan(getActor(req), String(req.params.requestId), req.body)));
workActivitiesRouter.get('/work-activities/plans/:planId', route((req) => readWorkActivityPlan(getActor(req), String(req.params.planId))));
workActivitiesRouter.post('/work-activities/plans/:planId/authorize', route((req) => authorizeWorkActivityPlan(getActor(req), String(req.params.planId), req.body)));
