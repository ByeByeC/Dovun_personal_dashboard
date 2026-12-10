export type ChatSourceTarget = { scope: string; conversationId: string; messageId?: string };
export type ChatSourceResult = 'opened' | 'cancelled' | 'unavailable';

export const chatSourceEvent = 'dovun-open-chat-source';
export type ChatSourceRequest = { target: ChatSourceTarget; finish: (result: ChatSourceResult) => void };

/** The request belongs to the App mounted in this window. */
export function requestChatSource(target: ChatSourceTarget, host: EventTarget = window): Promise<ChatSourceResult> {
  return new Promise(resolve => {
    const event = new CustomEvent<ChatSourceRequest>(chatSourceEvent, { cancelable: true, detail: { target, finish: resolve } });
    if (host.dispatchEvent(event)) resolve('cancelled');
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
