import { z } from 'zod';

/** 直连与中继共用这一种文本帧。身份和权限只能来自已核验的连接。 */
export const MOBILE_PROTOCOL_VERSION = 1;
export const MAX_MOBILE_FRAME_BYTES = 16 * 1024;

const version = z.literal(MOBILE_PROTOCOL_VERSION);
const requestId = z.string().uuid();
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const title = z.string().min(1).max(500).refine(value => value.trim().length > 0);
const revision = z.number().int().positive().safe();
const cursor = z.number().int().nonnegative().safe();
const envelope = { v: version, requestId };
const task = z.object({
  id, listId: id, title, completed: z.boolean(), revision,
  dueDate: z.string().max(10).nullable().optional(),
  scheduledStart: z.string().max(40).nullable().optional(),
  scheduledEnd: z.string().max(40).nullable().optional(),
}).strict();
export type MobileTask = z.infer<typeof task>;
export { task as mobileTaskSchema };

// 提交请求的 requestId 是该操作的稳定编号。回查可用新的请求编号。
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), listId: id, title }).strict(),
  z.object({ action: z.literal('complete'), taskId: id, expectedRevision: revision }).strict(),
]);
export const mobileRequestSchema = z.discriminatedUnion('op', [
  z.object({ ...envelope, op: z.literal('task.read'), taskId: id }).strict(),
  z.object({ ...envelope, op: z.literal('tasks.list'), listId: id,
    afterId: id.optional(), query: z.string().trim().min(1).max(100).optional() }).strict(),
  z.object({ ...envelope, op: z.literal('question.ask'), taskId: id, expectedRevision: revision,
    includeNotes: z.boolean().optional(), question: z.string().trim().min(1).max(1000) }).strict(),
  z.object({ ...envelope, op: z.literal('task.submit'), command }).strict(),
  z.object({ ...envelope, op: z.literal('receipt.read'), submissionId: requestId }).strict(),
  z.object({ ...envelope, op: z.literal('tasks.subscribe'), listId: id, after: cursor }).strict(),
]);

const errorCode = z.enum([
  'UNSUPPORTED_VERSION', 'INVALID_FRAME', 'FRAME_TOO_LARGE', 'NOT_ALLOWED', 'REVISION_CONFLICT',
  'NOT_FOUND', 'REQUEST_ID_CONFLICT', 'MODEL_UNAVAILABLE', 'QUESTION_FAILED', 'WRITES_PAUSED',
]);
export const mobileResponseSchema = z.discriminatedUnion('op', [
  z.object({ ...envelope, op: z.literal('question.result'), taskId: id, answer: z.string().min(1).max(3000) }).strict(),
  z.object({ ...envelope, op: z.literal('task.result'), task }).strict(),
  z.object({ ...envelope, op: z.literal('tasks.page'), listId: id, name: z.string().max(256),
    tasks: z.array(task).max(8), next: id.nullable() }).strict(),
  z.object({ ...envelope, op: z.literal('receipt.result'), submissionId: requestId, taskId: id, revision }).strict(),
  z.object({ ...envelope, op: z.literal('tasks.subscribed'), listId: id }).strict(),
  z.object({ ...envelope, op: z.literal('tasks.event'), cursor, task }).strict(),
  z.object({ v: version, op: z.literal('error'), requestId: requestId.nullable(), code: errorCode }).strict(),
]);
export type MobileRequest = z.infer<typeof mobileRequestSchema>;
export type MobileResponse = z.infer<typeof mobileResponseSchema>;
type MobileError = Extract<MobileResponse, { op: 'error' }>;

export function mobileError(code: MobileError['code'], requestId: string | null = null): MobileError {
  return { v: MOBILE_PROTOCOL_VERSION, op: 'error', requestId, code };
}

/** 仅检查格式，不授予访问权。失败时不回显解析异常、用户输入或凭据。 */
export function decodeMobileRequest(frame: unknown): MobileRequest | MobileError {
  if (typeof frame !== 'string') return mobileError('INVALID_FRAME');
  if (frame.length > MAX_MOBILE_FRAME_BYTES || new TextEncoder().encode(frame).length > MAX_MOBILE_FRAME_BYTES) {
    return mobileError('FRAME_TOO_LARGE');
  }
  let value: unknown;
  try { value = JSON.parse(frame); } catch { return mobileError('INVALID_FRAME'); }
  if (value && typeof value === 'object' && 'v' in value && value.v !== MOBILE_PROTOCOL_VERSION) {
    return mobileError('UNSUPPORTED_VERSION');
  }
  const parsed = mobileRequestSchema.safeParse(value);
  return parsed.success ? parsed.data : mobileError('INVALID_FRAME');
}
