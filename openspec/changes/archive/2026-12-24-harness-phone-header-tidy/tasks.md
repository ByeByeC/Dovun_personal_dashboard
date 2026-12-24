# Tasks

## 1. 组件能力

- [x] 1.1 核对工作树里已有的三个可选能力并补单测：`HarnessStatusPill` 传 `shortLabel` 时显示短文字、完整状态进 `aria-label`、`tone` 为 `ready` 时带 `data-compact` 且文字仍是「已连接」，不传时与现状一致；`HarnessSettings`、`OpenCodeSessionSettings` 传 `iconButton` 时触发器带 `data-size="icon-sm"`。验证：新增 `HarnessThreadChrome.test.tsx` 与触发器单测通过。
- [x] 1.2 在 `client/src/i18n/locales/zh-CN/workspace.json` 和 `en/workspace.json` 新增 `harness.statusShort` 的 8 个短状态（待确认、执行中、离线、启动中、失败、同步中、不可用、已连接）。验证：`npm run i18n:check` 通过。

## 2. 正式页面

- [x] 2.1 改 `HarnessDetail` 的手机头部：标题用 `ChevronDown` 替换 `PanelRight`，保留 `aria-haspopup="dialog"`、`aria-expanded` 和关闭后回焦；状态在手机上传 `shortLabel`；「权限 · 模型」两个触发器在手机上传 `iconButton`；「…」在手机上去掉「前往会话列表」，没有菜单项时不渲染。桌面分支不动。验证：`npx tsc --noEmit -p client` 通过，`npm run controls:check` 通过。

## 3. e2e 回归

- [x] 3.1 在 `e2e/harness-sessions.spec.ts` 的手机流程里补新行为的断言：已连接时 `header [role=status]` 仍有「已连接」文字但不可见；「…」菜单里没有「前往会话列表」且有「选择项目」；标题按钮带下拉箭头且可访问名不变。验证：临时还原页面改动时新断言失败，恢复后通过。
- [x] 3.2 在 `e2e/harness-review.spec.ts` 的手机流程里补「待确认」带文字且可点的断言。验证：同上，先红后绿。
- [x] 3.3 跑受影响的用例：`harness-sessions.spec.ts` 在 chromium、mobile、webkit-chat 三个项目；`harness-entry.spec.ts`、`harness-recovery-ui.spec.ts`、`svg-chat-viewport.spec.ts`、`conversation-visual-unification.spec.ts` 在各自所属项目；`harness-review.spec.ts` 在 `playwright.harness-review.config.ts` 下。验证：全部通过，无跳过、无重试；跑不了的项目如实记录原因。

## 4. 应用内手册

- [x] 4.1 更新 `server/src/agent/app-knowledge.ts` 的 `runs` 条目里手机顶栏那句：状态只在需要留意时出现并带文字、标题带下拉箭头用于切会话、「…」里是选择项目和来源会话。验证：`server/src/assistant-context.test.ts`、`assistant-identity-context.test.ts` 在隔离临时库下通过（Node 22）。

## 5. 集成核对

- [x] 5.1 用 Node 22 跑 `cd client && npx vitest run harness`，再跑 `npm run i18n:check` 和 `npx tsc --noEmit -p client`。验证：全部通过。
- [x] 5.2 在真实页面核对一遍浅色、深色和 320px 宽度（用 3.3 的 mobile 项目截图或隔离预览）。验证：与 demo 的「方案」一致，「待确认」在 320px 下有文字。
- [x] 5.3 `openspec validate harness-phone-header-tidy` 通过。

## Workflow follow-up

- 实现并验收后归档：`openspec archive harness-phone-header-tidy`。
- 不提交、不打包、不部署；demo 文件保留作规范对照，是否入库由用户决定。
