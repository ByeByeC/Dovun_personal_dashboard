import { toast } from 'sonner';
import { t } from '../i18n/index.js';

const composingSources = new Set<object>();

export function markEditorComposition(source: object, active: boolean) {
  if (active) composingSources.add(source);
  else composingSources.delete(source);
}

export function hasEditorComposition() { return composingSources.size > 0; }

const localEditors = new Set<() => boolean | Promise<boolean>>();

export function registerLocalEditorFlush(flush: () => boolean | Promise<boolean>) {
  localEditors.add(flush);
  return () => { localEditors.delete(flush); };
}

export async function flushLocalEditors() {
  const results = await Promise.allSettled([...localEditors].map(async (flush) => flush()));
  return results.every(result => result.status === 'fulfilled' && result.value);
}

/** Called by the native shell on the same origin as the mounted workspace. */
export function installDesktopEditorFlush() {
  window.addEventListener('dovun-exit-blocked', () => toast.error(t('editor:exitBlocked')));
  window.addEventListener('dovun-exit-flush', async (event) => {
    const request = (event as CustomEvent<string>).detail;
    if (typeof request !== 'string' || !/^\d{1,20}$/.test(request)) return;
    const deadline = Date.now() + 4_000;
    while (hasEditorComposition() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const ok = !hasEditorComposition() && await flushLocalEditors();
    // Navigation is intercepted by the native shell and never reaches a server.
    window.location.assign(`/dovun-exit-flush-result?request=${request}&ok=${ok ? '1' : '0'}`);
  });
}
