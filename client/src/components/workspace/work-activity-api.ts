import { useEffect, useSyncExternalStore } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, networkApiMutation } from '@/lib/api.js';
import { isEditorRuntimeActive, useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';
import { requestChatSource, type ChatSourceTarget } from '@/lib/chat-source-navigation.js';

export type WorkActivitySummary = {
  id: string;
  sourceKind: 'task' | 'conversation';
  sourceTaskId: string | null;
  sourceConversationId: string | null;
  sourceMessageId: string | null;
  sourceAvailable: boolean;
  createdAt: string;
  instructionPreview: string;
};

export type WorkActivityFinalResult = {
  resultId: string;
  commandId: string;
  sessionId: string;
  epoch: number;
  nativeThreadId: string | null;
  nativeTurnId: string;
  nativeMessageId: string;
  phase: string | null;
  turnStatus: string;
  text: string;
  contentHash: string;
  source: string;
  observedAt: string;
  refs: Array<{ kind: string; id: string; contentHash: string }>;
  availability: {
    stored: boolean; ownerOnly: boolean; nodeOnline: boolean;
    sessionStatus: string; sessionEpoch: number; harness: string;
  };
};
export type WorkActivityReviewRecord = {
  decision: 'accept' | 'reject';
  comment: string;
  operationId: string | null;
  resultId: string | null;
  createdAt: string;
};
export type WorkActivityAttempt = {
  id: string; sequence: number; commandId: string | null; sessionId?: string | null; createdAt: string;
  finalResult?: WorkActivityFinalResult | null;
  reviews?: WorkActivityReviewRecord[];
};
export type WorkActivityTarget = {
  nodeName?: string; projectName?: string; path?: string; harness?: string; projectId?: string; pairingRevision?: number;
  [key: string]: unknown;
};
export type WorkActivityRequest = {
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
  target?: WorkActivityTarget;
  previousRequestId?: string | null;
  attempts: WorkActivityAttempt[];
};
export type WorkActivityDetail = Omit<WorkActivitySummary, 'instructionPreview'> & { requests: WorkActivityRequest[] };
type WorkActivityPage = { items: WorkActivitySummary[]; nextCursor: string | null };
export type ActivityAction = 'first_send' | 'continue' | 'rework';
export type WorkActivityPlan = {
  planId: string;
  activityRequestId: string;
  action: ActivityAction;
  operationId: string;
  status: 'pending' | 'used' | 'expired';
  planHash: string;
  expiresAt: string;
  target: WorkActivityTarget & { label?: string };
  instruction: string;
  sessionId: string | null;
  previousRequestId: string | null;
  attemptSequence: number;
  workRequestId?: string | null;
};
export type WorkActivitySendResult = {
  planId: string;
  workRequestId: string;
  receipt?: { status: string; label?: string; detail?: string };
};
export type WorkActivityCompletionPreview = {
  previewToken: string;
  requiresConfirmation: boolean;
  preview: Array<{
    detail?: {
      review?: { activityId: string; attemptId: string; resultId: string };
      approval?: 'owner_confirmation' | 'proposal';
      target?: {
        taskId: string; revision: number | null; completeChildren: boolean;
        children: Array<{ id: string; revision: number }>;
      };
      [key: string]: unknown;
    };
    after?: unknown;
  }>;
};
export type ActivityProblem = 'unavailable' | 'permission' | 'missing' | 'sourceUnavailable' | 'chatSourceUnavailable' | 'failed';

export function activityProblem(error: unknown, collection = false): ActivityProblem {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403 || error.code === 'SYNC_AUTH_FAILED') return 'permission';
    if (error.code === 'WORK_ACTIVITY_SOURCE_UNAVAILABLE') return 'sourceUnavailable';
    if (error.code === 'WORK_ACTIVITY_LOCAL_ONLY' || error.code === 'WORKSPACE_CHANGED' || error.code === 'SCOPE_CHANGED'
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

export type WorkActivityReadScope = { scope: string; generation: number };

function queryScope({ scope, generation }: WorkActivityReadScope) {
  return ['work-activities', scope, generation] as const;
}

export function workActivityScopeIsCurrent(read: WorkActivityReadScope) {
  const current = workspaceReadBoundary.get();
  const binding = current.binding;
  return current.generation === read.generation && !current.changing && !current.denial
    && binding?.mode === 'local' && !binding.bound && isEditorRuntimeActive(read.scope);
}

async function readInWorkspace<T>(read: WorkActivityReadScope, path: string, signal: AbortSignal) {
  const assertScope = () => {
    signal.throwIfAborted();
    if (!workActivityScopeIsCurrent(read)) throw new ApiError('Workspace changed', 'WORKSPACE_CHANGED', 409); // i18n-ignore
  };
  assertScope();
  try {
    const { data } = await networkApiMutation<T>(path, { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    assertScope();
    return data;
  } catch (error) {
    // Requests cancelled at a scope boundary cannot revoke the new scope.
    if (!signal.aborted && workActivityScopeIsCurrent(read)) {
      const problem = activityProblem(error);
      if (problem === 'permission' || problem === 'unavailable') workspaceReadBoundary.deny(read.generation, problem);
    }
    throw error;
  }
}

const activityReadOptions = {
  retry: false,
  gcTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export function workActivityHistoryOptions<T>(activity: WorkActivityReadScope & { id: string }) {
  return {
    ...activityReadOptions,
    queryKey: [...queryScope(activity), 'legacy-history', activity.id],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      readInWorkspace<T>(activity, `${activityDetailPath(activity.id)}/legacy-history`, signal),
  };
}

export async function loadWorkActivityPage(read: WorkActivityReadScope, cursor: string | null, signal: AbortSignal) {
  const page = await readInWorkspace<WorkActivityPage>(read, activitiesPath(cursor), signal);
  if (!Array.isArray(page?.items) || (page.nextCursor !== null && typeof page.nextCursor !== 'string')) {
    throw new Error('Invalid work activity list'); // i18n-ignore
  }
  return page;
}

export function useWorkActivityList() {
  const scope = useEditorRuntime()?.scopeKey ?? '';
  const boundary = useSyncExternalStore(workspaceReadBoundary.subscribe, workspaceReadBoundary.get);
  const read = { scope, generation: boundary.generation };
  const client = useQueryClient();
  const verified = !!scope && workActivityScopeIsCurrent(read);
  const authority = useQuery({
    ...activityReadOptions,
    queryKey: [...queryScope(read), 'authority'],
    enabled: (query: { state: { error: unknown } }) => !!scope && !boundary.binding && !boundary.denial && !boundary.changing && !query.state.error,
    queryFn: async ({ signal }) => {
      try {
        await api('/api/v1/sync/status', { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      } catch (error) {
        const problem = activityProblem(error);
        if (!signal.aborted && (problem === 'permission' || problem === 'unavailable')) {
          workspaceReadBoundary.deny(read.generation, problem);
        }
        throw error;
      }
      const current = workspaceReadBoundary.get();
      signal.throwIfAborted();
      if (current.generation !== read.generation || !isEditorRuntimeActive(read.scope)) {
        throw new ApiError('Workspace changed', 'WORKSPACE_CHANGED', 409); // i18n-ignore
      }
      if (!current.binding) throw new Error('Invalid workspace binding status'); // i18n-ignore
      return true;
    },
  });
  const list = useInfiniteQuery({
    ...activityReadOptions,
    queryKey: [...queryScope(read), 'list'],
    enabled: (query: { state: { error: unknown } }) => verified && !query.state.error,
    queryFn: ({ pageParam, signal }) => loadWorkActivityPage(read, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  useEffect(() => {
    return () => {
      if (workspaceReadBoundary.get().generation === read.generation && isEditorRuntimeActive(read.scope)) return;
      const filter = { queryKey: queryScope(read) };
      void client.cancelQueries(filter);
      client.removeQueries(filter);
    };
  }, [client, read.scope, read.generation]);
  const listProblem = list.isError ? activityProblem(list.error, true) : undefined;
  const problem = boundary.denial ?? (
    boundary.binding && (boundary.binding.mode !== 'local' || boundary.binding.bound) ? 'unavailable' :
      !verified ? (authority.isError ? activityProblem(authority.error) : undefined) : listProblem
  );
  const available = verified && list.isFetchedAfterMount && !!list.data
    && (list.isSuccess || (list.isFetchNextPageError && listProblem === 'failed'));
  const retry = boundary.binding ? () => list.refetch() : () => authority.refetch();
  return { scope, read, list, available, problem, retry, isChecking: authority.isFetching || list.isFetching };
}

export function loadWorkActivityDetail(read: WorkActivityReadScope, id: string, signal: AbortSignal) {
  return readInWorkspace<WorkActivityDetail>(read, activityDetailPath(id), signal);
}

export type WorkActivitySource = { kind: 'task'; taskId: string } | ({ kind: 'conversation' } & Omit<ChatSourceTarget, 'scope'>);

export function workActivitySource(activity: WorkActivityDetail): WorkActivitySource | null {
  if (!activity.sourceAvailable) return null;
  if (activity.sourceKind === 'task' && activity.sourceTaskId) return { kind: 'task', taskId: activity.sourceTaskId };
  if (activity.sourceKind === 'conversation' && activity.sourceConversationId && activity.sourceMessageId) {
    return { kind: 'conversation', conversationId: activity.sourceConversationId, messageId: activity.sourceMessageId };
  }
  return null;
}

/** Re-read the same activity before handing its exact source to the normal workspace entry. */
export async function openWorkActivitySource(
  read: WorkActivityReadScope,
  id: string,
  expected: WorkActivitySource,
  signal: AbortSignal,
  openTask: (id: string, signal: AbortSignal) => Promise<'opened' | 'cancelled'>,
  host: EventTarget = window,
) {
  let live: WorkActivityDetail;
  try { live = await loadWorkActivityDetail(read, id, signal); }
  catch (error) {
    if (signal.aborted || !workActivityScopeIsCurrent(read)) return 'cancelled';
    throw error;
  }
  if (signal.aborted || !workActivityScopeIsCurrent(read)) return 'cancelled';
  const source = live?.id === id ? workActivitySource(live) : null;
  if (source?.kind === 'task' && expected.kind === 'task' && source.taskId === expected.taskId) {
    return openTask(source.taskId, signal);
  }
  if (source?.kind !== 'conversation' || expected.kind !== 'conversation'
    || source.conversationId !== expected.conversationId || source.messageId !== expected.messageId) return 'unavailable';
  return requestChatSource({ scope: read.scope, conversationId: source.conversationId, messageId: source.messageId }, host, { signal });
}

export function useWorkActivityDetail(read: WorkActivityReadScope, id: string, available: boolean) {
  return useQuery({
    ...activityReadOptions,
    queryKey: [...queryScope(read), 'detail', id],
    enabled: (query: { state: { error: unknown } }) => !!id && available && !query.state.error,
    queryFn: async ({ signal }) => {
      const activity = await loadWorkActivityDetail(read, id, signal);
      if (!Array.isArray(activity?.requests)) throw new Error('Invalid work activity detail'); // i18n-ignore
      return activity;
    },
  });
}

/** Owner actions stay inside the same workspace generation they were started in. */
async function mutateInWorkspace<T>(
  read: WorkActivityReadScope, path: string, method: 'POST', body: unknown, signal: AbortSignal,
) {
  const assertScope = () => {
    signal.throwIfAborted();
    if (!workActivityScopeIsCurrent(read)) throw new ApiError('Workspace changed', 'WORKSPACE_CHANGED', 409); // i18n-ignore
  };
  assertScope();
  try {
    const { data } = await networkApiMutation<T>(path, {
      method, body: JSON.stringify(body), cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    assertScope();
    return data;
  } catch (error) {
    if (!signal.aborted && workActivityScopeIsCurrent(read)) {
      const problem = activityProblem(error);
      if (problem === 'permission' || problem === 'unavailable') workspaceReadBoundary.deny(read.generation, problem);
    }
    throw error;
  }
}

export function createWorkActivityPlan(
  read: WorkActivityReadScope, activityId: string, action: ActivityAction, signal: AbortSignal,
) {
  return mutateInWorkspace<WorkActivityPlan>(read, `${activityDetailPath(activityId)}/plans`, 'POST', { action }, signal);
}

export function planPath(planId: string) {
  return `${endpoint}/plans/${encodeURIComponent(planId)}`;
}

export function authorizeWorkActivityPlan(
  read: WorkActivityReadScope, planId: string, planHash: string, signal: AbortSignal,
) {
  return mutateInWorkspace<WorkActivitySendResult>(read, `${planPath(planId)}/authorize`, 'POST', { planHash }, signal);
}

export function recordWorkActivityReview(
  read: WorkActivityReadScope, activityId: string, body: unknown, signal: AbortSignal,
) {
  return mutateInWorkspace<{ review: WorkActivityReviewRecord; replayed: boolean }>(
    read, `${activityDetailPath(activityId)}/reviews`, 'POST', body, signal,
  );
}

export function previewWorkActivityCompletion(
  read: WorkActivityReadScope, activityId: string, body: unknown, signal: AbortSignal,
) {
  return mutateInWorkspace<WorkActivityCompletionPreview>(
    read, `${activityDetailPath(activityId)}/completion/impact`, 'POST', body, signal,
  );
}

export function confirmWorkActivityCompletion(
  read: WorkActivityReadScope, activityId: string, body: unknown, previewToken: string, signal: AbortSignal,
) {
  return mutateInWorkspace<Record<string, unknown>>(
    read, `${activityDetailPath(activityId)}/completion/confirm`, 'POST', { ...(body as object), previewToken }, signal,
  );
}

export function decideWorkActivityProposal(
  read: WorkActivityReadScope, activityId: string, proposalId: string, decision: 'approve' | 'reject',
  body: unknown, signal: AbortSignal,
) {
  return mutateInWorkspace<Record<string, unknown>>(
    read, `${activityDetailPath(activityId)}/completion/proposals/${encodeURIComponent(proposalId)}/${decision}`, 'POST', body, signal,
  );
}
