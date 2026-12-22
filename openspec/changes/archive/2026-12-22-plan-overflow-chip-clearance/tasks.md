## 1. 布局修复
- [x] 1.1 在 `client/src/lib/plan-layout.ts` 让已渲染卡片和「+N」跨组检测真实矩形相交，只在相交时合并共享占位并重新布局，保持组内手动顺序、临时 pin 与「+N」折叠语义。验证：`npx vitest run client/src/lib/plan-layout.test.ts`。
- [x] 1.2 在 `client/src/lib/plan-layout.test.ts` 覆盖午夜/日间跨组「+N」对普通卡、相邻「+N」、边界接边不合并、临时 pin、手动换列与短卡 20px 高度不变。验证：新增单测在修复前为红、修复后全部通过。

## 2. 回归与文档
- [x] 2.1 在 `e2e/plan-overlap-lanes.spec.ts` 增加窄屏与桌面午夜/日间跨组「+N」回归、24px 高度、隐藏任务数字入口打开、边界接边整宽回归。验证：`npx playwright test e2e/plan-overlap-lanes.spec.ts --project=chromium --project=mobile`，新增用例修复前为红、修复后通过。
- [x] 2.2 同步 `server/src/agent/app-knowledge.ts` 规划说明与 `planning-calendar` 现行规格，说明跨组「+N」只在真实遮挡时扩大共享占位、保持 24px 入口与短卡 20px 高度。验证：相关测试与 `openspec validate --specs` 通过。

## 3. 验收与归档
- [x] 3.1 运行相关单测、规划分列 Chromium/mobile 回归、相关规划页回归、类型检查、`controls:check`、`i18n:check`、手册相关测试与仓库检查。验证：命令结果记录在验收记录。
- [x] 3.2 验收通过后归档本次 OpenSpec 变更并创建仅涵盖 P2 的本地提交。验证：工作树干净、提交包含预期文件且未推送或合并。

## 验收记录（2026-12-22 P2 跨组 +N 遮挡修复）
- 工作树 `codex/plan-card-overlap`，基准 HEAD `d318821a`；只修复 Grok CR 的 P2，未触及无关 P3，未提交绕过迁移/测试脚本。
- 修复前红：单测 4 failed / 28 passed，分别命中 `card:previous×more`、`card:next×more`、`more×more` 及 pin/manual 用例中的跨组相交；Playwright `-g "跨组"` 在原始实现上午夜与日间两条新回归均期望 `count: 2` 实得 `count: 1`（边界接边用例同步修正了 `aria-label` 的「，点击查看」后缀断言）。
- 修复后绿：`npx vitest run client/src/lib/plan-layout.test.ts` 32 passed；`npx vitest run client/src/lib/plan-layout.test.ts client/src/lib/plan-drag.test.ts client/src/lib/plan-lane-order.test.ts client/src/lib/plan-time-bands.test.ts` 76 passed。
- Playwright：`E2E_DATABASE_FILE=agent-studio-plan-p2-full.db npx playwright test e2e/plan-overlap-lanes.spec.ts --project=chromium --project=mobile` 25 passed、3 skipped（均为 mobile 既有桌面专属跳过）；相关 `e2e/plan-seven-day.spec.ts`、`e2e/plan-time-bands.spec.ts`、`e2e/plan-drag-stability.spec.ts --project=chromium` 23 passed。
- 类型与仓库检查：`npx tsc --noEmit -p client`、`npx tsc --noEmit -p server`、`npm run controls:check`、`npm run i18n:check`、`openspec validate --specs`、`git diff --check` 通过；`server/src/assistant-context.test.ts` 在隔离临时库 14 passed（本轮未改学习助手条目或版本号，未将学习提示词快照纳入）。
- 数据库：基线从零迁移存在重复加列，E2E 仅在独立工作树测试启动临时用 `prisma migrate diff` 生成 schema SQL + `app_data_migrations` 经 `prisma db execute` 写入专用隔离测试库；测试结束后已还原 `e2e/prepare-db.mjs` 并删除自建的 `agent-studio-plan-p2-*.db` 与临时运行目录。
