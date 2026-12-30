import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Bell, Search, RefreshCw, CheckCheck } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { AttentionQueue, type AttentionItem } from '../tasks/AttentionQueue.js';
import { receiptScopeIsCurrent, type ReceiptScope } from '@/lib/harness-dispatch-receipt.js';
import { WorkspaceSearch } from './WorkspaceSearch.js';
import {
  useDiscoveryScope,
  useWaiting,
  useWaitingCount,
  type WaitingItem,
  type DiscoveryHit,
} from './discovery-data.js';
import './discovery.css';

export type DiscoveryMode = 'search' | 'waiting';
export function SearchButton({ open }: { open: () => void }) {
  const { t } = useTranslation('app');
  return (
    <NavIconButton
      className="por-search-button"
      label={t('discovery.search')}
      icon={<Search />}
      aria-haspopup="dialog"
      aria-keyshortcuts="Meta+k Control+k"
      onClick={open}
    />
  );
}

export function WaitingButton({ open, always = false }: { open: () => void; always?: boolean }) {
  const { t } = useTranslation('app');
  const read = useDiscoveryScope();
  const inbox = useWaitingCount(read, 'workspace');
  const work = useWaitingCount(read, 'deliveries');
  const failed = !receiptScopeIsCurrent(read) || inbox.isError || work.isError;
  const count = (inbox.isError ? 0 : (inbox.data?.total ?? 0)) + (work.isError ? 0 : (work.data?.total ?? 0));
  if (!always && !count && !failed) return null;
  const label = t('discovery.waiting');
  const hint = failed ? t('discovery.incomplete') : t('discovery.pending', { count });
  return (
    <Button
      variant="plain"
      size="bare"
      type="button"
      className="por-bell"
      aria-label={label}
      title={hint}
      aria-description={hint}
      aria-haspopup="dialog"
      onClick={open}
    >
      <Bell size={17} aria-hidden />
      <span>{label}</span>
      {(!!count || failed) && <small aria-hidden>{count > 99 ? '99+' : count || '!'}</small>}
    </Button>
  );
}

const kindMap: Record<WaitingItem['reason'], AttentionItem['kind']> = {
  memory: 'proposal',
  change: 'proposal',
  schedule: 'reminder',
  assistant: 'proposal',
  permission: 'harness',
  question: 'question',
  delivery: 'run',
  review: 'review',
};
function WaitingList({ read, choose }: { read: ReceiptScope; choose: (hit: DiscoveryHit) => void }) {
  const { t } = useTranslation('app');
  const inbox = useWaiting(read, 'workspace');
  const deliveries = useWaiting(read, 'deliveries');
  const sources = [inbox, deliveries];
  const failed = sources.some((s) => s.isError);
  const loading = sources.some((s) => s.isLoading);
  const entries = new Map<string, WaitingItem>();
  for (const source of sources) {
    if (source.isError && !source.isFetchNextPageError) continue;
    for (const page of source.data?.pages ?? [])
      for (const row of page.items)
        entries.set(
          row.target.kind +
            ':' +
            (row.target.kind === 'conversation' ? (row.target.approvalId ?? row.target.id) : row.target.id),
          row,
        );
  }
  const items: AttentionItem[] = Array.from(entries, ([id, row]) => {
    const { reason, target } = row;
    const category = t('discovery.reason.' + reason);
    const origin =
      target.kind === 'harness'
        ? target.harness
        : row.context ||
          (target.kind === 'proposal'
            ? category
            : t(target.kind === 'conversation' && target.identity === 'study' ? 'discovery.study' : 'discovery.work'));
    const title = row.title || category;
    return {
      id,
      kind: kindMap[reason],
      title,
      origin,
      scope: origin === category ? undefined : category,
      waitingSince: row.since,
      blocking: reason === 'permission' || reason === 'question' || reason === 'assistant',
      detail:
        row.detail || row.context ? (
          <>
            {row.detail && row.detail !== title && <p>{row.detail}</p>}
            {row.context && row.context !== title && row.context !== origin && <p>{row.context}</p>}
          </>
        ) : undefined,
      back: { label: t('discovery.open.' + reason) },
    };
  });
  const back = (item: AttentionItem) => {
    const row = entries.get(item.id);
    if (row) choose({ target: row.target, title: item.title });
  };
  return (
    <div className="por-finder-body por-waiting glass-scrollbar">
      {failed && (
        <div className="por-warning" role="status">
          <span>
            {t(
              inbox.isError && deliveries.isError
                ? 'discovery.incomplete'
                : inbox.isError
                  ? 'discovery.inboxUnavailable'
                  : 'discovery.workUnavailable',
            )}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              sources.forEach((s) => {
                if (s.isError) void s.refetch();
              })
            }
          >
            {t('discovery.retry')}
          </Button>
        </div>
      )}
      {loading && (
        <p role="status" className="por-find-state">
          {t('discovery.checking')}
        </p>
      )}
      {!loading && !failed && !items.length && (
        <div className="por-find-state" role="status">
          <CheckCheck aria-hidden />
          {t('discovery.clearQueue')}
        </div>
      )}
      <AttentionQueue
        items={items}
        onBack={back}
        onAction={back}
        labels={{
          group: t('discovery.pendingTitle'),
          kind: {
            proposal: t('discovery.confirmation'),
            harness: 'Harness',
            question: t('discovery.reason.question'),
            run: t('discovery.reason.delivery'),
            review: t('discovery.reason.review'),
            reminder: t('discovery.reason.schedule'),
          },
          waited: (unit, value) => t('discovery.' + unit, { count: value }),
          confirm: t('discovery.confirm'),
          reject: t('discovery.reject'),
          accept: t('discovery.accept'),
          sendBack: t('discovery.return'),
          sendBackPlaceholder: t('discovery.comment'),
          sendBackConfirm: t('discovery.return'),
          cancel: t('discovery.cancel'),
          failed: () => t('discovery.retry'),
        }}
      />
      {sources.some((s) => s.hasNextPage) && (
        <Button
          className="por-fetch"
          variant="ghost"
          disabled={sources.some((s) => s.isFetching)}
          onClick={() =>
            sources.forEach((s) => {
              if (s.hasNextPage) void s.fetchNextPage();
            })
          }
        >
          {t('discovery.load')}
        </Button>
      )}
    </div>
  );
}

export function useDiscoveryShortcut() {
  const [mode, set] = useState<DiscoveryMode | null>(null);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'k'
      )
        return;
      // Let nested modals and editors own their shortcuts.
      if (document.querySelector('[role="dialog"]:not([data-discovery]),[role="alertdialog"],[role="menu"]')) return;
      event.preventDefault();
      const input = document.querySelector<HTMLInputElement>('[data-global-input]');
      if (input) {
        input.focus();
        input.select();
        return;
      }
      set('search');
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  return { mode, search: () => set('search'), waiting: () => set('waiting'), close: () => set(null) };
}

export function WorkspaceDiscovery({
  mode,
  close,
  open,
  advanced,
}: {
  mode: DiscoveryMode;
  close: () => void;
  open: (hit: DiscoveryHit) => void;
  advanced: () => void;
}) {
  const { t } = useTranslation('app');
  const qc = useQueryClient();
  const read = useDiscoveryScope();
  const initial = useRef(read);
  const trigger = useRef(document.activeElement);
  const moved = useRef(false);
  const available = receiptScopeIsCurrent(read);
  const changed = initial.current.scope !== read.scope || initial.current.generation !== read.generation;
  const refresh = () => void qc.invalidateQueries({ queryKey: ['waiting', read.scope, read.generation] });
  const leave = (action?: () => void) => {
    const origin = trigger.current;
    moved.current = !!action;
    close();
    if (mode === 'waiting') refresh();
    if (action) action();
    else if (origin instanceof HTMLElement && origin.isConnected)
      requestAnimationFrame(() => origin.focus({ preventScroll: true }));
  };
  return (
    <Dialog
      key={mode}
      open
      onOpenChange={(visible) => {
        if (!visible) leave();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="por-discovery"
        data-discovery={mode}
        onCloseAutoFocus={(e) => {
          if (moved.current) e.preventDefault();
        }}
        onOpenAutoFocus={(e) => {
          const field = (e.target as HTMLElement).querySelector<HTMLInputElement>('[data-global-input]');
          if (field) {
            e.preventDefault();
            field.focus({ preventScroll: true });
          }
        }}
      >
        <PanelHeader
          nav={{ close: { label: t('discovery.close'), onClick: () => leave() } }}
          actions={
            mode === 'waiting' ? (
              <NavIconButton label={t('discovery.refresh')} icon={<RefreshCw />} onClick={refresh} />
            ) : (
              <kbd>{/Mac/i.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
            )
          }
        >
          <DialogTitle>{t('discovery.' + mode)}</DialogTitle>
        </PanelHeader>
        {changed || !available ? (
          <p className="por-find-state" role="status">
            {t('discovery.changed')}
          </p>
        ) : mode === 'search' ? (
          <WorkspaceSearch read={read} choose={(hit) => leave(() => open(hit))} advanced={() => leave(advanced)} />
        ) : (
          <WaitingList read={read} choose={(hit) => leave(() => open(hit))} />
        )}
      </DialogContent>
    </Dialog>
  );
}
