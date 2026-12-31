## ADDED Requirements

### Requirement: 规划暂存的单一页内入口与数量口径
手机 ≤639px 的规划页 SHALL 只在 `.plan-toolbar` 内页头下方紧邻位置提供一个 `MobilePlanNotice` 入口（`data-testid="compact-tray-entry"`，`aria-expanded`，`aria-controls="plan-staging-panel"`，非 `aria-haspopup="dialog"`），打开页内暂存面板 `MobilePlanStagingPanel`；SHALL NOT 渲染固定底部 `MobilePlanDock`/`staging-dock`、模态 `MobilePlanTraySheet`、隐藏入口 `hidden-staging-indicator` 或「恢复底栏」/「恢复底部暂存栏」控件。入口当且仅当待安排数、逾期数、暂存数任一大于 0 或页内面板处于打开状态时显示（面板打开时即使全部清零也保留入口以便关闭回焦），文案始终同时包含「待安排 N 项」与「暂存区 M 项」（即使 M=0 也显示，`unplanned=0,staged>0` 时仍显示），有逾期时加「有逾期」。≥640px 走桌面式 notice/待安排托盘，不出现手机页内面板或固定底栏。其他页面（今天、清单、资料库、设置弹层等）SHALL NOT 渲染暂存入口、面板或 dock。

#### Scenario: 收起再打开保留暂存
- **WHEN** 用户在规划页加入暂存后收起面板，再点同一个入口打开
- **THEN** 已暂存任务仍在且顺序不变，入口同时显示待安排数与暂存区数，页面没有固定底栏或恢复底栏控件，不写 DB、不改路由历史

#### Scenario: 只有暂存时入口仍在
- **WHEN** 待安排与逾期均为 0 但暂存区有任务
- **THEN** 入口仍显示并同时显示「待安排 0 项」与「暂存区 M 项」

#### Scenario: 其他页面与断点
- **WHEN** 用户位于手机上的今天、清单、资料库或设置弹层，或在 639/640px 边界切换
- **THEN** 暂存入口、面板与固定 dock 均不在非规划页渲染；639px 为页内入口/面板，640px 为桌面式 notice/托盘，无固定底栏残留

### Requirement: 页内面板非模态、布局与落点
页内暂存面板 SHALL 是 `<section id="plan-staging-panel" aria-label="待安排与暂存">`，不是 dialog，无 `dialog-overlay`，不得给日历网格加 `inert`/`aria-hidden`；位于工具栏之后、日历之前的正常文档流。**`<section>` 自身** MUST `display:flex; flex-direction:column; max-height:min(38dvh, 340px)`（整个面板总高 ≤ 上限，≤40% 视口）；`PanelHeader` 固定不滚动；内容区 `.plan-staging-panel-scroll` `overflow-y:auto`（`min-height:0`）承担滚动。S7 以 `<section>` 实测高度 ≤ 上限且内容区 `scrollHeight > clientHeight` 可滚动为准，该断言只在时间格/月视图、面板打开且初始 `main.scrollTop=0` 时判定。头部 SHALL 使用 `PanelHeader` 并提供「关闭面板」，关闭后焦点回入口按钮；打开保持焦点在入口，不自动移动焦点。390×844、4 条暂存（含逾期）打开时，时间格/月视图至少一个有效日历落点（`[data-drop-id]`，如时间格/日头/月格/全天）完整处于视口内且 `elementFromPoint` 命中网格，不被面板/工具栏/遮罩覆盖；收起后网格与滚动恢复。手机默认日程列表（未设置 `dovun.plan.phoneDayGrid`）SHALL 可正常打开/操作页内面板与点选安排，并通过真实「在时间格中调整」切换后再验证拖拽。

#### Scenario: 面板打开网格可见可落点
- **WHEN** 390×844 时间格模式下暂存 4 条任务并打开页内面板
- **THEN** 面板总高不超过 `min(38dvh, 340px)` 且内部滚动，至少一个有效时间格落点完整可见、`elementFromPoint` 命中该格，无 dialog/overlay/inert/aria-hidden 加在日历上

#### Scenario: 默认日程列表可用
- **WHEN** 用户未启用手机时间格直接进入 `#/plan`
- **THEN** 默认日程列表下可打开页内面板、加入/移出/收起再开与点选安排保存；点击「在时间格中调整」后可用真实拖拽

### Requirement: 全部暂存行为真实拖拽源且事件隔离
页内面板中**全部**暂存行 SHALL 是真实 `DragTask`（`instance="staged"`、`staged`）拖拽源，保留 `data-stage-id` 与 `data-testid="staged-drag"`；「安排…」与「移出暂存」按钮 MUST 位于拖拽源之外（兄弟元素），其 pointerdown/mousedown/touchstart 不得启动拖拽。待安排区与逾期区共用同一 `selected` 判定：已暂存任务的「加入暂存」按钮 MUST 禁用并显示已暂存，避免重复加入。`stagedDropArea`/`stagedReleaseMatches` SHALL 继续只接受 `planRoot` 内可见日历目标并以原生 release 坐标校验；有效落点保存成功才移出暂存；拖到工具栏/面板/无效区/网格外、取消（touchCancel）或保存失败 MUST NOT 写 DB、保留暂存、无残留预览并恢复滚动。保存期间禁用布局操作。

#### Scenario: 有效拖拽与无效落点
- **WHEN** 用户用真实触摸（CDP 长按 200ms）或鼠标从页内面板任一条暂存行拖到可见时间格/月格，或拖到工具栏/网格外/取消
- **THEN** 有效目标保存成功并移出该暂存；无效目标/取消不写 DB、暂存与顺序保留、无预览残留且滚动恢复

#### Scenario: 按钮不触发拖拽
- **WHEN** 用户按住/点击暂存行的「安排…」或「移出暂存」按钮
- **THEN** 不进入拖拽状态，只打开安排对话框或移出暂存

### Requirement: 点选「安排…」校验、保存与失败保留
暂存行 SHALL 提供「安排…」（`aria-label="安排时间：title"`）打开安排对话框（标题「安排任务时间」），复用 `ScheduleFields`；待安排/逾期区加入按钮 SHALL 使用「加入暂存」文案与可访问名，与「安排…」区分，加入暂存不修改任务日期/时间、不写 DB。安排对话框初始值：任务有 `scheduledStart` 时沿用并补齐默认结束；否则使用当前规划 anchor 日期 `09:00` 加 `estimatedMinutes ?? 60`。确认前 MUST 校验：无任何日期/时段（`noSchedule`/空模式）显示「请选择日期或时段」并禁用确认；`scheduleError`（结束 ≤ 开始或结束无开始）显示现有「结束时间必须晚于开始时间」并禁用确认。保存 MUST 复用现有 `save`（`saveLock`、`onSave`/`patchTask`、`expectedRevision`、共享写失败/409 版本刷新），不得绕过排期校验；成功以 `stagedDropAcknowledged` 确认后仅移出该任务、关闭对话框、更新入口计数、保持面板与网格可见，DB 写入本地无时区 `YYYY-MM-DD`/`YYYY-MM-DDTHH:mm` 且 revision+1；取消不写 DB、暂存不变；PATCH 500/409/返回 undefined 或字段不匹配时 MUST 保留暂存、在对话框显示保存失败提示并保持可重试，重试使用刷新后的最新 revision，成功后才移出。安排对话框取消、Esc、保存成功或失败关闭后，最终焦点 MUST 回到入口按钮 `compact-tray-entry`（面板仍打开且入口因 `open` 保持显示）。

#### Scenario: 从暂存安排任务
- **WHEN** 用户点暂存任务的「安排…」，选择日期与有效时间段并确认
- **THEN** 仅该任务保存新的排期（revision+1），成功后移出暂存、入口计数更新，页内面板与网格仍可见且无固定 dock

#### Scenario: 逾期/全天任务默认安排一致
- **WHEN** 用户对仅有旧 `dueDate`、没有 `scheduledStart` 的逾期/全天暂存任务点「安排…」并直接确认
- **THEN** 对话框初始日期与开始时间同源（当前规划 anchor 日期与 09:00），PATCH 的 `dueDate` 与 `scheduledStart` 日期一致并保存成功，任务按精确字段移出暂存；失败/冲突仍保留暂存并可重试

#### Scenario: 无排期与结束早于开始
- **WHEN** 用户把方式改为「无日期」或设置结束时间不晚于开始时间
- **THEN** 显示对应错误（「请选择日期或时段」/「结束时间必须晚于开始时间」），确认按钮禁用，不发送 PATCH

#### Scenario: 保存失败或冲突保留暂存
- **WHEN** PATCH 返回 500 或 409 冲突
- **THEN** 暂存与顺序保留、对话框不乐观关闭、显示错误提示，版本刷新后重试成功才移出暂存

### Requirement: 暂存数据语义、journey 兼容与清理
暂存 SHALL 只是本次规划页浏览状态（`stagedIds`），不写 DB、不同步、不跨设备；加入/移出/收起/切日期/切视图均不写 DB；刷新或普通导航离开规划页重置；仅聊天来源返回的 journey 恢复 `stagedIds` 顺序、日期、模式与滚动。旧 journey 的 `dockHidden` SHALL 仅作为兼容字段被忽略，不得隐藏新入口/面板或重新显示恢复底栏；旧 `mobileTrayOpen` SHALL 映射为页内面板开合；恢复时已完成/删除/不存在的任务自动剔除，重复加入去重，逾期任务保留逾期标记并仍可加入暂存。旧 `data-staging` 属性、`--plan-dock-clearance`/`--plan-dock-rows`、dock CSS/portal/modal 与 toast 固定底栏避让 MUST 清理，仅保留安全区底部避让。

#### Scenario: 旧 journey 兼容
- **WHEN** 用户带着 `{ dockHidden: true, mobileTrayOpen: true, stagedIds: ["a","b"] }` 的旧规划 journey 返回
- **THEN** 不崩溃、不出现恢复底栏或固定 dock，页内面板按 `mobileTrayOpen` 打开且仅恢复仍为 open 的暂存任务

#### Scenario: 暂存不是持久排程
- **WHEN** 用户加入、移出暂存或切换日期/收起面板
- **THEN** 任务 DB 记录不变；只有确认安排保存成功才改变任务排期并可被变更历史撤销
