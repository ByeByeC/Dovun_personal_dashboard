import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { isServerMode } from '../application/desktop-paths.js';
import { ownerActor, requireOwner } from '../application/security.js';
import { withWorkspaceBindingLock, workRecordBinding } from '../application/sync-replica.js';
import { assertWorkWorkspace, requireWorkWorkspace } from '../application/work-record-authority.js';
import { authorizeWorkDispatchPlan, parseWorkDispatchPlanConfirmation, readWorkDispatchPlan } from '../application/work-dispatch.js';
import { syncDevice } from './sync.js';

const prefix = '/api/v1/work-dispatch-authority/plans';
const relay = '/api/v1/sync/relay';
const planPath = /^\/([\w-]{1,200})(\/authorize)?$/;
const previewQuery = z.object({ conversationId: z.string().trim().min(1).max(200) }).strict();
const workspaceHeader = 'x-dovun-workspace-id';

// A separate surface, handled before the generic relay. It never runs task sync, updates
// the offline cache, rewrites commands, or forwards a browser cookie or CSRF credential.
export async function hubWorkDispatchPlans(req: Request, res: Response, next: NextFunction) {
  const rawPath = req.url.split('?', 1)[0];
  const replica = rawPath.startsWith(relay + prefix + '/');
  const base = replica ? relay + prefix : prefix;
  if (!rawPath.startsWith(base + '/')) { next(); return; }
  res.set('Cache-Control', 'no-store');
  try {
    const match = planPath.exec(rawPath.slice(base.length));
    const confirm = req.method === 'POST' && Boolean(match?.[2]);
    const read = (req.method === 'GET' || req.method === 'HEAD') && !match?.[2];
    if (!match || (!read && !confirm) || (confirm && req.url.includes('?'))) {
      throw new DomainError('SCOPE_DENIED', '工作区派发入口无效', 403);
    }
    const [, planId] = match;
    if (replica && !isServerMode()) throw new DomainError('SCOPE_DENIED', '工作区派发入口无效', 403);
    const actor = replica ? ownerActor : (await requireOwner(req)).actor;
    if (replica) await syncDevice(req, { readOnlyWorkspace: true });
    const workspaceId = requireWorkWorkspace(req.headers[workspaceHeader]);
    const confirmation = confirm ? parseWorkDispatchPlanConfirmation(req.body) : undefined;
    const conversationId = confirmation?.conversationId ?? previewQuery.parse(req.query).conversationId;
    if (!isServerMode()) {
      await withWorkspaceBindingLock(async () => {
        const binding = await workRecordBinding();
        if (!binding) throw new DomainError('WORKSPACE_BOUND', '当前桌面没有绑定 Hub 工作区', 409);
        assertWorkWorkspace(workspaceId, binding.workspaceId);
        const headers = new Headers({ authorization: `Bearer ${binding.token}`, [workspaceHeader]: workspaceId, accept: 'application/json' });
        if (confirm) headers.set('Content-Type', 'application/json');
        const disconnected = new AbortController();
        const abort = () => disconnected.abort();
        res.once('close', abort);
        try {
          const target = new URL(relay + prefix + '/' + planId + (confirmation ? '/authorize' : ''), binding.url);
          if (!confirmation) target.searchParams.set('conversationId', conversationId);
          const response = await fetch(target, {
            method: req.method, headers, body: confirmation ? JSON.stringify(confirmation) : undefined, redirect: 'error',
            signal: AbortSignal.any([AbortSignal.timeout(10_000), disconnected.signal]),
          });
          if (response.status === 401) throw new DomainError('SYNC_AUTH_FAILED', '服务器未接受同步凭据，请核对后重试', 502);
          if (response.status >= 500 || response.status >= 300 && response.status < 400
            || !response.headers.get('content-type')?.startsWith('application/json')) throw new Error();
          if (req.method === 'HEAD') { res.status(response.status).type('json').end(); return; }
          const result: unknown = await response.json();
          if (!result || typeof result !== 'object' || !('data' in result)) throw new Error();
          res.status(response.status).json(result);
        } catch (error) {
          if (error instanceof DomainError) throw error;
          throw new DomainError('SYNC_UNAVAILABLE', '共享工作区暂不可用，请用原派发方案重试', 502);
        } finally {
          res.off('close', abort);
        }
      });
      return;
    }
    const scope = { workspaceId, source: replica ? 'replica' as const : 'hub-owner' as const };
    const data = confirmation
      ? await authorizeWorkDispatchPlan(actor, planId, confirmation, scope)
      : await readWorkDispatchPlan(actor, planId, conversationId, scope);
    res.json({ data, error: null });
  } catch (error) { next(error); }
}
