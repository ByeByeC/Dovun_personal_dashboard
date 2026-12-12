import { describe, expect, it } from 'vitest';
import { chatSourceEvent, findChatSourceWindow, requestChatSource, type ChatSourceRequest } from './chat-source-navigation.js';

describe('public chat source navigation', () => {
  const target = { scope: 'account/workspace', conversationId: 'B', messageId: 'earlier-message' };

  it('accepts exactly the requested source in the receiving window', async () => {
    const current = new EventTarget();
    const other = new EventTarget();
    current.addEventListener(chatSourceEvent, event => {
      const { target: received, finish } = (event as CustomEvent<ChatSourceRequest>).detail;
      expect(received).toEqual(target);
      event.preventDefault();
      queueMicrotask(() => finish('opened'));
    });
    await expect(requestChatSource(target, current)).resolves.toBe('opened');
    await expect(requestChatSource(target, other)).resolves.toBe('cancelled');
  });

  it('locates an exact older message and does not reuse a page after the caller changes visit', async () => {
    const first: { hasOlder: boolean; olderCursor: string | null; ids: string[] } = { hasOlder: true, olderCursor: 'page-1', ids: ['recent'] };
    const next = { hasOlder: false, olderCursor: null, ids: [target.messageId] };
    const contains = (window: { ids: string[] }) => window.ids.includes(target.messageId);
    await expect(findChatSourceWindow(first, contains, async (_page, cursor) => {
      expect(cursor).toBe('page-1');
      return next;
    }, () => true)).resolves.toEqual(next);
    let current = true;
    await expect(findChatSourceWindow(first, contains, async () => {
      current = false;
      return next;
    }, () => current)).resolves.toBeNull();
    await expect(findChatSourceWindow(first, contains, async () => first, () => true)).resolves.toBeNull();
  });

  it('settles timeout and cancellation once and aborts the receiving window read', async () => {
    const host = new EventTarget();
    let request: ChatSourceRequest | undefined;
    host.addEventListener(chatSourceEvent, (event) => {
      event.preventDefault();
      request = (event as CustomEvent<ChatSourceRequest>).detail;
    });
    await expect(requestChatSource(target, host, { timeoutMs: 1 })).resolves.toBe('timed-out');
    expect(request?.signal.aborted).toBe(true);
    request?.finish('opened');
    const caller = new AbortController();
    const opening = requestChatSource(target, host, { signal: caller.signal });
    caller.abort();
    await expect(opening).resolves.toBe('cancelled');
    expect(request?.signal.aborted).toBe(true);
    await expect(requestChatSource({ ...target, messageId: '' }, host)).resolves.toBe('unavailable');
  });
});
