import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';

const workFamily = /^\/api\/v1\/work-(?:requests|activities)(?:\/|$)/i;
const workReads = /^\/api\/v1\/(?:work-requests(?:\/([\w.~\-]+)(?:\/receipt)?)?|work-activities\/plans\/[\w.~\-]+|work-activities(?:\/([\w.~\-]+)(?:\/attempts\/[\w.~\-]+\/artifacts\/[^/]+)?)?)\/?$/i;

export function isWorkRecordPath(path: string) { return workFamily.test(path); }

export function isLocalWorkHistoryPath(path: string) {
  if (/^\/api\/v1\/work-requests\/(?:inbox\/deliveries|personal\/\d+|[\w~-]+\/delivery)\/?$/i.test(path)) return true;
  const id = /^\/api\/v1\/work-activities\/([\w.~\-]+)\/legacy-history\/?$/i.exec(path)?.[1];
  return id !== undefined && id !== '.' && id !== '..';
}

export function isWorkRecordRead(method: string, path: string) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (isLocalWorkHistoryPath(path)) return false;
  const match = workReads.exec(path);
  const id = match?.[1] ?? match?.[2];
  return Boolean(match) && id !== '.' && id !== '..';
}

function isWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,200}$/.test(value);
}

export function requireWorkWorkspace(expected: unknown): string {
  if (!isWorkspaceId(expected)) throw new DomainError('WORKSPACE_CHANGED', '工作区身份缺失或已变化，请核对绑定', 409);
  return expected;
}

export function assertWorkWorkspace(expected: unknown, actual: unknown) {
  if (requireWorkWorkspace(expected) !== actual) {
    throw new DomainError('WORKSPACE_CHANGED', '工作区身份缺失或已变化，请核对绑定', 409);
  }
}

/** Work reads must not bootstrap a workspace from a client-supplied scope. */
export async function verifyWorkWorkspace(expected: unknown) {
  const workspaceId = requireWorkWorkspace(expected);
  const identity = await prisma.syncWorkspace.findUnique({ where: { id: 'workspace' }, select: { workspaceId: true } });
  assertWorkWorkspace(workspaceId, identity?.workspaceId);
}

export function workRecordsReadOnly() {
  return new DomainError('WORK_RECORDS_READ_ONLY', '配对工作区目前只开放工作记录查询', 409);
}

export function workRecordReadDenied() {
  return new DomainError('SCOPE_DENIED', '工作记录查询入口无效', 403);
}
