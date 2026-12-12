import { describe, expect, it } from 'vitest';
import {
  desktopOwnerKeyHash, desktopOwnerKeyPair, desktopOwnerProofFresh, desktopOwnerProofHeaderValues,
  readDesktopOwnerProofHeaders, signDesktopOwnerProof, validDesktopOwnerPublicKey, verifyDesktopOwnerProof,
} from './application/desktop-owner-proof.js';

const facts = {
  planId: 'plan-one', planHash: 'a'.repeat(64), conversationId: 'conversation-one',
  workspaceId: 'workspace-one', ownerId: 'local-owner', signedAt: '2026-12-11T00:00:00.000Z',
};

describe('desktop owner confirmation proof', () => {
  it('signs the frozen plan facts and rejects another key or changed facts', () => {
    const first = desktopOwnerKeyPair(), second = desktopOwnerKeyPair();
    const signature = signDesktopOwnerProof(first.privateKey, facts);
    expect(verifyDesktopOwnerProof(first.publicKey, facts, signature)).toBe(true);
    expect(verifyDesktopOwnerProof(second.publicKey, facts, signature)).toBe(false);
    expect(verifyDesktopOwnerProof(first.publicKey, { ...facts, planHash: 'b'.repeat(64) }, signature)).toBe(false);
    expect(verifyDesktopOwnerProof(first.publicKey, { ...facts, workspaceId: 'other-workspace' }, signature)).toBe(false);
    expect(verifyDesktopOwnerProof('A'.repeat(86), facts, signature)).toBe(false);
    expect(validDesktopOwnerPublicKey(first.publicKey)).toBe(true);
    expect(validDesktopOwnerPublicKey('A'.repeat(86))).toBe(false);
    expect(desktopOwnerKeyHash(first.publicKey)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('only accepts a short-lived confirmation and readable headers', () => {
    expect(desktopOwnerProofFresh(facts.signedAt, Date.parse(facts.signedAt) + 60_000)).toBe(true);
    expect(desktopOwnerProofFresh(facts.signedAt, Date.parse(facts.signedAt) + 121_000)).toBe(false);
    expect(desktopOwnerProofFresh('not-a-time')).toBe(false);
    const proof = { publicKey: desktopOwnerKeyPair().publicKey, signedAt: facts.signedAt, signature: 'A'.repeat(86) };
    expect(readDesktopOwnerProofHeaders({ ...desktopOwnerProofHeaderValues(proof), 'x-dovun-owner-proof-signature': '' })).toBeNull();
    expect(readDesktopOwnerProofHeaders(desktopOwnerProofHeaderValues(proof))).toEqual(proof);
  });
});
