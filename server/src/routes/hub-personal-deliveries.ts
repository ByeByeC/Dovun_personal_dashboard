import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { DomainError } from '../domain/task.js';
import { isServerMode } from '../application/desktop-paths.js';
import { ownerActor, requireOwner } from '../application/security.js';
import { ensureDesktopOwnerKey, resetDesktopOwnerTrust, withWorkspaceBindingLock, workRecordBinding } from '../application/sync-replica.js';
import { assertWorkWorkspace, requireWorkWorkspace } from '../application/work-record-authority.js';
import { prisma } from '../infrastructure/prisma.js';
import { desktopOwnerProofHeaderValues, readDesktopOwnerProofHeaders, signDesktopOwnerProof } from '../application/desktop-owner-proof.js';
import { personalDelegation } from '../application/personal-delegation.js';
import { deliveryResponseSchema, respondToDelivery } from '../application/assistant-deliveries.js';
import { personalDelegationFacts, personalResponseFacts } from '../application/personal-delivery-authority.js';
import { syncDevice } from './sync.js';

const relay = '/api/v1/sync/relay';
const base = '/api/v1/work-requests';
const route = /^\/(?:personal\/(\d{1,15})\/authorize|((?!\.+(?:\/|$))[\w.~\-]{1,200})\/respond)$/;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const confirmation = z.object({ line: z.string().min(1).max(200), planHash: hash, issuedAt: z.string().datetime() }).strict();
const workspaceHeader = 'x-dovun-workspace-id';
const invalid = () => new DomainError('SCOPE_DENIED', '工作区派发入口无效', 403);

// A separate surface ahead of the generic relay, like hubWorkDispatchPlans. Confirming a personal
// delegation or following up a delivery starts or steers execution, so a bound desktop proves its
// own owner session; the sync credential alone never carries these writes. An unbound desktop and
// a direct Hub owner session keep using the ordinary owner router.
export async function hubPersonalDeliveries(req: Request, res: Response, next: NextFunction) {
  const rawPath = req.url.split('?', 1)[0];
  const replica = rawPath.startsWith(relay + base + '/');
  const path = replica ? rawPath.slice(relay.length) : rawPath;
  const match = path.startsWith(base + '/') ? route.exec(path.slice(base.length)) : null;
  if (req.method !== 'POST' || !match || req.url.includes('?')) { next(); return; }
  res.set('Cache-Control', 'no-store');
  try {
    if (replica && !isServerMode()) throw invalid();
    if (!isServerMode()) {
      let unbound = false;
      // The binding is read under the lock: a snapshot taken earlier can lack the key another
      // confirmation just registered, and writing it back would replace that key.
      await withWorkspaceBindingLock(async () => {
        let binding;
        try { binding = await workRecordBinding(); }
        catch (error) { await requireOwner(req); throw error; }
        if (!binding) { unbound = true; return; }
        const actor = (await requireOwner(req)).actor;
        assertWorkWorkspace(requireWorkWorkspace(req.headers[workspaceHeader]), binding.workspaceId);
        const signedAt = new Date().toISOString();
        const seq = match[1] ? Number(match[1]) : undefined;
        const subject = seq !== undefined
          ? personalDelegationFacts(confirmation.parse(req.body ?? {}).line, seq, req.body.planHash)
          : personalResponseFacts(match[2]!, deliveryResponseSchema.parse(req.body ?? {}));
        const ownerKey = await ensureDesktopOwnerKey(binding);
        if (!ownerKey) throw new DomainError('HUB_OWNER_CONFIRMATION_REQUIRED', '请在 Hub 的原会话确认派发方案', 403);
        const headers = new Headers({
          authorization: `Bearer ${binding.token}`, [workspaceHeader]: binding.workspaceId,
          accept: 'application/json', 'Content-Type': 'application/json',
        });
        // This route already verified the desktop's own owner session and CSRF. The signed proof
        // binds that confirmation to this timeline turn or delivery at the Hub.
        for (const [name, value] of Object.entries(desktopOwnerProofHeaderValues({
          publicKey: ownerKey.publicKey, signedAt,
          signature: signDesktopOwnerProof(ownerKey.privateKey, { ...subject, workspaceId: binding.workspaceId, ownerId: actor.id, signedAt }),
        }))) headers.set(name, value);
        const disconnected = new AbortController();
        const abort = () => disconnected.abort();
        res.once('close', abort);
        try {
          const response = await fetch(new URL(relay + req.url, binding.url), {
            method: 'POST', headers, body: JSON.stringify(req.body), redirect: 'error',
            signal: AbortSignal.any([AbortSignal.timeout(10_000), disconnected.signal]),
          });
          if (response.status === 401) throw new DomainError('SYNC_AUTH_FAILED', '服务器未接受同步凭据，请核对后重试', 502);
          if (response.status >= 500 || response.status >= 300 && response.status < 400
            || !response.headers.get('content-type')?.startsWith('application/json')) throw new Error();
          const result: unknown = await response.json();
          if (!result || typeof result !== 'object' || !('data' in result)) throw new Error();
          // A revoked or replaced trust lets the next explicit confirmation ask the Hub owner again.
          const code = (result as { code?: unknown }).code;
          if ((response.status === 403 && code === 'HUB_OWNER_TRUST_REQUIRED')
            || (response.status === 409 && code === 'DESKTOP_TRUST_REVOKED')) {
            resetDesktopOwnerTrust(binding);
          }
          res.status(response.status).json(result);
        } catch (error) {
          if (error instanceof DomainError) throw error;
          throw new DomainError('SYNC_UNAVAILABLE', '共享工作区暂不可用，请核对后重试', 502);
        } finally {
          res.off('close', abort);
        }
      });
      // An unbound desktop is the authority for its own workspace and keeps the ordinary owner router.
      if (unbound) { next(); return; }
      return;
    }
    if (!replica) { next(); return; }
    const device = await syncDevice(req, { readOnlyWorkspace: true });
    const workspaceId = requireWorkWorkspace(req.headers[workspaceHeader]);
    const workspace = await prisma.syncWorkspace.findUnique({ where: { id: 'workspace' } });
    if (!workspace || workspace.workspaceId !== workspaceId) throw new DomainError('WORKSPACE_CHANGED', '工作区身份已变化，请核对绑定', 409);
    const proof = readDesktopOwnerProofHeaders(req.headers);
    if (!proof) throw new DomainError('HUB_OWNER_CONFIRMATION_REQUIRED', '请在 Hub 的原会话确认派发方案', 403);
    const relayed = { source: 'replica' as const, desktopOwner: { deviceId: device.id, ...proof } };
    const data = match[1]
      ? await personalDelegation(ownerActor, Number(match[1]), req.body, true, undefined, relayed)
      : await respondToDelivery(ownerActor, match[2]!, req.body, relayed);
    res.json({ data, error: null });
  } catch (error) { next(error); }
}
