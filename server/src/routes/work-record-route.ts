import type { Request, Response } from 'express';
import { isServerMode } from '../application/desktop-paths.js';
import { isReplicaRequest } from '../application/replica-identity.js';
import { withWorkspaceBindingLock, workRecordBinding } from '../application/sync-replica.js';
import { isWorkRecordRead, workRecordsReadOnly } from '../application/work-record-authority.js';
import { DomainError } from '../domain/task.js';

// Both owner routers use this guard even when reached without desktop relay middleware.
export function workRecordRoute(action: (req: Request) => Promise<unknown>, { localWriteOnly = false } = {}) {
  return async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const read = req.method === 'GET' || req.method === 'HEAD';
    const server = isServerMode();
    if (read && !isWorkRecordRead(req.method, req.baseUrl + req.path)) {
      throw new DomainError('SCOPE_DENIED', '工作记录查询入口无效', 403);
    }
    if (isReplicaRequest(req) && (!server || !read)) throw workRecordsReadOnly();
    if (server && !read && localWriteOnly) {
      throw new DomainError('WORK_ACTIVITY_LOCAL_ONLY', '工作活动写入目前仅支持未绑定的本机工作区', 409);
    }

    const run = async () => {
      if (await workRecordBinding()) throw workRecordsReadOnly();
      res.json({ data: await action(req), error: null });
    };
    // Pairing uses the same lock and can change authority while a local request is queued.
    if (!server) await withWorkspaceBindingLock(run);
    else await run();
  };
}
