import { receiptScopeIsCurrent, scopedDispatchRead } from '@/lib/harness-dispatch-receipt.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { useEffect, useRef } from 'react';
import { systemNotify } from '@/lib/desktop-shell.js';
import { pauseReasonLabels } from '@/components/orchestration/labels.js';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';
import { excludesStatsInsight, STATS_INSIGHT_QUERY_KEY } from '@/components/stats/stats-insight-query.js';

/** 任务文字保存等高频变更只刷新任务相关查询；未挂载的 query 失效只标脏、不发请求。 */
const TASK_SCOPES = ['tasks', 'task', 'changes', 'task-topic-history', 'trash'] as const;
/** 同一突发的 change 事件合并成一轮失效，以首个事件起算，延迟有上界。 */
const COALESCE_MS = 300;

function scopeOf(message: MessageEvent): readonly string[] | 'all' {
  try {
    const event = JSON.parse(message.data);
    if (event?.kind === 'delivery') return ['delivery', 'work-request', 'work-activities'];
    if (Array.isArray(event?.affectedTaskIds) && event.affectedTaskIds.length > 0) return typeof event?.syncSeq === 'number' ? [...TASK_SCOPES, 'sync-conflicts'] : TASK_SCOPES;
  } catch { /* 无载荷或无法解析的事件按全量处理。 */ }
  return 'all';
}

export function useWorkspaceEvents() {
  const { t } = useTranslation('app');
  // Translate when the event arrives, without reopening the stream if the language changes.
  const tRef = useRef(t);
  tRef.current = t;
  const client = useQueryClient();
  const editor = useEditorRuntime();
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') void client.invalidateQueries({ predicate: excludesStatsInsight }); };
    const replicaRefresh = (event: Event) => { if ((event as CustomEvent).detail?.rowsChanged !== false) refresh(); };
    const events = new EventSource('/api/v1/events', { withCredentials: true });
    const notified = new Set<string>();
    const lifetime = new AbortController();
    // A wake-up contains identifiers only. Re-read the current owner projection before showing any notice.
    async function attention(id: string, command: string) {
      const boundary = workspaceReadBoundary.get();
      if (!editor || boundary.denial || boundary.binding?.bound || boundary.binding?.mode === 'server'
          || !/^[\w-]{1,200}$/.test(id) || document.visibilityState !== 'visible') return;
      const read = { generation: boundary.generation, scope: editor.scopeKey };
      const item = await scopedDispatchRead<{ id: string; commandId: string; phase: string }>(read,
        '/api/v1/work-requests/' + id + '/delivery', lifetime.signal);
      const key = 'delivery:' + command;
      if (item.id !== id || item.commandId !== command || !['decision', 'result'].includes(item.phase) || notified.has(key)) return;
      notified.add(key);
      toast.info(tRef.current(item.phase === 'decision' ? 'chat:delivery.decisionNotice' : 'chat:delivery.resultNotice'), {
        action: { label: tRef.current('chat:delivery.view'), onClick: () => {
          if (receiptScopeIsCurrent(read)) window.location.hash = '/runs?tab=activities&delivery=' + id;
        } },
      });
    }
    const pending = new Set<string>();
    let pendingAll = false;
    let timer: number | undefined;
    const flush = () => {
      timer = undefined;
      if (document.visibilityState !== 'visible') {
        // 隐藏期间不做后台刷新；focus/visibilitychange 与 30s 兜底会补上。
        pending.clear();
        pendingAll = false;
        return;
      }
      if (pendingAll) {
        pendingAll = false;
        pending.clear();
        void client.invalidateQueries({ predicate: excludesStatsInsight });
        return;
      }
      const scopes = [...pending];
      pending.clear();
      for (const key of scopes) void client.invalidateQueries({ queryKey: [key] });
    };
    const changed = (message: MessageEvent) => {
      const scope = scopeOf(message);
      if (scope === 'all') pendingAll = true;
      else for (const key of scope) pending.add(key);
      if (timer === undefined) timer = window.setTimeout(flush, COALESCE_MS);
      try {
        const event = JSON.parse(message.data);
        // 换了绑定的工作区后，同一区间的日期键会继续显示原工作区的结论，所以定向移除。
        if (event.kind === 'sync-binding') { workspaceReadBoundary.invalidate(); void client.removeQueries({ queryKey: [STATS_INSIGHT_QUERY_KEY] }); }
        if (event.kind === 'delivery' && typeof event.deliveryId === 'string' && typeof event.commandId === 'string') {
          void attention(event.deliveryId, event.commandId).catch(() => { /* Surface remains recoverable from the inbox. */ });
        }
        const key = `${event.batchId}:${event.status}`;
        if (event.kind === 'orchestration' && event.attention && !notified.has(`orch:${event.orchestrationId}:${event.status}:${event.pauseReason ?? ''}`)) {
          notified.add(`orch:${event.orchestrationId}:${event.status}:${event.pauseReason ?? ''}`);
          const translate = tRef.current;
          const accepting = event.status === 'awaiting_acceptance';
          if (accepting) toast.success(translate('orchestration:notify.doneToast'));
          else toast.warning(translate('orchestration:notify.pausedToast'));
          const reason = pauseReasonLabels[event.pauseReason ?? ''] ?? event.pauseReason ?? '';
          void systemNotify(accepting ? translate('orchestration:notify.acceptTitle') : translate('orchestration:notify.pausedTitle'), accepting ? translate('orchestration:notify.acceptBody') : translate('orchestration:notify.pausedBody', { reason }), `orch:${event.orchestrationId}`);
        }
        if (event.kind === 'review' && !notified.has(key)) {
          notified.add(key);
          const message = event.status === 'ready' ? tRef.current('review.ready') : event.status === 'failed' ? tRef.current('review.failed') : tRef.current('review.partial');
          toast.info(message, { action: { label: tRef.current('review.view'), onClick: () => { window.location.hash = event.batchId ? `/reviews?batch=${encodeURIComponent(event.batchId)}` : '/reviews'; } } });
        }
        if (event.kind === 'reminder' && Array.isArray(event.tasks)) {
          for (const reminder of event.tasks) {
            if (typeof reminder?.taskId !== 'string' || typeof reminder?.title !== 'string') continue;
            const reminderKey = `rem:${reminder.taskId}:${reminder.scheduledAt ?? ''}`;
            if (notified.has(reminderKey)) continue;
            notified.add(reminderKey);
            const time = typeof reminder.scheduledAt === 'string' && Number.isFinite(Date.parse(reminder.scheduledAt))
              ? new Date(reminder.scheduledAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
            toast.info(time ? tRef.current('app:notify.reminderToastWithTime', { title: reminder.title, time }) : tRef.current('app:notify.reminderToast', { title: reminder.title }), {
              action: { label: tRef.current('app:notify.reminderView'), onClick: () => window.dispatchEvent(new CustomEvent('dovun-open-task', { detail: { taskId: reminder.taskId } })) },
            });
            void systemNotify(tRef.current('app:notify.reminderTitle'), time ? `${reminder.title} · ${time}` : reminder.title, `rem:${reminder.taskId}`);
          }
        }
      } catch { /* Other invalidation events carry no user notification. */ }
    };
    events.onmessage = refresh;
    let connected = false;
    events.onopen = () => {
      if (connected) workspaceReadBoundary.invalidate();
      connected = true;
      refresh();
    };
    events.addEventListener('change', changed as EventListener);
    for (const name of ['changed', 'workspace', 'mutation']) events.addEventListener(name, refresh);
    const interval = window.setInterval(refresh, 30_000);
    window.addEventListener('focus', refresh);
    window.addEventListener('dovun-replica-change', replicaRefresh);
    document.addEventListener('visibilitychange', refresh);
    return () => { lifetime.abort(); events.close(); if (timer !== undefined) window.clearTimeout(timer); clearInterval(interval); window.removeEventListener('focus', refresh); window.removeEventListener('dovun-replica-change', replicaRefresh); document.removeEventListener('visibilitychange', refresh); };
  }, [client, editor]);
}
