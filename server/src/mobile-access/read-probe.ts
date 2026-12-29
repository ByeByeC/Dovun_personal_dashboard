import { decodeMobileRequest, mobileError, MOBILE_PROTOCOL_VERSION, type MobileResponse } from './protocol.js';

export const PROBE_TASK_ID = 'mobile-access-probe';

/** 仅用于隔离的连通性试验。无数据库、文件或 HTTP 转发入口。 */
export function readProbe(frame: unknown): MobileResponse {
  const request = decodeMobileRequest(frame);
  if (request.op === 'error') return request;
  if (request.op !== 'task.read' || request.taskId !== PROBE_TASK_ID) {
    return mobileError('NOT_ALLOWED', request.requestId);
  }
  return {
    v: MOBILE_PROTOCOL_VERSION,
    op: 'task.result',
    requestId: request.requestId,
    task: { id: PROBE_TASK_ID, listId: 'probe', title: '核对手机连接', completed: false, revision: 1 },
  };
}
