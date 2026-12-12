import { prisma } from '../infrastructure/prisma.js';
import type { DesktopDispatchTrust, Prisma } from '@prisma/client';
import { DomainError } from '../domain/task.js';
import { assertOwner, type Actor } from './security.js';
import { validDesktopOwnerPublicKey } from './desktop-owner-proof.js';

/**
 * Hub-owner authority for a bound desktop's first dispatch confirmation.
 *
 * A device may only ask for trust; it cannot grant it. The Hub owner session + CSRF approves
 * the exact workspace/device/public key, and approving a new trust revokes older active trust
 * so an old key cannot confirm again. Work requests and receipts are never deleted by revoke.
 */

export const desktopDispatchConfirmScope = 'work-dispatch.first-confirmation';
const maxWorkspace = 200;
const maxDevice = 200;
const now = () => new Date().toISOString();

type TrustDb = Prisma.TransactionClient | typeof prisma;

function parseScope(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

export function desktopDispatchTrustDto(row: DesktopDispatchTrust) {
  return {
    id: row.id, workspaceId: row.workspaceId, deviceId: row.deviceId, ownerId: row.ownerId,
    publicKey: row.publicKey, scope: parseScope(row.scopeJson), state: row.state, revision: row.revision,
    requestedAt: row.requestedAt, approvedAt: row.approvedAt, revokedAt: row.revokedAt, updatedAt: row.updatedAt,
  };
}

function validWorkspace(value: string) {
  return value.length > 0 && value.length <= maxWorkspace && /^[\w.:-]+$/.test(value);
}

function validDevice(value: string) {
  return value.length > 0 && value.length <= maxDevice && /^[\w-]+$/.test(value);
}

/** A paired device asks the Hub owner to trust this exact key. It never becomes active here. */
export async function requestDesktopDispatchTrust(input: { workspaceId: string; deviceId: string; publicKey: string }) {
  if (!validWorkspace(input.workspaceId) || !validDevice(input.deviceId)) {
    throw new DomainError('VALIDATION_ERROR', '桌面确认请求无效', 400);
  }
  if (!validDesktopOwnerPublicKey(input.publicKey)) {
    throw new DomainError('VALIDATION_ERROR', '桌面确认凭据无效', 400);
  }
  return prisma.$transaction(async (tx) => {
    const active = await tx.desktopDispatchTrust.findFirst({
      where: { workspaceId: input.workspaceId, deviceId: input.deviceId, publicKey: input.publicKey, state: 'active' },
      orderBy: [{ approvedAt: 'desc' }, { id: 'asc' }],
    });
    if (active) return desktopDispatchTrustDto(active);
    const pending = await tx.desktopDispatchTrust.findFirst({
      where: { workspaceId: input.workspaceId, deviceId: input.deviceId, publicKey: input.publicKey, state: 'pending' },
      orderBy: [{ requestedAt: 'desc' }, { id: 'asc' }],
    });
    if (pending) return desktopDispatchTrustDto(pending);
    const at = now();
    const row = await tx.desktopDispatchTrust.create({ data: {
      workspaceId: input.workspaceId, deviceId: input.deviceId, publicKey: input.publicKey,
      scopeJson: JSON.stringify([desktopDispatchConfirmScope]), state: 'pending',
      requestedAt: at, updatedAt: at,
    } });
    return desktopDispatchTrustDto(row);
  });
}

export async function listDesktopDispatchTrusts(actor: Actor, workspaceId: string) {
  assertOwner(actor);
  if (!validWorkspace(workspaceId)) throw new DomainError('VALIDATION_ERROR', '工作区标识无效', 400);
  const rows = await prisma.desktopDispatchTrust.findMany({
    where: { workspaceId }, orderBy: [{ requestedAt: 'desc' }, { id: 'asc' }], take: 50,
  });
  return rows.map(desktopDispatchTrustDto);
}

async function ownedTrust(tx: TrustDb, id: string, workspaceId: string) {
  if (!validWorkspace(workspaceId)) throw new DomainError('VALIDATION_ERROR', '工作区标识无效', 400);
  const row = await tx.desktopDispatchTrust.findFirst({ where: { id, workspaceId } });
  if (!row) throw new DomainError('DESKTOP_TRUST_NOT_FOUND', '找不到这份桌面确认授权', 404);
  return row;
}

/** Owner-only approval. Approving one trust atomically revokes older active trusts. */
export async function approveDesktopDispatchTrust(actor: Actor, id: string, workspaceId: string) {
  assertOwner(actor);
  return prisma.$transaction(async (tx) => {
    const row = await ownedTrust(tx, id, workspaceId);
    if (row.state === 'revoked') throw new DomainError('DESKTOP_TRUST_REVOKED', '这份桌面确认授权已撤销，请重新发起', 409);
    if (row.state === 'active') return desktopDispatchTrustDto(row);
    if (row.state !== 'pending') throw new DomainError('DESKTOP_TRUST_INVALID', '桌面确认授权状态无效', 409);
    if (!validDesktopOwnerPublicKey(row.publicKey)) throw new DomainError('DESKTOP_TRUST_INVALID', '桌面确认凭据无效', 409);
    const at = now();
    await tx.desktopDispatchTrust.updateMany({
      where: { workspaceId, state: 'active', id: { not: row.id } },
      data: { state: 'revoked', revokedAt: at, updatedAt: at, revision: { increment: 1 } },
    });
    const approved = await tx.desktopDispatchTrust.update({
      where: { id: row.id },
      data: { state: 'active', ownerId: actor.id, approvedAt: at, updatedAt: at, revision: { increment: 1 } },
    });
    return desktopDispatchTrustDto(approved);
  });
}

/** Owner-only revoke. Repeating the revoke returns the same stopped trust. */
export async function revokeDesktopDispatchTrust(actor: Actor, id: string, workspaceId: string) {
  assertOwner(actor);
  return prisma.$transaction(async (tx) => {
    const row = await ownedTrust(tx, id, workspaceId);
    if (row.state === 'revoked') return desktopDispatchTrustDto(row);
    const at = now();
    const revoked = await tx.desktopDispatchTrust.update({
      where: { id: row.id }, data: { state: 'revoked', revokedAt: at, updatedAt: at, revision: { increment: 1 } },
    });
    return desktopDispatchTrustDto(revoked);
  });
}

/** The confirmation transaction calls this; a revoked or replaced key has no active row. */
export async function activeDesktopDispatchTrust(
  tx: TrustDb, input: { workspaceId: string; deviceId: string; ownerId: string; publicKey: string },
) {
  const row = await tx.desktopDispatchTrust.findFirst({
    where: { workspaceId: input.workspaceId, deviceId: input.deviceId, state: 'active' },
    orderBy: [{ approvedAt: 'desc' }, { id: 'asc' }],
  });
  if (!row || row.ownerId !== input.ownerId || row.publicKey !== input.publicKey
    || !parseScope(row.scopeJson).includes(desktopDispatchConfirmScope)) return null;
  return row;
}
