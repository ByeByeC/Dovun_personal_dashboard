import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api.js';
import { isEditorRuntimeActive, useEditorRuntime } from '@/lib/task-editor-runtime.js';

export type WorkActivitySummary = {
  id: string;
  sourceKind: 'task' | 'conversation';
  sourceTaskId: string | null;
  sourceConversationId: string | null;
  sourceAvailable: boolean;
  createdAt: string;
  instructionPreview: string;
};

type WorkActivityAttempt = { id: string; sequence: number; commandId: string | null; createdAt: string };
type WorkActivityRequest = {
  id: string;
  createdAt: string;
  briefHash: string;
  source: { kind: 'task'; title: string; revision: number } | { kind: 'conversation'; messageId: string };
  brief: {
    instruction: string;
    scope: string;
    acceptance: string;
    attachments: Array<{ type: string; id: string; revision: number; title: string }>;
    truncated: boolean;
  };
  attempts: WorkActivityAttempt[];
};
export type WorkActivityDetail = Omit<WorkActivitySummary, 'instructionPreview'> & { requests: WorkActivityRequest[] };
type WorkActivityPage = { items: WorkActivitySummary[]; nextCursor: string | null };
export type ActivityProblem = 'unavailable' | 'permission' | 'missing' | 'sourceUnavailable' | 'failed';

export function activityProblem(error: unknown, collection = false): ActivityProblem {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return 'permission';
    if (error.code === 'WORK_ACTIVITY_SOURCE_UNAVAILABLE') return 'sourceUnavailable';
    if (error.code === 'WORK_ACTIVITY_LOCAL_ONLY' || error.code === 'WORKSPACE_CHANGED'
      || (collection && [404, 405, 501].includes(error.status ?? 0))) return 'unavailable';
    if (!collection && error.status === 404) return 'missing';
  }
  return 'failed';
}

const endpoint = '/api/v1/work-activities';

export function activitiesPath(cursor: string | null) {
  return cursor ? `${endpoint}?${new URLSearchParams({ cursor })}` : endpoint;
}

export function activityDetailPath(id: string) {
  return `${endpoint}/${encodeURIComponent(id)}`;
}

async function readInWorkspace<T>(scope: string, path: string, signal: AbortSignal) {
  const assertScope = () => {
    signal.throwIfAborted();
    if (!isEditorRuntimeActive(scope)) throw new ApiError('Workspace changed', 'WORKSPACE_CHANGED', 409); // i18n-ignore
  };
  assertScope();
  const data = await api<T>(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  assertScope();
  return data;
}

export function workActivityHistoryOptions<T>(activity: { id: string; scope: string }) {
  return {
    queryKey: ['work-activities', activity.scope, 'legacy-history', activity.id],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      readInWorkspace<T>(activity.scope, `${activityDetailPath(activity.id)}/legacy-history`, signal),
    retry: false,
  };
}

export function useWorkActivityList() {
  const scope = useEditorRuntime()?.scopeKey ?? '';
  const list = useInfiniteQuery({
    queryKey: ['work-activities', scope, 'list'],
    enabled: !!scope,
    queryFn: async ({ pageParam, signal }) => {
      const page = await readInWorkspace<WorkActivityPage>(scope, activitiesPath(pageParam), signal);
      if (!Array.isArray(page?.items) || (page.nextCursor !== null && typeof page.nextCursor !== 'string')) {
        throw new Error('Invalid work activity list'); // i18n-ignore
      }
      return page;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
  });
  const problem = list.isError ? activityProblem(list.error, true) : undefined;
  // The authenticated collection also proves that the local workspace supports activities.
  // Cached data alone, a rejected read, and an older server do not enable the tab.
  const available = !!scope && list.isFetchedAfterMount && !!list.data
    && (list.isSuccess || (list.isFetchNextPageError && problem === 'failed'));
  return { scope, list, available, problem };
}

export function useWorkActivityDetail(scope: string, id: string, available: boolean) {
  return useQuery({
    queryKey: ['work-activities', scope, 'detail', id],
    enabled: !!scope && !!id && available,
    queryFn: async ({ signal }) => {
      const activity = await readInWorkspace<WorkActivityDetail>(scope, activityDetailPath(id), signal);
      if (!Array.isArray(activity?.requests)) throw new Error('Invalid work activity detail'); // i18n-ignore
      return activity;
    },
    retry: false,
  });
}
