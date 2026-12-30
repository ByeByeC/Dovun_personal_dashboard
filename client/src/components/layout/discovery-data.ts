import { useSyncExternalStore } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type {
  DiscoveryHit,
  DiscoveryResults,
  SearchGroup,
  WaitingFeed,
} from '../../../../server/src/domain/workspace-discovery.js';
import { scopedDispatchRead, receiptScopeIsCurrent, type ReceiptScope } from '@/lib/harness-dispatch-receipt.js';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import type { LibraryRow, Page } from '../library/types.js';

export type {
  DiscoveryHit,
  DiscoveryTarget,
  DiscoveryResults,
  SearchGroup,
  WaitingItem,
} from '../../../../server/src/domain/workspace-discovery.js';
export type Family = SearchGroup | 'material';

export function useDiscoveryScope(): ReceiptScope {
  const scope = useEditorRuntime()?.scopeKey ?? '';
  const { generation } = useSyncExternalStore(workspaceReadBoundary.subscribe, workspaceReadBoundary.get);
  return { scope, generation };
}

// The key and the response check both carry the workspace generation. A request
// started before revocation must not be reused after reconnect or account switch.
function options(read: ReceiptScope) {
  return {
    enabled: receiptScopeIsCurrent(read),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  } as const;
}
const root = '/api/v1/assistant/workspace-search';
export function useSearch(read: ReceiptScope, q: string) {
  return useQuery({
    ...options(read),
    enabled: !!q && receiptScopeIsCurrent(read),
    queryKey: ['discovery', read.scope, read.generation, q],
    queryFn: ({ signal }) => scopedDispatchRead<DiscoveryResults>(read, root + '?q=' + encodeURIComponent(q), signal),
  });
}

export function useGroup(read: ReceiptScope, q: string, kind: Family, first?: DiscoveryResults[SearchGroup]) {
  const more = useInfiniteQuery({
    ...options(read),
    enabled: kind === 'material' && !!q && receiptScopeIsCurrent(read),
    queryKey: ['discovery', read.scope, read.generation, q, kind],
    initialPageParam: first?.next ?? 0,
    queryFn: async ({ signal, pageParam }) => {
      if (kind === 'material') {
        const params = new URLSearchParams({ q, archived: 'exclude', cursor: String(pageParam), limit: '12' });
        const page = await scopedDispatchRead<Page<LibraryRow>>(read, '/api/v1/library/search?' + params, signal);
        const items = page.items.map((row): DiscoveryHit => {
          const hit = row.hits?.[0];
          return {
            title: row.title,
            note: hit?.snippet,
            target: {
              kind: 'material',
              id: row.id,
              revision: hit?.chunkId ? hit.revision : null,
              chunkId: hit?.chunkId ?? null,
            },
          };
        });
        return { items, next: page.nextCursor };
      }
      const params = new URLSearchParams({ q, group: kind, offset: String(pageParam) });
      const data = await scopedDispatchRead<DiscoveryResults>(read, root + '?' + params, signal);
      return data[kind]!;
    },
    getNextPageParam: (page) => page.next,
  });
  const pages = more.data?.pages;
  const rows = [...(first?.items ?? []), ...(pages?.flatMap((page) => page.items) ?? [])];
  const unique = Array.from(new Map(rows.map((hit) => [hit.target.id, hit])).values());
  return {
    items: unique,
    more: pages ? more.hasNextPage : first?.next != null,
    busy: more.isFetching,
    failed: more.isError,
    load: () => more.fetchNextPage(),
    retry: () => (pages ? more.fetchNextPage() : more.refetch()),
  };
}

type Source = 'workspace' | 'deliveries';
function feed(source: Source) {
  return source === 'workspace' ? '/api/v1/assistant/attention' : '/api/v1/work-requests/inbox/attention';
}
export function useWaitingCount(read: ReceiptScope, source: Source) {
  return useQuery({
    ...options(read),
    queryKey: ['waiting', read.scope, read.generation, source, 'summary'],
    refetchInterval: 45000,
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) => scopedDispatchRead<WaitingFeed>(read, feed(source) + '?summary=1', signal),
  });
}
export function useWaiting(read: ReceiptScope, source: Source) {
  return useInfiniteQuery({
    ...options(read),
    queryKey: ['waiting', read.scope, read.generation, source, 'list'],
    refetchInterval: 15000,
    refetchOnWindowFocus: true,
    initialPageParam: 0,
    queryFn: ({ signal, pageParam }) =>
      scopedDispatchRead<WaitingFeed>(read, feed(source) + '?offset=' + pageParam, signal),
    getNextPageParam: (page) => page.next,
  });
}
