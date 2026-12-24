import type { Prisma } from '@prisma/client';
import { DomainError } from '../domain/task.js';
import { activeDesktopDispatchTrust } from './desktop-dispatch-trust.js';
import {
  desktopOwnerKeyHash, desktopOwnerProofFresh, verifyDesktopOwnerProof, type DesktopOwnerProofHeaders,
} from './desktop-owner-proof.js';

type ProofDb = Prisma.TransactionClient;

/** What a bound desktop signs for one confirmation. The Hub rebuilds these facts itself. */
export type DesktopConfirmationFacts = {
  planId: string; planHash: string; conversationId: string; workspaceId: string; ownerId: string;
};
export type DesktopConfirmationProof = DesktopOwnerProofHeaders & { deviceId: string };

const untrusted = () => new DomainError('HUB_OWNER_TRUST_REQUIRED', '请先在 Hub 原会话批准这台桌面的派发确认权限', 403);

/**
 * A relayed confirmation counts only with the Hub owner's approved trust for that device and key,
 * a fresh signature over the exact facts, and nothing the caller supplied on its own.
 */
export async function verifyDesktopOwnerConfirmation(tx: ProofDb, proof: DesktopConfirmationProof | undefined, facts: DesktopConfirmationFacts) {
  if (!proof) throw untrusted();
  const trust = await activeDesktopDispatchTrust(tx, {
    workspaceId: facts.workspaceId, deviceId: proof.deviceId, ownerId: facts.ownerId, publicKey: proof.publicKey,
  });
  if (!trust) throw untrusted();
  if (!desktopOwnerProofFresh(proof.signedAt)) {
    throw new DomainError('DESKTOP_OWNER_PROOF_EXPIRED', '桌面确认已过期，请重新确认派发方案', 409);
  }
  if (!verifyDesktopOwnerProof(proof.publicKey, { ...facts, signedAt: proof.signedAt }, proof.signature)) {
    throw new DomainError('DESKTOP_OWNER_PROOF_INVALID', '桌面确认与派发方案不一致，请重新确认', 409);
  }
  return trust;
}

/** The durable facts a dispatch keeps so the lease can recheck the trust revision before running. */
export function desktopOwnerFacts(proof: DesktopConfirmationProof, trust: { id: string; revision: number }) {
  return {
    deviceId: proof.deviceId, signedAt: proof.signedAt, publicKeyHash: desktopOwnerKeyHash(proof.publicKey),
    trustId: trust.id, trustRevision: trust.revision,
  };
}
