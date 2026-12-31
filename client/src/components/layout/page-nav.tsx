import { createContext, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelLeft } from 'lucide-react';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { cn } from '@/lib/utils.js';

type OpenNavigation = (opener?: HTMLElement | null) => void;
type ShellNavContextValue = { open: OpenNavigation; expanded: boolean };

const ShellNavContext = createContext<ShellNavContextValue | null>(null);

/** Phone pages open the main drawer from the title row. Desktop keeps the sidebar, so the value stays null. */
export function ShellNavProvider({ openNavigation, navigationOpen = false, children }: { openNavigation: OpenNavigation | null; navigationOpen?: boolean; children: ReactNode }) {
  return <ShellNavContext value={openNavigation ? { open: openNavigation, expanded: navigationOpen } : null}>{children}</ShellNavContext>;
}

export function useShellNavigation() {
  return useContext(ShellNavContext);
}

/** Leading control of a phone page banner. Renders nothing while the sidebar is on screen. */
export function PageNavButton({ className, fallback }: { className?: string; fallback?: OpenNavigation }) {
  const nav = useContext(ShellNavContext);
  const { t } = useTranslation('app');
  const open = nav?.open ?? fallback;
  if (!open) return null;
  return <NavIconButton className={cn('self-center max-lg:min-h-11 max-lg:min-w-11', className)} icon={<PanelLeft className="size-4" />} label={t('shell.mainNav')}
    aria-expanded={nav ? nav.expanded : undefined} aria-controls={nav ? 'dovun-main-navigation' : undefined} onClick={event => open(event.currentTarget)} />;
}
