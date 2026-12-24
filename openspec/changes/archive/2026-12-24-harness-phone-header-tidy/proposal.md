# Proposal

## Why

手机上打开一条 Harness 对话时，顶栏同时放了返回、全局导航、标题里的分栏图形、状态点、「权限 · 模型」和「…」共 6 个控件，标题常被挤成几个字。其中两处重复让人分不清：全局导航和「点标题切会话」用的是一对镜像的分栏图形；回会话列表有返回、点标题和「…」里的「前往会话列表」三条路，第三条在手机上调用的就是返回。用户看过实际截图后说「有点乱和冗余」。

## What Changes

- 手机顶栏的标题改为带下拉箭头的会话切换入口，去掉标题里的分栏图形；返回和全局导航不变。
- 会话状态只在需要留意时出现并带文字（待确认、执行中、电脑离线、正在启动、启动失败、正在同步、会话暂不可用）；已连接时不再显示，但读屏仍能读到。窄屏下「待确认」不再被藏成只剩图标。
- 「权限 · 模型」在手机上做成和返回、「…」一样的圆底图标按钮，不再带常驻底色。
- 手机上「…」菜单去掉「前往会话列表」，只留选择项目和来源会话；没有内容时整个按钮不显示。
- 同步应用内手册的运行条目。桌面顶栏不变。

## Capabilities

### New Capabilities

（无。）

### Modified Capabilities

- `harness-conversation`：新增「手机顶栏」的要求，规定会话切换入口的图形、状态的显示规则、「…」菜单的范围，以及桌面顶栏不受影响。

## Impact

- 客户端：`client/src/components/workspace/HarnessSessions.tsx` 的 `HarnessDetail` 头部；`HarnessStatusPill` 新增可选的紧凑模式；`HarnessSettings`、`OpenCodeSessionSettings` 的头部触发器新增可选的图标按钮形态；`harness-thread-chrome.css` 新增紧凑规则；`workspace.json` 中英新增状态短文案。
- 手册：`server/src/agent/app-knowledge.ts` 的 `runs` 条目一句。
- e2e：`harness-sessions`、`harness-review` 等用到顶栏按钮的用例按新行为补断言，桌面用例不变。
- 设计对照 demo：`client/harness-header-demo.html`、`client/harness-header-demo-frame.html` 和 `client/src/dev/harness-header-demo*`，已获用户确认，实现后保留作规范对照。
- 不改接口、数据库和派发协议，没有迁移；不影响同步和自动化开关。
