import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Grid2X2, Plus, Settings2, Smartphone, Sparkles, SunMedium } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.js';
import { TopicList } from '@/components/topics/TopicList.js';
import { navigationItem } from '@/lib/navigation-items.js';
import { inDesktopShell } from '@/lib/desktop-shell.js';
import { usePendingMemoryProposalCount } from '@/lib/use-pending-proposal-count.js';
import { BrandMark } from './BrandMark.js';
import { SidebarScroll } from './SidebarScroll.js';
import { ThemeToggle } from './ThemeToggle.js';
import { HarnessEntry, type SidebarProps } from './Sidebar.js';
import { SearchButton } from './WorkspaceDiscovery.js';
import { NavCount } from './NavCount.js';

type NavProps = Pick<SidebarProps, 'route' | 'onNavigate' | 'onOpenAssistant' | 'assistantOpen'>;
function Primary({
  nav,
  view,
  phone = false,
}: {
  nav: NavProps;
  view: 'today' | 'inbox' | 'plan' | 'chat' | 'library' | 'more';
  phone?: boolean;
}) {
  const { t } = useTranslation('app');
  const assistant = view === 'chat';
  const label =
    view === 'more'
      ? t('porcelain.all')
      : assistant
        ? t(phone ? 'porcelain.short' : 'porcelain.assistant')
        : navigationItem(view).label;
  const Icon =
    view === 'today' ? SunMedium : view === 'more' ? Grid2X2 : assistant ? Sparkles : navigationItem(view).icon;
  const current = nav.route === view;
  return (
    <Button
      variant="plain"
      size="bare"
      className="por-link"
      aria-label={assistant && !current ? t('shell.openAssistant') : label}
      aria-current={current ? 'page' : undefined}
      aria-expanded={assistant ? nav.assistantOpen : undefined}
      aria-controls={assistant && !current ? 'work-rail-panel-assistant' : undefined}
      onClick={() => (assistant ? nav.onOpenAssistant() : nav.onNavigate(view))}
    >
      {(phone || assistant || view === 'more') && <Icon aria-hidden />}
      <span>{label}</span>
    </Button>
  );
}
export function WorkspaceDock(nav: NavProps) {
  const { t } = useTranslation('app');
  return (
    <nav className="por-dock" data-testid="workspace-dock" aria-label={t('shell.mainNav')}>
      {(['today', 'inbox', 'plan', 'chat', 'more'] as const).map((view) => (
        <Primary key={view} view={view} nav={nav} phone />
      ))}
    </nav>
  );
}
export function WorkspaceMast(nav: SidebarProps & { onPair: () => void; onSearch: () => void }) {
  const { t } = useTranslation('app');
  const [lists, toggle] = useState(false);
  const pending = usePendingMemoryProposalCount().data?.pending;
  const pick = (action: () => void) => {
    toggle(false);
    action();
  };
  return (
    <header className="por-mast" data-testid="workspace-mast">
      <BrandMark />
      <nav aria-label={t('shell.mainNav')}>
        <Primary nav={nav} view="today" />
        <Primary nav={nav} view="inbox" />
        <Primary nav={nav} view="plan" />
        <Popover open={lists} onOpenChange={toggle}>
          <PopoverTrigger asChild>
            <Button
              variant="plain"
              size="bare"
              className="por-link"
              aria-current={nav.route === 'topics' || nav.route === 'board' ? 'page' : undefined}
            >
              {t('nav.topics')}
              <ChevronDown aria-hidden />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="center" className="por-lists" aria-label={t('nav.topics')}>
            <div>
              <Button size="bare" variant="row" onClick={() => pick(() => nav.onNavigate('topics'))}>
                {t('porcelain.lists')}
              </Button>
              <NavIconButton
                label={t('settings:sidebar.newList')}
                icon={<Plus />}
                onClick={() => pick(nav.onNewTopic)}
              />
            </div>
            <SidebarScroll>
              <TopicList
                variant="sidebar"
                topics={nav.topics}
                loading={nav.topicsLoading}
                selectedTopicId={nav.page === 'board' ? nav.selectedTopicId : ''}
                onSelect={(id) => pick(() => nav.onSelectTopic(id))}
                onEdit={(topic) => pick(() => nav.onEditTopic(topic))}
              />
            </SidebarScroll>
            <footer>
              {(['tags', 'archived'] as const).map((v) => (
                <Button key={v} variant="plain" size="bare" onClick={() => pick(() => nav.onNavigate(v))}>
                  {navigationItem(v).label}
                </Button>
              ))}
            </footer>
          </PopoverContent>
        </Popover>
        <Primary nav={nav} view="library" />
        <Primary nav={nav} view="chat" />
        <HarnessEntry mast harnessActive={nav.harnessActive} onOpenHarness={nav.onOpenHarness} />
        <div className="por-all">
          <Primary nav={nav} view="more" />
          {!!pending && <NavCount count={pending} />}
        </div>
      </nav>
      <div className="por-tools">
        <SearchButton open={nav.onSearch} />
        {inDesktopShell() && <NavIconButton label={t('porcelain.pair')} icon={<Smartphone />} onClick={nav.onPair} />}
        <ThemeToggle />
        <NavIconButton label={t('nav.settings')} icon={<Settings2 />} onClick={() => nav.onNavigate('settings')} />
      </div>
    </header>
  );
}
