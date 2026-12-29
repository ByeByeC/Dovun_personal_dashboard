import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Laptop, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import { ThemeProvider } from 'next-themes';
import { BrandMark } from '@/components/layout/BrandMark.js';
import { Button } from '@/components/ui/button.js';
import { Surface } from '@/components/ui/surface.js';
import '@/i18n/index.js';
import './workspace-entry.css';

type Step = 'connect' | 'code' | 'offline' | 'upgrade' | 'expired' | 'storage' | 'other' | 'revoked' | 'update' | 'paused' | 'queue';
type View = {
  step: Step; code?: string; replacing?: boolean; device?: string;
  retry?: () => void; offline?: () => void; resume?: () => void;
};
function Connection({ step, code, replacing, device, retry, offline, resume }: View) {
  const { t } = useTranslation('settings');
  const loading = step === 'connect' || step === 'paused';
  return <main className="flex min-h-dvh items-center justify-center bg-background px-5 py-10">
    <Surface tone="card" className="w-full max-w-sm space-y-6 p-6 sm:p-8">
      <BrandMark />
      <div className="space-y-3" aria-live="polite">
        <h1 className="flex items-center gap-2 text-xl font-semibold">
          {loading ? <LoaderCircle className="size-5 motion-safe:animate-spin" aria-hidden /> :
            code ? <ShieldCheck className="size-5" aria-hidden /> : <Laptop className="size-5" aria-hidden />}
          {t(`mobileAccess.${step}Web`)}
        </h1>
        {code && <div role="img" dir="ltr" className="mobile-code py-2 text-center font-mono text-4xl font-semibold tabular-nums tracking-widest"
          aria-label={t('mobile:matchingCode', { code: code.split('').join(' ') })}>{code}</div>}
        <p className="text-sm leading-relaxed text-muted-foreground">
          {t(step === 'connect' ? 'mobileAccess.checkWeb' : `mobileAccess.${step}Help`, { id: device?.slice(0, 8) })}
        </p>
        {replacing && <p className="text-sm">{t('mobileAccess.codeReplace')}</p>}
      </div>
      {code ? <p role="status" className="flex items-center gap-2 text-sm">
        <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />{t('mobileAccess.waitingWeb')}</p> : !loading && <div className="grid gap-2">
        {retry && <Button className="min-h-11" onClick={retry}>
          <RefreshCw aria-hidden />{t(step === 'queue' ? 'mobileAccess.continueWeb' : 'mobileAccess.repeatWeb')}</Button>}
        {offline && <Button variant="outline" className="min-h-11" onClick={offline}>{t('mobileAccess.openOffline')}</Button>}
        {resume && <Button className="min-h-11" onClick={resume}>{t('mobileAccess.retryOriginal')}</Button>}
        <Button variant="ghost" className="min-h-11" onClick={() => location.assign('/?workspace=private')}>
          {t('mobileAccess.privateWeb')}<ArrowRight aria-hidden /></Button>
      </div>}
    </Surface>
  </main>;
}
export function connectionView() {
  const host = document.createElement('div');
  host.id = 'dovun-connection';
  document.body.appendChild(host);
  const root = createRoot(host);
  function lock() { document.body.setAttribute('data-workspace-locked', ''); }
  return {
    show(props: View) {
      lock();
      root.render(<ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="dovun.theme">
        <Connection {...props} />
      </ThemeProvider>);
    },
    hide() {
      root.render(null);
      document.body.removeAttribute('data-workspace-locked');
    },
    clear() { lock(); flushSync(() => root.render(null)); },
    async cached(store: import('./offline.js').MobileStore) {
      lock();
      const [{ SharedTasks }, { pageDrafts }] = await Promise.all([
        import('./SharedTasks.js'), import('./task-drafts.js'), import('./mobile.css'),
      ]);
      root.render(<SharedTasks store={store} drafts={pageDrafts()((await store.snapshot()).scopeId)} retry={() => location.reload()} />);
    },
  };
}
