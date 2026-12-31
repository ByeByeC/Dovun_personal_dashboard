## Why

当前桌面、窄窗和手机已经共用左侧 `Sidebar`，但通用 AI 助手、旧 `#/more` 导航页、设置/回收站/变更弹层的助手入口与规划底部暂存栏仍在提供第二套入口或全局出口，导致同一个功能有重复路径。老板只想要一个侧栏，保留页面内完成任务所需的局部切换与规划操作。

## What Changes

- 全局页面入口只保留 `Sidebar`：桌面常驻、1024–1279px 图标窄栏、手机由页头/头部同一个主导航按钮打开左侧抽屉；当前页语义、深链展开、滚动可见与焦点恢复补齐。
- 收掉手机右下角助手球；任务单独打开只显示任务头部（保留任务内容底部既有「问 AI」/任务问答等显式路径），只有从侧栏/抽屉/快捷入口/任务内动作/会话来源（`requestChatSource`/`openConversation`）显式打开助手且任务仍存在时才出现 `任务 / AI 助手` 局部切换；打开或切换任务会关闭助手并回到任务单开；关闭当前页签只关对应一侧，关闭任务时助手可独立保留，助手单独打开不出现任务页签；保留任务未保存守卫与来源返回，不新增设置表单未保存守卫。
- 设置/回收站/变更共用弹层去掉重复助手按钮与桌面顶部三选项；桌面改为非模态，遮罩和内容避开侧栏且侧栏可点击承接这三个全局入口，保留弹层内设置分类、返回与关闭；手机弹层页头保留主导航按钮，从侧栏打开的助手仍在弹层上下文内打开并可逐层返回（Esc 先关助手再关弹层）。
- 手机 ≤639px 取消规划固定底部暂存 dock 与「恢复底栏」；规划暂存收敛为页头附近唯一入口打开的页内非模态面板（高度上限、内部滚动、打开时网格仍可见可落点），保留待安排、逾期、加入/移出暂存、收起再打开、全部暂存行真实拖拽源，并补可点击「安排…」路径（拒绝空排期、校验/失败保留暂存，保存成功才移出）。旧 journey 忽略 `dockHidden`、映射 `mobileTrayOpen` 并恢复 `stagedIds`。
- 旧 `#/more` 链接进入时以 replace 替换为 `#/today`，不渲染旧导航地图；移除 `MorePage` 与 `more` 视图。
- 同步内置助手应用功能手册与相关 OpenSpec、单元和 e2e 测试。

## Capabilities

### New Capabilities
- sidebar-navigation：全局单侧栏、手机抽屉、当前页与焦点、任务/助手局部切换、系统弹层导航承接和旧链接回退。

### Modified Capabilities
- planning-calendar：手机规划暂存改为单一页内入口和页内面板，取消固定底栏与恢复底栏。

## Impact

- 主要影响 `client/src/App.tsx`、`Sidebar`、`MobileNavigationDrawer`、`page-nav`、`WorkRailTabs`、`WorkspaceModal`、`SettingsView`、`MorePage`、`useHashRoute`、`PlanPage` 与 `MobilePlanTray`，以及对应样式、i18n、`server/src/agent/app-knowledge.ts` 与 e2e 用例。
- 不改后端数据模型、同步、模型接入、默认工作流、共享配置或已安装应用；旧 `#/more` 只做客户端 replace 重定向。
