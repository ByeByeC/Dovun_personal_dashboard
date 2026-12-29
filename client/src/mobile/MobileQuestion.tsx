import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Textarea } from '@/components/ui/textarea.js';
import { mobileResponseSchema, type MobileTask } from '../../../server/src/mobile-access/protocol.js';
import type { MobileStore } from './offline.js';
import type { Conversation } from './identity.js';
import type { SavedQuestion } from './offline-storage.js';

type Props = {
  task: MobileTask; store: MobileStore; saved?: SavedQuestion;
  link?: Conversation; repaint: () => void;
};

export function MobileQuestion({ task, store, saved, link, repaint }: Props) {
  const { t } = useTranslation('mobile', { keyPrefix: 'question' });
  const [draft, setDraft] = useState<string>();
  const [notesRevision, include] = useState<number>();
  const [error, setError] = useState<'model' | 'changed' | 'failed' | 'storage'>();
  const [busy, setBusy] = useState(false);
  const value = draft ?? saved?.draft ?? '';
  const notes = task.revision === notesRevision;
  async function send() {
    const question = value.trim();
    if (!question || !link || link.closed || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await store.saveQuestion(task, value);
      const requestId = crypto.randomUUID();
      const response = mobileResponseSchema.safeParse(await link.request(JSON.stringify({
        v: 1, op: 'question.ask', requestId, taskId: task.id, question, includeNotes: notes, expectedRevision: task.revision,
      }), 95_000));
      const reply = response.data;
      if (!reply || reply.requestId !== requestId) return setError('failed');
      if (reply.op === 'error') {
        if (reply.code === 'MODEL_UNAVAILABLE') return setError('model');
        return setError(reply.code === 'REVISION_CONFLICT' || reply.code === 'NOT_ALLOWED' ? 'changed' : 'failed');
      }
      if (reply.op !== 'question.result' || reply.taskId !== task.id) return setError('failed');
      await store.saveQuestion(task, '', { question, answer: reply.answer });
      setDraft('');
      include(undefined);
      repaint();
    } catch (reason) {
      setError(reason instanceof Error && reason.message === 'STORAGE_UNAVAILABLE' ? 'storage' : 'failed');
    } finally { setBusy(false); }
  }

  return <Disclosure className="mobile-question">
    <DisclosureTrigger className="min-h-11">{t('label')}</DisclosureTrigger>
    {saved?.latest && <section className="my-2 whitespace-pre-wrap" aria-live="polite">
      <strong>{saved.latest.question}</strong>
      <p>{saved.latest.answer}</p>
    </section>}
    <p>{t('preview', { title: task.title })}</p>
    <label className="my-1 flex min-h-11 items-center gap-2">
      <Checkbox checked={notes} disabled={busy || !link} onChange={event => include(event.target.checked ? task.revision : undefined)} />
      {t('notes')}
    </label>
    <Textarea disabled={busy} value={value} aria-label={t('input')} placeholder={t('input')} maxLength={1000}
      onChange={event => {
        const text = event.target.value;
        setDraft(text);
        setError(undefined);
        void store.saveQuestion(task, text).then(repaint, () => setError('storage'));
      }} />
    {!link && <p>{t('offline')}</p>}
    {error && <p role="alert">{t(error)}</p>}
    <Button className="mt-2 min-h-11" disabled={!value.trim() || !link || busy} onClick={() => void send()}>
      {t(busy ? 'sending' : 'send')}
    </Button>
  </Disclosure>;
}
