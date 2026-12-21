# Tasks

## 1. 配对启动与协议

- [x] 1.1 将连接命令和执行器启动改为只要求服务器与令牌，兼容读取旧配置但不再要求 `roots`；用 `server/src/node-agent/agent.test.ts`、`runner-settings.test.ts` 验证无目录启动及命令不含 `--roots`。
- [x] 1.2 在 Harness 协议中增加可协商的原生项目索引结果及功能标识；用协议解析和服务端旧能力测试验证新版字段只发给已声明支持的 peer。

## 2. 原生项目发现与访问边界

- [x] 2.1 移除 Codex、Claude Code、ZCode、OpenCode、Grok、DSH、Kimi Code 原生索引的共享根目录过滤，聚合各来源的原生项目并规范化去重；用各适配器既有测试及旧根目录外项目用例验证发现和跨项目线程拒绝。
- [x] 2.2 调整 Harness 控制器的新建、恢复、续聊、文件和产物读取，使设备配对取代根目录限制而项目内路径及原生权限不变；用 `harness-sessions.test.ts` 和控制器测试验证旧根目录外会话可恢复、逃逸路径仍拒绝、只读及审批设置保持。
- [x] 2.3 服务端幂等保存原生项目并在 Harness 列表返回自动项目及分页状态；用 `harness-sessions.test.ts` 验证无会话项目、重复索引、撤销配对及跨项目绑定场景。
- [x] 2.4 移除通用编排已验证项目位置受旧 `roots` 二次过滤的限制，保留受管 worktree 约束；用编排和 runner 测试验证项目探测及非受管 worktree 拒绝。

## 3. 桌面与项目选择界面

- [x] 3.1 桌面端配对直接保存服务器与令牌并启动，不再选择目录，移除共享目录编辑入口且兼容旧配置；用 `cargo test` 覆盖直接配对、旧配置读取、撤销及来源校验。
- [x] 3.2 更新电脑设置组件和中英文文案，去掉共享目录管理与目录授权说明；用前端组件测试和 `npm run i18n:check` 验证设置页只呈现设备配对及状态。
- [x] 3.3 将 Harness 项目选择器改为原生项目列表、分页加载和失败重试，不再提供手动目录确认；用组件测试及 `e2e/harness-sessions.spec.ts` 验证桌面和手机可直接选择自动项目。

## 4. 个人助手接入原生项目

- [x] 4.1 个人助手授权改为核对已配对设备、已验证原生项目和单次批准，不再核对节点共享根目录；执行器以批准冻结的项目根目录完成受限读取，用个人授权契约测试覆盖旧根目录外项目、越界路径和撤销。
- [x] 4.2 个人助手项目工具复用自动原生项目列表，去掉添加目录确认但保留读取操作批准；用 `e2e/personal-assistant.spec.ts` 验证选择原生项目、批准读取及原时间线回执。
- [x] 4.3 个人交办预览主动刷新在线电脑报告的 Harness 原生项目，未点名时也列出匹配候选；多个电脑、Harness 或项目由本人选择并二次确认，部分发现失败可提示和重试。用服务端测试及 `e2e/personal-assistant.spec.ts` 验证自发现目录、歧义选择、确认前不派发和目标变更失效。

## 5. 手册与整体验收

- [x] 5.1 更新 `server/src/agent/app-knowledge.ts` 和相关使用说明，明确直接配对、自动原生项目、工作区同步独立及 Harness 权限不变；用应用手册测试和中英文检查验证说明与界面一致。
- [x] 5.2 运行受影响的服务端、客户端、桌面测试及标准构建，修复本次改动导致的失败并记录实际通过命令。
- [x] 5.3 运行受影响 Playwright 场景，端到端验证未绑定同步工作区的已配对电脑可直接列出并使用旧 `roots` 外的原生 Harness 项目，且个人读取确认和 Harness 原生审批仍生效。

### 验收记录

- `npx tsc --noEmit -p server`、`npx tsc --noEmit -p client`、`npm run i18n:check`、`npm run controls:check` 通过。
- 六个受影响服务端测试文件共 87 项通过；客户端 156 个文件共 980 项通过；`npm run build` 通过。
- `e2e/personal-assistant.spec.ts` 在 `chromium`、`mobile`、`webkit-chat` 共 30 项通过，其中真实节点用例覆盖旧 `roots` 外项目、单次读取批准、未点名交办、非可信点击拒绝及确认后冻结目标。
- `e2e/harness-sessions.spec.ts` 的原生项目跨端控制与 Kimi Code 原生工具审批两项通过。
- 完整 `npm test` 在 300 秒执行窗口内未结束；其中 `memory-access/store.location.test.ts` 有 6 项既有存储位置失败，单独复验仍失败，与本次派发链路无关。原生产物旧共享根目录断言已修正，并在上述 87 项中通过。

## Workflow follow-up

- 验收与代码复核完成后归档 `device-paired-harness-projects`。
- 核对归档后的主规格、最终差异及工作区中与本任务无关的既有修改。
