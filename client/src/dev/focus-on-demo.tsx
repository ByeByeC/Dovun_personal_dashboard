import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, useTheme } from 'next-themes';
import { Pin } from 'lucide-react';
import { Button } from '../components/ui/button';
import { FocusOn, type FocusOnItem } from '../components/ui/focus-on';
import { Surface } from '../components/ui/surface';
import '../index.css';
import './focus-on-demo.css';

// i18n-ignore-file: Chinese design demo, not application UI.
const initialItems: FocusOnItem[] = [
  { id: 'result', text: '面向结果编程', font: 'sans' },
  { id: 'perfect', text: '完美基于存在。', detail: '完美是存在之后的迭代，不是存在之前的门槛。', font: 'serif' },
  { id: 'perspective', text: '切换视角，使用者优先。', font: 'sans' },
];

const labels = {
  expand: '展开',
  collapse: '收起',
  choose: '选择一条作为当前提醒',
  add: '新增',
  edit: '编辑当前',
  delete: '删除',
  deleteTitle: '删除这条提醒？',
  deleteDescription: '删除后将从当前列表移除。',
  save: '完成',
  cancel: '取消',
  shortText: '主句',
  detail: '完整表述',
  detailPlaceholder: '补充一句完整表述（可选）',
  font: '这条的字体',
  fontSans: '无衬线',
  fontSerif: '宋体',
  loadMore: '继续滚动加载更多',
  empty: '还没有提醒，新增一条吧。',
  keyboardHint: 'Esc 取消 · ⌘ / Ctrl + Enter 保存',
};

function Demo() {
  const { theme, setTheme } = useTheme();
  const [items, setItems] = useState(initialItems);
  const [activeId, setActiveId] = useState('perfect');
  const active = items.find(item => item.id === activeId) ?? items[0];

  function fillLongList() {
    const batchId = globalThis.crypto.randomUUID();
    setItems(current => [...current, ...Array.from({ length: Math.max(0, 50 - current.length) }, (_, index) => {
      const number = current.length + index + 1;
      return {
        id: `${batchId}-${index}`,
        text: `长列表提醒 ${String(number).padStart(2, '0')}`,
        detail: index % 5 === 0 ? '只有选中的条目会展开完整表述。' : undefined,
        font: number % 2 === 0 ? 'serif' as const : 'sans' as const,
      };
    })]);
  }

  return <div className="fod-page">
    <header className="fod-header">
      <a href="/focus-on-demo.html" className="fod-brand">dovun<span>/</span><span>交互实验</span></a>
      <div className="fod-theme-actions" aria-label="主题">
        {(['light', 'dark', 'system'] as const).map((mode, index) => <Button key={mode} variant={theme === mode ? 'default' : 'outline'} size="sm" className="pointer-coarse:h-11" onClick={() => setTheme(mode)}>{['浅色', '深色', '跟随系统'][index]}</Button>)}
      </div>
    </header>

    <main className="fod-main">
      <section className="fod-intro">
        <p>PERSONAL / FocusOn</p>
        <h1>留一句话，提醒自己。</h1>
        <span>像置顶备忘录一样固定在原处，平时只看主句，需要时再展开。</span>
      </section>

      <div className="fod-demo-toolbar">
        <span>每条字体独立，列表分批加载</span>
        <Button variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={fillLongList} disabled={items.length >= 50}>生成长列表</Button>
      </div>

      <Surface as="section" tone="card" className="fod-workspace" aria-label="FocusOn 页面方案预览">
        <div className="fod-workspace-header">
          <div><strong>今天</strong><span>把注意力留给重要的事</span></div>
          <span className="fod-demo-badge">方案预览</span>
        </div>
        <div className="fod-workspace-content">
          <FocusOn title="FocusOn" items={items} activeId={activeId} onActiveChange={setActiveId} onItemsChange={setItems} labels={labels} />
          <div className="fod-task-section">
            <div className="fod-section-title"><span>接下来</span><span>3 项</span></div>
            {['确认首页方案', '整理评审反馈', '留 30 分钟做复盘'].map((task, index) => <div className="fod-task" key={task}>
              <span className="fod-task-index">0{index + 1}</span>
              <span>{task}</span>
              <span className="fod-task-meta">{['上午', '下午', '晚间'][index]}</span>
            </div>)}
          </div>
        </div>
      </Surface>
      <p className="fod-interaction-hint">展开后可新增、切换、编辑或删除；字体按每条保存。修改只保留在当前 Demo 页面中。</p>

      <section className="fod-comparison" aria-label="现状与方案对照">
        <Surface tone="card" className="fod-compare-card">
          <div className="fod-compare-heading"><span>现状</span><strong>备忘录式整卡</strong></div>
          <div className="fod-note">
            <div><Pin /><strong>FocusOn</strong></div>
            <p>面向结果编程</p>
            <p>完美是存在之后的迭代，<br />不是存在之前的门槛</p>
            <p>切换视角，使用者优先。</p>
            <hr />
            <p>完美基于存在。</p>
          </div>
          <p className="fod-compare-note">所有内容始终展开，完整，但占据较多页面空间。</p>
        </Surface>
        <Surface tone="card" className="fod-compare-card">
          <div className="fod-compare-heading"><span>方案</span><strong>一行置顶条</strong></div>
          <div className="fod-mini-preview">
            <span>FocusOn</span>
            <strong className={active?.font === 'serif' ? 'focus-on-font-serif' : undefined}>{active?.text ?? '还没有提醒'}</strong>
            <span>展开</span>
          </div>
          <p className="fod-compare-note">主句保持可见，完整表述收进展开层，当前提醒可以随时更换。</p>
        </Surface>
      </section>

      <section className="fod-principles" aria-label="设计要点">
        <div><span>01</span><p><strong>固定位置</strong>每次进入页面，都在同一个地方看到它。</p></div>
        <div><span>02</span><p><strong>先短后长</strong>主句负责提醒，完整表述负责解释。</p></div>
        <div><span>03</span><p><strong>由你切换</strong>当前最需要哪一条，就把哪一条置顶。</p></div>
      </section>
    </main>
  </div>;
}

if (import.meta.env.DEV) {
  createRoot(document.getElementById('root')!).render(<ThemeProvider attribute="class" defaultTheme="light" storageKey="dovun.focus-on-demo.theme" enableSystem disableTransitionOnChange><Demo /></ThemeProvider>);
}
