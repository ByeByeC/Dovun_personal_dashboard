import { useEffect } from 'react';
import { inDesktopShell } from '@/lib/desktop-shell.js';
import { flushProductUsage, foregroundProductUsage, noteProductUsage } from '@/lib/product-usage-browser.js';

/** Records a foreground session and the current fixed page. It does not read the hash query. */
export function UsageReporter({ route, chatOpen }: { route: string; chatOpen: boolean }) {
  useEffect(() => {
    void noteProductUsage({ route, chatOpen, desktop: inDesktopShell(), visible: document.visibilityState === 'visible' });
  }, [route, chatOpen]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') void foregroundProductUsage(); };
    const onOnline = () => { void flushProductUsage(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    const timer = window.setInterval(() => { void flushProductUsage(); }, 30_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.clearInterval(timer);
    };
  }, []);
  return null;
}
