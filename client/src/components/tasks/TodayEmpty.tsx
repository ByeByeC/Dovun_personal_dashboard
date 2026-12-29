import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { api } from '@/lib/api.js';
import { inDesktopShell } from '@/lib/desktop-shell.js';
import { browserReplica } from '@/lib/offline-runtime.js';

// The list only includes open tasks due by today. An empty list alone says
// nothing about previous use of this workspace.
export function TodayEmpty({ scope, onCreate }: { scope?: string; onCreate: () => void }) {
  const { t } = useTranslation('app');
  const empty = <p className="py-12 text-center text-sm text-muted-foreground">{t('shell.noTasks')}</p>;
  if (!scope || !inDesktopShell() || browserReplica()) return empty;
  return <FirstTaskHint key={scope} scope={scope} onCreate={onCreate}>{empty}</FirstTaskHint>;
}

function FirstTaskHint({ scope, onCreate, children }: { scope: string; onCreate: () => void; children: React.ReactNode }) {
  const { t } = useTranslation('app');
  const key = 'dovun.firstTask.dismissed.' + scope;
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(key) === '1'; } catch { return true; }
  });
  const firstUse = useQuery({
    queryKey: ['desktop-first-use', scope],
    queryFn: ({ signal }) => api<{ eligible: boolean }>('/api/v1/desktop/first-use', { signal }),
    enabled: !dismissed, retry: false, gcTime: 0,
  });
  if (dismissed || firstUse.isError) return children;
  if (firstUse.isPending) return null;
  if (firstUse.data?.eligible !== true) return children;

  function dismiss() {
    setDismissed(true);
    try { localStorage.setItem(key, '1'); } catch { /* storage may have become unavailable */ }
  }

  return <div className="mx-auto max-w-md px-4 py-12 text-center">
    <h2 className="text-xl font-semibold">{t('shell.firstTaskTitle')}</h2>
    <p className="mt-2 text-balance text-sm leading-6 text-muted-foreground">{t('shell.firstTaskHint')}</p>
    <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
      <Button className="min-h-11" onClick={onCreate}><Plus aria-hidden="true" />{t('shell.firstTaskCreate')}</Button>
      <Button className="min-h-11" variant="ghost" onClick={dismiss}>{t('shell.firstTaskSkip')}</Button>
    </div>
  </div>;
}
