import { waitingWork } from '../application/work-attention.js';
import { personalDelegation } from '../application/personal-delegation.js';
import { deliveryInbox, readDelivery, respondToDelivery } from '../application/assistant-deliveries.js';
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
workRequestsRouter.get('/work-requests/personal/:seq', route(req => personalDelegation(getActor(req), Number(req.params.seq), req.query)));
// Personal delivery writes are open to a direct owner session on the Hub. A relayed write from a
// bound desktop never reaches this router: hubPersonalDeliveries proves its owner session first.
workRequestsRouter.post('/work-requests/personal/:seq/authorize', route(req => personalDelegation(getActor(req), Number(req.params.seq), req.body, true)));
workRequestsRouter.get('/work-requests/inbox/attention', route(req => waitingWork(getActor(req), req.query)));
workRequestsRouter.get('/work-requests/inbox/deliveries', route(req => deliveryInbox(getActor(req), req.query)));
workRequestsRouter.get('/work-requests/:id/delivery', route(req => readDelivery(getActor(req), String(req.params.id))));
workRequestsRouter.post('/work-requests/:id/respond', route(req => respondToDelivery(getActor(req), String(req.params.id), req.body)));
workRequestsRouter.get('/work-requests/:id', route((req) => readWorkRequest(getActor(req), String(req.params.id))));
workRequestsRouter.get('/work-requests/:id/receipt', route((req) => readWorkReceipt(getActor(req), String(req.params.id))));
workRequestsRouter.post('/work-requests/:id/attempts', route((req) => attachWorkAttempt(getActor(req), String(req.params.id), req.body)));

workRequestsRouter.use('/work-activities', workActivitiesRouter);
