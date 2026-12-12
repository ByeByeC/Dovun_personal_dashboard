export type ChatSourceTarget = { scope: string; conversationId: string; messageId: string };
export type ChatSourceResult = 'opened' | 'cancelled' | 'unavailable' | 'timed-out';

export const chatSourceEvent = 'dovun-open-chat-source';
const maxSourceDuration = 15_000;
export type ChatSourceRequest = { target: ChatSourceTarget; signal: AbortSignal; finish: (result: ChatSourceResult) => void };

/** The request belongs to the App mounted in this window. */
export function requestChatSource(target: ChatSourceTarget, host: EventTarget = window, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ChatSourceResult> {
  return new Promise(resolve => {
    if (options.signal?.aborted) { resolve('cancelled'); return; }
    if (!target.scope || !target.conversationId || !target.messageId || ['.', '..'].includes(target.conversationId)) {
      resolve('unavailable');
      return;
    }
    const operation = new AbortController();
    const cancel = () => finish('cancelled');
    const finish: ChatSourceRequest['finish'] = (result) => {
      if (operation.signal.aborted) return;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      resolve(result);
      operation.abort();
    };
    const configured = options.timeoutMs ?? maxSourceDuration;
    const duration = Number.isFinite(configured) ? Math.min(maxSourceDuration, Math.max(1, configured)) : maxSourceDuration;
    const timer = setTimeout(() => finish('timed-out'), duration);
    options.signal?.addEventListener('abort', cancel, { once: true });
    const event = new CustomEvent<ChatSourceRequest>(chatSourceEvent, {
      cancelable: true, detail: { target: { ...target }, signal: operation.signal, finish },
    });
    if (host.dispatchEvent(event)) finish('cancelled');
  });
}

type SourceHistory = { hasOlder: boolean; olderCursor: string | null };

/** Reuse the authorized cursor endpoint and stop on an invalid or repeated cursor.
 * Up to 25 older pages keeps recovery from monopolizing a very large thread. */
export async function findChatSourceWindow<T extends SourceHistory>(
  initial: T,
  hasMessage: (window: T) => boolean,
  older: (window: T, cursor: string) => Promise<T>,
  current: () => boolean,
): Promise<T | null> {
  let window = initial;
  const seen = new Set<string>();
  while (current()) {
    if (hasMessage(window)) return window;
    const cursor = window.olderCursor;
    if (!window.hasOlder || !cursor || seen.has(cursor) || seen.size >= 25) return null;
    seen.add(cursor);
    window = await older(window, cursor);
  }
  return null;
}
