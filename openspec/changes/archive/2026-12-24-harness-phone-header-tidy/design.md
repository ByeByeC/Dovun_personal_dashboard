# Design

## Context

动机见 proposal.md。基于 `08384f7c` 的现状：

- 头部由 `HarnessDetail`（`HarnessSessions.tsx`）经共用的 `ConversationShell` 传给 `PanelHeader`。手机布局（`layout === 'single'` 且有 `contextPanel`）下依次是：返回、全局导航（`NavIconButton`，`PanelLeft`）、标题按钮内嵌的 `PanelRight`，右侧是 `HarnessStatusPill`、「权限 · 模型」（`HarnessSettings trigger="pill"`，OpenCode 和 DSH 用 `OpenCodeSessionSettings`）和「…」菜单。
- 手机的样式规则分散在两处，触发条件也不同：`harness-thread-chrome.css` 用 `@media (max-width: 640px)` 把非「待确认」的状态文字藏掉；`harness-review.css` 用 `@container conversation` 在不超过 640px 时给两个胶囊 44px 下限，在不超过 360px 时把「待确认」的文字也藏掉。桌面的窄分栏同样会命中容器查询。
- `statusPill` 由底层连接状态、是否有待确认、是否有执行中的轮次合成 `{ tone, label }`。电脑已连接时仍可能是「待确认」或「执行中」，所以「是否显示」只能看 tone。
- e2e 有多处 `header [role=status]` 断言文字是「已连接」（`harness-sessions.spec.ts` 7 处，跑在 chromium、mobile 和 webkit-chat 项目里）；`harness-recovery-ui.spec.ts` 两处断言「已连接」可见（桌面项目）。另有 8 处用例按可访问名使用顶栏按钮。
- 应用内手册 `appKnowledge` 的 `runs` 条目写着「手机上只显示图标」和「三点菜单里有「前往会话列表」」。
- 设计对照 demo（`client/harness-header-demo.html`）已获用户确认。为了让 demo 用真实组件搭出「方案」，工作树里已经加了三个向后兼容的可选能力和对应样式，均未提交、未接入正式页面：`HarnessStatusPill` 的 `shortLabel`，`HarnessSettings` 和 `OpenCodeSessionSettings` 的 `iconButton`，以及 `[data-compact]` 的样式规则。

## Goals / Non-Goals

**Goals:**

- 手机顶栏常驻 4 个控件（返回、全局导航、「权限 · 模型」、「…」），连接正常时标题尽量完整。
- 未就绪的状态在任何屏宽下都有文字，点「待确认」仍能到确认卡片。
- 桌面顶栏的行为和外观不变。

**Non-Goals:**

- 不合并「返回」和「点标题」两条回列表的路径：返回会退出对话并保留列表筛选，点标题留在对话里快速切换，右侧抽屉是手机手势规范要求必须留入口的。
- 不改手势，不改桌面标题的最近会话菜单，不改 `PanelHeader` 和 `ConversationShell` 这两个共用组件。
- 不把手机规则从媒体查询整体迁到容器查询。

## Decisions

1. **用「是否传入 `shortLabel`」作为手机紧凑模式的开关**，不新做组件，也不改默认行为。同一组件同时服务桌面和手机，默认行为不变时桌面回归风险最小。备选「按容器宽度自动进入紧凑模式」被否：桌面窄分栏会跟着变，违反桌面不动。
2. **已连接时不卸载状态元素，只做视觉隐藏**，保留 `role="status"` 和完整文字。现有 7 处 e2e 断言依赖这个元素的文字，读屏用户也需要知道连接状态，卸载会同时破坏两者。
3. **是否显示看 `statusPill.tone !== 'ready'`**，不看底层连接状态，因为已连接时仍可能「待确认」或「执行中」。这样也自然覆盖「正在启动」，第一版按固定清单判断时漏过它。
4. **紧凑规则压过两处藏文字的规则，但不改原规则**：选择器写成 `.harness-thread .assistant-header .harness-status-pill[data-compact] …`。原规则还要管桌面的窄分栏。
5. **「权限 · 模型」在手机上传 `iconButton`**，触发器改为 `size="icon-sm"`，由共用顶栏已有的规则给它 44px 点击目标和 32px 圆底。备选「只去掉底色」被否：那样图标没有圆底，和旁边三个圆钮不一致。
6. **「…」是否显示由菜单项决定**：手机上不放「前往会话列表」，项目和来源会话都没有时不渲染触发器。按钮的可访问名保持不变，现有用例里的会话都有项目，不受影响。
7. **标题的箭头沿用桌面标题切换器的 `ChevronDown`**。评审里 Codex 提过「下拉箭头会被当成下拉菜单」，最终共识是：手机上用户要的是「点标题换一条会话」，右侧抽屉能满足；镜像的分栏图形才是「乱」的来源，必须去掉。
8. **短状态文案新增 `harness.statusShort.*`**（中英各 8 个），完整状态沿用现有键。

## Risks / Trade-offs

- [未就绪时标题会变短] → 接受。状态只在那时出现，而那正是它最值得占位置的时候；箭头和点击区域保留。demo 实测 390px 宽、8 个字的标题在出现「待确认」时剩约 5 个字。
- [已连接在手机上看不到] → 离线、失败等状态都有文字；读屏能读到「已连接」；会话列表和会话审阅里仍有连接状态。
- [容器查询和媒体查询并存] → 紧凑规则只用属性选择器、优先级更高，不动原规则；在 mobile 项目和 320px 宽度各验证一次。
- [工作区由多个会话共用] → 只改上面列出的文件，不提交，不碰别人的未提交改动。
