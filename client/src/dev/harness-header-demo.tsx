import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, useTheme } from 'next-themes';
import { Button } from '../components/ui/button';
import { useMediaQuery } from '../hooks/useMediaQuery';
import '../index.css';
import { statuses, type DemoConfig, type HeaderVariant } from './harness-header-demo-config';
import './harness-header-demo.css';

// i18n-ignore-file: Chinese design demo, not application UI.
// Harness 手机对话页顶栏的对照页。手机顶栏的样式按屏幕宽度生效，在宽屏里画两个「手机框」不会触发，
// 所以现状和方案各放在一个真实宽度的内嵌视口（iframe）里，对话页本体在 harness-header-demo-frame.tsx。

const widths = [390, 360, 320];
const columnTitles: Record<HeaderVariant, string> = { current: '现状', proposed: '方案' };
const notes: Record<HeaderVariant, string> = {
  current: '6 个控件：返回、全局导航、标题右侧的分栏图标、状态点、权限·模型、更多。两个分栏图标是镜像的，「…」里还有「前往会话列表」。',
  proposed: '标题带下拉箭头，点开切会话。状态只在有事时出现，并带文字。「权限·模型」和其他图标是同一种圆底。「…」里没有重复的入口，菜单为空时整个不显示。',
};

function Group({ label, children, scroll = false }: { label: string; children: ReactNode; scroll?: boolean }) {
  return <div className={scroll ? 'hh-group hh-group-scroll' : 'hh-group'} role="group" aria-label={label}><span className="hh-group-label">{label}</span>{children}</div>;
}

function Options<T extends string>({ value, options, onChange }: { value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void }) {
  return options.map(([id, text]) => <Button key={id} size="sm" variant={value === id ? 'default' : 'outline'} aria-pressed={value === id}
    onClick={() => onChange(id)}>{text}</Button>);
}

function Demo() {
  const { theme, setTheme } = useTheme();
  const narrow = useMediaQuery('(max-width: 880px)');
  const [status, setStatus] = useState<DemoConfig['status']>('ready');
  const [title, setTitle] = useState<DemoConfig['title']>('short');
  const [menu, setMenu] = useState<DemoConfig['menu']>('full');
  const [width, setWidth] = useState(390);
  const [only, setOnly] = useState<HeaderVariant>('proposed');
  const frames = useRef<Partial<Record<HeaderVariant, HTMLIFrameElement | null>>>({});
  const shared = useMemo<DemoConfig>(() => ({ variant: 'proposed', status, title, menu, theme: theme === 'light' || theme === 'dark' ? theme : 'system' }), [status, title, menu, theme]);
  // 每次配置变化都推给两个对话页；对话页加载完也会在 onLoad 里收一次。
  useEffect(() => {
    for (const variant of ['current', 'proposed'] as const) {
      frames.current[variant]?.contentWindow?.postMessage({ type: 'hh-config', config: { ...shared, variant } }, window.location.origin);
    }
  }, [shared]);
  const columns: HeaderVariant[] = narrow ? [only] : ['current', 'proposed'];

  return <main className="hh-page">
    <header className="hh-header">
      <div>
        <p className="hh-kicker">DOVUN / DESIGN DEMO</p>
        <h1>Harness 会话顶栏整理</h1>
        <p className="hh-lead">手机上打开一条 Harness 对话时的顶部按钮。两边都是真实组件，可以点：返回、全局导航、点标题切会话、权限·模型、更多。</p>
      </div>
      <Group label="外观"><Options value={theme === 'light' || theme === 'dark' ? theme : 'system'} options={[['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']]} onChange={setTheme} /></Group>
    </header>
    <div className="hh-options">
      <Group label="标题"><Options value={title} options={[['short', '短'], ['long', '长']]} onChange={setTitle} /></Group>
      <Group label="「…」菜单"><Options value={menu} options={[['full', '两项'], ['minimal', '只有项目'], ['none', '为空']]} onChange={setMenu} /></Group>
      <Group label="宽度"><Options value={String(width)} options={widths.map((item) => [String(item), `${item}px`] as const)} onChange={(value) => setWidth(Number(value))} /></Group>
    </div>
    <div className="hh-bar">
      {narrow && <Group label="对照"><Options value={only} options={[['current', '现状'], ['proposed', '方案']]} onChange={setOnly} /></Group>}
      <Group label="状态" scroll><Options value={status} options={statuses.map((item) => [item.id, item.label] as const)} onChange={setStatus} /></Group>
    </div>
    <div className="hh-stage">
      {columns.map((variant) => <section key={variant} className="hh-column" data-variant={variant}>
        <h2>{columnTitles[variant]}</h2>
        <p className="hh-note-text">{notes[variant]}</p>
        <iframe className="hh-frame" title={`Harness 会话顶栏：${columnTitles[variant]}`}
          src={`${import.meta.env.BASE_URL}harness-header-demo-frame.html?variant=${variant}`}
          style={{ width, height: Math.round(width * 844 / 390), maxHeight: narrow ? 'calc(100dvh - 108px)' : undefined }}
          ref={(node) => { frames.current[variant] = node; }}
          onLoad={(event) => event.currentTarget.contentWindow?.postMessage({ type: 'hh-config', config: { ...shared, variant } }, window.location.origin)} />
      </section>)}
    </div>
    <section className="hh-tips">
      <h2>可以试的地方</h2>
      <ul>
        <li>点标题：从右侧出来当前 Harness 的会话，点另一条直接切换，顶栏标题跟着变。</li>
        <li>点返回：离开对话，回到会话列表页。这是它和「点标题」的区别。</li>
        <li>选「待确认」，再点顶栏的状态：会滚到会话里的确认卡片。选「电脑离线」等状态，输入和设置会禁用。</li>
        <li>点「权限·模型」：打开真实的会话设置弹窗。</li>
        <li>宽度选 360px 或 320px，标题选「长」：现状连「待确认」的文字都会被藏掉，方案显示短文字。</li>
        <li>「…」菜单选「为空」：方案里这个按钮整个消失，现状里只剩「前往会话列表」。</li>
      </ul>
    </section>
  </main>;
}

if (import.meta.env.DEV) {
  createRoot(document.getElementById('root')!).render(<ThemeProvider attribute="class" defaultTheme="system" storageKey="dovun.harness-header-demo.theme" enableSystem disableTransitionOnChange><Demo /></ThemeProvider>);
}
