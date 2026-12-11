import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { getActor, ownerMiddleware } from '../application/security.js';
import { prisma } from '../infrastructure/prisma.js';
import {
  approveDesktopDispatchTrust, listDesktopDispatchTrusts, revokeDesktopDispatchTrust,
} from '../application/desktop-dispatch-trust.js';

const workspaceId = z.string().trim().min(1).max(200);
const workspaceBody = z.object({ workspaceId }).strict();

async function assertCurrentWorkspace(value: string) {
  const workspace = await prisma.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  if (!workspace || workspace.workspaceId !== value) {
    throw new DomainError('WORKSPACE_CHANGED', '工作区身份已变化，请核对绑定', 409);
  }
}

const route = (action: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ data: await action(req), error: null }); } catch (error) { next(error); }
};

/** Hub-owner-only control of the bound desktop's first-confirmation trust. */
export const workDispatchAuthorityRouter = Router();
workDispatchAuthorityRouter.use('/work-dispatch-authority', ownerMiddleware);

workDispatchAuthorityRouter.get('/work-dispatch-authority/desktop-trusts', route(async (req) => {
  const value = workspaceId.parse(req.query.workspaceId);
  await assertCurrentWorkspace(value);
  return listDesktopDispatchTrusts(getActor(req), value);
}));

workDispatchAuthorityRouter.post('/work-dispatch-authority/desktop-trusts/:id/approve', route(async (req) => {
  const body = workspaceBody.parse(req.body ?? {});
  await assertCurrentWorkspace(body.workspaceId);
  return approveDesktopDispatchTrust(getActor(req), String(req.params.id), body.workspaceId);
}));

workDispatchAuthorityRouter.post('/work-dispatch-authority/desktop-trusts/:id/revoke', route(async (req) => {
  const body = workspaceBody.parse(req.body ?? {});
  await assertCurrentWorkspace(body.workspaceId);
  return revokeDesktopDispatchTrust(getActor(req), String(req.params.id), body.workspaceId);
}));
