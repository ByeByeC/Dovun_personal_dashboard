import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { JSONContent } from '@tiptap/core';
import type { QuestionContext, QuestionTarget, TaskAnswer } from '../../../../server/src/domain/task-question.js';
import { ModelSettings } from '@/components/settings/ModelSettings.js';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { Surface } from '@/components/ui/surface.js';
import { Textarea } from '@/components/ui/textarea.js';
import { api, ApiError } from '@/lib/api.js';
import { parseDescription } from '@/lib/description-codec.js';
import { inDesktopShell } from '@/lib/desktop-shell.js';
import { isEditorRuntimeActive, useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { workspaceReadBoundary } from '@/lib/workspace-read-boundary.js';

type TaskText = { taskId: string; title: string; description: string };

// Render and send the same text. Never serialize document attributes (image
// sources, link targets, reference IDs) or unsupported raw Markdown blocks.
function noteText(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  const inline = ['heading', 'paragraph', 'codeBlock'].includes(node.type ?? '');
  const parts = (node.content ?? []).map(noteText);
  return inline ? parts.join('') : parts.filter(Boolean).join('\n');
}

function readDraft(key: string) {
  try { return localStorage.getItem(key) ?? ''; }
  catch { return ''; }
}

export function TaskQuestion(props: TaskText) {
  const { t } = useTranslation('tasks');
  const runtime = useEditorRuntime();
  const [opening, setOpening] = useState<number | null>(null);
  const boundary = useSyncExternalStore(workspaceReadBoundary.subscribe, workspaceReadBoundary.get, workspaceReadBoundary.get);
  if (!runtime || !inDesktopShell() || boundary.binding?.mode !== 'local' || boundary.binding.bound || boundary.changing || boundary.denial) return null;
  const open = opening === boundary.generation;
  const setOpen = (next: boolean) => setOpening(next ? boundary.generation : null);
  const scope = runtime.scopeKey;
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="outline" type="button" className="min-h-11">{t('question.title')}</Button></DialogTrigger>
    {open && <QuestionDialog key={props.taskId} {...props} scope={scope} close={() => setOpen(false)} />}
  </Dialog>;
}

function QuestionDialog({ taskId, title, description, scope, close }: TaskText & { scope: string; close: () => void }) {
  const { t } = useTranslation('tasks');
  const [storageError, setStorageError] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [membership, setMembership] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const notes = useMemo(() => noteText(parseDescription(description, taskId).doc), [description, taskId]);
  const tooLong = notes.length > 24_000 || title.length > 2_000;
  const path = '/api/v1/desktop/tasks/' + encodeURIComponent(taskId) + '/question';
  const cache = useQueryClient();
  const queryKey = ['task-question', scope, taskId];
  const context = useQuery({
    queryKey, queryFn: ({ signal }) => api<QuestionContext>(path, { signal }),
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });
  // Unbound desktop editors can share the same WebView origin after restoring
  // another database. Never load a draft until the local workspace is known.
  const workspaceId = context.data?.workspaceId;
  const draftKey = workspaceId ? 'dovun.taskQuestion:' + JSON.stringify([scope, workspaceId, taskId]) : '';
  const initialDraft = useMemo(() => draftKey ? readDraft(draftKey) : '', [draftKey]);
  const [edit, setEdit] = useState<{ key: string; value: string }>();
  const draft = edit?.key === draftKey ? edit.value : initialDraft;
  const subscriptions = context.data?.subscriptions ?? [];
  const target = membership ? subscriptions.find(p => p.profileId === membership) : context.data?.target;
  const label = (p: QuestionTarget) => [
    t(p.source === 'kimi-code' ? 'settings:modelSettings.subscription' : 'settings:modelSettings.generic'),
    p.name, p.model, p.origin,
  ].filter(Boolean).join(' · ');
  const remember = (value: string) => {
    if (!draftKey) return;
    setEdit({ key: draftKey, value });
    try {
      if (value) localStorage.setItem(draftKey, value);
      else localStorage.removeItem(draftKey);
      setStorageError(false);
    } catch { setStorageError(true); }
  };
  const back = () => {
    setMembership('');
    setConfiguring(false);
    setError('');
    void context.refetch();
  };
  const canSend = !context.isFetching && !context.isError && !tooLong && draft.trim() && target;
  const send = async () => {
    if (!target || !workspaceId || !canSend || active.current || !isEditorRuntimeActive(scope)) return;
    const controller = new AbortController();
    active.current = controller;
    setSending(true);
    setError('');
    try {
      const answer = await api<TaskAnswer>(path, {
        method: 'POST', headers: { 'X-Dovun-Workspace-Id': workspaceId },
        body: JSON.stringify({ title, notes, question: draft.trim(), target }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || !isEditorRuntimeActive(scope)) return;
      cache.setQueryData<QuestionContext>(queryKey, prior => prior && { ...prior, answers: [answer, ...prior.answers].slice(0, 20) });
      remember('');
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.code === 'MODEL_SELECTION_CONFLICT') {
        setError(t('question.changed'));
        void context.refetch();
      } else setError(t('question.failed'));
    } finally {
      active.current = null;
      setSending(false);
    }
  };

  return <DialogContent surface="glass" showCloseButton={false} className="flex max-h-[90dvh] max-w-[min(36rem,calc(100%-2rem))] flex-col overflow-hidden" onEscapeKeyDown={event => {
    if (configuring) { event.preventDefault(); back(); }
  }}>
    <PanelHeader nav={configuring ? { back: { label: t('question.back'), text: t('question.back'), onClick: back } }
      : { close: { label: t('question.close'), onClick: close } }}>
      <DialogTitle>{t(configuring ? 'question.configure' : 'question.title')}</DialogTitle>
    </PanelHeader>
    <div className="min-h-0 min-w-0 space-y-3 overflow-y-auto text-sm [overflow-wrap:anywhere]">
      <DialogDescription>{t(configuring ? 'question.configHint' : 'question.scope')}</DialogDescription>
      {configuring ? <ModelSettings /> : <>
        <Disclosure tone="subtle" className="rounded-xl px-3">
          <DisclosureTrigger className="min-h-11 py-3 font-medium">{t('question.preview', { title })}</DisclosureTrigger>
          <p className="whitespace-pre-wrap pb-3">{notes || t('question.empty')}</p>
        </Disclosure>
        {workspaceId && <Textarea aria-label={t('question.input')} value={draft} onChange={event => remember(event.target.value)}
          autoFocus rows={3} maxLength={2000} disabled={sending} placeholder={t('question.placeholder')} />}
        {storageError && <p role="alert" className="text-destructive">{t('question.storage')}</p>}
        {tooLong && <p role="alert" className="text-destructive">{t('question.tooLong')}</p>}
        {context.isError ? <p role="alert">{t('question.unavailable')}</p>
          : context.isFetching ? <p role="status">{t('shared.loading')}</p> : <>
            {subscriptions.length > 0 && <NativeSelect aria-label={t('question.model')} className="h-11 w-full" disabled={sending}
              value={membership} onChange={event => setMembership(event.target.value)}>
              <option value="">{context.data?.target ? label(context.data.target) : t('question.choose')}</option>
              {subscriptions.filter(p => p.profileId !== context.data?.target?.profileId).map(p =>
                <option key={p.profileId} value={p.profileId ?? ''}>{label(p)}</option>)}
            </NativeSelect>}
            <p className="text-xs text-muted-foreground">{target ? label(target) : t(subscriptions.length ? 'question.choose' : 'question.missing')}</p>
          </>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {context.isError
            ? <Button variant="outline" className="min-h-11" onClick={() => void context.refetch()}>{t('question.retry')}</Button>
            : <Button variant="outline" className="min-h-11" disabled={sending || !context.data} onClick={() => setConfiguring(true)}>{t('question.configure')}</Button>}
          <Button className="min-h-11" disabled={sending || !canSend} onClick={() => void send()}>{t(sending ? 'question.sending' : 'question.send')}</Button>
        </div>
        {!!context.data?.answers.length && <section className="space-y-3" aria-live="polite">
          <h3 className="font-medium">{t('question.history')}</h3>
          {context.data.answers.map(item => <Surface key={item.id} as="article" tone="subtle" className="space-y-2 rounded-xl p-3">
            <p className="text-xs text-muted-foreground">{item.question}</p>
            <p className="whitespace-pre-wrap">{item.answer}</p>
          </Surface>)}
        </section>}
      </>}
    </div>
  </DialogContent>;
}
