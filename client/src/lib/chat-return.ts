export type ChatReturnOwner = { identity: 'work' | 'study'; conversationId: string; visit: number };

/** A new conversation can receive its first durable ID while the chat is hidden.
 * Explicit conversation or identity changes always start another visit. */
export function ownsChatReturn(source: ChatReturnOwner, current: ChatReturnOwner) {
  return source.identity === current.identity && source.visit === current.visit
    && (!source.conversationId || source.conversationId === current.conversationId);
}

export function chatReturnAt<T extends { owner: ChatReturnOwner; destinationRoute: string }>(source: T | null, route: string, current: ChatReturnOwner) {
  return source?.destinationRoute === route && ownsChatReturn(source.owner, current) ? source : null;
}
