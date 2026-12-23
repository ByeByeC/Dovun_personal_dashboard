import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, useTheme } from 'next-themes';
import { CalendarDays, CalendarRange, ChartColumn, Library, PanelLeft, Plus, Sparkles } from 'lucide-react';
import { Button } from '../components/ui/button';
import { CloseIconButton, NavIconButton } from '../components/ui/nav-buttons';
import { PanelHeader } from '../components/ui/panel-header';
import { Surface } from '../components/ui/surface';
import { cn } from '@/lib/utils.js';
import '../index.css';
import './shell-chrome-demo.css';

// Isolated visual fixture: no app bootstrap, API calls, migrations or preference writes.
// i18n-ignore-file: Chinese design demo, not application UI.
// 顶栏与悬浮球。现状：今天和规划的顶栏钉住，统计和资料库的标题跟着滚；窄屏底下左右各一个球。
// 方案：四页共用一块钉住的顶栏，打开导航的按钮在标题左边，底下只留右边的助手球。

type PageId = 'today' | 'plan' | 'stats' | 'library';
type Variant = 'current' | 'proposed';

const pages: { id: PageId; label: string; kicker: string; stickyNow: boolean; icon: typeof CalendarDays }[] = [
  { id: 'today', label: '今天', kicker: '3月21日 星期六', stickyNow: true, icon: CalendarDays },
  { id: 'plan', label: '规划', kicker: '3月16日 – 3月22日', stickyNow: true, icon: CalendarRange },
  { id: 'stats', label: '统计', kicker: '本周', stickyNow: false, icon: ChartColumn },
  { id: 'library', label: '资料库', kicker: '全部资料', stickyNow: false, icon: Library },
];

const todayTasks = ['回复设计意见', '看哪些页的标题会滚走', '整理收集箱', '写周报', '约明天下午的会', '把助手留在右下角', '核对规划里的安排', '归档上周的材料', '补一条收集箱里的想法', '看今晚要交的文档'];
const planBlocks = [
  ['09:30', '晨会'],
  ['11:00', '看顶栏对照'],
  ['14:00', '写周报'],
  ['16:00', '回复设计意见'],
  ['19:30', '整理这一周'],
];
const libraryFiles = [
  ['顶栏说明', '昨天'],
  ['周报草稿', '今天'],
  ['规划截图', '3月18日'],
  ['助手交接', '3月12日'],
  ['统计口径', '3月9日'],
  ['资料索引', '3月4日'],
  ['会议记录', '2月26日'],
  ['旧版导航', '2月11日'],
];

function pageOf(id: PageId) {
  return pages.find(page => page.id === id) ?? pages[0];
}

function noteFor(variant: Variant, page: PageId) {
  if (variant === 'proposed') return '顶栏钉住，滚下去还在。导航在标题左边，点开会从左边出来。底下只留助手球。';
  if (pageOf(page).stickyNow) return '这块顶栏会钉住。底下左右各一个球，左边那个也是打开导航。';
  return '标题写在内容里，往下滚就走了。底下仍是左右两个球。';
}

function Banner({ page, nav, action }: { page: PageId; nav?: ReactNode; action?: ReactNode }) {
  const meta = pageOf(page);
  return <header className={cn('dovun-page-header', page === 'today' && 'dovun-today-header')}>
    <div className="shell-banner-row">
      {nav}
      <div className="shell-banner-copy">
        <p className="dovun-page-date">{meta.kicker}</p>
        <h1>{meta.label}</h1>
      </div>
      {action}
    </div>
  </header>;
}

function FlowTitle({ page }: { page: PageId }) {
  const meta = pageOf(page);
  return <header className="shell-flow-header">
    <p>{meta.kicker}</p>
    <h1>{meta.label}</h1>
  </header>;
}

function PageBody({ page }: { page: PageId }) {
  if (page === 'today') {
    return <>{todayTasks.map(title => <Surface key={title} tone="row" className="shell-row"><span>{title}</span></Surface>)}</>;
  }
  if (page === 'plan') {
    return <>{planBlocks.map(([time, title]) => <Surface key={time} tone="row" className="shell-row"><span className="shell-time">{time}</span><span>{title}</span></Surface>)}</>;
  }
  if (page === 'stats') {
    return <>
      <div className="shell-metrics">
        <Surface tone="card" className="shell-metric"><span>完成</span><strong>12</strong></Surface>
        <Surface tone="card" className="shell-metric"><span>专注</span><strong>4 小时</strong></Surface>
        <Surface tone="card" className="shell-metric"><span>待确认</span><strong>3</strong></Surface>
        <Surface tone="card" className="shell-metric"><span>交接</span><strong>2</strong></Surface>
      </div>
      {todayTasks.map(title => <Surface key={title} tone="row" className="shell-row"><span>{title}</span></Surface>)}
    </>;
  }
  return <>{libraryFiles.map(([title, when]) => <Surface key={title} tone="row" className="shell-row shell-file"><span>{title}</span><small>{when}</small></Surface>)}</>;
}

function Phone({ variant, page, onPage }: { variant: Variant; page: PageId; onPage: (page: PageId) => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [assistant, setAssistant] = useState(false);
  const sticky = variant === 'proposed' || pageOf(page).stickyNow;
  const action = page === 'today' || page === 'plan' ? <Button size="sm"><Plus />新建</Button> : undefined;

  useEffect(() => {
    setDrawer(false);
    setAssistant(false);
    setScrolled(false);
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [page, variant]);
  useEffect(() => {
    if (!drawer && !assistant) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { setDrawer(false); setAssistant(false); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer, assistant]);

  return <div className="shell-phone dovun-workspace" data-variant={variant}>
    <div ref={scroller} className="shell-scroller dovun-main" data-page={page} data-scrolled={scrolled || undefined} data-header-collapsed={scrolled || undefined} onScroll={event => setScrolled(event.currentTarget.scrollTop > 8)}>
      {sticky && <Banner page={page} action={action} nav={variant === 'proposed' ? <NavIconButton label="主导航" icon={<PanelLeft />} onClick={() => { setAssistant(false); setDrawer(true); }} /> : undefined} />}
      <div className="shell-body">
        {!sticky && <FlowTitle page={page} />}
        <PageBody page={page} />
      </div>
    </div>
    {variant === 'current' && <Button variant="ghost" size="icon" className="mobile-global-nav" aria-label="主导航" onClick={() => { setAssistant(false); setDrawer(true); }}><PanelLeft /></Button>}
    <Button variant="ghost" size="icon" className="mobile-global-assistant" aria-label="打开助手" onClick={() => { setDrawer(false); setAssistant(true); }}><Sparkles /></Button>
    {drawer && <>
      <Button variant="plain" size="bare" className="shell-veil" aria-label="关闭导航" onClick={() => setDrawer(false)} />
      <Surface tone="sheet" className="shell-drawer app-sidebar">
        <div className="shell-drawer-head">
          <strong>Dovun</strong>
          <CloseIconButton label="关闭导航" onClick={() => setDrawer(false)} />
        </div>
        <nav aria-label="页面">
          {pages.map(item => {
            const Icon = item.icon;
            return <Button key={item.id} variant="row" size="bare" className="sidebar-link" aria-current={item.id === page ? 'page' : undefined} onClick={() => onPage(item.id)}>
              <Icon aria-hidden className="size-4" />
              <span>{item.label}</span>
            </Button>;
          })}
        </nav>
      </Surface>
    </>}
    {assistant && <div className="shell-assistant" aria-label="工作助手">
      <Surface tone="card" className="shell-assistant-card">
        <PanelHeader as="div" nav={{ close: { label: '关闭助手', onClick: () => setAssistant(false) } }}><h2 className="truncate text-base font-semibold">工作助手</h2></PanelHeader>
        <p>右边这个球仍然打开助手。左边不再占一个球。</p>
      </Surface>
    </div>}
  </div>;
}

function Demo() {
  const { theme, setTheme } = useTheme();
  const [page, setPage] = useState<PageId>('today');
  return <main className="shell-page">
    <header className="shell-header">
      <div>
        <p className="m-0 text-xs text-muted-foreground">DOVUN / DESIGN DEMO</p>
        <h1>顶栏与悬浮球</h1>
        <p className="shell-lead">左边是现在的窄屏。右边是同一套顶栏：导航在标题左边，底下只留助手。点「统计」或「资料库」，再往下滚，看标题还在不在。</p>
      </div>
      <div className="shell-header-actions">
        {(['light', 'dark', 'system'] as const).map((mode, index) => <Button key={mode} variant={theme === mode ? 'default' : 'outline'} onClick={() => setTheme(mode)}>{['浅色', '深色', '跟随系统'][index]}</Button>)}
      </div>
    </header>
    <div className="shell-switch" role="group" aria-label="页面">
      {pages.map(item => <Button key={item.id} variant={page === item.id ? 'default' : 'outline'} aria-pressed={page === item.id} onClick={() => setPage(item.id)}>{item.label}</Button>)}
    </div>
    <div className="shell-stage">
      <section className="shell-column">
        <h2>现状</h2>
        <p className="shell-note">{noteFor('current', page)}</p>
        <Phone variant="current" page={page} onPage={setPage} />
      </section>
      <section className="shell-column">
        <h2>方案</h2>
        <p className="shell-note">{noteFor('proposed', page)}</p>
        <Phone variant="proposed" page={page} onPage={setPage} />
      </section>
    </div>
  </main>;
}

if (import.meta.env.DEV) {
  createRoot(document.getElementById('root')!).render(<ThemeProvider attribute="class" defaultTheme="system" storageKey="dovun.shell-chrome-demo.theme" enableSystem disableTransitionOnChange><Demo /></ThemeProvider>);
}
