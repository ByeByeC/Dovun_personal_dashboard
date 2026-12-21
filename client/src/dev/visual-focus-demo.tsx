import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, useTheme } from 'next-themes';
import {
  BarChart3,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  FileText,
  Inbox,
  Monitor,
  Moon,
  Play,
  Plus,
  RotateCcw,
  Search,
  Square,
  Sun,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Checkbox } from '../components/ui/checkbox';
import { Disclosure, DisclosureTrigger } from '../components/ui/disclosure';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { PanelHeader } from '../components/ui/panel-header';
import { Surface } from '../components/ui/surface';
import '../index.css';
import './visual-focus-demo.css';

// Isolated visual fixture: no app bootstrap, API calls, migrations or preference writes.
// i18n-ignore-file: Chinese design demo, not application UI.
// 页面焦点对照 Demo：使用真实公共组件，所有数据与交互都只存在于当前页面内。

type PageKey = 'today' | 'plan' | 'stats' | 'context';
type Variant = 'before' | 'after';
type Viewport = 'desktop' | 'mobile';

const PAGE_COPY: Record<PageKey, {
  label: string;
  title: string;
  description: string;
  before: string;
  after: string;
  focus: string;
  action: string;
  retreat: string;
}> = {
  today: {
    label: '今天',
    title: '先回答「现在做什么」',
    description: '把任务列表变成明确的下一步，而不是让标题、按钮和每一条任务同时争夺注意力。',
    before: '标题与任务同权重，逾期信息藏在列表里。',
    after: '逾期与下一项被提前，其余任务安静退后。',
    focus: '现在先做的一项任务',
    action: '开始专注',
    retreat: '完成项与快速记录',
  },
  plan: {
    label: '规划',
    title: '先看到今天，再安排未来',
    description: '日期、视图和网格都是工具；真正的主角是下一项安排，以及它与此刻的关系。',
    before: '所有日期与网格线同等醒目，待安排长期展开。',
    after: '当前时间与下一项安排优先，次级队列收起。',
    focus: '今天的下一项安排',
    action: '切换日期与视图',
    retreat: '未来日期与待安排队列',
  },
  stats: {
    label: '统计',
    title: '先给结论，再看数字',
    description: '不让六个指标和一张空图表抢在第一句答案之前；细节仍在，但按需展开。',
    before: '六个 KPI 同权重，数据不足也保留大图表框。',
    after: '一句结论、三个主指标，其余信息渐进披露。',
    focus: '本周完成节奏的结论',
    action: '切换统计范围',
    retreat: '次级指标与空态容器',
  },
  context: {
    label: '工作上下文',
    title: '让当前进展占满注意力',
    description: '没有待确认事项时，右栏就应该退场；空间留给正在推进的工作，而不是留给零。',
    before: '待确认为零仍占据固定侧栏，进展被压缩。',
    after: '零待确认收成状态摘要，有待确认才恢复双栏。',
    focus: '当前进展与相关资料',
    action: '搜索、筛选与切换清单',
    retreat: '空侧栏与长期教学',
  },
};

function PageTitle({ eyebrow, title, before = false }: { eyebrow: string; title: string; before?: boolean }) {
  return <div className="vfd-title-block">
    <span className="vfd-page-eyebrow">{eyebrow}</span>
    <h2 className={before ? 'vfd-page-title vfd-page-title-before' : 'vfd-page-title'}>{title}</h2>
  </div>;
}

function Stage({ page, variant, viewport, children }: {
  page: PageKey;
  variant: Variant;
  viewport: Viewport;
  children: ReactNode;
}) {
  const copy = PAGE_COPY[page];
  return <section className="vfd-stage" data-variant={variant} aria-label={`${copy.label} · ${variant === 'before' ? '现状' : '优化'}`}>
    <div className="vfd-stage-heading">
      <div className="vfd-stage-label">
        <Badge variant={variant === 'after' ? 'default' : 'secondary'}>{variant === 'before' ? '现状' : '优化'}</Badge>
        <span>{variant === 'before' ? '信息同时出现' : '首屏先给答案'}</span>
      </div>
      <p>{variant === 'before' ? copy.before : copy.after}</p>
    </div>
    <Surface
      tone="panel"
      className="vfd-screen"
      data-testid={`${page}-${variant}`}
      data-viewport={viewport}
    >
      {children}
    </Surface>
  </section>;
}

function Comparison({ children }: { children: ReactNode }) {
  return <div className="vfd-comparison">{children}</div>;
}

type DemoTask = {
  id: string;
  title: string;
  meta: string;
  overdue?: boolean;
  done?: boolean;
};

const INITIAL_TASKS: DemoTask[] = [
  { id: 'hierarchy', title: '确认首页信息层级', meta: '昨天 18:00 · 首页改版', overdue: true },
  { id: 'review', title: '整理设计走查结论', meta: '今天 11:30 · 设计' },
  { id: 'iteration', title: '同步本周迭代计划', meta: '今天 16:00 · 协作' },
  { id: 'notes', title: '归档上周会议纪要', meta: '已完成 · 昨天', done: true },
];

function TaskRow({ task, onToggle, emphasized = false }: {
  task: DemoTask;
  onToggle: () => void;
  emphasized?: boolean;
}) {
  return <div className={emphasized ? 'vfd-task-row vfd-task-row-focus' : 'vfd-task-row'}>
    <label>
      <Checkbox
        shape="round"
        checked={Boolean(task.done)}
        onChange={onToggle}
        aria-label={`${task.done ? '恢复' : '完成'}任务：${task.title}`}
      />
      <span className="vfd-task-copy">
        <span className="vfd-task-title">{task.title}</span>
        <span className={task.overdue && !task.done ? 'vfd-task-meta vfd-overdue' : 'vfd-task-meta'}>{task.meta}</span>
      </span>
    </label>
    {task.overdue && !task.done && <span className="vfd-overdue-label">已逾期</span>}
  </div>;
}

function TodayView({ variant, tasks, draft, focusing, focusSeconds, onDraft, onAdd, onToggle, onFocus }: {
  variant: Variant;
  tasks: DemoTask[];
  draft: string;
  focusing: boolean;
  focusSeconds: number;
  onDraft: (value: string) => void;
  onAdd: (event: FormEvent) => void;
  onToggle: (id: string) => void;
  onFocus: () => void;
}) {
  const inputId = useId();
  const focusTask = tasks.find((task) => !task.done);
  const laterTasks = tasks.filter((task) => !task.done && task.id !== focusTask?.id);
  const doneTasks = tasks.filter((task) => task.done);
  const active = tasks.filter((task) => !task.done);
  const overdue = active.filter((task) => task.overdue).length;
  const time = `${String(Math.floor(focusSeconds / 60)).padStart(2, '0')}:${String(focusSeconds % 60).padStart(2, '0')}`;

  const quickCapture = <form className="vfd-quick-capture" onSubmit={onAdd}>
    <Input
      id={inputId}
      value={draft}
      onChange={(event) => onDraft(event.target.value)}
      placeholder="快速记录一项任务…"
      aria-label="快速记录任务"
    />
    <Button type="submit" size="icon" variant="ghost" aria-label="添加样例任务" title="添加样例任务" disabled={!draft.trim()}>
      <Plus />
    </Button>
  </form>;

  if (variant === 'before') {
    return <div className="vfd-app-page vfd-before-page">
      <PanelHeader as="div" className="vfd-page-heading" actions={<Button size="sm" onClick={() => document.getElementById(inputId)?.focus()}><Plus />新建任务</Button>}>
        <PageTitle before eyebrow="12 月 22 日 · 周二" title="今天" />
      </PanelHeader>
      {quickCapture}
      <section className="vfd-task-section" aria-label="今天的全部任务">
        <div className="vfd-section-caption"><span>任务</span><span>{active.length} 项未完成</span></div>
        <div className="vfd-task-list">
          {tasks.map((task) => <TaskRow key={task.id} task={task} onToggle={() => onToggle(task.id)} />)}
        </div>
      </section>
      <p className="vfd-before-note">每一项看起来都很重要，因此很难判断应该先做什么。</p>
    </div>;
  }

  return <div className="vfd-app-page vfd-after-page">
    <PanelHeader as="div" className="vfd-page-heading">
      <PageTitle eyebrow="12 月 22 日 · 周二" title="今天" />
    </PanelHeader>
    <div className="vfd-day-summary" aria-live="polite">
      <span className={overdue ? 'vfd-summary-dot vfd-summary-dot-alert' : 'vfd-summary-dot'} />
      <strong>{overdue} 项逾期</strong><span>·</span><span>{active.length} 项今天</span>
      <span className="vfd-summary-end">先完成一项，再向下推进</span>
    </div>

    {focusTask ? <section className="vfd-now-focus" aria-labelledby={`${inputId}-focus`}>
      <div className="vfd-focus-kicker"><Clock3 />现在先做</div>
      <TaskRow task={focusTask} emphasized onToggle={() => onToggle(focusTask.id)} />
      <div className="vfd-focus-footer">
        <Button size="sm" onClick={onFocus} variant={focusing ? 'secondary' : 'default'}>
          {focusing ? <Square /> : <Play />}{focusing ? '结束专注' : '开始专注'}
        </Button>
        <span className="vfd-focus-status" aria-live="polite">{focusing ? `专注中 · ${time}` : '建议专注 25 分钟'}</span>
      </div>
    </section> : <div className="vfd-compact-empty"><CheckCircle2 /><div><strong>今天的任务已完成</strong><span>可以记录下一步，或留一点空白。</span></div></div>}

    {laterTasks.length > 0 && <section className="vfd-task-section" aria-label="接下来的任务">
      <div className="vfd-section-caption"><span>接下来</span><span>{laterTasks.length} 项</span></div>
      <div className="vfd-task-list">
        {laterTasks.map((task) => <TaskRow key={task.id} task={task} onToggle={() => onToggle(task.id)} />)}
      </div>
    </section>}

    {doneTasks.length > 0 && <Disclosure className="disclosure vfd-completed">
      <DisclosureTrigger>已完成 · {doneTasks.length}</DisclosureTrigger>
      <div className="vfd-task-list">
        {doneTasks.map((task) => <TaskRow key={task.id} task={task} onToggle={() => onToggle(task.id)} />)}
      </div>
    </Disclosure>}

    <div className="vfd-capture-wrap">
      <span className="vfd-capture-label">想到了，就先记下来</span>
      {quickCapture}
    </div>
  </div>;
}

function TodayPair({ viewport }: { viewport: Viewport }) {
  const [tasks, setTasks] = useState(INITIAL_TASKS);
  const [draft, setDraft] = useState('');
  const [focusing, setFocusing] = useState(false);
  const [focusSeconds, setFocusSeconds] = useState(0);

  useEffect(() => {
    if (!focusing) return;
    const timer = window.setInterval(() => setFocusSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [focusing]);

  const onAdd = (event: FormEvent) => {
    event.preventDefault();
    const title = draft.trim();
    if (!title) return;
    setTasks((items) => [...items, { id: `sample-${Date.now()}`, title, meta: '今天 · 刚刚记录' }]);
    setDraft('');
  };
  const onToggle = (id: string) => setTasks((items) => items.map((task) => task.id === id ? { ...task, done: !task.done, meta: !task.done ? '已完成 · 刚刚' : '今天 · 刚刚恢复' } : task));
  const onFocus = () => {
    if (!focusing) setFocusSeconds(0);
    setFocusing((value) => !value);
  };

  return <Comparison>
    {(['before', 'after'] as const).map((variant) => <Stage key={variant} page="today" variant={variant} viewport={viewport}>
      <TodayView
        variant={variant}
        tasks={tasks}
        draft={draft}
        focusing={focusing}
        focusSeconds={focusSeconds}
        onDraft={setDraft}
        onAdd={onAdd}
        onToggle={onToggle}
        onFocus={onFocus}
      />
    </Stage>)}
  </Comparison>;
}

type PlanView = 'day' | 'week' | 'month';
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const BASE_DAY = 22;

function dateForOffset(offset: number) {
  return new Date(2026, 11, BASE_DAY + offset);
}

function dateCopy(offset: number) {
  const date = dateForOffset(offset);
  const weekday = date.getDay() === 0 ? '日' : WEEKDAYS[date.getDay() - 1];
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 · 周${weekday}`;
}

function PlannerControls({ view, onView, onPrevious, onToday, onNext, compact = false }: {
  view: PlanView;
  onView: (view: PlanView) => void;
  onPrevious: () => void;
  onToday: () => void;
  onNext: () => void;
  compact?: boolean;
}) {
  return <div className={compact ? 'vfd-planner-controls vfd-planner-controls-compact' : 'vfd-planner-controls'}>
    <div className="vfd-date-actions">
      <Button variant="ghost" size="icon-sm" onClick={onPrevious} aria-label="前一天" title="前一天"><ChevronLeft /></Button>
      <Button variant="ghost" size="sm" onClick={onToday}>回到今天</Button>
      <Button variant="ghost" size="icon-sm" onClick={onNext} aria-label="后一天" title="后一天"><ChevronRight /></Button>
    </div>
    <div className="vfd-segmented" aria-label="规划视图">
      {(['day', 'week', 'month'] as const).map((item, index) => <Button
        key={item}
        variant="tab"
        size="sm"
        aria-pressed={view === item}
        onClick={() => onView(item)}
      >{['日', '周', '月'][index]}</Button>)}
    </div>
  </div>;
}

function WeekStrip({ selectedOffset, after }: { selectedOffset: number; after?: boolean }) {
  return <div className={after ? 'vfd-week-strip vfd-week-strip-after' : 'vfd-week-strip'} aria-label="本周日期">
    {WEEKDAYS.map((weekday, index) => {
      const offset = index - 1;
      const selected = offset === selectedOffset;
      return <div key={weekday} className={selected ? 'vfd-week-day vfd-selected-day' : 'vfd-week-day'} aria-current={selected ? 'date' : undefined}>
        <span>周{weekday}</span>
        <strong>{21 + index}</strong>
        {after && offset === 0 && <span className="vfd-today-dot" />}
      </div>;
    })}
  </div>;
}

function Backlog({ variant }: { variant: Variant }) {
  const [open, setOpen] = useState(variant === 'before');
  const [items, setItems] = useState(['整理用户访谈摘录', '补充发布检查清单', '回复设计评审意见']);
  return <Disclosure className="disclosure vfd-backlog" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <DisclosureTrigger><Inbox /><span>待安排</span><span className="vfd-backlog-count">{items.length}</span></DisclosureTrigger>
    <div className="vfd-backlog-list" aria-live="polite">
      {items.map((item) => <div key={item}><span>{item}</span><Button variant="ghost" size="xs" onClick={() => setItems((current) => current.filter((value) => value !== item))}>安排</Button></div>)}
      {items.length === 0 && <div><span>待安排已清空</span></div>}
    </div>
  </Disclosure>;
}

function BeforeSchedule({ view, selectedOffset }: { view: PlanView; selectedOffset: number }) {
  if (view === 'month') return <MonthGrid selectedOffset={selectedOffset} before />;
  if (view === 'day') return <DayAgenda selectedOffset={selectedOffset} before />;
  const times = ['09:00', '10:30', '13:00', '15:30'];
  return <div className="vfd-before-week-grid" aria-label="本周日程网格">
    <span className="vfd-grid-corner" />
    {WEEKDAYS.map((day) => <span className="vfd-grid-day" key={day}>{day}</span>)}
    {times.flatMap((time, timeIndex) => [
      <span className="vfd-grid-time" key={`${time}-label`}>{time}</span>,
      ...WEEKDAYS.map((day, dayIndex) => <div className="vfd-grid-cell" key={`${time}-${day}`}>
        {dayIndex === 1 && timeIndex === 1 && <span className="vfd-grid-event">视觉方案评审</span>}
        {dayIndex === 3 && timeIndex === 2 && <span className="vfd-grid-event vfd-grid-event-muted">发布走查</span>}
        {dayIndex === 4 && timeIndex === 0 && <span className="vfd-grid-event vfd-grid-event-muted">周报</span>}
      </div>),
    ])}
  </div>;
}

function DayAgenda({ selectedOffset, before = false }: { selectedOffset: number; before?: boolean }) {
  const title = selectedOffset === 0 ? '视觉方案评审' : '整理用户反馈';
  const rows = [
    { time: '09:00', title: '晨间整理', meta: '09:00–09:30', muted: true },
    { time: '10:30', title, meta: '10:30–11:15 · 讨论室', current: selectedOffset === 0 },
    { time: '13:00', title: '', meta: '', empty: true },
    { time: '15:30', title: '发布前走查', meta: '15:30–16:00 · 工作台', muted: true },
  ];
  return <div className={before ? 'vfd-day-agenda vfd-day-agenda-before' : 'vfd-day-agenda'} aria-label="当日安排">
    {rows.map((row) => <div className="vfd-agenda-row" key={row.time}>
      <time>{row.time}</time>
      <div className={row.current ? 'vfd-agenda-content vfd-agenda-current' : 'vfd-agenda-content'}>
        {row.empty ? <span className="vfd-agenda-empty">留白</span> : <>
          <strong>{row.title}</strong><span>{row.meta}</span>
          {row.current && !before && <Badge variant="secondary">下一项</Badge>}
        </>}
      </div>
    </div>)}
  </div>;
}

function AfterWeek({ selectedOffset }: { selectedOffset: number }) {
  return <div className="vfd-after-week" aria-label="本周安排概览">
    {WEEKDAYS.map((day, index) => {
      const offset = index - 1;
      return <div className={offset === selectedOffset ? 'vfd-after-week-day vfd-selected-day' : 'vfd-after-week-day'} key={day}>
        <div><span>周{day}</span><strong>{21 + index}</strong></div>
        {index === 1 && <span className="vfd-week-event vfd-week-event-primary">10:30<br />方案评审</span>}
        {index === 3 && <span className="vfd-week-event">15:30<br />发布走查</span>}
        {index === 4 && <span className="vfd-week-event">09:00<br />周报</span>}
      </div>;
    })}
  </div>;
}

function MonthGrid({ selectedOffset, before = false }: { selectedOffset: number; before?: boolean }) {
  const selectedDay = BASE_DAY + selectedOffset;
  return <div className={before ? 'vfd-month-grid vfd-month-grid-before' : 'vfd-month-grid'} aria-label="十二月日程概览">
    {WEEKDAYS.map((day) => <span className="vfd-month-weekday" key={day}>{day}</span>)}
    {Array.from({ length: 35 }, (_, index) => {
      const day = index - 1;
      if (day < 1 || day > 31) return <span className="vfd-month-day vfd-month-empty" key={index} />;
      const hasEvent = [3, 8, 15, 22, 29].includes(day);
      return <div className={day === selectedDay ? 'vfd-month-day vfd-selected-day' : 'vfd-month-day'} key={index}>
        <span>{day}</span>{hasEvent && <span className="vfd-month-event" />}
      </div>;
    })}
  </div>;
}

function PlannerView({ variant, offset, view, onOffset, onView }: {
  variant: Variant;
  offset: number;
  view: PlanView;
  onOffset: (offset: number) => void;
  onView: (view: PlanView) => void;
}) {
  const controls = <PlannerControls
    view={view}
    onView={onView}
    onPrevious={() => onOffset(offset - 1)}
    onToday={() => onOffset(0)}
    onNext={() => onOffset(offset + 1)}
    compact={variant === 'after'}
  />;

  if (variant === 'before') {
    return <div className="vfd-app-page vfd-before-page">
      <PanelHeader as="div" className="vfd-page-heading"><PageTitle before eyebrow="2026 年 12 月" title="规划" /></PanelHeader>
      {controls}
      <WeekStrip selectedOffset={offset} />
      <div className="vfd-plan-date-line"><strong>{dateCopy(offset)}</strong><span>4 项安排 · 3 项待安排</span></div>
      <BeforeSchedule view={view} selectedOffset={offset} />
      <Backlog variant={variant} />
    </div>;
  }

  return <div className="vfd-app-page vfd-after-page">
    <PanelHeader as="div" className="vfd-page-heading"><PageTitle eyebrow={offset === 0 ? '今天' : '已切换日期'} title={dateCopy(offset)} /></PanelHeader>
    {controls}
    {view !== 'month' && <WeekStrip after selectedOffset={offset} />}
    {view === 'day' && <>
      <section className="vfd-next-event" aria-label="下一项安排">
        <div className="vfd-next-event-top"><span><Clock3 />{offset === 0 ? '下一项 · 10:30' : '当天安排 · 10:30'}</span>{offset === 0 && <span className="vfd-now-time">现在 09:42</span>}</div>
        <h3>{offset === 0 ? '视觉方案评审' : '整理用户反馈'}</h3>
        <p>10:30–11:15 · 讨论室</p>
        <div className="vfd-next-event-meta"><span>{offset === 0 ? '距离开始 48 分钟' : '已预留 45 分钟'}</span><span>3 位参与者</span></div>
      </section>
      <DayAgenda selectedOffset={offset} />
    </>}
    {view === 'week' && <AfterWeek selectedOffset={offset} />}
    {view === 'month' && <MonthGrid selectedOffset={offset} />}
    <Backlog variant={variant} />
  </div>;
}

function PlanPair({ viewport }: { viewport: Viewport }) {
  const [offset, setOffset] = useState(0);
  const [view, setView] = useState<PlanView>('day');
  return <Comparison>
    {(['before', 'after'] as const).map((variant) => <Stage key={variant} page="plan" variant={variant} viewport={viewport}>
      <PlannerView variant={variant} offset={offset} view={view} onOffset={setOffset} onView={setView} />
    </Stage>)}
  </Comparison>;
}

const STATS = {
  '7': { done: 18, overdue: 2, focus: '6.5h', conclusion: '过去 7 天完成了 18 项任务，节奏比上周更稳定。', note: '周三逾期较集中，建议把评审前的准备拆小。', bars: [2, 4, 1, 3, 4, 2, 2] },
  '30': { done: 64, overdue: 7, focus: '24h', conclusion: '过去 30 天完成了 64 项任务，稳定完成多于集中赶工。', note: '逾期主要出现在跨周任务，适合增加中途检查点。', bars: [9, 13, 8, 12, 10, 7, 5] },
};

function RangeControl({ range, onRange }: { range: keyof typeof STATS; onRange: (range: keyof typeof STATS) => void }) {
  return <div className="vfd-segmented" aria-label="统计范围">
    {(['7', '30'] as const).map((value) => <Button key={value} variant="tab" size="sm" aria-pressed={range === value} onClick={() => onRange(value)}>{value} 天</Button>)}
  </div>;
}

function SecondaryStats() {
  return <div className="vfd-secondary-stats">
    <div><span>计划完成率</span><strong>78%</strong></div>
    <div><span>AI 建议采纳率</span><strong>62%</strong></div>
    <div><span>平均派发轮次</span><strong>1.4</strong></div>
  </div>;
}

function TrendChart({ range }: { range: keyof typeof STATS }) {
  const data = STATS[range];
  const max = Math.max(...data.bars);
  const labels = range === '7' ? ['一', '二', '三', '四', '五', '六', '日'] : ['1 周', '2 周', '3 周', '4 周', '5 周', '6 周', '本周'];
  return <Surface tone="subtle" className="vfd-trend">
    <div className="vfd-section-caption"><span>完成节奏</span><span>单位：项</span></div>
    <div className="vfd-bars" role="img" aria-label={`${range} 天完成趋势：${data.bars.join('、')} 项`}>
      {data.bars.map((value, index) => <div className="vfd-bar-column" key={labels[index]} title={`${labels[index]}：${value} 项`}>
        <span className="vfd-bar-value">{value}</span>
        <span className={index === 2 ? 'vfd-bar vfd-bar-alert' : 'vfd-bar'} style={{ height: `${Math.max(12, value / max * 100)}%` }} />
        <span className="vfd-bar-label">{labels[index]}</span>
      </div>)}
    </div>
  </Surface>;
}

function StatsView({ variant, range, hasData, onRange }: {
  variant: Variant;
  range: keyof typeof STATS;
  hasData: boolean;
  onRange: (range: keyof typeof STATS) => void;
}) {
  const data = STATS[range];
  const rangeControl = <RangeControl range={range} onRange={onRange} />;

  if (variant === 'before') {
    const metrics = [
      ['完成任务', hasData ? data.done : 0, '项'],
      ['逾期任务', hasData ? data.overdue : 0, '项'],
      ['专注时长', hasData ? data.focus : '0h', ''],
      ['计划完成率', hasData ? '78%' : '0%', ''],
      ['AI 采纳率', hasData ? '62%' : '0%', ''],
      ['派发轮次', hasData ? '1.4' : '0', '轮'],
    ];
    return <div className="vfd-app-page vfd-before-page">
      <PanelHeader as="div" className="vfd-page-heading" actions={rangeControl}><PageTitle before eyebrow="工作记录" title="统计" /></PanelHeader>
      <Surface tone="subtle" className="vfd-data-notice">数据来自任务、专注与助手记录。统计口径可以在设置中查看。</Surface>
      <div className="vfd-before-metrics">
        {metrics.map(([label, value, unit]) => <Surface tone="card" className="vfd-before-metric" key={label}><span>{label}</span><strong>{value}<small>{unit}</small></strong></Surface>)}
      </div>
      <Surface tone="subtle" className="vfd-empty-chart">
        <BarChart3 />
        <strong>{hasData ? '完成趋势' : '暂无足够数据'}</strong>
        <span>{hasData ? '趋势图加载区域' : '至少积累 3 天记录后展示趋势'}</span>
        {hasData && <div className="vfd-placeholder-lines"><span /><span /><span /><span /></div>}
      </Surface>
    </div>;
  }

  return <div className="vfd-app-page vfd-after-page">
    <PanelHeader as="div" className="vfd-page-heading" actions={rangeControl}><PageTitle eyebrow="工作记录" title="统计" /></PanelHeader>
    <section className="vfd-stat-conclusion" aria-live="polite">
      <span className="vfd-page-eyebrow">这段时间</span>
      <h3>{hasData ? data.conclusion : '还没有足够记录，先完成今天的一项任务。'}</h3>
      <p>{hasData ? data.note : '有连续记录后，这里会直接给出变化与原因。'}</p>
    </section>
    <div className="vfd-main-metrics">
      <div><span>已完成</span><strong>{hasData ? data.done : '—'}<small>{hasData ? '项' : ''}</small></strong><span>{hasData ? '较前期 +12%' : '等待记录'}</span></div>
      <div><span>逾期</span><strong className={hasData && data.overdue > 0 ? 'vfd-metric-alert' : ''}>{hasData ? data.overdue : '—'}<small>{hasData ? '项' : ''}</small></strong><span>{hasData ? '需要关注' : '等待记录'}</span></div>
      <div><span>专注</span><strong>{hasData ? data.focus : '—'}</strong><span>{hasData ? '日均 56 分钟' : '等待记录'}</span></div>
    </div>
    {hasData ? <>
      <TrendChart range={range} />
      <Disclosure className="disclosure vfd-stat-disclosure">
        <DisclosureTrigger><span>查看逾期明细</span><Badge variant="secondary">{data.overdue}</Badge></DisclosureTrigger>
        <div className="vfd-overdue-details"><span>确认数据导出口径</span><span>逾期 1 天</span><span>整理评审意见</span><span>逾期 2 天</span></div>
      </Disclosure>
      <Disclosure className="disclosure vfd-stat-disclosure">
        <DisclosureTrigger>更多指标</DisclosureTrigger>
        <SecondaryStats />
      </Disclosure>
    </> : <div className="vfd-compact-empty"><BarChart3 /><div><strong>趋势将在有记录后出现</strong><span>不预留空白图表，也不打断当前工作。</span></div></div>}
  </div>;
}

function StatsPair({ viewport, hasData }: { viewport: Viewport; hasData: boolean }) {
  const [range, setRange] = useState<keyof typeof STATS>('7');
  return <Comparison>
    {(['before', 'after'] as const).map((variant) => <Stage key={variant} page="stats" variant={variant} viewport={viewport}>
      <StatsView variant={variant} range={range} hasData={hasData} onRange={setRange} />
    </Stage>)}
  </Comparison>;
}

type ContextTab = 'progress' | 'references' | 'memory';
type ContextItem = { title: string; detail: string; time: string; group: 'design' | 'release' };

const CONTEXT_ITEMS: Record<ContextTab, ContextItem[]> = {
  progress: [
    { title: '首页焦点方案已完成第一轮走查', detail: '保留瓷白材质，收敛标题层级；下一步验证手机端任务顺序。', time: '10:24', group: 'design' },
    { title: '发布检查清单补充了回滚证据', detail: '已关联到 12 月发布清单，等待最后一次联调结果。', time: '09:48', group: 'release' },
    { title: '设计评审形成 3 条明确结论', detail: '每页一个焦点、空态退场、次级信息按需展开。', time: '昨天', group: 'design' },
  ],
  references: [
    { title: '首页信息层级走查稿', detail: '设计稿 · 更新于 10:20', time: '12 页', group: 'design' },
    { title: '12 月发布检查清单', detail: '清单 · 更新于昨天', time: '8 项', group: 'release' },
  ],
  memory: [
    { title: '视觉决策偏好', detail: '温润、克制、内容优先；不使用装饰性渐变和多层浮起。', time: '长期', group: 'design' },
    { title: '发布约定', detail: '先备份与隔离预检，公网验收后再写成功回执。', time: '长期', group: 'release' },
  ],
};

function ContextContent({ tab, query, group, onQuery, onGroup, onTab }: {
  tab: ContextTab;
  query: string;
  group: 'all' | 'design' | 'release';
  onQuery: (value: string) => void;
  onGroup: (value: 'all' | 'design' | 'release') => void;
  onTab: (tab: ContextTab) => void;
}) {
  const items = useMemo(() => CONTEXT_ITEMS[tab].filter((item) => {
    const groupMatches = group === 'all' || item.group === group;
    const queryMatches = `${item.title}${item.detail}`.toLowerCase().includes(query.trim().toLowerCase());
    return groupMatches && queryMatches;
  }), [tab, query, group]);

  return <section className="vfd-context-content">
    <div className="vfd-context-toolbar">
      <div className="vfd-segmented" aria-label="上下文类型">
        {(['progress', 'references', 'memory'] as const).map((item) => <Button key={item} variant="tab" size="sm" aria-pressed={tab === item} onClick={() => onTab(item)}>{{ progress: '当前进展', references: '参考资料', memory: '长期记忆' }[item]}</Button>)}
      </div>
      <NativeSelect aria-label="筛选工作清单" value={group} onChange={(event) => onGroup(event.target.value as 'all' | 'design' | 'release')}>
        <option value="all">全部清单</option>
        <option value="design">首页改版</option>
        <option value="release">12 月发布</option>
      </NativeSelect>
    </div>
    <div className="vfd-search">
      <Search aria-hidden="true" />
      <Input value={query} onChange={(event) => onQuery(event.target.value)} placeholder="搜索当前工作…" aria-label="搜索工作上下文" />
    </div>
    <div className="vfd-context-list" aria-live="polite">
      {items.map((item) => <article className="vfd-context-item" key={item.title}>
        <FileText aria-hidden="true" />
        <div><div className="vfd-context-item-title"><strong>{item.title}</strong><time>{item.time}</time></div><p>{item.detail}</p></div>
      </article>)}
      {items.length === 0 && <div className="vfd-context-empty"><Search /><span>没有匹配的内容，试试更换关键词或清单。</span></div>}
    </div>
  </section>;
}

function PendingRail({ count, after = false, onConfirm }: { count: number; after?: boolean; onConfirm: () => void }) {
  if (count === 0 && after) return <div className="vfd-confirm-summary"><CheckCircle2 /><span><strong>没有待确认</strong>，可以继续当前工作。</span></div>;
  const pending = ['确认首页标题层级', '确认发布清单负责人'].slice(0, count);
  return <Surface as="aside" tone={after ? 'subtle' : 'card'} className={after ? 'vfd-confirm-rail vfd-confirm-rail-after' : 'vfd-confirm-rail'} aria-label="待确认事项">
    <div className="vfd-section-caption"><span>待确认</span><Badge variant="secondary">{count}</Badge></div>
    {count === 0 ? <div className="vfd-zero-pending"><CheckCircle2 /><strong>0 条待确认</strong><span>所有变更都已处理</span></div> : <div className="vfd-pending-list">
      {pending.map((item) => <div key={item}><span>{item}</span><Button size="xs" variant={after ? 'ghost' : 'outline'} onClick={onConfirm}><Check />确认</Button></div>)}
    </div>}
  </Surface>;
}

function ContextView({ variant, pendingCount, onConfirm, tab, query, group, onTab, onQuery, onGroup }: {
  variant: Variant;
  pendingCount: number;
  onConfirm: () => void;
  tab: ContextTab;
  query: string;
  group: 'all' | 'design' | 'release';
  onTab: (tab: ContextTab) => void;
  onQuery: (value: string) => void;
  onGroup: (value: 'all' | 'design' | 'release') => void;
}) {
  const content = <ContextContent tab={tab} query={query} group={group} onTab={onTab} onQuery={onQuery} onGroup={onGroup} />;
  return <div className={variant === 'before' ? 'vfd-app-page vfd-before-page' : 'vfd-app-page vfd-after-page'}>
    <PanelHeader as="div" className="vfd-page-heading">
      <PageTitle before={variant === 'before'} eyebrow={variant === 'before' ? '项目 / 首页改版' : '工作上下文'} title={variant === 'before' ? '工作上下文' : 'Dovun 工作台'} />
    </PanelHeader>
    {variant === 'before' ? <div className="vfd-context-grid vfd-context-grid-before">
      {content}
      <PendingRail count={pendingCount} onConfirm={onConfirm} />
    </div> : <>
      {pendingCount === 0 && <PendingRail after count={0} onConfirm={onConfirm} />}
      <div className={pendingCount > 0 ? 'vfd-context-grid vfd-context-grid-after has-pending' : 'vfd-context-grid vfd-context-grid-after'}>
        {content}
        {pendingCount > 0 && <PendingRail after count={pendingCount} onConfirm={onConfirm} />}
      </div>
    </>}
  </div>;
}

function ContextPair({ viewport, pendingCount, onPendingCount }: {
  viewport: Viewport;
  pendingCount: number;
  onPendingCount: (count: number) => void;
}) {
  const [tab, setTab] = useState<ContextTab>('progress');
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<'all' | 'design' | 'release'>('all');
  return <Comparison>
    {(['before', 'after'] as const).map((variant) => <Stage key={variant} page="context" variant={variant} viewport={viewport}>
      <ContextView
        variant={variant}
        pendingCount={pendingCount}
        onConfirm={() => onPendingCount(Math.max(0, pendingCount - 1))}
        tab={tab}
        query={query}
        group={group}
        onTab={setTab}
        onQuery={setQuery}
        onGroup={setGroup}
      />
    </Stage>)}
  </Comparison>;
}

function Demo() {
  const { theme, setTheme } = useTheme();
  const [page, setPage] = useState<PageKey>('today');
  const [viewport, setViewport] = useState<Viewport>('desktop');
  const [hasData, setHasData] = useState(true);
  const [pendingCount, setPendingCount] = useState(0);
  const [resetKey, setResetKey] = useState(0);
  const copy = PAGE_COPY[page];

  const reset = () => {
    setHasData(true);
    setPendingCount(0);
    setResetKey((value) => value + 1);
  };

  return <main className="vfd-page" data-viewport={viewport}>
    <header className="vfd-hero">
      <div>
        <div className="vfd-demo-eyebrow"><span>DOVUN</span><span>VISUAL DIRECTION · 01</span></div>
        <h1><span>让每一页，</span><span>只留下一个焦点。</span></h1>
        <p>温润的纸感，明确的主角，安静的操作。不是换一套皮肤，而是重新安排注意力的顺序。</p>
      </div>
      <span className="vfd-isolation-note"><span />开发态样例 · 不读写业务数据</span>
    </header>

    <Surface as="section" tone="panel" className="vfd-demo-controls" aria-label="Demo 展示控制">
      <div className="vfd-control-group">
        <span className="vfd-control-label">页面</span>
        <div className="vfd-segmented" aria-label="选择对照页面">
          {(Object.keys(PAGE_COPY) as PageKey[]).map((key) => <Button key={key} variant="tab" size="sm" aria-pressed={page === key} onClick={() => setPage(key)}>{PAGE_COPY[key].label}</Button>)}
        </div>
      </div>
      <div className="vfd-control-group">
        <span className="vfd-control-label">主题</span>
        <div className="vfd-segmented" aria-label="选择主题">
          <Button variant="tab" size="sm" aria-pressed={theme === 'light'} onClick={() => setTheme('light')}><Sun />浅色</Button>
          <Button variant="tab" size="sm" aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}><Moon />深色</Button>
          <Button variant="tab" size="sm" aria-pressed={theme === 'system'} onClick={() => setTheme('system')}><Monitor />跟随系统</Button>
        </div>
      </div>
      <div className="vfd-control-group">
        <span className="vfd-control-label">画布</span>
        <div className="vfd-segmented" aria-label="选择画布宽度">
          <Button variant="tab" size="sm" aria-pressed={viewport === 'desktop'} onClick={() => setViewport('desktop')}>桌面</Button>
          <Button variant="tab" size="sm" aria-pressed={viewport === 'mobile'} onClick={() => setViewport('mobile')}>手机</Button>
        </div>
      </div>
      <Button className="vfd-reset" variant="ghost" size="sm" onClick={reset}><RotateCcw />重置样例</Button>
    </Surface>

    <div className="vfd-principles" aria-label="设计原则">
      <span><strong>01</strong>每页一个焦点</span>
      <span><strong>02</strong>内容先于容器</span>
      <span><strong>03</strong>无信息就退场</span>
    </div>

    <section className="vfd-page-intro" aria-labelledby="vfd-current-page">
      <div><span className="vfd-page-eyebrow">{copy.label} / 页面决策</span><h2 id="vfd-current-page">{copy.title}</h2></div>
      <p>{copy.description}</p>
    </section>

    {page === 'stats' && <div className="vfd-scenario" aria-label="统计数据样例">
      <span>样例数据</span>
      <Button size="xs" variant="outline" aria-pressed={hasData} onClick={() => setHasData(true)}>充足</Button>
      <Button size="xs" variant="outline" aria-pressed={!hasData} onClick={() => setHasData(false)}>不足</Button>
      <span>仅切换 Demo 数据，不修改业务记录</span>
    </div>}
    {page === 'context' && <div className="vfd-scenario" aria-label="待确认数据样例">
      <span>待确认</span>
      <Button size="xs" variant="outline" aria-pressed={pendingCount === 0} onClick={() => setPendingCount(0)}>0 条</Button>
      <Button size="xs" variant="outline" aria-pressed={pendingCount === 2} onClick={() => setPendingCount(2)}>2 条</Button>
      <span>用于预览侧栏何时出现、何时退场</span>
    </div>}

    <div key={`${page}-${resetKey}`}>
      {page === 'today' && <TodayPair viewport={viewport} />}
      {page === 'plan' && <PlanPair viewport={viewport} />}
      {page === 'stats' && <StatsPair viewport={viewport} hasData={hasData} />}
      {page === 'context' && <ContextPair viewport={viewport} pendingCount={pendingCount} onPendingCount={setPendingCount} />}
    </div>

    <footer className="vfd-decision-footer">
      <div><span>本页主角</span><strong>{copy.focus}</strong></div>
      <div><span>主动作</span><strong>{copy.action}</strong></div>
      <div><span>退后的信息</span><strong>{copy.retreat}</strong></div>
    </footer>
    <p className="vfd-footnote"><CalendarDays />这是可交互的设计对照 Demo，正式页面与数据逻辑尚未改变。</p>
  </main>;
}

if (import.meta.env.DEV) {
  createRoot(document.getElementById('root')!).render(
    <ThemeProvider
      attribute="class"
      defaultTheme="light"
      storageKey="dovun.visual-focus-demo.theme"
      enableSystem
      disableTransitionOnChange
    >
      <Demo />
    </ThemeProvider>,
  );
}
