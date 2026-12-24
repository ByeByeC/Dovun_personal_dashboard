import { useHashRoute } from '@/hooks/useHashRoute.js';
import { useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ApiError, networkApiMutation } from '@/lib/api.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { currentBoundWorkspaceHeaders, receiptScopeIsCurrent, scopedDispatchRead, type ReceiptScope } from '@/lib/harness-dispatch-receipt.js';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';
import { Button } from '@/components/ui/button.js';
import { Badge } from '@/components/ui/badge.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import { Textarea } from '@/components/ui/textarea.js';

type Action = 'answer' | 'followup' | 'retry' | 'close' | 'interrupt';
type Worker = { node: string; path: string; harness: string; sessionId: string | null };
type Summary = { id: string; instruction: string; phase: string; worker: Worker };
type Delivery = Summary & {
  requestId: string; dispatchId: string; revision: string; attempt: number | null; commandId: string; actions: Action[];
  question: { question: string; options: string[] } | null;
  result: { id: string; messageId: string; hash: string; text: string; at: string } | null;
  history: { proof?: { hash: string; text: string; messageId: string }; action: Action; text?: string; at: string; commandId: string }[];
};
type Offer = { planHash: string; issuedAt: string; node: string; project: string; harness: string; path: string };
type Proposal = { record?: { kind: string; title: string; content?: string; changeId: string | null; issuedAt: string; planHash: string }; id: string | null; offers: Offer[]; sendText?: string; total?: number; discoveryPartial?: boolean; blocked?: 'needs_grant' | 'discovery' | 'outside' | 'pairing' };
const base = '/api/v1/work-requests/';
/** Deliveries follow the workspace authority: an unbound desktop, the Hub, or a desktop bound to it. */
const available = (read: ReceiptScope) => receiptScopeIsCurrent(read) && !workspaceReadBoundary.get().denial;
/** Why the Hub refused a confirmation, each with its own next step. */
const refusals: Record<string, string> = {
  HUB_OWNER_TRUST_REQUIRED: 'trustRequired', DESKTOP_TRUST_REVOKED: 'trustRevoked',
  HUB_OWNER_CONFIRMATION_REQUIRED: 'confirmationRequired', DESKTOP_OWNER_PROOF_EXPIRED: 'confirmationExpired',
  DESKTOP_OWNER_PROOF_INVALID: 'confirmationChanged',
  SYNC_UNAVAILABLE: 'hubUnavailable', WORKSPACE_CHANGED: 'workspaceChanged',
};
function useRead() {
  const scope = useEditorRuntime()?.scopeKey ?? '';
  const { generation } = useSyncExternalStore(workspaceReadBoundary.subscribe, workspaceReadBoundary.get);
  return { scope, generation };
}
function useDeliveryRead<T>(read: ReceiptScope, path: string, interval: number) {
  const enabled = available(read);
  const query = useQuery({
    queryKey: ['delivery', read.scope, read.generation, path], enabled, retry: false, gcTime: 0,
    queryFn: ({ signal }) => scopedDispatchRead<T>(read, base + path, signal),
    refetchInterval: query => !query.state.error && interval > 0 ? interval : false,
    refetchOnWindowFocus: interval > 0,
  });
  return { ...query, data: enabled && query.isFetchedAfterMount && !query.isError ? query.data : undefined };
}

function useOwnerAction(read: ReceiptScope) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { t } = useTranslation('chat');
  const [failed, setFailed] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  async function submit(event: MouseEvent, path: string, body: object) {
    if (!event.isTrusted || busy || !available(read)) return;
    setBusy(true);
    setFailed(false);
    setFailure(null);
    try {
      const headers = await currentBoundWorkspaceHeaders();
      // Reading the binding may have changed the workspace this card belongs to.
      if (!available(read)) return;
      await networkApiMutation(base + path, { method: 'POST', body: JSON.stringify(body), cache: 'no-store', headers });
    } catch (error) {
      const refusal = error instanceof ApiError && refusals[error.code ?? ''];
      setFailure(refusal ? t('delivery.' + refusal) : null);
      setFailed(true);
    } finally {
      // Read back even after a lost acknowledgement. Never replay a write on reconnect.
      if (available(read)) await client.invalidateQueries({ queryKey: ['delivery', read.scope, read.generation] });
      setBusy(false);
    }
  }
  return { busy, failed, failure, submit };
}

export function PersonalDelegation({ seq, line }: { seq: number; line: string }) {
  const { t } = useTranslation('chat');
  const read = useRead();
  const path = 'personal/' + seq;
  const query = useDeliveryRead<Proposal>(read, path + '?line=' + encodeURIComponent(line), 0);
  const { busy, failed, failure, submit } = useOwnerAction(read);
  const [selected, setSelected] = useState<string>();
  const plan = query.data;
  if (plan?.id) return <AssistantDelivery id={plan.id} />;
  if (!available(read)) return <p>{t('delivery.local')}</p>;
  if (query.isPending) return <p role="status">{t('delivery.loading')}</p>;
  if (plan?.record) {
    const { kind, title, content, changeId, issuedAt, planHash } = plan.record;
    return <Surface tone="subtle" className="mt-2 space-y-2 rounded-xl break-words p-3 text-sm">
      <p className="font-medium">{title}</p>
      {content && content !== title && <p className="whitespace-pre-wrap">{content}</p>}
      {changeId ? <p role="status">{t('delivery.saved')} · {changeId}</p> :
        <Button disabled={busy} className="min-h-11" onClick={e => void submit(e, path + '/authorize', { line, planHash, issuedAt })}>
          {t(kind === 'task.create' ? 'delivery.saveTask' : 'delivery.saveMaterial')}
        </Button>}
      {failed && <p role="alert">{failure ?? t('delivery.changed')}</p>}
    </Surface>;
  }
  const chosen = plan?.offers.length === 1 ? plan.offers[0] : plan?.offers.find(o => o.planHash === selected);
  return <Surface tone="subtle" className="mt-2 space-y-2 rounded-xl break-words p-3 text-sm">
    {failed && failure ? <p role="alert">{failure}</p>
      : (failed || query.isError) && <p role="alert">{t('delivery.changed')}</p>}
    {plan?.blocked && <p role="status">{t('delivery.blocked.' + plan.blocked)}</p>}
    {!plan?.blocked && plan?.discoveryPartial && <p role="status">{t('delivery.discoveryPartial')}</p>}
    {plan && !plan.blocked && !plan.offers.length && <p>{t('delivery.none')}</p>}
    {plan && plan.offers.length > 1 && <p>{t('delivery.choose', { count: plan.total })}</p>}
    {plan?.offers.map(offer => <Button key={offer.planHash} variant="row" size="bare" aria-pressed={offer === chosen}
      className="flex min-h-11 w-full flex-col items-start gap-1 whitespace-normal text-left"
      disabled={busy || plan.offers.length === 1} onClick={() => setSelected(offer.planHash)}>
      <span>{offer === chosen && '✓ '}{offer.node} · {offer.project} · {offer.harness}</span>
      <span className="break-all text-xs">{offer.path}</span>
    </Button>)}
    {chosen && <>
      <p className="text-xs text-muted-foreground">{t('delivery.only')}</p>
      <p className="whitespace-pre-wrap break-words">{plan?.sendText}</p>
      <Button className="min-h-11" disabled={busy || query.isFetching} onClick={e => void submit(e, path + '/authorize',
        { line, planHash: chosen.planHash, issuedAt: chosen.issuedAt })}>{t('delivery.authorize')}</Button>
    </>}
    <Button variant="ghost" className="min-h-11" disabled={busy} onClick={() => void query.refetch()}>{t('delivery.refresh')}</Button>
  </Surface>;
}

function DeliveryContent({ read, item }: { read: ReceiptScope; item: Delivery }) {
  const { t } = useTranslation('chat');
  const [draft, setDraft] = useState('');
  const { busy, failed, failure, submit } = useOwnerAction(read);
  const send = (e: MouseEvent, action: Action, text?: string) => submit(e, item.id + '/respond',
    { action, text, dispatchId: item.dispatchId, revision: item.revision });
  const result = item.result;
  return <Surface as="section" tone="subtle" className="mt-2 min-w-0 space-y-2 rounded-xl break-words p-3 text-sm" data-testid="assistant-delivery">
    <div className="flex flex-wrap items-center gap-2" role="status">
      <Badge variant="secondary">{t('delivery.phase.' + item.phase)}</Badge>
      <span>{t('delivery.owner')} · {item.worker.harness} · {item.worker.node}</span>
      {item.attempt && <span>{t('delivery.attempt', { count: item.attempt })}</span>}
    </div>

    {item.history.map(row => <p key={row.commandId} className="text-xs text-muted-foreground">{t('delivery.' + row.action)} {row.text}</p>)}
    {item.question ? <p className="font-medium">{item.question.question}</p>
      : result && <p className="whitespace-pre-wrap">{result.text}</p>}
    {item.actions.includes('answer') && <div className="flex flex-wrap gap-2">
      {item.question?.options.map(option => <Button className="h-auto min-h-11 max-w-full whitespace-normal break-words [overflow-wrap:anywhere] max-sm:w-full" key={option}
        disabled={busy} variant="outline" onClick={e => void send(e, 'answer', option)}>{t('delivery.decide', { option })}</Button>)}
    </div>}
    {item.actions.includes('followup') && <Textarea value={draft} aria-label={t('delivery.followup')} maxLength={2000}
      onChange={event => setDraft(event.target.value)} placeholder={t('delivery.placeholder')} />}
    <div className="flex flex-wrap gap-2">
      {item.actions.filter(action => action !== 'answer').map(action => <Button key={action} variant="outline"
        className="min-h-11" disabled={busy || action === 'followup' && !draft.trim()}
        onClick={e => void send(e, action, action === 'followup' ? draft.trim() : undefined)}>{t('delivery.' + action)}</Button>)}
    </div>
    {failed && <p role="alert">{failure ?? t('delivery.changed')}</p>}
    <Disclosure>
      <DisclosureTrigger className="min-h-11 px-2 py-3">{t('delivery.proof')}</DisclosureTrigger>
      <div className="space-y-1 break-all text-xs text-muted-foreground">
        <p>{item.instruction}</p>
        {item.history.map(row => row.proof && <div key={row.commandId} className="space-y-1 border-t py-2">
          <p className="whitespace-pre-wrap break-words">{row.proof.text}</p>
          <p>{t('delivery.' + row.action)} · {row.text}</p>
          <p>{row.commandId} · {row.proof.messageId}</p>
          <p>SHA-256 · {row.proof.hash}</p>
        </div>)}
        <p>{t('delivery.location')} · {item.worker.path}</p>
        <p>{t('delivery.session')} · {item.worker.sessionId}</p>
        <p>{t('delivery.command')} · {item.commandId}</p>
        {result && <><p>{result.messageId} · {new Date(result.at).toLocaleString()}</p><p>SHA-256 · {result.hash}</p></>}
      </div>
    </Disclosure>
  </Surface>;
}

export function AssistantDelivery({ id, requestId, fallback, decisionOnly }: { decisionOnly?: boolean; id: string; requestId?: string; fallback?: ReactNode }) {
  const read = useRead();
  const { t } = useTranslation('chat');
  const query = useDeliveryRead<Delivery>(read, encodeURIComponent(id) + '/delivery', 3000);
  const item = query.data;
  if (!item || item.id !== id || requestId && item.requestId !== requestId) {
    if (fallback !== undefined) return <>{fallback}</>;
    if (!available(read)) return <p>{t('delivery.local')}</p>;
    return query.isError ? <Button variant="outline" className="min-h-11" onClick={() => void query.refetch()}>{t('delivery.refresh')}</Button>
      : <p role="status">{t('delivery.loading')}</p>;
  }
  if (decisionOnly && !item.question) return null;
  return <DeliveryContent key={item.revision} item={item} read={read} />;
}

export function DeliveryInbox({ empty }: { empty: ReactNode }) {
  const read = useRead();
  const { t } = useTranslation('chat');
  const { query: route, setQuery } = useHashRoute();
  const selected = /^[\w-]{1,200}$/.test(route.delivery ?? '') ? route.delivery : '';
  const setSelected = (id: string) => setQuery({ delivery: id || null }, 'replace');
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages[pages.length - 1];
  const query = useDeliveryRead<{ items: Summary[]; nextCursor: string | null }>(read,
    'inbox/deliveries' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), 6000);
  const page = query.data;
  if (!available(read)) return <>{empty}</>;
  if (query.isError) return <Button variant="outline" className="min-h-11" onClick={() => void query.refetch()}>{t('delivery.refresh')}</Button>;
  if (!page) return null;
  if (!page.items.length && !cursor && !selected) return <>{empty}</>;
  return <section className="space-y-2" aria-label={t('delivery.title')}>
    <h3 className="text-sm font-medium">{t('delivery.title')}</h3>
    {selected && !page.items.some(row => row.id === selected) && <AssistantDelivery id={selected} />}
    <Surface as="ul" tone="sheet" className="workspace-rows divide-y">
      {page.items.map(row => <li key={row.id}>
        <Button variant="row" size="bare" className="flex min-h-11 w-full flex-wrap justify-between gap-2 px-4 py-2 text-left"
          aria-expanded={row.id === selected} onClick={() => setSelected(row.id === selected ? '' : row.id)}>
          <span className="min-w-0 break-words">{row.instruction}
            <span className="block text-xs text-muted-foreground">{row.worker.harness} · {row.worker.node}</span>
          </span>
          <Badge variant="secondary">{t('delivery.phase.' + row.phase)}</Badge>
        </Button>
        {row.id === selected && <AssistantDelivery id={row.id} />}
      </li>)}
    </Surface>
    {cursor && <Button variant="ghost" className="min-h-11" onClick={() => { setSelected(''); setPages(pages.slice(0, -1)); }}>{t('delivery.previous')}</Button>}
    {page.nextCursor && <Button variant="ghost" className="min-h-11" onClick={() => { setSelected(''); setPages([...pages, page.nextCursor!]); }}>{t('delivery.next')}</Button>}
  </section>;
}
