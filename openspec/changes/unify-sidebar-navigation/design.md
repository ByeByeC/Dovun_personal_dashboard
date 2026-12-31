## Context

183 的离线 Demo 验证了同一 `Sidebar` 在桌面、窄窗和手机作为唯一全局入口的交互；本变更把该方案落进真实产品，并完整保留任务未保存守卫、聊天来源返回、规划真实拖拽和系统弹层语义。两道独立复核（M1–M7、B1–B6）指出任务内「问 AI」、任务切换边界、桌面弹层几何/根级 token/outside 交互、焦点契约与抽屉关闭抢焦点、手机双层 Esc/全屏导航、页内暂存拖拽/点选/计数/布局与 journey 兼容必须写死后再实现。本设计按复核意见定稿，所有验收口径见 `正式实现方案与验收场景-v3.md`（及返修证据）与对应 spec。

## Goals / Non-Goals

**Goals**
- 用真实 `Sidebar`/`MobileNavigationDrawer` 统一全局入口、ARIA、抽屉滚动与焦点回退。
- 收掉手机助手球、旧 `#/more` 地图、弹层重复助手与规划固定底栏；保留并明确任务/助手局部切换、关闭语义与来源返回。
- 桌面系统弹层非模态、几何与外侧交互明确，手机弹层/助手/抽屉层级与 Esc 单一归属明确。
- 规划 ≤639px 改为页内非模态暂存面板，真实拖拽源覆盖全部暂存行，并补点击「安排…」校验/失败保留/成功移出。
- OpenSpec、`app-knowledge.ts`、单测与 e2e 同步；不放松断言。

**Non-Goals**
- 不改后端数据模型、同步、模型接入、工作流配置、共享配置或已安装应用。
- 不复制 Demo 数据替身；新增 UI 复用公共组件与真实接口。
- 不新增设置表单未保存守卫（设置表单保持现状离开不提示、不保存）。
- 不新增独立导航清单或第二套主题。

## Decisions

### 1. 侧栏、抽屉与焦点

- 唯一元数据仍为 `navigation-items.ts`：真实枚举为 23 个 `navigationItems`（含 system 组 search/changes/trash/settings，不与 footer 重复相加）加 chat/personal/harness 3 个独立固定入口，共 26 个固定目的地；AI 执行（`#/runs`）与 Harness 会话（`#/runs?tab=sessions`）共用 runs 视图但为不同目标、互斥激活；`Sidebar` 补 `#/topics` 的 `aria-current`、AI 助手链接真实 `aria-expanded` 与指向实际容器的 `aria-controls`、手机当前项滚入可视区与深链展开；移除助手球及底部避让。
- `PageNavButton` 通过 `ShellNavProvider` 读取展开状态并接收点击事件目标作为 opener；全部 <1024px 至少 44×44px；桌面 `null` 渲染 0 个。`MobileNavigationDrawer` 共享 `Modal` 焦点陷阱，`onCloseAutoFocus` 由 App 接管。
- 焦点契约（详见验收方案 v3 §3）：PageNavButton/Sidebar 导航从点击事件目标记录 opener；抽屉选择页面/助手/弹层由 pending 目标在关闭动画后聚焦，不恢复旧 opener；取消/Esc/关闭/遮罩回有效 opener；手势打开/取消回当前页可见主导航；跨 1023↔1024 立即卸载并清理，1023→1024 聚焦当前页标题（无标题则侧栏 `[aria-current="page"]`，再则侧栏 AI 助手入口），1024→1023 不自动打开且原焦点可见则保留、隐藏/移除则聚焦当前页标题。路由标题目标表覆盖 today/plan/inbox/library/topics/reading/runs/runs?tab=sessions/chat/personal/settings/trash/changes；TaskPageHeader、Library、TopicList、Reading、Runs、Harness、Personal、Stats、Focus 等标题加 `data-page-title`，`focusHeadingOnly` 聚焦前确保 `tabIndex=-1`；弹层标题 `[data-page-title]`（手机详情为返回设置按钮）；`#/chat` 选助手聚焦 `[data-testid="ai-assistant"]` 容器。桌面“可见主导航”为 footer `nav[aria-label="AI 助手"]` 内的 AI 助手入口。关闭助手页签最终焦点为任务标题输入框（只读回任务头部关闭按钮）；关闭任务页签保留助手时回助手容器；关闭任务单开回任务行 opener；助手单开关闭回桌面侧栏入口/手机主导航。

### 2. 任务与助手局部切换

- 任务单开只渲染 `TaskRailHeader`（关闭/返回 + 「任务详情」），**不渲染助手页签或头部启动按钮，但保留任务内容底部「问 AI」/任务问答等既有显式路径**（解决 M1）。
- 打开/切换到任一任务：关闭助手外围面板、`railTab='task'`（沿用 `showTask` 现有 `setChatOpen(false)` 语义）；任务来源（`dovun-open-source` task/工作活动 openTask）属于此类，不是打开助手。显式打开助手并保留当前任务的动作：任务内问 AI、侧栏/抽屉入口、快捷键、`dovun-open-assistant`（带上当前草稿）、`shrinkAssistant`、会话来源（`requestChatSource`/`openConversation`），设 `railTab='assistant'`、`chatOpen=true`，任务仍存在时显示 `WorkRailTabs`；切页签只切可见性，pane 保持挂载。
- 关闭（无 `taskReturn`）：助手页签只关助手、任务保留、焦点任务标题输入框（只读回任务头部关闭按钮）；任务页签走未保存守卫，成功后助手独立保留、页签消失、焦点助手容器，无助手时回 opener。手机下拉手势与 Esc 使用同一活动页签规则：开始时冻结活动页签与任务 id；取消/失败保留原状。`taskReturn` 存在时头部只有一个「返回原对话」按钮（替换关闭，沿用 `PanelNav` back，不显示双按钮）；点击始终走任务守卫后 `restoreChat`（助手页签也恢复原聊天）；Esc/下拉在助手页签只关助手（任务留、回 `TaskRailHeader`、焦点任务标题输入框），在任务页签走守卫后 `restoreChat`；浏览器 Back/Forward 走既有守卫与 `chat-return` 恢复（Back 回来源聊天条目、Forward 回目的地任务），取消/失败保留任务/助手/草稿/路由。全屏底部抽屉（`data-sheet-snap=full`、`main[inert]`）在 `WorkRailTabs`/`TaskRailHeader`/`ChatPanel` 头部显示同一 44px `PageNavButton`，3/4 隐藏。
- 任务未保存守卫（`transitionFromDetail`/`prepareLeave`）覆盖侧栏/抽屉/关闭/Esc/手势/浏览器 Back；设置表单不新增守卫（B6）。

### 3. 系统弹层（M3/M5/B4）

- `WorkspaceModal` 移除桌面顶部三选项、桌面头部 AI 助手按钮与手机 `workspace-assistant-fab`；头部用 `PanelHeader`，保留关闭/返回/设置分类。
- 桌面使用 Radix `Dialog modal={false}`：无 focus trap，Tab 可到侧栏；`:root` 定义断点同步的 `--dovun-nav-width`（64/224/240，瓷白 ≥1370 为 186）以便 body portal 读取；遮罩 `.workspace-modal-overlay` `left: var(--dovun-nav-width)`；弹层容器唯一宽度上限 `min(1440px, calc(100vw - var(--dovun-nav-width) - 2rem))`、中心 `calc(50% + var(--dovun-nav-width)/2)`，普通宽度 `min(78vw,1120px)` 受该上限约束；助手 rail 是弹层内 flex 子项占 400px（±1px），业务内容占剩余且不重叠。打开弹层从触发点击事件目标记录 opener 与触发视图（WebKit 点击不聚焦按钮也有效），关闭/取消/Esc/遮罩回有效 opener，否则桌面回当前页标题。
- `onInteractOutside` 放行 `.app-sidebar`、弹层内助手 slot、嵌套 `[data-slot="dialog-content"]`、Popover/Menu/浮动层；不放行遮罩空白（点击空白关闭弹层回 `previousMain`）。点击侧栏当前视图保持弹层；点击其他设置/回收站/变更切视图并保留 `previousMain`；点击普通目的地按普通导航离开。关闭/Esc 焦点回有效 opener，否则桌面当前页标题/手机可见主导航。
- 手机保持全屏模态，头部左侧同一 44px 主导航；抽屉选择普通页关弹层导航，选择回收站/变更保持弹层，选择助手在弹层 `assistantSlot` 打开底部抽屉且无任务页签；关闭助手后弹层仍在。弹层助手全屏时由 App 接收 `onAssistantSnapChange`：仅助手 sheet 头部显示 1 个 44px 主导航，弹层头部与业务内容包装加 `inert`/`aria-hidden`，`main` 加 `inert`；半屏时仅弹层头部 1 个主导航、sheet 头部无、`main` 不额外 inert；关闭/收起助手后移除 inert，焦点回弹层头部主导航。
- Esc 单一归属（验收方案 §4）：上层普通 Dialog/Menu/Select/Popover 先处理；抽屉打开时只关抽屉；弹层+助手第一次 Esc 只关助手并聚焦弹层头部主导航，第二次关弹层；普通底部抽屉 Esc 只关活动 pane。App 用捕获监听 + 祖先/打开层判断实现，不抢占上层 Radix 层。

### 4. 旧 `#/more`（M3/§3.3）

- 移除 `MorePage`、`more` 视图及 api/context 引用；`parseHash` 首段 `more` 返回 `today`（无闪帧）；`useHashRoute` 初始与 hash/popstate 同步时对首段 `more` 执行 `applyHash('/today','replace')`（`#/more?x=1`、`#/more/foo` 同样处理，丢弃 query/额外路径，不新增历史）。受影响 e2e 逐条迁移到真实抽屉/侧栏入口，不删除原功能目标。

- `Sidebar`/`HarnessSessionMenu` 处理 `useRecentHarnessSessions().error`（含后台 `isRefetchError`）：失败时清空最近会话行、显示「暂时无法读取最近会话」，桌面入口不恢复缓存而进入选择页；手册 `runs` 同步该行为。

### 5. 规划页内暂存（M7/B1）

- ≤639px 取消固定 dock、模态 sheet、隐藏/恢复底栏 UI、`data-staging`、dock CSS/变量与 toast 固定底栏避让；保留安全区。
- 唯一入口 `MobilePlanNotice` 位于 `.plan-toolbar`：`aria-expanded`/`aria-controls="plan-staging-panel"`（无 `aria-haspopup`），当待安排/逾期/暂存任一 >0 显示，始终同时显示待安排 N 与暂存区 M（含 M=0），有逾期加标记。
- 页内 `MobilePlanStagingPanel`（`<section id="plan-staging-panel">`）非 dialog/overlay、正常文档流；`<section>` 自身 `max-height:min(38dvh, 340px)` 的纵向 flex，头部 `PanelHeader` 不滚动，内容区 `.plan-staging-panel-scroll` `overflow-y:auto`；关闭回焦点入口；390×844 有 4 条暂存时至少 1 个有效时间格/月格落点完整可见且 `elementFromPoint` 命中，默认 agenda 模式另测。
- 全部暂存行是真实 `DragTask` staged 源（`data-stage-id`/`data-testid="staged-drag"`）；移除/安排按钮为兄弟元素，pointerdown 不触发拖拽。`stagedDropArea`/`stagedReleaseMatches` 仍只认可见日历目标及原生 release 坐标；有效落点保存成功才移出，无效/取消/失败保留暂存、无预览残留并恢复滚动。
- 点击「安排…」复用 `ScheduleFields`：初始有 `scheduledStart` 沿用否则 anchor `09:00`+时长；拒绝 `noSchedule`（「请选择日期或时段」）与 `scheduleError`（结束≤开始），确认禁用；`save`/`saveLock`/`onSave`/`expectedRevision` 共享写失败/409 刷新；`stagedDropAcknowledged` 成功才移出并关闭；取消不写 DB；失败/冲突保留暂存、对话框显示错误并允许用最新 revision 重试。
- Journey：`dockHidden` 仅兼容忽略，`mobileTrayOpen` 映射页内面板，`stagedIds` 顺序恢复并剔除 done/deleted；暂存仅当前规划页浏览状态，普通导航/刷新重置，仅聊天返回 journey 恢复。其他页面与 639/640 边界不出现错误 UI。

### 6. 手册与测试

- `app-knowledge.ts` 的 `more/assistant/plan/settings/proposals/runs/focus` 同步实际行为（无助手球/固定底栏/隐藏恢复入口/弹层重复助手，任务单开无页签但保留问 AI，弹层上下文助手，`#/more` 回今天，页内暂存计数与安排/拖拽）；新增 `server/src/agent/app-knowledge.test.ts` 断言条目存在、含当前行为关键词且不含旧特征串。
- 受影响单测/e2e 更新：`more-page`、`global-assistant`、`settings-layout`、`mobile-task-sheet`、`task-inline-sidebar`、`narrow-rail-grip`、`plan-task-rail`、`plan-mobile-staging`、`plan-mobile-month-dnd`、`plan-seven-day`、`plan-focus`、`plan-time-bands`、`schedule`、`compact-workspace`、`harness-entry`、`harness-sessions`、`language-switch`、`assistant-skills`、`pending-ux`、`quadrant-scroll` 等；新增导航焦点/弹层几何/`#/more`/页内暂存/点击安排回归；不跳过、不重试掩盖、不放松断言。

## Risks / Trade-offs

- 桌面非模态弹层改变焦点循环与遮罩点击行为：以侧栏放行 + 遮罩空白关闭 + 关闭焦点回 opener 明确边界，并用 `elementFromPoint`/Tab/焦点断言验证。
- 页内暂存面板占用垂直空间：采用 38dvh 上限 + 内部滚动，保证 390 网格至少一个落点可见；如仍不足则调整面板内容间距而不恢复固定 dock。
- 手机弹层+抽屉+助手多层 Esc/focus 竞争：统一由 App 捕获并按层判断，使用 `preventDefault`/`stopImmediatePropagation` 隔离，并以慢动画 e2e 验证。
- 现有 e2e 大量依赖旧行为：按新语义重写并保留原功能断言；新增 spec 纳入 WebKit 运行范围，Web 自动化不替代安装包/真机/读屏验收。
