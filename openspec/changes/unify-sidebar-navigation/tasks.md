## 1. 单侧栏与抽屉

- [x] 1.1 `Sidebar` 清单目录 `aria-current`、AI 助手真实展开状态/`aria-controls`、手机抽屉当前项滚入可视区与深链展开；移除助手球与底部避让；用真实 `navigationItems`（23）+ chat/personal/harness（3）与独立目标枚举核对 26 个固定入口（`navigation-items.test.ts`）。
- [x] 1.2 `ShellNavProvider` / `PageNavButton` 暴露展开状态、`aria-controls="dovun-main-navigation"`、事件目标 opener 与全部 <1024 的 44px 点击区；Personal/Chat/Harness 头部统一复用；路由标题目标表静态/动态可聚焦（`data-page-title`/`tabIndex=-1`）。
- [x] 1.3 `App` 抽屉选择页面/助手/弹层后的标题/容器焦点与待定目标、取消/Esc/遮罩/手势回退、跨 1023↔1024 清理与单一焦点目标；桌面“可见主导航”定义为 footer `nav[aria-label="AI 助手"]` 内入口；页面标题可聚焦与兜底。

## 2. 任务与助手局部切换

- [x] 2.1 `TaskRailHeader` 任务单开只显示关闭/返回与「任务详情」；任务内容底部保留「问 AI」；打开/切换任务关闭助手并 `railTab='task'`（`taskReturn` 除外）。
- [x] 2.2 显式打开助手设 `railTab='assistant'` 并显示 `WorkRailTabs`；切换只切可见性保持双 pane 挂载、草稿/附件/滚动/历史不变；关闭助手只关助手、关闭任务保留助手独立并清除页签；助手单开无任务页签；关闭焦点按焦点契约。
- [x] 2.3 `taskReturn` 头部只显示「返回原对话」且两种页签都走守卫后恢复聊天；Esc/下拉手势按活动页签规则（`taskReturn` 助手页签只关助手、任务页签恢复原对话）；任务未保存守卫覆盖侧栏/抽屉/关闭/Esc/手势/Back（标题/正文本地草稿离开不弹确认并恢复；非文字元数据脏/保存失败弹「保存未完成的编辑？」），保存失败保留任务与草稿；不新增设置表单守卫；任务来源（打开任务关助手+taskReturn）与会话来源（打开助手定位消息）分开回归。
- [x] 2.4 手机全屏底部抽屉仅 `data-sheet-snap=full` 时在 `WorkRailTabs`/`TaskRailHeader`/`ChatPanel` 头部显示同一 44px 主导航；弹层助手全屏时仅 sheet 头部 1 个主导航、弹层头部/内容包装与 `main` inert/aria-hidden，半屏仅弹层头部 1 个且不额外 inert；App 捕获 Esc 单一归属（上层 Dialog/Menu/Select/Popover 不被抢占）。

## 3. 系统弹层与旧链接

- [x] 3.1 `WorkspaceModal` 用 `PanelHeader`，移除重复助手按钮/胶囊与桌面顶部三选项；桌面非模态、`:root --dovun-nav-width`、唯一宽度上限 `min(1440px, calc(100vw - nav - 2rem))`、遮罩/内容避开侧栏、侧栏可点击不关闭、遮罩空白关闭、点击事件目标 opener（含 WebKit）、关闭焦点回 opener；助手 rail 400px 三者不遮挡；弹层助手全屏 inert 与唯一主导航。
- [x] 3.2 手机弹层头部加同一 44px 主导航；抽屉普通页/回收站/变更/助手三路；助手在弹层上下文打开无任务页签，关闭后弹层仍在；Esc 助手→弹层主导航→弹层。
- [x] 3.3 移除 `MorePage`/`more` 视图及客户端引用；`parseHash` 与 `useHashRoute` 对首段 `more`（含 query/额外路径）无闪帧 replace 到 `#/today`，不新增历史。

## 4. 规划页内暂存

- [x] 4.1 取消固定 dock/模态 sheet/恢复底栏/CSS/`data-staging`/toast 固定避让；唯一入口位于 toolbar，始终显示待安排 N 与暂存区 M（含 M=0）及逾期标记。
- [x] 4.2 页内 `<section>` 自身 `max-height:min(38dvh, 340px)` 纵向 flex、`PanelHeader` 不滚动、内容区 `.plan-staging-panel-scroll` 内部滚动、关闭回焦入口；390×844 4 条暂存时网格至少一个有效落点可见可命中（时间格/月视图、初始 main.scrollTop=0）；默认 agenda 与时间格均可用；逾期/待安排已暂存禁用。
- [x] 4.3 全部暂存行为真实 `DragTask` 源，安排/移出按钮为兄弟元素不触发拖拽；保留有效落点/取消/失败校验与滚动恢复；补「安排…」对话框校验（拒绝无日期、结束≤开始禁用）、`save`/`saveLock`/`stagedDropAcknowledged`、成功移出与失败/409 保留和重试；对话框关闭焦点回入口按钮。
- [x] 4.4 Journey 兼容：忽略 `dockHidden`、映射 `mobileTrayOpen`、恢复 `stagedIds` 并剔除 done/deleted；其他页面与 639/640 边界无暂存 UI。

## 5. 手册、规格与验收

- [x] 5.1 更新 `server/src/agent/app-knowledge.ts` 的 `more/assistant/plan/settings/proposals/runs/focus` 等条目并核对提示词快照/单测；`server/src/agent/app-knowledge.test.ts` 断言新行为关键词与无旧特征串。
- [x] 5.2 按验收方案更新受影响 e2e（`more-page`、`global-assistant`、`settings-layout`、`mobile-task-sheet`、`task-inline-sidebar`、`narrow-rail-grip`、`plan-task-rail`、`plan-mobile-staging`、`plan-mobile-month-dnd`、`plan-seven-day`、`plan-focus`、`plan-time-bands`、`schedule`、`compact-workspace`、`harness-entry`、`harness-sessions`、`language-switch`、`assistant-skills`、`pending-ux`、`quadrant-scroll` 等），不放松断言；新增导航焦点/弹层几何/`#/more`/页内暂存/点击安排回归，并纳入 WebKit 项目；返修补齐逾期/全天任务默认点击安排、运行中最近会话刷新失败不打开旧缓存（不 reload）、桌面 taskReturn 助手页签 Esc/菜单/对话框/草稿回归、设置弹层覆盖规划页入口门控与 WebKit opener 焦点/几何原子测量回归。
- [ ] 5.3 运行类型检查、`controls:check`、`i18n:check`、相关 Vitest 与受影响 Playwright（chromium/mobile/webkit-*）；记录实际输出、截图、差异摘要、精确 revision/哈希、原生会话/模型回读、已知未测项与同版复核入口；未执行条目不得标记通过。
