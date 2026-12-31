## ADDED Requirements

### Requirement: 全局导航只使用一套侧栏
桌面、窄窗和手机 SHALL 共用同一 `Sidebar` 与同一份 `navigationItems`/`navigationGroups` 导航元数据作为唯一全局页面入口。桌面 ≥1280px SHALL 常驻带文字侧栏；1024–1279px SHALL 收成 64px 图标窄栏并保留可访问名称与上下翻组（Tab 聚焦箭头后 Enter/Space 翻到下一组）；<1024px SHALL 不常驻侧栏，由页头或头部同一个主导航按钮打开左侧抽屉，抽屉内容为同一完整 `Sidebar`。固定目的地由真实元数据枚举为 **23 个 `navigationItems`**（含属于 system 组的 `search`/`changes`/`trash`/`settings`，不得与 footer 重复相加）加 `chat`、`personal`、`harness` 3 个独立固定入口，共 **26** 个固定目的地；其中「AI 执行」（`#/runs`）与「Harness 会话」（`#/runs?tab=sessions`）共用 `runs` 视图但为两个不同目标、互斥激活的入口，按入口分别计数。动态清单行、分组折叠按钮、「新建清单」、主题切换、Harness 最近会话菜单、滚动箭头不计入固定目的地。26 个固定目的地在宽栏/窄栏/手机抽屉各出现一次且可访问名称唯一。

#### Scenario: 三种布局的入口一致
- **WHEN** 用户在桌面、1024px 窄窗或手机抽屉中展开可用分组
- **THEN** 搜索、日常、清单、积累、AI 协作、高级工具和固定 footer 的 26 个固定目的地各恰好出现一次，名称与激活语义一致

#### Scenario: 旧全局底部入口不再出现
- **WHEN** 用户在小于 1024px 的普通页面、任务或助手面板、设置弹层中查看
- **THEN** 页面不再渲染 `.mobile-global-assistant` DOM、全局底部导航栏、旧 `#/more` 导航地图或固定规划底栏

#### Scenario: 跨断点清理与焦点
- **WHEN** 用户在 1023px 打开手机抽屉后把窗口拉到 1024px，或反向从 1024px 缩到 1023px
- **THEN** 抽屉、遮罩、焦点陷阱、`inert`/`aria-hidden` 全部清除；1023→1024 焦点落到当前页可聚焦标题，无标题时落侧栏当前项 `[aria-current="page"]`，再否则侧栏 AI 助手入口，不得留在隐藏/移除节点；1024→1023 不自动打开抽屉，若原焦点控件仍可见则保留，否则落到当前页标题；页头主导航按钮出现且点击区域至少 44×44px

### Requirement: 当前页、深链、ARIA 与抽屉焦点
侧栏 SHALL 以 `aria-current="page"` 表示当前页面；AI 助手链接 SHALL 仅在非 `#/chat` 时以真实助手打开状态设置 `aria-expanded`，`aria-controls` 仅指向真实存在的助手容器（普通场景 `work-rail-panel-assistant`，系统弹层上下文 `workspace-assistant-panel`），`#/chat` 上不以展开态表达。清单目录标题在 `#/topics`、具体清单看板在对应清单行、`#/runs` 与 `#/runs?tab=sessions` 各自的激活项 SHALL 互斥且唯一。手机抽屉挂载后 SHALL 把当前项滚入可视区，折叠分组中的深链 SHALL 自动展开。`PageNavButton` SHALL 通过 `ShellNavProvider`/fallback 暴露 `aria-expanded` 与 `aria-controls="dovun-main-navigation"`，在全部 <1024px 视口渲染为至少 44×44px 的可点击按钮，桌面（`openNavigation=null`）渲染 0 个；Personal/Chat/Harness 自定义头部 MUST 复用该按钮。打开抽屉时 MUST 从触发点击事件目标记录 opener（无事件目标时回退当前焦点/手势），不得仅依赖渲染时 `document.activeElement`。

抽屉选择普通目的地后最终焦点 MUST 落到该路由的可聚焦标题，按以下稳定目标表（均加 `tabIndex={-1}` 或由 `focusHeadingOnly` 在聚焦前设置，并在抽屉卸载/动画结束后轮询断言）：

| 路由 | 最终焦点目标（选择器；可访问名） |
| --- | --- |
| `#/today`、`#/plan`、`#/inbox` | `[data-page-title]`（`TaskPageHeader` h1；页面标题） |
| `#/library` | `h1[data-page-title]`（资料库） |
| `#/topics` | `h1[data-page-title]`（清单） |
| `#/reading` | `h1[data-page-title]`（当前文档标题或原文阅读） |
| `#/runs` | `h1[data-page-title]`（AI 执行） |
| `#/runs?tab=sessions` | `h1[data-page-title]`（Harness 选择/会话名） |
| `#/personal` | `h2[data-page-title]`（个人助手） |
| `#/settings` | 弹层内 `[data-page-title]`（桌面/列表为可见 DialogTitle，手机详情为返回设置按钮） |
| `#/trash`、`#/changes` | 弹层内 `[data-page-title]`（桌面为可见 DialogTitle，手机详情为返回设置按钮） |
| `#/chat` | 特殊：聚焦 `[data-testid="ai-assistant"]` 容器（`tabIndex={-1}`），不是输入框 |
| 其他页面 | 优先 `main h1`（聚焦前确保 `tabIndex=-1`），其次 `[data-page-title]`、弹层标题、`h2`、`main` 兜底 |

#### Scenario: 选择页面
- **WHEN** 用户在手机抽屉中选择「规划」
- **THEN** 抽屉关闭并进入 `#/plan`，等待抽屉卸载/动画结束后焦点落在「规划」标题（`h1[data-page-title]`），重新打开抽屉时「规划」高亮且在抽屉内可见

#### Scenario: 取消导航
- **WHEN** 用户按 Esc、点关闭按钮（“返回页面”）或遮罩关闭手机抽屉，或从左缘手势打开后松手取消
- **THEN** 路由与 `history.length` 保持不变；由按钮打开时焦点回到该触发按钮（仍可见且非 inert），由手势打开/取消时焦点回到当前页可见主导航按钮；不得把焦点抢回旧触发点

#### Scenario: 选择助手
- **WHEN** 用户在手机抽屉中选择 AI 助手
- **THEN** 抽屉关闭后最终焦点落在 `[data-testid="ai-assistant"]` 容器（不是输入框），无任务页签，不新增路由历史

#### Scenario: 折叠组深链
- **WHEN** 用户直接打开 `#/reading` 后打开手机抽屉
- **THEN** 积累分组自动展开，「原文阅读」以当前页高亮并滚入抽屉可视区

#### Scenario: 桌面无主导航按钮
- **WHEN** 用户在 ≥1024px 桌面或窄窗查看任意普通页面/任务/助手/弹层
- **THEN** `PageNavButton` DOM 为 0；关闭助手后的“可见主导航”焦点目标为侧栏 footer `nav[aria-label="AI 助手"]` 内的 AI 助手入口（当前路由在 `#/chat` 时名称为「AI 助手」，否则为「打开 AI 助手」）

### Requirement: 任务与助手只做局部切换
任务单独打开时 SHALL 只显示任务头部（`TaskRailHeader`：关闭/返回与「任务详情」）与任务内容，不显示 `WorkRailTabs`、助手页签或头部启动按钮；任务内容底部 MUST 保留既有「问 AI」/任务问答等显式打开助手的路径。显式打开助手并保留当前任务的动作包括：任务内「问 AI」、侧栏/抽屉 AI 助手入口、快捷键、`dovun-open-assistant`（如“带上当前草稿”）、`shrinkAssistant`（从独立助手缩回）以及**会话来源**（`requestChatSource`/工作活动 `openConversation`）；这些动作 SHALL 设置 `railTab='assistant'`、`chatOpen=true`，当前任务仍存在时出现 `WorkRailTabs`。**任务来源**（`dovun-open-source` 的 `task`、工作活动 `openTask`、聊天中点击任务来源）不是打开助手的动作：它打开/切换到目标任务、关闭助手外围面板、`railTab='task'`，并保留 `taskReturn`/`chat-return` 回归。打开或切换到任一任务（列表、看板、活动、任务来源、同一任务重开）均 SHALL 关闭助手外围面板并把 `railTab` 重置为 `task`，使该任务单独打开；只有 `taskReturn` 来源返回自身不计作新任务打开。

切换页签 MUST 只改变可见 pane，任务与助手 pane 保持挂载以保留编辑内容、聊天草稿、附件、滚动和返回状态，且不新增页面历史。关闭语义（`taskReturn` 无）：

- 助手页签激活时头部关闭按钮（“关闭 AI 助手”）只关闭助手（`chatOpen=false`、`railTab='task'`），任务保留并回到 `TaskRailHeader`；最终焦点 MUST 为任务编辑区标题输入框 `#work-rail-panel-task textarea[data-task-editor][aria-label]:not([disabled])`，只读/不可用时为任务头部关闭按钮 `.dovun-rail-header .dovun-rail-close`。
- 任务页签激活时头部关闭按钮（“关闭任务详情”）先走任务未保存守卫；成功后关闭任务，若助手仍打开则助手转为独立面板、无任务页签且 `ChatPanel` 显示自己的关闭按钮，最终焦点 MUST 为 `[data-testid="ai-assistant"]` 容器；无助手时最终焦点为任务行 opener（失效则桌面当前页标题、手机可见主导航按钮）。
- 助手独立打开时 MUST 保持独立面板且不出现任务页签，关闭后回桌面侧栏 AI 助手入口或手机可见主导航。
- 手机 3/4 抽屉下拉/手柄收起 MUST 与 Esc 使用同一活动页签规则：手势开始时冻结当前活动页签与任务 id；助手页签激活→只关助手；任务页签激活→走任务守卫关任务（助手保留为独立面板）；取消/失败保留原状。`taskReturn` 存在时见下一段矩阵。

`taskReturn` 存在（从聊天任务来源进入任务目的地）时，`WorkRailTabs` 与 `TaskRailHeader` 前导控件 SHALL **只有一个**「返回原对话」按钮（替换普通关闭按钮，不显示“关闭 AI 助手/关闭任务详情”双按钮；位置在最左，沿用公共 `PanelNav` back）：

| 活动页签/形态 | 头部返回原对话 | Esc / 手机下拉手柄 | 浏览器 Back/Forward | 守卫/取消结果 | 最终状态与焦点 |
| --- | --- | --- | --- | --- | --- |
| 任务页签（或任务单开） | 走任务守卫；确认后 `restoreChat`（`history.back`）回原聊天并关闭任务（含助手） | 同头部返回：走守卫后 `restoreChat` | Back：走守卫离开目的地回来源条目；Forward：恢复目的地任务 | 守卫出现时继续编辑/失败则任务、助手（若有）、草稿、路由全部保留；焦点回任务标题输入框/原触发控件 | `taskReturn` 清除；原聊天来源条目恢复（原地址、阅读位置/展开态按既有 `chat-return` 恢复），历史不新增 |
| 助手页签 | 优先 `restoreChat`（即使助手激活也回原聊天；走任务守卫） | 只关闭助手：`chatOpen=false`、`railTab='task'`，任务保留并显示仅「返回原对话」的 `TaskRailHeader`，焦点回任务标题输入框（只读回任务头部关闭/返回控件） | 同 Back：走任务守卫离开目的地回来源条目 | 守卫取消保留任务+助手+草稿；返回取消保留原状 | 返回后原聊天恢复；仅关助手时任务保留且 `taskReturn` 仍在 |

#### Scenario: 任务单独打开
- **WHEN** 用户从列表打开一个任务
- **THEN** 侧栏只显示任务详情头部，没有「AI 助手」页签，也没有头部直接启动助手的控件；任务内容底部「问 AI」仍存在且可点

#### Scenario: 显式打开助手后往返
- **WHEN** 用户在任务打开时从任务内「问 AI」、侧栏/抽屉入口、快捷键、带上当前草稿或会话来源显式打开 AI 助手，切换到任务页签再切回助手
- **THEN** 两次页签切换都不新增页面历史，任务编辑内容、未保存标题、聊天草稿、附件、滚动与返回状态保持不变；关闭助手后任务仍在且页签消失，焦点回任务标题输入框

#### Scenario: 任务+助手时再打开或切换任务
- **WHEN** 任务与助手同时打开，用户打开另一任务或重开同一任务（含任务来源）
- **THEN** 助手关闭、`railTab` 回到 `task`，目标任务以任务单开头部显示；再次点「问 AI」等显式动作才恢复局部页签

#### Scenario: 关闭任务保留助手
- **WHEN** 任务与助手同时打开且任务页签激活（无 `taskReturn`），用户关闭任务、按 Esc 或下拉手柄收起（未保存修改经守卫确认）
- **THEN** 任务关闭，助手作为独立面板保留且没有任务页签，焦点落 `[data-testid="ai-assistant"]` 容器；若选了「继续编辑」或保存失败则任务、助手、草稿与路由保持

#### Scenario: taskReturn 下助手页签 Esc 与返回
- **WHEN** `taskReturn` 存在、双页签且助手页签激活，用户先按 Esc，再按头部「返回原对话」
- **THEN** 第一次 Esc 只关助手，任务保留并显示仅「返回原对话」的 `TaskRailHeader`，焦点回任务标题输入框；点击「返回原对话」走任务守卫确认后恢复原聊天地址与阅读位置，不新增历史

#### Scenario: 助手单独打开
- **WHEN** 用户在无任务打开时从侧栏或抽屉打开 AI 助手
- **THEN** 助手作为独立侧栏或底部抽屉显示，只有助手内容；关闭后焦点回到可见主导航按钮（桌面侧栏 AI 助手入口、手机页头主导航）

### Requirement: 任务未保存守卫与来源返回保持
进入/离开任务 MUST 继续经过 `transitionFromDetail`/`prepareLeave`/`metaDirty` 守卫，覆盖侧栏/抽屉导航、关闭任务、Esc、下拉手势、浏览器 Back/Forward。既有语义保持：非文字元数据（旗标、状态、标签、清单、排期等）仍有未保存改动或保存未完成/失败、或文字本地草稿协调器 `prepareLeave` 未能安全保存时 SHALL 出现「保存未完成的编辑？」并保持「继续编辑/舍弃更改/保存并继续」语义：继续编辑保留任务/草稿/路由，保存并继续落库并离开，舍弃更改离开且不落库，PATCH 失败时保留任务与草稿且不绕过守卫；标题/正文已写入本地草稿时离开不弹确认，草稿保留并在重开任务时恢复（与 `task-parent-navigation` 既有回归一致）。聊天来源打开任务与 `taskReturn`/`restoreChat` 的来源返回 SHALL 保持原地址、阅读位置与历史状态。本轮不新增设置表单未保存守卫：设置表单离开维持现状不提示、不保存。

#### Scenario: 抽屉切页遇到未保存任务
- **WHEN** 任务有未保存的非文字元数据改动且保存未完成/失败，用户从手机抽屉选择另一个页面并在守卫框选择「继续编辑」
- **THEN** 守卫框关闭，抽屉不残留，任务、草稿与路由保持不变，焦点回到任务标题输入框（只读回任务头部关闭按钮）

#### Scenario: 保存失败不离开
- **WHEN** 用户改脏任务后触发离开并选「保存并继续」，但 PATCH 返回 500/冲突
- **THEN** 任务与编辑内容保留，路由不变，守卫不被绕过

#### Scenario: 两类来源动作不混淆
- **WHEN** 从助手点击任务来源（`dovun-open-source` task/工作活动打开任务），或从工作活动打开会话来源（`openConversation`/`requestChatSource`）
- **THEN** 任务来源打开/切换任务、关闭助手并建立 `taskReturn`；会话来源在当前任务打开时打开助手并定位来源消息（`railTab='assistant'`、`chatOpen=true`），任务保留；两者回归分别保留

### Requirement: Harness 最近会话读取失败不打开旧缓存
桌面/手机的 `Harness 会话` 入口及其最近会话菜单 SHALL 在列表读取或后台刷新失败时显示「暂时无法读取最近会话」，不得把缓存会话行作为可打开项；点击入口或菜单「前往会话列表」SHALL 进入 Harness 选择页而非恢复旧缓存。刷新失败时桌面入口不得通过 `resumeHarnessTarget` 缓存恢复会话；无错误时的最近会话切换、离线状态展示与桌面直接继续会话保持原语义。

#### Scenario: 运行中刷新失败
- **WHEN** 最近会话菜单已显示会话，同一页面在后台刷新时列表接口返回失败（不重载页面）
- **THEN** 菜单清除缓存行并显示「暂时无法读取最近会话」；点击菜单或入口进入 `#/runs?tab=sessions` 选择页，URL 不包含旧 `sessionId`

### Requirement: 系统弹层不提供重复助手入口
设置、回收站、变更历史共用弹层 SHALL NOT 在头部或底部再提供通用 AI 助手按钮/浮动胶囊，也 SHALL NOT 在桌面重复顶部三选项导航；弹层头部 SHALL 使用公共 `PanelHeader`（标题子槽/现有导航按钮/关闭按钮，不新造近似头部组件），保留关闭/返回与设置分类行为。桌面弹层 SHALL 为**非模态** Dialog（`aria-modal` false/缺省、无 focus trap、Tab 可达侧栏）；`:root` SHALL 定义与断点及瓷白主题同步的 `--dovun-nav-width`（1024–1279 为 64px，1280–1439 为 224px，≥1440 为 240px；瓷白浅色 ≥1370 为 186px 且 ≥1440 仍为 186px）；遮罩 SHALL 只覆盖侧栏以右（`left: var(--dovun-nav-width)`）；弹层容器唯一宽度上限 SHALL 为 `min(1440px, calc(100vw - var(--dovun-nav-width) - 2rem))`（普通情形实际宽 `min(78vw, 1120px)`，再受该上限约束），中心为 `calc(50% + var(--dovun-nav-width)/2)`，因此任意断点左边界 ≥ 侧栏右边界、右边界 ≤ 视口宽 - 1rem；助手 rail 作为弹层内 flex 子项占 400px（±1px），业务内容占剩余宽度且不重叠。打开弹层 MUST 从触发点击事件目标记录 opener 并保存触发视图（WebKit/Safari 点击不聚焦按钮时同样有效）；关闭/取消/Esc/遮罩后焦点 SHALL 回该有效 opener，失效则桌面回当前页标题。点击侧栏链接 MUST NOT 触发弹层关闭（点击当前已打开视图保持弹层；点击其他设置/回收站/变更切换弹层视图并保留 `previousMain`；点击普通目的地按普通导航离开弹层）；点击右侧遮罩空白 SHALL 关闭弹层回原主页面。手机弹层 SHALL 保持全屏模态，头部左侧提供同一 44px `PageNavButton`，侧栏助手入口 MUST 能在原弹层上下文打开助手且无任务页签；关闭助手后弹层仍在且不恢复旧浮动按钮；弹层内助手全屏时见手机底部抽屉要求。弹层内设置分类/返回/刷新与直接 `#/settings` 默认返回 `#/inbox` 保持现状；本轮不新增设置表单未保存守卫（提醒设置等改值未保存后切换分类/关闭不弹确认、值不落库）。

#### Scenario: 桌面弹层内从侧栏切换
- **WHEN** 桌面用户在设置弹层打开时点击侧栏「回收站」再点「变更历史」，最后关闭或按 Esc
- **THEN** 地址依次为 `#/trash`、`#/changes`，弹层内容切换且保留 `previousMain`；关闭后回到进入前的 `#/library`，焦点回侧栏设置入口（或无效时当前页标题）

#### Scenario: 桌面弹层几何与点击边界
- **WHEN** 桌面弹层在 1024/1280/1440 打开，或用户点击侧栏空白/当前设置项、弹层右侧遮罩空白
- **THEN** 侧栏右边界 ≤ 弹层容器左边界且容器右边界 ≤ 视口宽 - 1rem；点击侧栏不关闭弹层且侧栏链接以 `elementFromPoint` 命中自身；点击遮罩空白关闭弹层并回原主页面；助手 rail（400px）打开/关闭各测量一次均不遮挡侧栏或业务内容

#### Scenario: 桌面 Tab 可达侧栏
- **WHEN** 桌面非模态设置弹层打开且焦点在弹层内循环 Tab
- **THEN** 不设封闭焦点陷阱，Tab 顺序可到达侧栏可聚焦链接

#### Scenario: 手机弹层内助手与 Esc 层级
- **WHEN** 手机用户在设置弹层头部打开主导航、从侧栏选择 AI 助手，随后按 Esc
- **THEN** 助手抽屉盖在弹层内容上且无任务页签、旧 fab 不存在；第一次 Esc 只关闭助手并聚焦弹层头部主导航按钮，阻止 Radix 关闭弹层；第二次 Esc 关闭弹层回原主页面；上层普通 Dialog/Menu/Select/Popover 打开时 Esc 只关上层，不抢占

#### Scenario: 手机弹层内切页与保留主页面
- **WHEN** 手机用户在弹层头部打开抽屉并分别选择普通页面、回收站、AI 助手
- **THEN** 选择普通页面关闭弹层并导航；选择回收站保持弹层并切换视图、保留原主页面；选择助手关闭抽屉并在弹层上下文打开助手底部抽屉；关闭助手后弹层仍在

### Requirement: 手机底部抽屉全屏导航与 Esc 单一归属
手机 <1024px 任务/助手/弹层助手底部抽屉在 3/4 档 SHALL 不显示主导航按钮；拉至 `data-sheet-snap="full"` 且主区 `main[inert]` 时，`WorkRailTabs`/`TaskRailHeader`/`ChatPanel` 头部 SHALL 提供同一个 44×44px `PageNavButton` 并打开普通页面同一抽屉。弹层上下文助手全屏时：助手 sheet 头部 SHALL 是唯一可访问的主导航按钮（恰 1 个）；弹层头部与业务内容包装 MUST 设为 `inert`/`aria-hidden`，主页面 `main` 也加 `inert`；半屏时仅弹层头部保留 1 个主导航按钮（助手 sheet 头部无），`main` 不因弹层助手额外 inert（弹层自身模态语义保留）；收起/关闭助手后移除 wrapper `inert`/`aria-hidden` 与 `main` 额外 inert，焦点按 Esc/关闭规则回弹层头部主导航。关闭抽屉 MUST 保留任务/助手草稿与滚动，焦点回全屏头部主导航。Esc 单一归属：上层普通 Radix Dialog（非 `data-mobile-nav-page`）/DropdownMenu/Select/Popover 先自行处理 Esc；左侧抽屉打开时只关抽屉；弹层+助手第一次 Esc 只关助手并聚焦弹层头部主导航、第二次关弹层；普通底部抽屉 Esc 只关活动 pane（助手只关助手；任务走守卫，`taskReturn` 按矩阵恢复原对话或仅关助手）。

#### Scenario: 全屏抽屉打开同一导航
- **WHEN** 用户把手机任务或助手抽屉从 3/4 拉到全屏
- **THEN** `main` 为 `inert`，头部恰有 1 个 44×44px 主导航按钮，点击打开同一 `dovun-main-navigation` 抽屉；关闭抽屉后任务/助手仍在、草稿和滚动保留、焦点回全屏头部主导航

#### Scenario: 弹层助手半屏与全屏
- **WHEN** 手机在设置弹层内打开助手并拉到全屏，再按 Esc 关闭助手
- **THEN** 半屏时可见“主导航”按钮恰 1 个且位于弹层头部；全屏时弹层头部/内容包装为 `inert`/`aria-hidden`、`main[inert]`，可见“主导航”按钮恰 1 个且位于助手 sheet 头部；Esc 关闭助手后弹层恢复可访问、焦点落回弹层头部主导航，弹层保持打开

#### Scenario: 双页签全屏 Esc
- **WHEN** 手机任务与助手双页签全屏，按当前活动页签按 Esc
- **THEN** 助手页签激活时只关闭助手，任务保留并回到 `TaskRailHeader`，焦点回任务标题输入框；任务页签激活时先走任务未保存守卫，确认后任务关闭且助手独立保留（焦点助手容器），守卫选继续编辑或保存失败则任务、助手、草稿保持；若存在 `taskReturn`，任务侧确认后恢复原对话，助手侧只关助手

#### Scenario: 上层菜单不被抢占
- **WHEN** 全屏抽屉或手机弹层打开着日期 Popover、三点菜单或确认 Dialog 时按 Esc
- **THEN** 只关闭该上层，抽屉/助手/弹层保持，关闭上层后焦点回原控件

### Requirement: 旧 #/more 链接回退
`more` SHALL 不再是合法视图，`MorePage` 及客户端引用 MUST 删除。`parseHash` 遇到首段 `more` SHALL 解析为 `today`（不渲染旧地图、不闪帧）；`useHashRoute` 在初始与每次 hash/popstate 同步时对 `#/more`、`#/more?x=1`、`#/more/foo` 等首段 `more` 执行 `history.replaceState` 到 `#/today`（丢弃 query/额外路径），不得新增历史条目；从其他页面进入时 Back SHALL 回到进入前页面，不得回到旧 `#/more` 或形成重定向循环。

#### Scenario: 冷启动与页内进入 #/more
- **WHEN** 用户直接打开 `/#/more`，或在 `#/library` 后进入 `#/more?x=1`
- **THEN** 地址最终为 `#/today` 并显示今天页，不渲染旧地图；冷启动 history 条数与直开 `#/today` 一致；页内进入后 Back 回 `#/library`

### Requirement: 应用内功能手册与实现一致
`server/src/agent/app-knowledge.ts` 的 `more`、`assistant`、`plan`、`settings`、`proposals`、`runs`、`focus` 等用户可见条目 SHALL 与实际行为一致：无手机助手球、无固定规划底栏/隐藏恢复入口、唯一侧栏与主导航抽屉、任务单开无助手页签但保留底部「问 AI」、显式打开后局部页签与关闭语义、任务来源与会话来源区分、系统弹层无重复助手且桌面非模态/侧栏可切换、手机弹层助手 Context 与 Esc、`#/more` 回今天、规划页内暂存计数与「安排…」点选/拖拽规则。手册未跟上不得打包或部署。必须有可执行测试（`server/src/agent/app-knowledge.test.ts`）断言这些条目存在、包含当前行为关键词且不含旧特征串（“右下角的助手按钮”“右下角的浮动助手按钮”“恢复底栏”“更多页”“弹层内的‘AI 助手’按钮”“底栏已隐藏”“关闭工作侧栏”）。

#### Scenario: 手册核对
- **WHEN** 运行 `npx vitest run src/agent/app-knowledge.test.ts`（server）或内置助手查询 `more`/`assistant`/`plan`/`settings`
- **THEN** 测试通过并返回当前实际入口、交互和约束，不包含已移除的助手球、固定底栏、恢复底栏、弹层重复助手或“任务单开直接显示助手页签”等旧行为
