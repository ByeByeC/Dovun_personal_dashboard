import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { getActor, ownerMiddleware } from '../application/security.js';
import { authorizeWorkDispatchPlan, readWorkDispatchPlan } from '../application/work-dispatch.js';

const route = (action: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ data: await action(req), error: null }); } catch (error) { next(error); }
};

/**
 * Owner-only explicit authorization for a proposed direct dispatch. The proposal itself creates
 * no request or command; this POST is the user's confirmed action.
 */
export const workDispatchPlansRouter = Router();
workDispatchPlansRouter.use('/work-dispatch-plans', ownerMiddleware);
workDispatchPlansRouter.get('/work-dispatch-plans/:id', route((req) => readWorkDispatchPlan(getActor(req), String(req.params.id), req.query.conversationId)));
workDispatchPlansRouter.post('/work-dispatch-plans/:id/authorize', route((req) => authorizeWorkDispatchPlan(getActor(req), String(req.params.id), req.body)));
