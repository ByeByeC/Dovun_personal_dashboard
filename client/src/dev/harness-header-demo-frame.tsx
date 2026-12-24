import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from 'next-themes';
import i18n from 'i18next';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Ellipsis, FolderOpen, GitBranch, List as ListIcon, PanelLeft, PanelRight } from 'lucide-react';
import '../i18n/index.js';
// 真实组件里的文案走应用的 i18n。这份 demo 的说明是中文，所以不跟随浏览器语言。
void i18n.changeLanguage('zh-CN');
import '../index.css';
// 与 HarnessSessions.tsx 相同的加载顺序：这些样式里有同优先级的手机规则，先后会影响结果。
import '../components/chat/assistant-v2.css';
import '../components/chat/conversation.css';
import '../components/workspace/harness-review.css';
import '../components/workspace/harness-thread-chrome.css';
import '../components/workspace/harness-sessions.css';
import { Button } from '../components/ui/button';
import { NavIconButton } from '../components/ui/nav-buttons';
import { PanelHeader } from '../components/ui/panel-header';
import { Surface } from '../components/ui/surface';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu';
import { ConversationShell, type ConversationHeader } from '../components/chat/ConversationShell';
import { ConversationScroller, type ConversationScrollerHandle } from '../components/chat/ConversationScroller';
import { ChatComposer } from '../components/chat/ChatComposer';
import { MobileNavigationDrawer } from '../components/layout/MobileNavigationDrawer';
import { NavigationDrawerMotion } from '../lib/navigation-drawer-motion';
import { HarnessSettings } from '../components/workspace/HarnessSettings';
import { HarnessApprovalRequest } from '../components/workspace/HarnessRunControls';
import { HarnessStatusPill, type HarnessStatusTone } from '../components/workspace/HarnessThreadChrome';
import { HarnessTimeline } from '../components/workspace/HarnessTimeline';
import type { HarnessApproval, HarnessSettingsChange, HarnessSettingsView, HarnessView } from '../../../server/src/node-agent/harness-protocol.js';
import { readConfig, type DemoConfig, type HeaderStatus } from './harness-header-demo-config';
import './harness-header-demo.css';

// i18n-ignore-file: Chinese design demo, not application UI.
// 隔离的设计 Demo：不启动应用、不调接口、不写用户偏好，数据都是文件里的样例。
// Harness 手机对话页的顶栏。现状照 HarnessSessions.tsx 里 HarnessDetail 的头部逐项还原，用同一批真实组件；
// 方案是 2026-12-23 和 Codex 两轮讨论定下的排列。

const name = 'Codex';
const project = 'work-with-agent';
const computer = 'MacBook Pro';
const shortTitle = '过一下今天的安排';
const longTitle = '过一下今天和这周的安排，并把订单列表空状态的修复合并进主干';
const sessions = [
  { id: 's1', title: shortTitle, project, computer },
  { id: 's2', title: '订单列表空状态修复', project, computer },
  { id: 's3', title: '支付页交互检查', project: 'shop-web', computer: 'Mac mini' },
  { id: 's4', title: '整理本周会议纪要', project: 'notes', computer },
  { id: 's5', title: '给统计页加分析横幅', project, computer },
];
const pages = ['今天', '规划', '资料库', '学习', '统计', 'Harness 会话', '设置'];

const statusMeta: Record<HeaderStatus, { tone: HarnessStatusTone; label: string; short: string }> = {
  ready: { tone: 'ready', label: 'harness.status.ready', short: '' },
  attention: { tone: 'attention', label: 'harness.waitingApproval', short: '待确认' },
  running: { tone: 'running', label: 'harness.turn.inProgress', short: '执行中' },
  offline: { tone: 'offline', label: 'harness.status.offline', short: '离线' },
  creating: { tone: 'muted', label: 'harness.status.creating', short: '启动中' },
  failed: { tone: 'muted', label: 'harness.status.failed', short: '失败' },
  reconnecting: { tone: 'muted', label: 'harness.status.reconnecting', short: '同步中' },
  unavailable: { tone: 'muted', label: 'harness.status.unavailable', short: '不可用' },
};

const doneTurns: NonNullable<HarnessView['turns']> = [{ id: 't1', status: 'completed' }, { id: 't2', status: 'completed' }];
const sampleTools: NonNullable<HarnessView['tools']> = [
  { id: 'tool1', turnId: 't1', kind: 'command', status: 'completed', title: 'npm run test -- silent', exitCode: 0, output: '58 passed (3.2s)' },
  { id: 'tool2', turnId: 't1', kind: 'fileChange', status: 'completed', title: '修改 2 个文件',
    files: ['client/src/pages/orders/OrdersEmpty.tsx', 'client/src/pages/orders/orders.test.tsx'],
    diffs: [{ path: 'client/src/pages/orders/OrdersEmpty.tsx', added: 12, removed: 3, truncated: false,
      patch: '@@ -18,7 +18,16 @@\n-暂无数据\n+还没有订单\n+创建第一笔订单' }] },
];
const sampleApproval: HarnessApproval = {
  id: 'ap1', turnId: 't3', kind: 'command', details: 'npm run test:e2e -- orders', canAccept: true,
  options: [{ id: 'once', scope: 'once' }, { id: 'session', scope: 'session' }, { id: 'deny', scope: 'deny' }],
};

function viewFor(status: HeaderStatus): HarnessView {
  const base: HarnessView = {
    messages: [
      { id: 'm1', turnId: 't1', role: 'user', text: '过一下今天的安排，顺便看看订单列表那边的进度。' },
      { id: 'm2', turnId: 't1', role: 'assistant', phase: 'final_answer', text: '今天需要你决定的有三件：\n\n1. 订单列表空状态的修复要不要今天合并\n2. 周报放在下午还是晚上写\n3. 统计页的分析横幅选哪个方案\n\n另外，本周的会议纪要我已经整理好，放在资料库里了。' },
      { id: 'm3', turnId: 't2', role: 'user', text: '空状态下的文案再短一点。' },
      { id: 'm4', turnId: 't2', role: 'assistant', phase: 'final_answer', text: '已改好，现在只保留一句提示和一个按钮。\n\n```\n还没有订单\n创建第一笔订单\n```' },
    ],
    turn: null, approvals: [], error: null, turns: doneTurns, tools: sampleTools,
  };
  const liveTurns: NonNullable<HarnessView['turns']> = [...doneTurns, { id: 't3', status: 'inProgress' }];
  if (status === 'running') return { ...base, turn: liveTurns[2], turns: liveTurns,
    messages: [...base.messages,
      { id: 'm5', turnId: 't3', role: 'user', text: '再把按钮往上挪一点，和提示文案靠近些。' },
      { id: 'm6', turnId: 't3', role: 'assistant', phase: 'partial_answer', text: '好的，我先看一下当前的间距。', streaming: true }],
    tools: [...sampleTools, { id: 'tool3', turnId: 't3', kind: 'fileChange', status: 'running', title: '编辑 OrdersEmpty.tsx' }] };
  if (status === 'attention') return { ...base, turn: liveTurns[2], turns: liveTurns, approvals: [sampleApproval],
    messages: [...base.messages, { id: 'm5', turnId: 't3', role: 'user', text: '跑一下订单页的端到端测试。' }],
    tools: [...sampleTools, { id: 'tool3', turnId: 't3', kind: 'command', status: 'running', title: 'npm run test:e2e -- orders' }] };
  return base;
}

const sampleSettings: HarnessSettingsView = {
  model: 'codex', effort: 'medium', mode: 'default', permission: 'workspace', revision: 3,
  models: [
    { id: 'codex', label: 'Codex', defaultEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'codex-mini', label: 'Codex Mini', defaultEffort: null, efforts: ['low', 'medium', 'high'] },
  ],
  planAvailable: true, catalogAvailable: true,
  approvalPolicies: ['on-request', 'untrusted', 'never'], sandboxChoices: ['readOnly', 'workspace', 'fullAccess'],
};

function Frame() {
  const { t } = useTranslation('workspace');
  const [config, setConfig] = useState<DemoConfig>(() => readConfig(new URLSearchParams(window.location.search).get('variant') === 'current' ? 'current' : 'proposed'));
  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; config?: DemoConfig } | null;
      if (data?.type === 'hh-config' && data.config) setConfig(data.config);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const { variant, status } = config;
  const meta = statusMeta[status];
  const [active, setActive] = useState('s1');
  const activeSession = sessions.find((item) => item.id === active) ?? sessions[0];
  const title = active === 's1' && config.title === 'long' ? longTitle : activeSession.title;
  const view = useMemo(() => viewFor(status), [status]);
  const running = status === 'running' || status === 'attention';
  const offline = status === 'offline' || status === 'unavailable' || status === 'failed';
  const [settings, setSettings] = useState(sampleSettings);
  const [draft, setDraft] = useState('');
  const [scrolled, setScrolled] = useState(false);
  const [screen, setScreen] = useState<'thread' | 'list'>('thread');
  const [drawer, setDrawer] = useState<'left' | 'right' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [globalMotion] = useState(() => new NavigationDrawerMotion('left'));
  const [contextMotion] = useState(() => new NavigationDrawerMotion('right'));
  const rootRef = useRef<HTMLDivElement>(null);
  const scroller = useRef<ConversationScrollerHandle>(null);
  const noticeTimer = useRef(0);
  globalMotion.onClosed = () => setDrawer((side) => side === 'left' ? null : side);
  contextMotion.onClosed = () => setDrawer((side) => side === 'right' ? null : side);

  function note(text: string) {
    setNotice(text);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 1800);
  }
  const openGlobal = () => { if (!drawer) { globalMotion.prepareOpen(); setDrawer('left'); } };
  const openContext = () => { if (!drawer) { contextMotion.prepareOpen(); setDrawer('right'); } };
  // 与 HarnessDetail.jumpToApproval 相同：滚到第一张确认卡片，聚焦它的第一个按钮并短暂描边。
  function jumpToApproval() {
    const card = rootRef.current?.querySelector<HTMLElement>('[data-harness-approval]');
    if (!card) return;
    card.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    card.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true });
    card.dataset.highlight = '';
    window.setTimeout(() => { delete card.dataset.highlight; }, 1200);
  }
  const focusTitle = (event: Event) => {
    const trigger = rootRef.current?.querySelector<HTMLButtonElement>('[data-context-trigger]');
    if (trigger) { event.preventDefault(); trigger.focus({ preventScroll: true }); }
  };
  function openSession(id: string) {
    setActive(id);
    setScreen('thread');
    contextMotion.close();
  }
  const rows = <Surface tone="sheet" className="workspace-rows">{sessions.map((item) => {
    const selected = item.id === active;
    const metaText = `${item.project} · ${item.computer}`;
    return <div key={item.id} className="harness-session-row" data-session-id={item.id} data-selected={selected || undefined}>
      <Button type="button" variant="row" size="bare" className="workspace-row harness-session-row-open" title={`${item.title}\n${metaText}`}
        aria-current={selected ? 'page' : undefined} data-selected={selected || undefined} onClick={() => openSession(item.id)}>
        <span className="harness-session-row-main">
          <span className="harness-session-row-line"><span className="harness-session-row-title">{item.title}</span></span>
          <span className="harness-session-row-line harness-session-row-sub"><span className="harness-session-row-meta">{metaText}</span></span>
        </span>
      </Button>
    </div>;
  })}</Surface>;
  const pageRows = <Surface tone="sheet" className="workspace-rows">{pages.map((page) => <Button key={page} variant="row" size="bare"
    className="workspace-row flex min-h-11 w-full items-center px-3" aria-current={page === 'Harness 会话' ? 'page' : undefined}
    onClick={() => globalMotion.close()}><span className="truncate">{page}</span></Button>)}</Surface>;

  const menuItems: ('project' | 'source')[] = config.menu === 'none' ? [] : config.menu === 'minimal' ? ['project'] : ['project', 'source'];
  const moreMenu = (items: ('list' | 'project' | 'source')[]) => items.length > 0 && <DropdownMenu>
    <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon-sm" data-testid="harness-more-actions" aria-label={t('harness.sessionActions')} title={t('harness.sessionActions')}><Ellipsis /></Button></DropdownMenuTrigger>
    <DropdownMenuContent data-assistant-floating align="end">
      {items.includes('list') && <DropdownMenuItem onSelect={() => setScreen('list')}><ListIcon />{t('harness.recent.listFallback')}</DropdownMenuItem>}
      {items.includes('project') && <DropdownMenuItem onSelect={() => note('这里会打开项目选择（示例）')}><FolderOpen />{t('harness.chatProject', { project })}</DropdownMenuItem>}
      {items.includes('source') && <DropdownMenuItem onSelect={() => note('这里会打开来源会话（示例）')}><GitBranch />{t('harness.sourceSession')}</DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>;
  const settingsTrigger = (iconButton: boolean) => <HarnessSettings trigger="pill" iconButton={iconButton} settings={settings} harness="codex"
    disabled={offline} saving={false} error={null}
    onChange={(changes: HarnessSettingsChange) => setSettings((current) => ({ ...current, ...changes, revision: current.revision + 1 }))} />;
  const metaLine = <p className="assistant-v2-meta truncate" title={computer}>{name} · {project} · {computer}</p>;

  // 现状：HarnessSessions.tsx HarnessDetail 的头部，layout 为 single（手机）时的结构。
  const headerCurrent: ConversationHeader = {
    nav: { back: { onClick: () => setScreen('list'), label: t('harness.back'), className: 'harness-thread-back' },
      extra: <NavIconButton className="harness-thread-global" label={t('app:shell.mainNav')} icon={<PanelLeft />} onClick={openGlobal} /> },
    title: <>
      <Button type="button" variant="ghost" size="bare" className="harness-thread-title" data-context-trigger=""
        title={title} aria-label={t('harness.contextSessions')} aria-haspopup="dialog" aria-expanded={drawer === 'right'} onClick={openContext}>
        <h2 className="flex min-w-0 items-center gap-1"><span className="truncate">{title}</span><PanelRight className="size-4 shrink-0" aria-hidden="true" /></h2>
      </Button>
      {metaLine}
    </>,
    actions: <div className="harness-thread-pills" data-action-group="plain">
      <HarnessStatusPill tone={meta.tone} label={t(meta.label)} onClick={meta.tone === 'attention' ? jumpToApproval : undefined} />
      {settingsTrigger(false)}
      {moreMenu(['list', ...menuItems])}
    </div>,
  };
  // 方案：标题带下拉箭头；状态只在不是「已连接」时出现并带文字；设置是圆底图标按钮；「…」有内容才显示。
  const headerProposed: ConversationHeader = {
    nav: headerCurrent.nav,
    title: <>
      <Button type="button" variant="ghost" size="bare" className="harness-thread-title" data-context-trigger=""
        title={title} aria-label={t('harness.contextSessions')} aria-haspopup="dialog" aria-expanded={drawer === 'right'} onClick={openContext}>
        <h2 className="flex min-w-0 items-center gap-1"><span className="truncate">{title}</span><ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /></h2>
      </Button>
      {metaLine}
    </>,
    actions: <div className="harness-thread-pills" data-action-group="plain">
      <HarnessStatusPill tone={meta.tone} label={t(meta.label)} shortLabel={meta.short} onClick={meta.tone === 'attention' ? jumpToApproval : undefined} />
      {settingsTrigger(true)}
      {moreMenu(menuItems)}
    </div>,
  };
  const header = variant === 'current' ? headerCurrent : headerProposed;

  const listScreen = <section className="harness-list-pane min-h-0">
    <PanelHeader className="harness-list-header px-3" nav={{ back: { label: t('harness.chooseHarness'), onClick: () => note('这里会回到 Harness 选择（示例）') },
      extra: <NavIconButton label={t('app:shell.mainNav')} icon={<PanelLeft />} onClick={openGlobal} /> }}>
      <h1 className="truncate text-[15px] font-semibold">{name}</h1>
    </PanelHeader>
    <div className="harness-list-scroll">{rows}</div>
  </section>;

  return <ThemeProvider attribute="class" enableSystem defaultTheme="system" storageKey="dovun.harness-header-demo.frame" disableTransitionOnChange
    forcedTheme={config.theme === 'system' ? undefined : config.theme}>
    <div className="dovun-workspace hh-workspace">
      <main className="dovun-main app-main hh-main">
        <section className="harness-workspace h-full min-h-0">
          <div className="harness-workspace-panes" data-session-open="true" data-layout="single" data-testid="harness-workspace">
            {screen === 'list' ? listScreen : <div ref={rootRef} className="harness-detail-pane min-h-0 min-w-0">
              <ConversationShell as="section" className="harness-thread overflow-hidden" presentation="direct" scrolled={scrolled}
                aria-label={t('harness.detail')} data-mobile-composer="" data-session-id={active} header={header}
                composer={<ChatComposer input={draft} onChange={setDraft} maxLength={24_000} busy={running} submitMode="merged" arrangement="mobile"
                  actionsDisabled={offline} sendDisabled={offline} listenForAssistantFocus={false}
                  labels={{ input: t('harness.draft'), send: t('harness.send'), stop: t('harness.interrupt') }}
                  placeholder={t('harness.placeholder', { harness: name })}
                  onSend={(event) => { event.preventDefault(); if (!draft.trim()) return; note('这里会把消息发给 Codex（示例）'); setDraft(''); }}
                  onStop={running ? () => note('这里会请求打断（示例）') : undefined} />}
                overlays={<p role="status" className="hh-toast" data-show={notice ? '' : undefined}>{notice}</p>}>
                <ConversationScroller ref={scroller} followKey={[view, active]} onScrolledChange={setScrolled}>
                  <HarnessTimeline view={view} name={name} sessionId={active} compact
                    approvalControls={status === 'attention' ? <HarnessApprovalRequest request={sampleApproval} harnessName={name} provider="codex" disabled={false}
                      act={() => note('这里会把这个决定发回电脑（示例）')} /> : undefined} />
                </ConversationScroller>
              </ConversationShell>
            </div>}
            {drawer === 'left' && <MobileNavigationDrawer title={t('app:shell.mainNav')} motion={globalMotion}>
              <PanelHeader className="harness-list-header px-3" nav={{ close: { label: '关闭导航', onClick: () => globalMotion.close() } }}>
                <h2 className="truncate text-[15px] font-semibold">Dovun</h2>
              </PanelHeader>
              <div className="harness-list-scroll">{pageRows}</div>
            </MobileNavigationDrawer>}
            {drawer === 'right' && <MobileNavigationDrawer title={t('harness.contextSessions')} motion={contextMotion} onCloseAutoFocus={focusTitle}>
              <aside className="harness-list-pane min-h-0 min-w-0" aria-label={t('harness.sessionList')}>
                <PanelHeader className="harness-list-header px-3" nav={{ back: { label: t('harness.chooseHarness'), onClick: () => note('这里会回到 Harness 选择（示例）') },
                  close: { label: t('harness.closePanel'), onClick: () => contextMotion.close() } }}>
                  <h2 className="truncate text-[15px] font-semibold">{name}</h2>
                </PanelHeader>
                <div className="harness-list-scroll">{rows}</div>
              </aside>
            </MobileNavigationDrawer>}
          </div>
        </section>
      </main>
    </div>
  </ThemeProvider>;
}

const mount = document.getElementById('harness-header-frame');
if (import.meta.env.DEV && mount) createRoot(mount).render(<Frame />);
