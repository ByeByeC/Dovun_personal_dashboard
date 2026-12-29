import { z } from 'zod';
import { MAX_MOBILE_FRAME_BYTES, MOBILE_PROTOCOL_VERSION } from './protocol.js';

const id = z.string().min(1).max(200);
const uuid = z.string().uuid();
const epoch = z.number().int().positive().safe();
const seq = z.number().int().nonnegative().safe();
const v = z.literal(MOBILE_PROTOCOL_VERSION);
const session = { v, requestId: uuid, sessionId: id };
const cursor = { ...session, epoch, seq, turnId: id };
const names = {
  title: z.string().max(160), projectName: z.string().max(160),
  harness: z.string().max(40), nodeName: z.string().max(160),
};
export const mobileSessionBindingSchema = z.object({
  id, nodeId: id, locationId: id, threadId: id, binding: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const mobileSessionGrantSchema = mobileSessionBindingSchema.extend({
  send: z.boolean(), stop: z.boolean(), approve: z.boolean(),
});
export const mobileSessionGrantsSchema = z.array(mobileSessionGrantSchema).max(2048)
  .refine(grants => new Set(grants.map(grant => grant.id)).size === grants.length);
export type MobileSessionGrant = z.infer<typeof mobileSessionGrantSchema>;
export const mobileSessionOptionSchema = mobileSessionBindingSchema.extend(names);
export type MobileSessionOption = z.infer<typeof mobileSessionOptionSchema>;

// Every mutation must refer to the exact state the user reviewed. No client
// can specify a native command, permission mode, option ID or alternate target.
export const mobileHarnessRequestSchema = z.discriminatedUnion('op', [
  z.object({ ...session, op: z.literal('harness.read') }).strict(),
  z.object({ ...cursor, op: z.literal('harness.send'), turnId: id.nullable(), text: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ ...cursor, op: z.literal('harness.stop') }).strict(),
  z.object({ ...cursor, op: z.literal('harness.approve'), approvalId: id, decision: z.enum(['accept', 'decline']) }).strict(),
  z.object({ ...session, op: z.literal('harness.receipt'), commandId: uuid }).strict(),
]);
export const mobileHarnessResponseSchema = z.discriminatedUnion('op', [
  z.object({
    ...cursor, ...names, op: z.literal('harness.state'), turnId: id.nullable(),
    status: z.enum(['idle', 'inProgress', 'completed', 'failed', 'interrupted', 'unknown']),
    messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(1000) }).strict()).max(4),
    approval: z.object({
      id, kind: z.enum(['command', 'fileChange', 'permissions']), details: z.string().max(1200),
      accept: z.boolean(), decline: z.boolean(),
    }).strict().nullable(),
  }).strict(),
  z.object({
    ...session, op: z.literal('harness.result'), commandId: uuid, epoch, turnId: id.nullable(),
    status: z.enum(['queued', 'dispatched', 'accepted', 'rejected', 'expired', 'unknown']),
  }).strict(),
  z.object({
    v, requestId: uuid.nullable(), op: z.literal('error'),
    code: z.enum(['INVALID_FRAME', 'UNSUPPORTED_VERSION', 'FRAME_TOO_LARGE', 'NOT_ALLOWED',
      'NOT_FOUND', 'UNAVAILABLE', 'REVISION_CONFLICT', 'REQUEST_ID_CONFLICT']),
  }).strict(),
]);
export type MobileHarnessRequest = z.infer<typeof mobileHarnessRequestSchema>;
export type MobileHarnessResponse = z.infer<typeof mobileHarnessResponseSchema>;
type MobileHarnessError = Extract<MobileHarnessResponse, { op: 'error' }>;

export function harnessError(code: MobileHarnessError['code'], requestId: string | null = null): MobileHarnessError {
  return { v: MOBILE_PROTOCOL_VERSION, op: 'error', code, requestId };
}
export function decodeMobileHarnessRequest(frame: string): MobileHarnessRequest | MobileHarnessError {
  if (typeof frame !== 'string') return harnessError('INVALID_FRAME');
  if (frame.length > MAX_MOBILE_FRAME_BYTES || new TextEncoder().encode(frame).length > MAX_MOBILE_FRAME_BYTES) {
    return harnessError('FRAME_TOO_LARGE');
  }
  let value: unknown;
  try { value = JSON.parse(frame); } catch { return harnessError('INVALID_FRAME'); }
  if (value && typeof value === 'object' && 'v' in value && value.v !== MOBILE_PROTOCOL_VERSION) return harnessError('UNSUPPORTED_VERSION');
  const parsed = mobileHarnessRequestSchema.safeParse(value);
  return parsed.success ? parsed.data : harnessError('INVALID_FRAME');
}
