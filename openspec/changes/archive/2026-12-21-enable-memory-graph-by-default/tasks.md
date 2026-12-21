# Tasks

## 1. 默认开关与功能手册

- [x] 1.1 将统一记忆图谱改为未配置时默认开启，支持大小写不敏感的显式开启和关闭值，并用开关单元测试覆盖未配置、开启、关闭及进程级覆盖。
- [x] 1.2 更新图谱开关回归测试，验证默认态视角、显式关闭态旧工作图、个人入口能力和越权拒绝，运行 `npx vitest run src/application/memory-graph-flag.test.ts src/application/memory-graph.test.ts src/application/memory-graph-security.test.ts` 通过。
- [x] 1.3 更新 `server/src/agent/app-knowledge.ts` 中默认关闭及个人图谱入口的说明，核对默认开启、显式关闭和同步副本召回限制与实际行为一致。

## 2. 集成验收

- [x] 2.1 分别以未配置和 `DOVUN_MEMORY_GRAPH=0` 运行 `e2e/memory-graph-flag.spec.ts`，验证默认开启的视角与个人入口、显式关闭的旧工作图和中英文界面。
- [x] 2.2 运行 `npm run build -w server` 与 `npm run build -w client`，确认服务端和前端构建通过。

## Workflow follow-up

- 验收通过后归档变更并核对主规格。
