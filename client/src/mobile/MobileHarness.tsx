import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { Surface } from '@/components/ui/surface.js';
import { Textarea } from '@/components/ui/textarea.js';
import { mobileSessionGrantsSchema, type MobileSessionGrant } from '../../../server/src/mobile-access/harness-protocol.js';
import type { Conversation } from './identity.js';
import { MOBILE_OFFLINE_TTL_MS, type MobileSnapshot } from './offline.js';
import { allowed, HarnessRuntime, type SessionView } from './harness-runtime.js';
import { pending, type Action, type SessionEntry, type SessionState } from './harness-storage.js';

function visible(entry?: SessionEntry) {
  const age = entry?.updated ? Date.now() - entry.updated : Infinity;
  return age >= 0 && age < MOBILE_OFFLINE_TTL_MS ? entry?.state : undefined;
}

export function MobileHarness({ view, link }: { view: MobileSnapshot; link?: Conversation }) {
  const grants = mobileSessionGrantsSchema.safeParse(view.grant.sessions);
  if (!grants.success || !grants.data.length || !view.scopeId || (!link && view.status !== 'ready')) return null;
  return <Sessions key={view.scopeId} scope={view.scopeId} grants={grants.data} link={link} />;
}

type Props = { scope: string; grants: MobileSessionGrant[]; link?: Conversation };
function Sessions({ scope, grants, link }: Props) {
  const { t } = useTranslation('mobile', { keyPrefix: 'harness' });
  const [view, setView] = useState<SessionView>();
  const [choosing, choose] = useState(false);
  const [inputs, setInputs] = useState<Map<string, { text: string; id: string; failed?: boolean }>>(new Map());
  const runtime = useRef<HarnessRuntime | undefined>(undefined);
  const card = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string, number>());
  // Re-rendering the task projection does not start another connection. The
  // scope changes whenever any binding or individual permission changes.
  useEffect(() => {
    const instance = new HarnessRuntime(scope, grants, link, setView);
    runtime.current = instance;
    setView(undefined);
    void instance.start();
    return () => instance.close();
  }, [scope, link]);

  const cache = view?.cache;
  const grant = grants.find(row => row.id === cache?.selected) ?? grants[0];
  const entry = cache?.entries.find(row => row.id === grant.id);
  const state = visible(entry);
  const ready = !!(link && !link.closed && entry && state && view?.ready.has(grant.id));
  const command = entry?.notice === 'denied' ? undefined : entry?.command;
  const waiting = !!entry && pending(entry);
  const input = inputs.get(grant.id);
  const canAct = ready && !waiting && !(command?.status === 'accepted' &&
    command.epoch === state?.epoch && command.seq === state?.seq);
  const title = state?.title || t('session', { number: grants.indexOf(grant) + 1 });
  const status = (current?: SessionEntry) => {
    const snapshot = visible(current);
    return !link ? t('offline') : current?.notice ? t(current.notice + 'Status') :
      !snapshot ? t('loading') : snapshot.approval ? t('review') : t('state.' + snapshot.status);
  };
  function edit(text: string) {
    const id = crypto.randomUUID();
    setInputs(previous => new Map(previous).set(grant.id, { text, id }));
    void runtime.current?.edit(grant.id, text, id).then(saved => {
      setInputs(previous => {
        if (previous.get(grant.id)?.id !== id) return previous;
        const next = new Map(previous);
        if (saved) next.delete(grant.id);
        else next.set(grant.id, { text, id, failed: true });
        return next;
      });
    });
  }

  if (choosing) {
    return <Surface as="section" aria-label={t('switch')} className="mt-6 ml-auto w-full max-w-sm p-3">
      <PanelHeader nav={{ back: { label: t('back'), onClick: () => choose(false), className: 'min-h-11 min-w-11' } }}>
        <h2 className="font-semibold">{t('switch')}</h2>
      </PanelHeader>
      {grants.map((row, index) => {
        const item = cache?.entries.find(saved => saved.id === row.id);
        const snapshot = visible(item);
        return <Button key={row.id} aria-current={row.id === grant.id} variant="ghost" size="bare"
          className="block min-h-11 w-full p-2 text-left" onClick={() => {
            choose(false);
            void runtime.current?.select(row.id);
          }}>
          <span className="block truncate font-medium">{snapshot?.title || t('session', { number: index + 1 })}</span>
          <span className="block text-sm text-muted-foreground">
            {[snapshot?.projectName, snapshot?.nodeName, status(item)].filter(Boolean).join(' · ')}
          </span>
        </Button>;
      })}
    </Surface>;
  }

  return <section aria-label={t('label')} className="mt-6 min-w-0 space-y-3 border-t border-[var(--glass-divider)] pt-4">
    <h2 className="text-sm font-medium text-muted-foreground">{t('label')}</h2>
    <PanelHeader actions={state?.approval && link ?
      <Button variant="secondary" size="sm" className="min-h-11 shrink-0"
        onClick={() => card.current?.scrollIntoView({ block: 'center' })}>{t('review')}</Button> :
      <span role="status" className="shrink-0 text-sm">{status(entry)}</span>}>
      <Button variant="ghost" size="bare" aria-label={t('switch') + ' · ' + title}
        className="flex min-h-11 w-full items-center gap-1 text-left font-semibold" onClick={() => choose(true)}>
        <span className="truncate">{title}</span><ChevronDown className="size-4 shrink-0" aria-hidden />
      </Button>
    </PanelHeader>
    {view?.error && <p role="alert">{t(view.error)}</p>}
    {input?.failed && view?.error !== 'storage' && <p role="alert">{t('storage')}</p>}
    {entry?.notice && <p role="status">{t(entry.notice)}</p>}
    {!link && <p>{t(grant.send ? 'offlineDraft' : 'offlineView')}</p>}
    {state && <>
      <p>{[state.harness, state.projectName, state.nodeName].filter(Boolean).join(' · ')}</p>
      {!link && <p>{t('last', { status: t('state.' + state.status),
        time: new Date(entry!.updated!).toLocaleString(document.documentElement.lang) })}</p>}
      <Messages state={state} positions={positions.current} />
      {state.approval && <div ref={card}>
        <Approval key={JSON.stringify([state.sessionId, state.epoch, state.seq, state.turnId, state.approval])}
          grant={grant} state={state} active={canAct} act={action => void runtime.current?.act(action, state)} />
      </div>}
    </>}
    {command && <div role="status" className="space-y-1">
      <strong className="text-sm">{t('action.' + command.action)}</strong>
      <p>{t('receipt.' + command.status)}</p>
    </div>}
    {entry && grant.send && entry.notice !== 'denied' && <>
      <Textarea value={input?.text ?? entry.draft} maxLength={2000} rows={3}
        className="min-h-20 w-full px-3 py-2 text-base" aria-label={t('draft')} placeholder={t('draft')}
        onChange={event => edit(event.target.value)} />
      <p className="mobile-reminder">{t('draftHint')}</p>
    </>}
    <div className="flex flex-wrap gap-2">
      {state && allowed(grant, state, 'send') && <Button className="min-h-11" disabled={!canAct || !!input || !entry?.draft.trim()}
        onClick={() => void runtime.current?.act('send', state, entry?.draftId)}>{t('send')}</Button>}
      {state && allowed(grant, state, 'stop') && <Button variant="outline" className="min-h-11" disabled={!canAct}
        onClick={() => void runtime.current?.act('stop', state)}>{t('stop')}</Button>}
      {link && <Button variant="ghost" className="min-h-11" onClick={() => void runtime.current?.refresh(true)}>
        {t(waiting ? 'check' : 'refresh')}
      </Button>}
    </div>
  </section>;
}

function Messages({ state, positions }: { state: SessionState; positions: Map<string, number> }) {
  const { t } = useTranslation('mobile', { keyPrefix: 'harness' });
  const log = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const area = log.current!;
    area.scrollTop = positions.get(state.sessionId) ?? area.scrollHeight;
  }, [state.sessionId, state.epoch, state.seq, positions]);
  return <div ref={log} role="log" aria-live="off" tabIndex={0}
    className="max-h-[40svh] space-y-3 overflow-y-auto" onScroll={({ currentTarget: area }) => {
      if (area.scrollHeight - area.scrollTop - area.clientHeight <= 2) positions.delete(state.sessionId);
      else positions.set(state.sessionId, area.scrollTop);
    }}>
    {state.messages.map((message, index) => <div key={index}>
      <strong className="text-sm">{t(message.role)}</strong>
      <div className="whitespace-pre-wrap text-sm">{message.text}</div>
    </div>)}
  </div>;
}

function Approval({ state, grant, active, act }: {
  state: SessionState; grant: MobileSessionGrant; active: boolean; act: (action: Action) => void;
}) {
  const { t } = useTranslation('mobile', { keyPrefix: 'harness' });
  const [decision, setDecision] = useState<'accept' | 'decline'>();
  const options = (['accept', 'decline'] as const).filter(action => allowed(grant, state, action));
  const approval = state.approval!;
  return <Surface tone="subtle" className="space-y-3 rounded-[var(--radius)] p-3">
    <strong>{t('kind.' + approval.kind)}</strong>
    <div className="whitespace-pre-wrap text-sm">{approval.details}</div>
    {!options.length ? <p>{t('desktopReview')}</p> : decision && active ?
      <div role="group" aria-label={t('confirm')} onKeyDown={event => {
        if (event.key === 'Escape') setDecision(undefined);
      }}>
        <p>{t(decision === 'accept' ? 'confirmAccept' : 'confirmDecline')}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="outline" className="min-h-11" onClick={() => setDecision(undefined)}>{t('cancel')}</Button>
          <Button className="min-h-11" onClick={() => { setDecision(undefined); act(decision); }}>
            {t(decision === 'accept' ? 'allowOnce' : 'rejectOnce')}
          </Button>
        </div>
      </div> : <div className="flex flex-wrap gap-2">
        {options.map(action => <Button key={action} variant="outline" className="min-h-11"
          disabled={!active} onClick={() => setDecision(action)}>{t(action)}</Button>)}
      </div>}
  </Surface>;
}
