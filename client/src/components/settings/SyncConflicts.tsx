import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, networkApiMutation } from '@/lib/api.js';
import { inDesktopShell } from '@/lib/desktop-shell.js';
import { DocumentDraftStore } from '@/lib/documents/draft-store.js';
import { getDocumentRegistry } from '@/lib/documents/runtime.js';
import { isPristineDraft, uploadIds } from '@/lib/documents/session.js';
import { browserReplica } from '@/lib/offline-runtime.js';
import { isEditorRuntimeActive, listUploads, subscribeUploads, useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { ConfirmDialog } from '@/components/dialogs/ConfirmDialog.js';
import { serverInfoQueryOptions } from './ServerSettings.js';

export type SyncConflict = {
  id: string;
  entityType: string;
  entityId: string;
  field: string;
  base: unknown;
  live: unknown;
  incoming: unknown;
};

type SyncStatus = { mode: 'local' | 'server'; bound: boolean; url: string | null; unbindId?: string; baselineReady: boolean; appliedHubSeq: number; pending: number; lastSuccessAt: string | null; lastError: string | null; syncing: boolean };
type Pairing = { deviceId: string; token: string };
const restartNotice = 'dovun.sync.unbound';
let documentDraftStore: DocumentDraftStore | undefined;

// A draft can still be in the editor before it reaches the desktop sync queue.
function hasPendingEdits(editor: ReturnType<typeof useEditorRuntime>) {
  return Boolean(editor?.coordinator.hasUnpersistedWork() || editor?.coordinator.unsyncedTaskIds().length
    || listUploads().some(upload => upload.state === 'compressing' || upload.state === 'uploading'));
}

// After a restart the coordinator only knows about tasks opened in this window.
// A read-only baseline is safe. Check every branch, including reference requests
// whose text can already match the baseline, without reopening or replaying it.
async function storedDrafts(editor: ReturnType<typeof useEditorRuntime>) {
  if (!editor || !isEditorRuntimeActive(editor.scopeKey)) return 'unavailable';
  try {
    // Read all branches in this workspace, even if a previous browser device ID
    // differs from the one used to filter the "Local drafts" menu.
    documentDraftStore ??= new DocumentDraftStore();
    const [records, documents] = await Promise.all([
      editor.store.listScope(editor.scopeKey),
      documentDraftStore.listScope(editor.scopeKey),
    ]);
    if (!isEditorRuntimeActive(editor.scopeKey)) return 'unavailable';
    for (const record of records) {
      const { base, draft, conflicts, outbox } = record;
      if (record.schemaVersion !== 1 || record.scopeKey !== editor.scopeKey || !conflicts || typeof conflicts !== 'object'
        || typeof base?.title !== 'string' || typeof base.description !== 'string'
        || typeof draft?.title !== 'string' || typeof draft.description !== 'string'
        || (outbox !== null && typeof outbox !== 'object')) return 'unavailable';
      if (outbox !== null || conflicts.title || conflicts.description
        || draft.title !== base.title || draft.description !== base.description) return 'pending';
    }
    const registry = getDocumentRegistry(editor.scopeKey);
    if (registry.hasUnpersistedChanges() || registry.list().some(session => session.isComposing())) return 'documents';
    for (const record of documents) {
      if (record.schemaVersion !== 1 || record.scopeKey !== editor.scopeKey || !Array.isArray(record.uploads)
        || !Number.isInteger(record.editSeq) || !Number.isInteger(record.confirmedSeq)
        || typeof record.title !== 'string' || typeof record.confirmedTitle !== 'string'
        || (record.editorRecovery !== undefined && !Array.isArray(record.editorRecovery))) return 'unavailable';
      if (isPristineDraft(record)) continue;
      if (!record.resourceId || record.pending || record.organizationPending || record.conflict || record.blocked
        || record.editSeq !== record.confirmedSeq || record.title !== record.confirmedTitle || record.editorRecovery?.length
        || record.uploads.some(upload => upload.state !== 'removed' && (upload.state !== 'ready' || !upload.durable))
        || uploadIds(record.content).size) return 'documents';
    }
    return 'clean';
  } catch { return 'unavailable'; }
}

export const syncConflictsQueryOptions = { queryKey: ['sync-conflicts'], queryFn: () => api<SyncConflict[]>('/api/v1/sync/conflicts') };
export const syncStatusQueryOptions = { queryKey: ['sync-status'], queryFn: () => api<SyncStatus>('/api/v1/sync/status'), refetchInterval: 5_000 };

function show(value: unknown) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

export function SyncConflicts() {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const conflicts = useQuery(syncConflictsQueryOptions);
  const status = useQuery(syncStatusQueryOptions);
  const archive = useInfiniteQuery({ queryKey:['sync-archive'], initialPageParam:'', queryFn:({pageParam})=>api<{items:Array<{id:string;source:string;tableName:string;entityKey:string}>;nextCursor:string|null}>('/api/v1/sync/archive?after='+encodeURIComponent(pageParam)), getNextPageParam:page=>page.nextCursor ?? undefined });
  const archiveRows=archive.data?.pages.flatMap(page=>page.items) ?? [];
  const [archiveItem,setArchiveItem] = useState<unknown>(null);
  const readArchive = useMutation({ mutationFn:(id:string)=>api('/api/v1/sync/archive/'+id), onSuccess:setArchiveItem, onError:(error:Error)=>toast.error(error.message) });
  const server = useQuery(serverInfoQueryOptions);
  const [token, setToken] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [credential, setCredential] = useState('');
  const [confirmAlign, setConfirmAlign] = useState(false);
  const [target, setTarget] = useState<{ unbindId: string; url: string } | null>(null);
  const [showRestart, setShowRestart] = useState(false);
  const editor = useEditorRuntime();
  const [editing, setEditing] = useState(() => hasPendingEdits(editor));
  const desktop = inDesktopShell() && !browserReplica() && server.data?.mode === 'local' && status.data?.mode === 'local';
  const boundDesktop = desktop && status.data?.bound;
  useEffect(() => {
    if (!boundDesktop) return;
    const refresh = () => setEditing(hasPendingEdits(editor));
    refresh();
    const unsubscribe = subscribeUploads(refresh);
    const timer = window.setInterval(refresh, 2_000);
    return () => { unsubscribe(); window.clearInterval(timer); };
  }, [boundDesktop, editor]);
  useEffect(() => {
    if (!desktop || status.data?.bound !== false) return;
    try {
      if (sessionStorage.getItem(restartNotice) === '1') setShowRestart(true);
      sessionStorage.removeItem(restartNotice);
    } catch { /* The confirmation also explains how to restart. */ }
  }, [desktop, status.data?.bound]);
  const unbind = useMutation({
    // Never put a change of workspace into an offline queue or replay it.
    networkMode: 'always', retry: false,
    mutationFn: async (unbindId: string) => {
      const drafts = await storedDrafts(editor);
      if (drafts === 'unavailable') throw new Error(t('sync.unbindDraftCheckFailed'));
      if (drafts === 'pending') throw new Error(t('sync.unbindDrafts'));
      if (drafts === 'documents') throw new Error(t('sync.unbindDocumentDrafts'));
      // Saving, uploads and status polling can continue during the IndexedDB read.
      const latest = queryClient.getQueryData<SyncStatus>(syncStatusQueryOptions.queryKey);
      if (!inDesktopShell() || browserReplica() || latest?.mode !== 'local' || !latest.bound || !latest.unbindId) {
        throw new Error(t('sync.unbindUnavailable'));
      }
      if (latest.pending !== 0) throw new Error(t('sync.unbindPending'));
      if (hasPendingEdits(editor)) throw new Error(t('sync.unbindEditing'));
      const result = await networkApiMutation<{ bound: boolean }>('/api/v1/desktop/sync/unbind', {
        method: 'POST', cache: 'no-store', body: JSON.stringify({ unbindId, confirm: true }),
      });
      if (result.error !== null || result.data?.bound !== false) throw new Error(t('sync.unbindFailed'));
    },
    onSuccess() {
      try { sessionStorage.setItem(restartNotice, '1'); } catch { /* optional one-time notice */ }
      window.location.reload();
    },
    onError() { setTarget(null); void status.refetch(); },
  });
  const binding = boundDesktop && !status.isError && status.data?.url && typeof status.data.unbindId === 'string' && status.data.unbindId.trim()
    ? { unbindId: status.data.unbindId, url: status.data.url } : null;
  const blocked = !binding ? t('sync.unbindUnavailable')
    : status.data?.pending !== 0 ? t('sync.unbindPending') : editing ? t('sync.unbindEditing') : null;
  function beginUnbind() {
    unbind.reset();
    if (hasPendingEdits(editor)) { setEditing(true); return; }
    setTarget(binding);
  }
  function confirmUnbind() {
    if (!target || unbind.isPending) return;
    const unsaved = hasPendingEdits(editor);
    if (blocked || unsaved) {
      setEditing(unsaved);
      setTarget(null);
      void status.refetch();
      return;
    }
    // Polls may have replaced the status since the dialog opened. Only submit
    // the original identifier so the desktop can reject stale confirmations.
    unbind.mutate(target.unbindId);
  }
  const resolve = useMutation({
    mutationFn: ({ id, choice }: { id: string; choice: 'mine' | 'theirs' }) => api(`/api/v1/sync/conflicts/${id}/resolve`, { method: 'POST', body: JSON.stringify({ choice }) }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['sync-conflicts'] }); void queryClient.invalidateQueries({ queryKey: ['tasks'] }); },
    onError: (error: Error) => toast.error(error.message),
  });
  const generate = useMutation({
    mutationFn: () => api<Pairing>('/api/v1/sync/devices', { method: 'POST', body: JSON.stringify({ name: 'desktop' }) }),
    onSuccess: (data) => setToken(data.token),
    onError: (error: Error) => toast.error(error.message),
  });
  const align = useMutation({
    mutationFn: async () => {
      await api('/api/v1/sync/bind', { method: 'POST', body: JSON.stringify({ url, token: credential }) });
      return api('/api/v1/sync/align', { method: 'POST', body: JSON.stringify({}) });
    },
    onSuccess: () => {
      setCredential('');
      setConfirmAlign(false);
      toast.success(t('sync.aligned'));
      void queryClient.invalidateQueries({ queryKey: ['sync-status'] });
      void queryClient.invalidateQueries({ queryKey: ['sync-conflicts'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
    },
    onError: (error: Error) => { setCredential(''); setConfirmAlign(false); void queryClient.invalidateQueries({ queryKey: ['sync-status'] }); toast.error(error.message); },
  });
  const retry = useMutation({
    mutationFn: () => api('/api/v1/sync/run', { method: 'POST', body: '{}' }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['sync-status'] });
      void queryClient.invalidateQueries({ queryKey: ['sync-conflicts'] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const rows = conflicts.data ?? [];
  const mode = server.data?.mode ?? status.data?.mode;
  const boundText = status.data?.bound
    ? status.data.baselineReady ? t('sync.ready', { url: status.data.url ?? '' }) : t('sync.waiting', { url: status.data.url ?? '' })
    : t('sync.unbound');
  async function copyToken() {
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token);
      toast.success(t('sync.copied'));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('sync.copyFailed'));
    }
  }
  return (
    <section aria-labelledby="settings-sync-title">
      <h3 id="settings-sync-title" className="text-lg font-semibold">{t('sync.title')}</h3>
      <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{t('sync.description')}</p>
      {mode === 'server' && (
        <Surface as="div" tone="subtle" className="mt-4  rounded-xl p-4">
          <h4 className="text-sm font-medium">{t('sync.pairTitle')}</h4>
          <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{t('sync.pairDescription')}</p>
          <Button type="button" className="mt-3" variant="outline" disabled={generate.isPending} onClick={() => generate.mutate()}>{t('sync.generate')}</Button>
          {token && (
            <div className="mt-3 space-y-2">
              <p className="text-[13px] text-muted-foreground">{t('sync.tokenOnce')}</p>
              <div className="flex flex-wrap gap-2">
                <Input readOnly value={token} aria-label={t('sync.token')} />
                <Button type="button" variant="outline" onClick={() => void copyToken()}>{t('sync.copy')}</Button>
              </div>
            </div>
          )}
        </Surface>
      )}
      {mode === 'local' && (
        <Surface as="div" tone="subtle" className="mt-4  rounded-xl p-4">
          <h4 className="text-sm font-medium">{t('sync.bindTitle')}</h4>
          <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{t('sync.bindDescription')}</p>
          <p className="mt-2 text-[13px] text-muted-foreground">{boundText}</p>
          {status.data?.bound ? <div className="mt-3 space-y-2">
            <p role="status" className="text-sm text-muted-foreground">
              {status.data.syncing ? t('sync.syncing') : status.data.lastError ? t('sync.offline') : status.data.pending > 0 ? t('sync.pending', { count: status.data.pending }) : status.data.lastSuccessAt ? t('sync.confirmed', { time: new Date(status.data.lastSuccessAt).toLocaleTimeString() }) : t('sync.checking')}
            </p>
            {status.data.pending > 0 && (status.data.syncing || status.data.lastError) && <p className="text-sm text-muted-foreground">{t('sync.pending', { count: status.data.pending })}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={retry.isPending || status.data.syncing || unbind.isPending} onClick={() => retry.mutate()}>{t('sync.retry')}</Button>
              {boundDesktop && <Button type="button" variant="outline" disabled={Boolean(blocked) || unbind.isPending} onClick={beginUnbind}>{t('sync.unbind')}</Button>}
            </div>
            {boundDesktop && blocked && <p className="text-sm text-muted-foreground">{blocked}</p>}
          </div> : <div className="mt-3 space-y-2">
            {desktop && showRestart && <p role="status" className="text-sm">{t('sync.unboundRestart')}</p>}
            <label className="block text-sm" htmlFor="sync-url">{t('sync.url')}</label>
            <Input id="sync-url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://" autoComplete="off" />
            <label className="block text-sm" htmlFor="sync-token">{t('sync.token')}</label>
            <Input id="sync-token" type="password" value={credential} onChange={(event) => setCredential(event.target.value)} autoComplete="new-password" />
            <Button type="button" variant="outline" disabled={align.isPending || !url || credential.length < 20} onClick={() => setConfirmAlign(true)}>{t('sync.align')}</Button>
          </div>}
        </Surface>
      )}
      {unbind.isError && <p role="alert" className="mt-4 text-sm text-destructive">{unbind.error.message}</p>}
      {conflicts.isError && <p className="mt-4 text-sm text-destructive">{conflicts.error.message}</p>}
      {!conflicts.isError && rows.length === 0 && <p className="mt-4 text-sm text-muted-foreground">{t('sync.empty')}</p>}
      <ul className="mt-4 space-y-3">
        {rows.map((row) => (
          <Surface as="li" tone="subtle" key={row.id} className="rounded-xl p-4">
            <p className="text-sm font-medium">{t('sync.item', { field: row.field, entity: row.entityId })}</p>
            <dl className="mt-2 space-y-1 text-[13px] text-muted-foreground">
              <div><dt className="inline">{t('sync.base')}</dt><dd className="inline whitespace-pre-wrap">{show(row.base) || t('sync.blank')}</dd></div>
              <div><dt className="inline">{t('sync.live')}</dt><dd className="inline whitespace-pre-wrap">{show(row.live) || t('sync.blank')}</dd></div>
              <div><dt className="inline">{t('sync.incoming')}</dt><dd className="inline whitespace-pre-wrap">{show(row.incoming) || t('sync.blank')}</dd></div>
            </dl>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: row.id, choice: 'mine' })}>{t('sync.keepMine')}</Button>
              <Button type="button" variant="outline" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: row.id, choice: 'theirs' })}>{t('sync.keepTheirs')}</Button>
            </div>
          </Surface>
        ))}
      </ul>
      {Boolean(archiveRows.length) && <Disclosure className="mt-4">
        <DisclosureTrigger className="text-sm">{t('sync.archiveTitle', {count:archiveRows.length})}</DisclosureTrigger>
        <p className="mt-2 text-sm text-muted-foreground">{t('sync.archiveDescription')}</p>
        <ul className="mt-2 max-h-64 overflow-auto">{archiveRows.map(item=><li key={item.id}><Button variant="ghost" size="sm" onClick={()=>readArchive.mutate(item.id)}>{item.source} · {item.tableName} · {item.entityKey}</Button></li>)}</ul>
        {archive.hasNextPage && <Button variant="outline" size="sm" disabled={archive.isFetchingNextPage} onClick={()=>void archive.fetchNextPage()}>{t('sync.archiveMore')}</Button>}
        {archiveItem != null && <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(archiveItem,null,2)}</pre>}
      </Disclosure>}
      {target && <ConfirmDialog title={t('sync.unbindTitle')} itemName={target.url} description={t('sync.unbindDescription')}
        confirmLabel={t('sync.unbindConfirm')} busy={unbind.isPending} onCancel={() => setTarget(null)} onConfirm={confirmUnbind} />}
      {confirmAlign && (
        <ConfirmDialog title={t('sync.alignTitle')} itemName={url} description={t('sync.alignDescription')} busy={align.isPending} onCancel={() => { if (!align.isPending) setConfirmAlign(false); }} onConfirm={() => align.mutate()} />
      )}
    </section>
  );
}
