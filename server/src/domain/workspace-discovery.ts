/** Only navigation metadata can cross this boundary. No tool inputs or approval tokens. */
export type DiscoveryTarget =
  | { kind: 'task' | 'topic' | 'proposal' | 'delivery' | 'activity'; id: string }
  | { kind: 'harness'; id: string; harness: string; project: string }
  | { kind: 'conversation'; id: string; messageId: string; approvalId?: string; identity: 'work' | 'study' }
  | { kind: 'material'; id: string; revision: number | null; chunkId: string | null };

export type SearchGroup = 'task' | 'topic' | 'conversation' | 'harness';
export type DiscoveryHit = { title: string; target: DiscoveryTarget; note?: string | null; done?: boolean };
export type DiscoveryPage = { items: DiscoveryHit[]; next: number | null };
export type DiscoveryResults = Partial<Record<SearchGroup, DiscoveryPage>>;
export type AttentionReason =
  | 'memory'
  | 'change'
  | 'schedule'
  | 'permission'
  | 'assistant'
  | 'question'
  | 'delivery'
  | 'review';
export type WaitingItem = {
  reason: AttentionReason;
  title: string;
  detail?: string;
  since: string;
  target: DiscoveryTarget;
  context?: string;
};
export type WaitingFeed = { total: number; items: WaitingItem[]; next: number | null };
