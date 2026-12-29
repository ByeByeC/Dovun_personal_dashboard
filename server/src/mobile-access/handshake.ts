// Shared Web Crypto operations and wire validation. No Node imports in the browser bundle.
import { mobileSessionGrantSchema, mobileSessionGrantsSchema } from './harness-protocol.js';
import { z } from 'zod';

export const roomId = z.string().regex(/^[0-9a-f]{64}$/);
export const publicKey = z.string().regex(/^04[0-9a-f]{128}$/);
export const bindingId = z.string().regex(/^[0-9a-f]{64}\.[0-9a-f]{64}$/);
const signature = z.string().regex(/^[0-9a-f]{128}$/);
const challenge = z.object({
  v: z.literal(1), op: z.literal('challenge'), desktop: publicKey, workspace: roomId,
  nonce: roomId, signature, invitationProof: roomId.optional(),
}).strict();
export const challengeSchema = challenge;
export type Challenge = z.infer<typeof challenge>;
export const responseSchema = z.object({
  v: z.literal(1), op: z.literal('identify'), browser: publicKey, signature, invitationProof: roomId.optional(),
}).strict();
export type Identification = z.infer<typeof responseSchema>;
export const listId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const lists = z.array(listId).min(1).max(8192).refine(ids => new Set(ids).size === ids.length);
export const writeLists = z.array(listId).max(8192).refine(ids => new Set(ids).size === ids.length);
export const resumeSchema = responseSchema.extend({ device: roomId });
export const resumeRoom = (desktop: string) => digest('dovun-mobile-resume-v1:' + publicKey.parse(desktop));
export const scopes = {
  lists, writeLists: writeLists.optional(), questionLists: writeLists.optional(), sessions: mobileSessionGrantsSchema.optional(),
};
export function validScope(grant: { lists: string[]; writeLists?: string[]; questionLists?: string[] }) {
  const allowed = new Set(grant.lists);
  return [...(grant.writeLists ?? []), ...(grant.questionLists ?? [])].every(id => allowed.has(id));
}
// Large full-access workspaces use ordered, pull-based pages over the same
// authenticated channel. No task request is accepted before the last page.
export const grantPage = z.object({
  v: z.literal(1), op: z.literal('grant.page'), device: roomId,
  revision: z.number().int().positive().safe(), page: z.number().int().nonnegative().max(2303),
  more: z.boolean(), lists: z.array(listId).max(32), sessions: z.array(mobileSessionGrantSchema).max(16),
  writesPaused: z.literal(true).optional(), executionPaused: z.literal(true).optional(),
}).strict().refine(part => part.lists.length + part.sessions.length > 0);
export const grantedSchema = z.object({
  v: z.literal(1), op: z.literal('granted'), device: roomId, revision: z.number().int().positive().safe(), lists,
  writesPaused: z.literal(true).optional(), executionPaused: z.literal(true).optional(),
  writeLists: writeLists.default([]), questionLists: writeLists.default([]), sessions: mobileSessionGrantsSchema.default([]),
}).strict().refine(validScope);

export interface PairChannel {
  binding: string;
  send(text: string): void;
  close(): void;
  onMessage(receive: (text: string) => void): void;
  onClose(callback: () => void): void;
}

const encoder = new TextEncoder();
const curve = { name: 'ECDSA', namedCurve: 'P-256' };
const signing = { name: 'ECDSA', hash: 'SHA-256' };
export const hex = (value: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(value), b => b.toString(16).padStart(2, '0')).join('');
export function unhex(value: string) {
  if (!/^(?:[a-f0-9]{2})+$/.test(value)) throw Error('INVALID_FORMAT');
  return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));
}
export async function digest(value: string) {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}
export function generateIdentity(extractable: boolean) {
  return crypto.subtle.generateKey(curve, extractable, ['sign', 'verify']);
}
export async function exportPublic(key: CryptoKey) {
  return hex(await crypto.subtle.exportKey('raw', key));
}
export async function importDesktopKey(encoded: string) {
  return crypto.subtle.importKey('pkcs8', unhex(encoded), curve, false, ['sign']);
}
async function verify(key: string, text: string, proof: string) {
  const pub = await crypto.subtle.importKey('raw', unhex(key), curve, false, ['verify']);
  return crypto.subtle.verify(signing, pub, unhex(proof), encoder.encode(text));
}
async function sign(key: CryptoKey, text: string) {
  return hex(await crypto.subtle.sign(signing, key, encoder.encode(text)));
}
async function invitationKey(secret: string) {
  return crypto.subtle.importKey('raw', unhex(roomId.parse(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function prove(secret: string | undefined, text: string) {
  if (!secret) return undefined;
  return hex(await crypto.subtle.sign('HMAC', await invitationKey(secret), encoder.encode(text)));
}
async function checkProof(secret: string | undefined, text: string, proof?: string) {
  if (!secret) return proof === undefined;
  return Boolean(proof) && crypto.subtle.verify('HMAC', await invitationKey(secret), unhex(proof!), encoder.encode(text));
}

export interface HandshakeContext {
  binding: string;
  room: string;
  secret?: string;
}
type Hello = Pick<Challenge, 'desktop' | 'workspace' | 'nonce'>;
function transcript(ctx: HandshakeContext, hello: Hello, browser?: string) {
  // Use the fingerprints observed by this peer, never the other party's claimed binding.
  return JSON.stringify(['dovun-mobile-v1', browser ? 'browser' : 'desktop',
    bindingId.parse(ctx.binding), roomId.parse(ctx.room), hello.desktop, hello.workspace, hello.nonce, browser ?? null]);
}
export async function createChallenge(ctx: HandshakeContext, key: CryptoKey, desktop: string, workspace: string): Promise<Challenge> {
  const fields = { desktop, workspace, nonce: hex(crypto.getRandomValues(new Uint8Array(32))) };
  const text = transcript(ctx, fields);
  return { v: 1, op: 'challenge', ...fields, signature: await sign(key, text), invitationProof: await prove(ctx.secret, text) };
}
export async function identify(ctx: HandshakeContext, hello: Challenge, keys: CryptoKeyPair,
  trusted?: Pick<Challenge, 'desktop' | 'workspace'>): Promise<Identification> {
  if (!ctx.secret && (!trusted || trusted.desktop !== hello.desktop || trusted.workspace !== hello.workspace)) throw Error('REPAIR');
  const text = transcript(ctx, hello);
  if (!await verify(hello.desktop, text, hello.signature) || !await checkProof(ctx.secret, text, hello.invitationProof)) throw Error('REPAIR');
  const browser = await exportPublic(keys.publicKey);
  const answer = transcript(ctx, hello, browser);
  return { v: 1, op: 'identify', browser, signature: await sign(keys.privateKey, answer), invitationProof: await prove(ctx.secret, answer) };
}
export async function verifyIdentity(ctx: HandshakeContext, hello: Challenge, response: Identification) {
  const text = transcript(ctx, hello, response.browser);
  return await checkProof(ctx.secret, text, response.invitationProof) && await verify(response.browser, text, response.signature);
}
export async function confirmationCode(ctx: HandshakeContext, hello: Challenge, browser: string) {
  const hash = await digest(transcript(ctx, hello, browser));
  return String(parseInt(hash.slice(0, 10), 16) % 1_000_000).padStart(6, '0');
}
