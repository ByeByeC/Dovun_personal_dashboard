import { createContext, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelLeft } from 'lucide-react';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { cn } from '@/lib/utils.js';

const ShellNavContext = createContext<(() => void) | null>(null);

/** Phone pages open the main drawer from the title row. Desktop keeps the sidebar, so the value stays null. */
export function ShellNavProvider({ openNavigation, children }: { openNavigation: (() => void) | null; children: ReactNode }) {
  return <ShellNavContext value={openNavigation}>{children}</ShellNavContext>;
}

/** Leading control of a phone page banner. Renders nothing while the sidebar is on screen. */
export function PageNavButton({ className }: { className?: string }) {
  const openNavigation = useContext(ShellNavContext);
  const { t } = useTranslation('app');
  if (!openNavigation) return null;
  return <NavIconButton className={cn('self-center', className)} icon={<PanelLeft className="size-4" />} label={t('shell.mainNav')} onClick={openNavigation} />;
}
