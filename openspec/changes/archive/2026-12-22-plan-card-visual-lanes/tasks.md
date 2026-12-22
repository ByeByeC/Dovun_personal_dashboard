## 1. 共享尺寸与布局
- [x] 1.1 在 `client/src/lib/plan-layout.ts` 抽出绘制与分列共用的卡片档位、高度和实际视觉区间（含靠近 24:00 的向上容纳），并让重叠组、并发、列分配、复用、固定可见、手动分组和 `+N` 全部改用该视觉区间；午夜「+N」按最小高度向上收进后的区间合并。验证：`npx vitest run client/src/lib/plan-layout.test.ts` 覆盖截图时间组合、恰好接边、最小高度真实重叠、午夜边界、真正超短任务、午夜「+N」合并、手动顺序与 `+N`。
- [x] 1.2 在 `client/src/components/plan/PlanPage.tsx` 让卡片绘制、`LaneMoreButton`、`groupSpans`、`occupied` 与 `layoutLanes` 使用同一 `dayEndMin` 视觉区间，保持拖拽当期分组/高亮、手动换列和 `+N` 语义及无障碍。验证：相关单测与规划页 e2e 通过。

## 2. 回归与应用手册
- [x] 2.1 在 `e2e/plan-overlap-lanes.spec.ts` 增加截图时间组合、恰好接边、较短卡视觉真实重叠、午夜普通卡与 23:59 起始任务、23:59—24:00 真正超短卡、午夜「+N」合并及窄屏/手机实际渲染回归，验证真实矩形无重叠、末尾留在时间格内、列属性与整宽左对齐、保存时间字段保留、既有拖动/`+N` 可达。验证：`chromium`、`mobile` 通过（新回归在修复前实测为红）。
- [x] 2.2 核对并同步 `server/src/agent/app-knowledge.ts` 中规划说明，使其描述按实际视觉高度分列、无视觉重叠上下排、接边规则与 24:00 前向上收进及「+N」合并。验证：服务端助手上下文与手册相关测试通过。

## 3. 验收与归档
- [x] 3.1 运行针对性单测、相关规划页 Playwright（桌面、mobile、适用 WebKit）、类型检查、`controls:check`、`i18n:check` 及必要仓库检查。验证：命令结果记录在最终报告。
- [x] 3.2 验收通过后按 OpenSpec 规范同步并归档本次变更。验证：`openspec validate --specs` 与归档目录存在。

## Workflow follow-up
- 不提交、不推送、不安装、不部署；测试只用隔离的 e2e/临时数据库，不碰主工作树、用户数据库或服务。

## 验收记录（2026-12-22 午夜边界补验）
- 工作树 `codex/plan-card-overlap`，保留上一轮未提交改动；本轮仍不提交、推送、部署。
- 修复前红：隔离库运行 `npx playwright test e2e/plan-overlap-lanes.spec.ts --project=chromium -g "午夜"`，新增 3 条回归实测 3 failed：午夜普通卡/起始任务与真正超短卡均期望分列 `count: 2` 实得 `count: 1`；午夜「+N」期望 2 个入口且末个 `+2`，实得 3 个入口。
- 修复后绿：同一午夜回归 `3 passed`；完整 `e2e/plan-overlap-lanes.spec.ts --project=chromium --project=mobile` 19 passed、3 skipped（均为 mobile 上既有桌面专属用例）；相关 `e2e/plan-seven-day.spec.ts`、`e2e/plan-time-bands.spec.ts`、`e2e/plan-drag-stability.spec.ts --project=chromium` 23 passed。
- 单测与检查：`npx vitest run client/src/lib/plan-layout.test.ts` 27 passed；`npx tsc --noEmit -p client`、`-p server` 通过；`npm run controls:check`、`npm run i18n:check`、`openspec validate --specs`、`git diff --check` 通过；`server/src/assistant-context.test.ts` 14 passed。
- 数据库：基线存在重复加列迁移，e2e 仅在隔离测试库临时用 schema 差分+`prisma db execute` 等效 `db push` 启动；未保留任何 `prepare-db`/`db-migrate` 绕过改动，临时测试库已清理。
