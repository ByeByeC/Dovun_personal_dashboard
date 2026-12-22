# Tasks

## 1. 现状与改动前测试基线

- [x] 1.1 核对 HEAD、未提交文件、`docs/architecture-current.md`、`CONTEXT.md`、应用内手册和真实模块，定稿 proposal／design／specs／tasks；结束状态是来源需求与设计推断分开、七类适配器及底座复用证据齐全，运行 `openspec validate dovun-task-ai-workflow --type change --strict --no-interactive`。
- [ ] 1.2 在干净合成数据入口运行 `npm ci`、`npm test`、`npm run build`，并保存原 HEAD、Node／npm／OS、依赖和日志；失败时记录精确用例、是否阻断后续客户端测试及隔离复跑结果，不把未运行层计为通过。
- [ ] 1.3 运行核心 `npx playwright test e2e/global-assistant.spec.ts e2e/assistant-errors.spec.ts e2e/schedule.spec.ts e2e/platform.spec.ts e2e/harness-sessions.spec.ts --project=chromium` 与 `npm run e2e:orchestration`；结束状态是助手、任务／排期、Handoff、Harness 和编排成功／失败路径均有原代码结果及 trace，明确所有模型／CLI 桩范围。
- [ ] 1.4 启动全量 `npm run e2e`，保留完整日志和测试产物；超时或红灯只做一次有变量的复跑，按环境、基线缺陷、后续回归风险分类，交接精确命令、日志路径和未跑项。

## 2. 数据、权限边界与统一执行回执

- [x] 2.1 增量实现 WorkRequest／WorkAttempt、活动验收和产物引用的 Prisma 结构与迁移，保留所有旧行及 `HarnessSession.sourceSessionId` 的分支含义；用合成旧 Task／Conversation／Handoff／Run／Orchestration 副本验证迁移前后 ID、revision、hash、外键和回滚，运行 `npm test`。
- [x] 2.2 实现工作请求的来源、不可变 brief/hash、目标快照、requestId 幂等和返工 group；单测覆盖来源被改、同 ID 不同内容、重复请求、失效附件和秘密字段拒绝，结束状态是已发交代不可变，运行 `npm test`。
- [x] 2.3 实现 owner-only 工作流服务与外部 MCP 隔离，复用现有 memory access、命令／Proposal、节点和目录校验；集成测试覆盖外部连接派发、越清单读取、记忆撤回、离线节点、未验证位置和高级权限均被拒，运行 `npm test`、`npm run test:bdd` 和 `npx playwright test e2e/platform.spec.ts --project=chromium`。
- [x] 2.4 实现统一回执 DTO 和 Harness 投影，覆盖收件、等待、受理、运行、完成、失败、中断、过期、未知、重复／晚到及旧 epoch；结束状态是 DTO 不另写可编辑执行状态，运行 `npm test` 和 `npx playwright test e2e/harness-sessions.spec.ts --project=chromium`。
- [x] 2.5 更新 `server/src/agent/app-knowledge.ts` 中本阶段实际可见行为与手册测试，明确内部记录尚不等于可见活动、accepted 不等于验收；运行 `npm test` 和 `npm run build`。
  - 本阶段验证记录：服务端全量 1700/1705 通过（5 个既有编排 `drive timeout`，隔离复跑 9/9 通过；基线 `b5eb017` 同组也红 2 项）；客户端 892/892；BDD 45/45；构建通过；Platform E2E 4/4；Harness E2E 5/7（2 个“项目位置验证 pending”失败在基线 `b5eb017` 同法复现）。

## 3. Bot 直接派发与 Harness 接口

- [x] 3.1 实现 Bot 明确意图和目标解析，优先级为用户选择、来源项目绑定、唯一授权目标；单测覆盖只读讨论不派、多目标澄清、离线／未验证／不支持目标停止，结束状态是无猜测派发，运行 `npm test`。
  - 证据：`server/src/work-dispatch.test.ts` 覆盖讨论问句拒绝、引用文本不构成意图、多目标返回候选、显式目标需在用户文本中点名、离线／未验证目标不建会话不发命令、来源任务／清单项目绑定优先、并发重复只落一条。清单/资料范围仍由现有 `createWorkRequest` 校验。
- [ ] 3.2 实现从聊天经现有 HarnessSession／Command 创建或恢复原会话并发送冻结 brief，禁止另一条子进程通道；集成测试覆盖新建、续接、设置 revision、目标路径越界、命令过期和同 commandId 重放，运行 `npm test`。
  - C 检查点：已实现新建会话、显式复用已就绪会话（会话标识必须由用户消息点名）、稳定 start/send commandId、同内容重放、crash 后秒级恢复、发送前 owner／配对／目录／附件／24,000 字符复验，以及路径变更时失败不发命令；随后补了 reserve attempt 再 queue、lease fencing、显式会话退役不替代、冻结附件进入发送正文和失败回执，并将 WorkRequest 与 durable HarnessDispatch 放进同一事务（旧无 outbox 请求保持未核实、不自动重发）。命令过期、设置 revision 的完整矩阵和真正的跨进程重启仍未补齐。
- [ ] 3.3 实现原聊直接结果卡和服务端助手派发工具，直接路径不创建 Task 或可见 Activity；Playwright 覆盖一句话派发、聊清后派发、离开返回、打开原 Harness 详情及 Task／活动数量不变，运行 `npx playwright test e2e/global-assistant.spec.ts e2e/harness-sessions.spec.ts --project=chromium`。
  - C 检查点：`dispatch_harness` 只在工作助手所有者入口注册，先只生成持久方案和原聊 `harness_dispatch` 卡；用户在原聊卡上明确确认后，服务端才原子创建冻结 WorkRequest／HarnessDispatch 并读取回执。服务测试证明确认前不建请求／会话／命令，确认后不写 Task／活动。Playwright 与浏览器验收未运行，不能勾选。
- [ ] 3.4 打通流式进度、原生审批、取消、断线恢复、重复／晚到和 unknown 核实；故障集成测试证明 Bot 不代批、不扩权、不自动重发，结束状态是原卡与同次 Harness 历史一致，运行 `npm test` 和 Harness 核心 E2E。
  - C 检查点：unknown 结果按原 commandId 只读核对、不自动重发；终端证据重启后仍可读；直接 `wd-*` 命令在 lease 前复核已用 plan 哈希/工作区、来源用户轮、配对和目标路径，NodeAgent 在非 interrupt 原生动作前复核 realpath 与授权根。同一稳定 command 的完成轮已能持久化不可变最终助手内容（streaming/commentary/user-only/terminal-only 不算），以 resultId、contentHash、原生引用和可用性暴露给阶段 4，不写人工验收或 Task。真实 NodeAgent 子进程已用合成原生协议跑通 Codex／Claude／Kimi／ZCode／Grok／DSH／OpenCode 七家 finalResult 与真实回执路由；Claude 的稳定 clientId 归属是实际修复。原生审批、取消和供应商真实账号矩阵未运行。
- [ ] 3.5 为 `AcpConnection` 及 Codex／Claude 内部异常补独立合约测试，覆盖坏帧、错误响应、spawn 失败、超时、断线和 close 幂等，并明确不支持的操作；运行 `npm test`，Mock 通过只记为桩合约完成。
  - C 检查点：新增 `server/src/node-agent/harness-acp.test.ts` 覆盖坏帧、错误响应、超时、断线、close 幂等；spawn 失败和 Codex／Claude 内部异常仍未覆盖。
- [ ] 3.6 更新应用内手册和直接派发任务流 E2E，手册说明实际目标选择、权限、unknown 和不支持项；运行 `npm test`、`npm run build` 及受影响助手／Harness E2E。
  - C 检查点：`appKnowledge` 已补充明确意图、唯一目标、直接记录不等于验收、unknown 不自动重发；任务流 E2E 和构建未运行。

## 4. 活动、来源、产物与人工验收

- [ ] 4.1 实现从聊天和清单创建活动及直接记录升级为活动，保留原请求和尝试组；测试覆盖两类来源、重复创建、来源删除和升级不重跑，运行 `npm test`。
  - 服务端契约检查点：已有 `tracking='activity'` 的 WorkRequest 可通过 owner plan/authorize 首次发送；本工单未实现创建表单、升级入口或 UI，保留给活动 Worker。
- [ ] 4.2 实现活动尝试、续跑、打回返工和产物引用，旧结果与意见不可覆盖；测试覆盖并发返工、晚到旧结果、产物 hash 不符、路径越权和失效引用，运行 `npm test`。
  - 服务端契约检查点：`fc63955` 已实现明确续跑回原授权会话、返工同组独立子 WorkRequest/outbox/attempt，旧 outbox/回执/审阅不改；真实应用路由与 NodeAgent 首发送测试通过。并发返工、产物引用和人工 Review/完成仍由活动 Worker/后续切片覆盖。
- [ ] 4.3 实现人工验收、打回理由及显式 `completeTask`，复用 expectedTaskRevision、子任务预览和审批；测试覆盖执行完成未验收、验收不完成任务、显式完成、版本冲突及旧 Handoff／Orchestration 原状态行为，运行 `npm test` 和 `npx playwright test e2e/platform.spec.ts e2e/orchestration-history.e2e.ts --project=chromium`。
- [ ] 4.4 实现来源活动卡、进度／产物／历史详情和返工操作，Playwright 覆盖聊天／任务来源、执行中、失败、unknown、打回返工、验收和返回；运行主配置受影响 E2E，并同步应用内手册及 `npm run build`。

本阶段首个切片已通过本机 owner 活动 API 与合成数据隔离验证。真实派发、审核、来源卡与全量验收仍待接线，见 [阶段 4 首个切片](stage4-first-slice.md)。

## 5. UI 主线与跨模块小交互收敛

- [ ] 5.1 先调用 `dovun-frontend-design` 并用真实公共组件完成三入口走查，再实现来源工作现场恢复；测试覆盖会话、路由、视图、滚动、展开、输入与任务草稿，刷新和草稿升级不丢较新输入，运行客户端单测及 `npx playwright test e2e/global-assistant.spec.ts e2e/task-editor-lightweight.spec.ts e2e/schedule.spec.ts --project=chromium --project=mobile`。
- [ ] 5.2 收敛原聊结果卡、任务来源卡和共同执行视图为同一回执组件，保留原详情操作和来源类型；测试同次状态在三个入口一致，运行相关客户端单测和主 E2E。
- [ ] 5.3 按 PanelHeader 与公共控件统一返回／关闭／放大／缩小、保存失败、离线、运行中收起、审批待处理和错误重试；桌面／手机／窄窗口逐项验收，运行 `npm run controls:check` 及受影响多项目 Playwright。
- [ ] 5.4 走查“问 AI”“交给 AI”“开始运行”“AI 执行”重复入口，只在行为对等且回归通过后归并；结束状态是未授权旧入口仍可恢复，手册与实际导航一致，运行 `npm test`、`npm run build` 和受影响 E2E。

## 6. 旧路径兼容、真实端矩阵与整体验收

- [ ] 6.1 实现 Handoff／Run、Orchestration／Step／NodeJob、独立 HarnessSession 的只读回执适配器和旧深链；合成混合旧数据验证状态、产物、验收与原始详情不串义，运行 `npm test` 和 `npx playwright test e2e/platform.spec.ts e2e/harness-entry.spec.ts --project=chromium`。
  - 只读兼容首个检查点已通过合成验证。原入口、回读证据和未运行的浏览器验收见 [阶段 6.1 记录](stage4-first-slice.md#61-旧记录兼容首个检查点)。
- [ ] 6.2 Codex 真实端派单：在隔离项目用用户已配置 CLI 验收握手、新旧／共享会话、派发、权限、流式、steer／取消、断线恢复、重复／晚到、unknown、rerun／compact／approvePlan／fork；记录版本与日志，失败保持红，不用桩替代。
- [ ] 6.3 Claude Code 真实端派单：按同一矩阵验收 stream-json initialize、重启续接、历史缺失、权限模式和不支持操作；保留真实版本、退出状态和日志。
- [ ] 6.4 ZCode 真实端派单：按同一矩阵验收 app-server、空草稿、原生占用、live attach、历史分页、模型目录限制和不支持操作；保留真实版本与日志。
- [ ] 6.5 OpenCode 真实端派单：验收共享 HTTP／SSE、运行中接回、项目权限规则、模型设置确认、SSE 断线恢复和 unknown；不得把 Dovun 权限伪写成原生设置。
- [ ] 6.6 Grok 真实端派单：验收 ACP 风格握手／认证、模式切换重启、权限、流式、取消、恢复与重复事件，明确验证图片不支持反馈；保留真实版本与日志。
- [ ] 6.7 DSH 真实端派单：在 macOS 分别验收有／无 bridge、占用锁、权限档、流式、取消、失败分类、恢复与 unknown，确认无计划模式；保留真实版本与日志。
- [ ] 6.8 Kimi Code 真实端派单：验收 ACP capability、图片、原生审批选项、fork、占用、流式、取消、恢复、重复／晚到和 unknown；保留真实版本与日志。
- [ ] 6.9 运行完整任务流：聊天直接派发、聊天活动、清单活动、聊着改排期再返回、打回返工、人工验收、旧记录深链、断线恢复和结果未知；运行 `npm run test:all` 与 `npm run e2e:orchestration`，与阶段一基线逐灯比较，任何未跑或跳过单列。
- [ ] 6.10 最终运行 `npm run build`、`openspec validate dovun-task-ai-workflow --type change --strict --no-interactive`、`git diff --check`，核对手册、迁移回滚、真实端矩阵和日志；结束状态是全部必须项有证据，不以 Mock 或构建成功代替真实端和业务验收。

## Workflow follow-up

- 实现、旧数据兼容、真实端矩阵和端到端整体验收全部通过后，再按项目 OpenSpec 工作流申请归档；本阶段不执行 apply、archive 或更新现行规格。

## 本机最终验收记录（2026-12-11）

- 1.2/1.4：`npm test` 在本候选上服务端 1860 通过 / 10 跳过 / 0 失败（206 文件），客户端 946/946（148 文件）；共享 SQLite 已改为每个测试文件清理业务行并保留迁移账本，编译后的 `dist` 副本不再被 Vitest 收集。
- 4.2/4.3/4.4：取消、受控 SVG 产物、最终结果、人工验收和显式完成的聚焦服务端用例通过；item23 三浏览器项目 54/54。取消/产物仍无产品 UI 入口。
- 6.1：旧深链、返回恢复、旧活动历史和相关 E2E 通过；没有新增旧记录写路径。
- 6.2 Codex：真实 `codex-cli 0.172.0` 完成 app-server 派发/流式/终稿、原生审批接受、`interrupt`、重启续接；`real-vendor-codex-ops2` 的 steer/rerun/compact/approvePlan/fork 五项 PASS。新增 `real-vendor-codex-old`：host 共享 app-server control socket 先建并完成合成旧 thread，`native/index` + 默认列表发现、`native/open` 接回同一 thread、历史一次、显式新发送完成；两个独立 Dovun SSE 视图同一原生 turn id/终稿、host 仅 1 条匹配轮次、用户提示 1 次，无重复发送。权限策略组合和 duplicate/late 事件仍未跑（工作项 41 尝试时本机 ChatGPT 账号拒绝当前配置模型，已在隔离 `CODEX_HOME` 复现并记录原始错误），不勾选。
- 6.3 Claude Code：真实 `2.1.345` 完成 stream-json 派发、流式和终稿；原生 approval、interrupt 和隔离重启续接同一 thread。新增 `real-vendor-claude-ops2`：原生权限模式 default/acceptEdits/plan/dontAsk，acceptEdits 下 Write 无审批并落盘；steer/rerun/compact/approvePlan/fork 本地拒绝且视图不变；删除合成 transcript 后重启明确报 `找不到 Claude Code 原会话`，未重建空会话。组合重启窗口的安全 epoch 栅栏、duplicate/late 仍未跑，不勾选。
- 6.4 ZCode：真实 ZCode 4.2.0 app-server 完成派发/流式/终稿、取消、重启续接；空草稿物化、模型目录限制、历史读取、占用拒绝/释放、运行中 live 第二流、2 页原生历史（32 行无重复）均通过；steer/rerun/compact/approvePlan/fork 服务端边界 409。guarded configure 接受但文件写与项目外写均未触发审批卡（触发缺口）。不勾选。
- 6.5 OpenCode：真实 `v2.4.1` 隔离服务完成 shared HTTP/SSE、流式、终稿、原生 `bash=ask` 审批、`interrupt`、SSE 断线重连、原生模型读回和 unknown/恢复；并发/断线隔离/代理重放/旧会话导入 PASS。新增 `real-vendor-opencode-index`：先建原生旧会话且 DB/列表均无行，按页面参数 `native/index` 分页 2 页（HTTP 仅 `nextCursor`），默认列表在 `native/open` 前找到 ready/native 行并绑定项目，历史一次，open 同一行、显式新发送完成。新增 `real-vendor-opencode-duplicate`（工作项 41）：同 id 重复 prompt 原生只执行一次、重复/晚到真实终态各 1 条终稿、断线重连同轮完成、执行器重启后历史回读各终稿一次、旧终态跨轮注入被 `durable.seq` 保护丢弃；由此修复运行时重复/过期帧处理并补回归，详见 `docs/reports/2026-12-12-item41-duplicate-late-events.md`。更广规则矩阵和超过两路并发未跑，不勾选。
- 6.6 Grok：真实 `grok 1.0.50` ACP 完成派发/流式/终稿、取消、重启续接；`permissionMode:auto` 原生重开同一 thread。上轮 409 归因为探针裸 `/commands`（真实页面带 `advancedPermissions=1`），并修复控制器未把 Grok `permissionMode` 传给 `turn/start` 的缺陷；真实 query 下 configure 接受、实际子进程变化、同 thread 完成。合成图片本地拒绝；shell/文件/项目外写均未触发审批卡；重复/晚到仅合约证据。不勾选。
- 6.7 DSH：真实 `0.2.2-rc.5` ACP 完成一次派发、流式和终稿；取消 interrupted；定位到重启恢复的首个差异是 `library: true` 会话在服务端没有被 lease（`refresh` 为空），修复执行器上报持久化绑定后自动恢复：epoch 1→2、同一 native thread、`NATIVE_RECOVERY_OK`、旧消息仅一次、1.16 s。审批未出现；有/无桥、写锁、权限档和错误分类仍未跑，不勾选。
- 6.8 Kimi Code：真实 `2.9.0` ACP 完成一次派发、流式和终稿；原生 approval approved、取消 interrupted；同一 lease 修复后纯完成轮重启自动恢复：epoch 1→2、同一 native thread、`NATIVE_RECOVERY_OK`、旧消息仅一次、0.64 s。图片、fork、占用和完整恢复矩阵仍未跑，不勾选。
- 6.9：冻结候选 `6437391`（最后一次产品变更 `5432e47`）真实跑一次 `npm run test:all`，唯一隔离库，退出码 1、5100 s（约 85 min）：服务端 1829/41 skip（205 文件通过/15 skip）、客户端 946/946、E2E 1385/258 skip/**40 fail**。40 条中 37 条与既有清单逐项一致（22 消息呈现 + 15 原始移动/WebKit），另外 3 条：mobile `global-assistant` inbox swipe 单库隔离 2/2 也失败（与 item23 改动面无交集，记环境/基线红，不是夹具偶发）；mobile `task-parent-navigation` 长标题与 webkit-chat `harness-sessions` Kimi 历史单库隔离均 2/2 通过（共享服务/顺序偶发）。`ai-repair`、`conversation-visual-unification` 本轮通过。主配置 hub-trust 4 条按设计 skip，专用 fixture 复跑 2/2。未弱化断言，未把预期数字当实测；套件仍非全绿，37 条基线红与本项无关。
- 桌面信任 UI：Settings → 关于 → 「桌面派发确认」已接入真实 Chromium；待批准/批准/换机撤销/再撤销 2/2 通过，未把 API-only 当成 UI 验收。
- 6.10：冻结候选 `6437391` 上 `npm run build` 退出 0（31.13 s）、`openspec validate ... --strict` 有效、`i18n:check` 通过（16 命名空间、488 源文件、1463 服务端消息）、`controls:check` 通过（设计证据重生成已还原，保持候选冻结）、`git diff --check` 干净；迁移新增列的删除/重建已在合成库验证。OpenCode 原生模型设置读回、旧会话发现、Codex 旧/共享会话与各 Harness 真实矩阵仍非完整，保持未勾选。
