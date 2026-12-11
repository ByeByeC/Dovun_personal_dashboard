import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';

/**
 * A bound desktop proves that its own owner session (cookie + CSRF) confirmed one frozen dispatch
 * plan at the Hub. The Hub keeps only the workspace's public key and the one device allowed to use
 * it, so a device that merely holds the sync credential cannot authorize a dispatch.
 */
export const desktopOwnerProofVersion = 'dovun-desktop-owner-v1';

export type DesktopOwnerProofFacts = {
  planId: string;
  planHash: string;
  conversationId: string;
  workspaceId: string;
  ownerId: string;
  signedAt: string;
};

export type DesktopOwnerKeyPair = { publicKey: string; privateKey: string };
export type DesktopOwnerProofHeaders = { publicKey: string; signedAt: string; signature: string };

const publicKeyPattern = /^[A-Za-z0-9_-]{40,200}$/;
const signaturePattern = /^[A-Za-z0-9_-]{40,200}$/;

/** A fixed field order keeps the desktop and the Hub from signing different bytes. */
export function desktopOwnerProofPayload(facts: DesktopOwnerProofFacts) {
  return JSON.stringify([
    desktopOwnerProofVersion, facts.planId, facts.planHash, facts.conversationId,
    facts.workspaceId, facts.ownerId, facts.signedAt,
  ]);
}

export function desktopOwnerKeyPair(): DesktopOwnerKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function signDesktopOwnerProof(privateKeyPem: string, facts: DesktopOwnerProofFacts) {
  return sign(null, Buffer.from(desktopOwnerProofPayload(facts)), createPrivateKey(privateKeyPem)).toString('base64url');
}

export function verifyDesktopOwnerProof(publicKey: string, facts: DesktopOwnerProofFacts, signature: string) {
  if (!publicKeyPattern.test(publicKey) || !signaturePattern.test(signature)) return false;
  try {
    return verify(
      null,
      Buffer.from(desktopOwnerProofPayload(facts)),
      createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' }),
      Buffer.from(signature, 'base64url'),
    );
  } catch {
    return false;
  }
}

export function validDesktopOwnerPublicKey(publicKey: string) {
  if (!publicKeyPattern.test(publicKey)) return false;
  try {
    createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' });
    return true;
  } catch { return false; }
}

export function desktopOwnerKeyHash(publicKey: string) {
  return createHash('sha256').update(publicKey).digest('hex');
}

/** The proof is short-lived; an old confirmation cannot be replayed against a later pending plan. */
export function desktopOwnerProofFresh(signedAt: string, now = Date.now(), windowMs = 2 * 60_000) {
  const at = Date.parse(signedAt);
  return Number.isFinite(at) && Math.abs(now - at) <= windowMs;
}

const headerNames = {
  publicKey: 'x-dovun-owner-proof-key',
  signedAt: 'x-dovun-owner-proof-at',
  signature: 'x-dovun-owner-proof-signature',
} as const;

export function readDesktopOwnerProofHeaders(headers: Record<string, unknown>): DesktopOwnerProofHeaders | null {
  const publicKey = headers[headerNames.publicKey];
  const signedAt = headers[headerNames.signedAt];
  const signature = headers[headerNames.signature];
  if (typeof publicKey !== 'string' || typeof signedAt !== 'string' || typeof signature !== 'string') return null;
  if (!publicKeyPattern.test(publicKey) || !signaturePattern.test(signature) || !Number.isFinite(Date.parse(signedAt))) return null;
  return { publicKey, signedAt, signature };
}

export function desktopOwnerProofHeaderValues(proof: DesktopOwnerProofHeaders) {
  return {
    [headerNames.publicKey]: proof.publicKey,
    [headerNames.signedAt]: proof.signedAt,
    [headerNames.signature]: proof.signature,
  };
}
