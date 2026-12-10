import type { Request, Response } from 'express';
import { isServerMode } from '../application/desktop-paths.js';
import { isReplicaRequest } from '../application/replica-identity.js';
import { withWorkspaceBindingLock, workRecordBinding } from '../application/sync-replica.js';
import { isLocalWorkHistoryPath, isWorkRecordRead, workRecordReadDenied, workRecordsReadOnly } from '../application/work-record-authority.js';
import { DomainError } from '../domain/task.js';

// Both owner routers use this guard even when reached without desktop relay middleware.
export function workRecordRoute(action: (req: Request) => Promise<unknown>, { localWriteOnly = false } = {}) {
  return async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const read = req.method === 'GET' || req.method === 'HEAD';
    const server = isServerMode();
    const path = req.baseUrl + req.path;
    const localHistory = isLocalWorkHistoryPath(path);
    if (localHistory && (!read || server || isReplicaRequest(req))) throw workRecordReadDenied();
    if (read && !localHistory && !isWorkRecordRead(req.method, path)) throw workRecordReadDenied();
    if (isReplicaRequest(req) && (!server || !read)) throw workRecordsReadOnly();
    if (server && !read && localWriteOnly) {
      throw new DomainError('WORK_ACTIVITY_LOCAL_ONLY', '工作活动写入目前仅支持未绑定的本机工作区', 409);
    }

    const run = async () => {
      if (await workRecordBinding()) throw localHistory ? workRecordReadDenied() : workRecordsReadOnly();
      res.json({ data: await action(req), error: null });
    };
    // Pairing uses the same lock and can change authority while a local request is queued.
    if (!server) await withWorkspaceBindingLock(run);
    else await run();
  };
}
