import { createHash } from 'node:crypto';

/** One saved user turn is one dispatch operation; a second call with different content conflicts. */
export function dispatchRequestId(conversationId: string, messageId: string) {
  return `dispatch-${digest(`${conversationId}\0${messageId}`).slice(0, 40)}`;
}

/** Stable command ids derived only from the WorkRequest id. */
export function dispatchCommandIds(workRequestId: string) {
  const base = digest(workRequestId).slice(0, 32);
  return { startCommandId: `wd-${base}-start`, sendCommandId: `wd-${base}-send` };
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
