import { chatContextV2, chatContextV3 } from '../../../server/src/domain/chat-context.js';
import type { ChatIdentity } from './chat-drafts.js';

export type ChatPending = {
  key: string;
  body: string;
  slot: string;
  identity: ChatIdentity;
  conversationId: string;
  legacy?: true;
};

export function pendingBody(body: string, key: string) {
  try {
    const value = JSON.parse(body);
    if (value?.requestKey !== key || typeof value.message !== 'string'
      || (value.identityId !== 'work' && value.identityId !== 'study')
      || (value.conversationId !== undefined && typeof value.conversationId !== 'string')) return null;
    const parsed = (value.context?.schemaVersion === 3 ? chatContextV3 : chatContextV2).safeParse(value.context);
    if (!parsed.success) return null;
    return { message: value.message as string, identity: value.identityId as ChatIdentity,
      conversationId: (value.conversationId ?? '') as string, context: parsed.data,
      subscriptionProfileId: typeof value.subscriptionProfileId === 'string' ? value.subscriptionProfileId : undefined };
  } catch { return null; }
}

export function createChatPending(scope: string | undefined, tab: Storage, shared: Storage, legacy: {
  get: (field: 'pendingRequestKey' | 'pendingRequestBody') => string | null;
}) {
  const pendingKey = (slot: string) => `${slot}:pending`;
  // The legacy pair is shared with older clients that did not lock it. Keep it
  // byte-for-byte and acknowledge only its exact request ID in a separate key.
  const legacyDone = (key: string) => `dovun.chat:${JSON.stringify([scope, 'legacy-pending-settled', key])}`;
  const read = (slot: string, identity: ChatIdentity, conversationId: string): ChatPending | null => {
    try {
      const raw = tab.getItem(pendingKey(slot));
      if (!raw) return null;
      const value = JSON.parse(raw);
      const body = typeof value.key === 'string' && typeof value.body === 'string' ? pendingBody(value.body, value.key) : null;
      if (value.slot !== slot || value.identity !== identity || value.conversationId !== conversationId
        || !body || body.identity !== identity || (body.conversationId && body.conversationId !== conversationId)) return null;
      return value as ChatPending;
    } catch { return null; }
  };
  const write = (value: ChatPending) => {
    const key = pendingKey(value.slot);
    const existing = tab.getItem(key);
    const previous = existing !== null ? read(value.slot, value.identity, value.conversationId) : null;
    if (!scope || (existing !== null && (previous?.key !== value.key || previous.body !== value.body))) {
      throw new Error('The pending slot already contains recovery data');
    }
    tab.setItem(key, JSON.stringify(value));
  };
  const clear = (value: ChatPending) => {
    if (read(value.slot, value.identity, value.conversationId)?.key !== value.key) return;
    if (value.legacy) shared.setItem(legacyDone(value.key), '1');
    tab.removeItem(pendingKey(value.slot));
  };
  return {
    read, write, clear,
    hasUnresolvedLegacy() {
      try {
        const key = legacy.get('pendingRequestKey');
        return Boolean(key && !shared.getItem(legacyDone(key)));
      } catch { return false; }
    },
    promote(value: ChatPending, slot: string, conversationId: string) {
      const assigned = { ...value, slot, conversationId };
      write(assigned);
      try { clear(value); } catch { /* The assigned record is already durable. */ }
      return assigned;
    },
    // The caller must prove ownership via a live snapshot before writing or using this candidate.
    legacyCandidate(slot: string, identity: ChatIdentity, conversationId: string): ChatPending | null {
      if (!conversationId) return null;
      const key = legacy.get('pendingRequestKey');
      const body = legacy.get('pendingRequestBody');
      if (!key || !body || legacy.get('pendingRequestKey') !== key || shared.getItem(legacyDone(key))) return null;
      const parsed = pendingBody(body, key);
      if (parsed?.conversationId !== conversationId || parsed.identity !== identity) return null;
      return { key, body, slot, identity, conversationId, legacy: true };
    },
  };
}
