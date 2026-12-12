import { Router } from 'express';
import { ownerMiddleware, getActor } from '../application/security.js';
import { attachWorkAttempt, createWorkRequest, listWorkRequests, readWorkReceipt, readWorkRequest } from '../application/work-requests.js';
import { workActivitiesRouter } from './work-activities.js';
import { workRecordRoute as route } from './work-record-route.js';

/**
 * Owner-only. External MCP connections authenticate at /api/v1 as `connection` actors and
 * are rejected here; this router is deliberately not registered as an MCP tool.
 */
export const workRequestsRouter = Router();
workRequestsRouter.use('/work-requests', ownerMiddleware);
workRequestsRouter.get('/work-requests', route((req) => listWorkRequests(getActor(req), req.query)));
workRequestsRouter.post('/work-requests', route((req) => createWorkRequest(getActor(req), req.body)));
workRequestsRouter.get('/work-requests/:id', route((req) => readWorkRequest(getActor(req), String(req.params.id))));
workRequestsRouter.get('/work-requests/:id/receipt', route((req) => readWorkReceipt(getActor(req), String(req.params.id))));
workRequestsRouter.post('/work-requests/:id/attempts', route((req) => attachWorkAttempt(getActor(req), String(req.params.id), req.body)));

workRequestsRouter.use('/work-activities', workActivitiesRouter);
