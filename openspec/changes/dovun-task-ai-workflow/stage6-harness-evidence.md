# 阶段 6 Harness 证据与验收交接

规格基准是 `2d29a0f` 内的 `tasks.md:48–59` 和 `design.md:93–105`，执行隔离基准是 `0bcd4d0`，最新合成补证是 `f0e4496`。本页为 6.2–6.8 的交接记录。真实结果栏留空，待实际运行记录填入后再由主控核对任务状态。

```sh
git show 2d29a0f:openspec/changes/dovun-task-ai-workflow/tasks.md
git show 2d29a0f:openspec/changes/dovun-task-ai-workflow/design.md
```

## 已有结果及入口

| 证据 | 结果与适用范围 | 原始位置与命令 |
| --- | --- | --- |
| 冻结 C 检查点 | 记录聚焦服务端 76/76、客户端回执 4/4。清单包含 Harness sessions，但缺逐供应商运行日志；保留原报告的汇总粒度。 | `git show 2d29a0f:openspec/changes/dovun-task-ai-workflow/stage3-entry-map.md` 第 12–23 行。这里引用冻结树中的记录，报告指向的 `test-results` 文件和临时日志未纳入冻结树。 |
| 进程边界和真实 NodeAgent 合成 | 使用真实 Dovun 路由、真实 NodeAgent、临时节点身份及合成仓库完成注册和位置验证。进程边界只允许本轮 Unix socket，中继向私有回环转发合成作业请求。编排原套件和 cleanup 有各自入口。这些结果覆盖进程、目录及租约边界。 | `node --test e2e/harness-process-isolation.test.mjs`、`node --test e2e/harness-node-process.test.mjs`。编排入口 `node e2e/run-orchestration-isolated.mjs --cleanup` 和 `node e2e/run-orchestration-isolated.mjs`。配置、前置条件及记录项见 [`0bcd4d0` 的验收记录](../../../docs/dovun-mobile-harness-implementation.md#本机执行器进程隔离回归)。 |
| Chromium 前置 | 旧 Seatbelt 前置在首个请求前收到 `SIGABRT`，崩溃报告栈定位到 LaunchServices `TransformProcessType` 注册 abort。已改由真实 Chromium/WebKit 保留自身沙箱的本机宿主验收：两条独立正反向接线通过，原 location verification 与手机图片/日志两项用例在 chromium 与 webkit-chat 项目均通过。其余阶段 6 用例仍待执行。 | 原因与结果见 [阶段 6 真实浏览器验收记录](stage6-browser-acceptance-2026-12-11.md)；旧命令 `node --test e2e/run-harness-chromium-preflight.mjs` 仅保留为红证据。见 [Chromium 启动前置检查](../../../docs/dovun-mobile-harness-implementation.md#chromium-启动前置检查) 与 [真实浏览器的本机验收路径](../../../docs/dovun-mobile-harness-implementation.md#真实浏览器的本机验收路径)。 |
| ZCode 首次派发 | `f0e4496`，1/1。macOS 26.4（25E246）arm64、Node 22.17.1、npm 10.9.2、tsx 4.23.13、Zod 3.25.76、Dovun 源码 0.6.21。使用已审 Seatbelt、只读复用依赖和本轮 SQLite，子进程无 IP/DNS。TAP 结束后清理临时目录及依赖链接。 | 在同一隔离边界内从仓库根目录运行 `node --import tsx --experimental-test-isolation=none --test server/src/node-agent/harness-zcode-fresh.node-test.ts`。实际运行回执在 Orca `task_9b92d815d4b3`，worker_done `msg_4599738bd5a3`。[测试源码](../../../server/src/node-agent/harness-zcode-fresh.node-test.ts#L12) |

## 七家协议矩阵

生产入口为 `NodeAgent.consumeHarness` → `HarnessController` → `openHarnessRuntime`。下表的 Vitest 用例是当前树的可定位合约入口，单条已有独立运行回执时在上表列出。原生版本字段按实际 CLI、启动参数及握手记录。`harness_adapters_v2`、`harness_kimi_v1`、`harness_zcode_live_v1` 和 `harness_zcode_create_v1` 是 Dovun 的功能协商标识。 [NodeAgent 入口](../../../server/src/node-agent/agent.ts#L380) · [生产注册表](../../../server/src/node-agent/harness-runtimes.ts#L33) · [协议标识](../../../server/src/node-agent/harness-protocol.ts#L3)

| OpenSpec | 生产 adapter、模型和协议 | 已有 mock／本机合成用例 | 真实版结果／证据 |
| --- | --- | --- | --- |
| 6.2 Codex | `CodexAppServer.open`。`codex app-server --listen stdio://` 的 JSON-RPC 或同一隔离环境内的原生共享 socket。`model/list` 返回目录及 effort，执行受原生管理策略约束。 [适配器](../../../server/src/node-agent/harness-codex.ts#L78) | `harness-sessions.test.ts` → `preserves one thread across browsers, receipt loss, an expired target and executor restart`。真实 NodeAgent 与 Codex 桩覆盖会话、丢 ACK 后一次 `turn/start`、旧 epoch、许可、取消。`indexes approved projects and promotes a frozen queue exactly once before branching the original session` 补队列与分支。 [首项](../../../server/src/harness-sessions.test.ts#L141) · [队列项](../../../server/src/harness-sessions.test.ts#L317) | |
| 6.3 Claude Code | `ClaudeHarnessRuntime`。CLI `--print` 双向 stream-json、`control initialize`，原生返回模型及权限数据。使用 `--session-id` 或 `--resume`，协议包含 partial、result、许可与 interrupt。 [适配器](../../../server/src/node-agent/harness-claude.ts#L70) | `node-agent/harness-model-selection.test.ts` → `refreshes Claude’s native initializer catalogue without sending or changing the original session`。`node-agent/harness-claude-library.test.ts` → `refuses to start an empty Claude Code session in place of a missing original transcript`，另有错误投影。浏览器桩入口为 `opens saved Codex history and keeps multiple chats in the same project independent` 内的 Claude 分支，保留待浏览器验收。 [目录](../../../server/src/node-agent/harness-model-selection.test.ts#L349) · [缺历史](../../../server/src/node-agent/harness-claude-library.test.ts#L9) · [浏览器用例](../../../e2e/harness-sessions.spec.ts#L1118) | |
| 6.4 ZCode | `ZCodeHarnessRuntime` → `openZCode`。Follow-Mac 走 stock `app-server --surface desktop`，V4 方法、wire v3 和本机 SQLite。模型取原生会话的可选目录，目录可能为 partial。既有 stdio 桩自报 `0.18.0`。 [适配器](../../../server/src/node-agent/harness-zcode.ts#L73) · [wire 处理](../../../server/src/node-agent/harness-zcode-live.ts#L53) | `harness-zcode-fresh.node-test.ts` 经生产控制器新建空草稿，收到首发受理回执后，同一原生 ID 写入 SQLite，显示一条匹配 `sendId` 的用户消息和合成回复，投影进入完成态。`harness-sessions.test.ts` → `indexes ZCode by project and resumes the native session without sending a duplicate`，`node-agent/harness-zcode-draft.test.ts` → `restores the saved effort for the first turn in the same unmaterialized ZCode draft`，分别覆盖旧会话接回和草稿恢复。 [首发](../../../server/src/node-agent/harness-zcode-fresh.node-test.ts#L62) · [旧会话](../../../server/src/harness-sessions.test.ts#L488) · [草稿](../../../server/src/node-agent/harness-zcode-draft.test.ts#L9) | |
| 6.5 OpenCode | `OpenCodeHarnessRuntime`。专用 2.x 共享服务用 `/api/info` 判协议，HTTP 原生 model/variant/agent、项目权限、`/api/event` SSE。关闭适配器会取消 SSE。既有共享服务桩自报 `2.4.1`。 [适配器](../../../server/src/node-agent/harness-opencode.ts#L128) · [服务版本检查](../../../server/src/node-agent/harness-opencode-client.ts#L52) | `node-agent/harness-model-selection.test.ts` 的 `new-first-choice` 检查显式保存模型、high 和 plan 先于首条 prompt，检查实际 prompt 采用该选择。`node-agent/harness-opencode.test.ts` 的 `starts a session, streams the answer and completes the turn through the shared service` 覆盖原生默认；`reattaches to the native running turn and recovers a pending approval before interrupting` 与 `reopens the accepted native prompt by its original id when its HTTP response is lost` 覆盖接回及丢响应。 [显式首发](../../../server/src/node-agent/harness-model-selection.test.ts#L160) · [默认首发](../../../server/src/node-agent/harness-opencode.test.ts#L71) · [接回](../../../server/src/node-agent/harness-opencode.test.ts#L221) | |
| 6.6 Grok | `GrokAgentRuntime.open`。`grok agent stdio`，ACP v1，源码要求 CLI 主版本至少 1。初始化返回认证提示和模型目录，运行态支持原生模式及选项。 [适配器](../../../server/src/node-agent/harness-grok.ts#L80) | `node-agent/harness-grok.test.ts` → `starts a session, streams a turn and maps native updates onto the shared contract`，同文件覆盖许可、`session/cancel`、模式重开、模型目录和图片不支持。`harness-grok-library.test.ts` 覆盖按项目读历史与终态。 [合约](../../../server/src/node-agent/harness-grok.test.ts#L118) · [历史](../../../server/src/node-agent/harness-grok-library.test.ts#L82) | |
| 6.7 DSH | `DshHarnessRuntime` → `openDshAcp`。macOS `dsh --profile acp --patch`，ACP v1，源码从 `0.2.2-rc.5` 起接受。模型和 effort 来自 ACP config 与桥目录，桥补档位和增量，计划模式不可用。 [适配器](../../../server/src/node-agent/harness-dsh.ts#L62) · [版本与启动](../../../server/src/node-agent/harness-dsh-client.ts#L24) | `node-agent/harness-dsh.test.ts` → `streams and commits one answer with %s delivery`，另有 `keeps working without the bridge plugin, with whole messages and no preset switch`。`harness-sessions.test.ts` → `indexes DSH by project and resumes the native session without sending a duplicate`、`reports a failed restore of a stored DSH conversation and retries it from the same entry`，覆盖真实 NodeAgent 加桩的丢 ACK、unknown 和续接。 [流式](../../../server/src/node-agent/harness-dsh.test.ts#L83) · [无桥](../../../server/src/node-agent/harness-dsh.test.ts#L201) · [NodeAgent](../../../server/src/harness-sessions.test.ts#L720) | |
| 6.8 Kimi Code | `KimiHarnessRuntime` → `openKimiAcp`。`kimi acp`，ACP v1，源码从 `2.6.3` 起接受，初始化协商图片、模型及原生配置选项。 [适配器](../../../server/src/node-agent/harness-kimi.ts#L55) · [版本与启动](../../../server/src/node-agent/harness-kimi-client.ts#L31) | `node-agent/harness-kimi.test.ts` → `streams, applies native settings and images, and forks without changing the current session`，另有原生 option ID、并发拒绝、取消及历史用例。 [合约](../../../server/src/node-agent/harness-kimi.test.ts#L86) · [许可](../../../server/src/node-agent/harness-kimi.test.ts#L149) | |

定点复核既有合约时，在已隔离并完成数据库迁移的测试环境中，从仓库根目录按上表名称筛选。Vitest 文件路径以 `server` 为根，例如 `npm run test -w server -- src/harness-sessions.test.ts -t 'preserves one thread across browsers'`。测试用户目录、共享服务和子进程都使用本轮夹具。下列命令分别定位 OpenCode 显式模型首发和 ZCode 新草稿首发。

```sh
npm run test -w server -- src/node-agent/harness-model-selection.test.ts -t new-first-choice
node --import tsx --experimental-test-isolation=none --test server/src/node-agent/harness-zcode-fresh.node-test.ts
```

浏览器前置成功后，用 `e2e/harness-sessions.spec.ts --project=chromium` 定位原 Playwright 用例。验收配置要明确使用本轮 `E2E_UI_PORT`、`E2E_API_PORT`、`E2E_MOCK_PORT` 和 `E2E_DATABASE_FILE`，并实查启动参数及 Chromium 的原生沙箱状态。当前仓库配置未显式设置 `launchOptions.chromiumSandbox`，验收宿主需经启用原生沙箱的启动配置后再运行。批准/取消、回原聊及 Harness SSE 都要看到真实浏览器请求和对应回执。 [原 Playwright 配置](../../../playwright.config.ts#L25)

公共工具行和合成产物入口见 `updates a single command row`、`registers bounded linked SVGs from paired directories without following an escaping symlink`。每家仍需核对真实回答内显式引用的产物及读取权限。 [投影用例](../../../server/src/node-agent/harness-timeline.test.ts#L9) · [产物入口](../../../server/src/node-agent/harness-artifacts.ts#L39)

## 真实验收方法

每家先在隔离用户下记录实际 CLI/宿主版本、启动方式、协议握手、原生模型 ID 和权限模式。新建会话读取本轮的 `fixture.txt` 并回显 `STAGE6_FIXTURE_OK`，另用同一个原生 ID 续接。让原生工具仅在临时仓库请求生成 `result.svg`，用独立回合验证批准和拒绝，检查流式状态、取消、丢回执后的原命令核实、同一原生用户消息及产物回读。初始、恢复和退出记录均保留 `sessionId`、`commandId`、native turn、终态、退出码或断开状态。OpenCode 记录本轮服务 PID 与 SSE 退订，其他适配器记录本轮拥有的子进程和 socket 是否清空。

| Harness | 在上述最小任务之外还要核对 |
| --- | --- |
| Codex | 分别走 stdio 与本轮专用共享 socket，校验有效模型/effort 和原生策略，验 steer、取消、重开与历史一致，按规格分别签收 rerun、compact、approvePlan 及 fork。 |
| Claude Code | 对照 initializer 返回的实际模型和权限，核对 tool control 往返、interrupt、CLI 退出重开后原 UUID，缺转录时拒绝继续，记录不支持的操作。 |
| ZCode | 新空草稿第一次发送才物化，实测所选模型和 partial 目录，再测原生占用释放、审批、停止、live attach 和历史分页。 |
| OpenCode | 第一条 prompt 前回读原生模型/variant/agent，按项目规则审批。用专用服务重接运行中的 SSE 并对照历史，关闭适配器后核对服务仍在线。 |
| Grok | 记录认证和初始化目录，验模式切换重开仍是原会话、审批、取消、重复事件和图片不支持反馈。 |
| DSH | 在受支持的 Mac 分别有桥和无桥运行，核对档位与模型生效、写锁、取消、错误分类、unknown 恢复及桥清理。 |
| Kimi Code | 核对协商能力和实际模型，用本轮合成图片验原生附件，保留许可 option ID，测取消、占用和 fork 后原会话完整。 |

真实证据入账时按供应商填写运行日期、宿主、CLI/协议、有效模型、用例命令、日志位置、初发/审批/取消/恢复/产物/退出结果及缺项。回执报告仅用非敏感夹具文本与经过脱敏的标识，认证材料留在隔离环境。

## 最小宿主与分工

| 范围 | 最低配置及准入检查 |
| --- | --- |
| 浏览器 | 已有匹配架构和版本的 Chromium/Playwright，独立普通用户和空白 profile，保留 Chromium 原生沙箱。Chromium 及后代只访问本轮私有 Dovun origin。先用合成页面及 SSE 验允许路径，用合成代理、假端和重定向验阻断，再检查退出及进程树清理。首请求前退出时保留原生信号并停在前置。 |
| Dovun 与执行器 | 使用匹配提交与已生成的 Prisma Client、Node 22 和独立 SQLite/数据/工作区/节点配置，确认 `bound: false`。服务仅在本轮私有回环、socket 或受限私网暴露。编排样本租约需要测试卷实测至少 2 GiB 可用，分别记录宿主物理盘与测试卷，沿用现有门槛。上轮本机物理盘约 0.75 GiB。 |
| 供应商进程 | 每家从本轮执行器启动并约束后代，原生供应商出站仅经独立代理访问该家获批域。核对代理端域名解析、IPv4/IPv6 直连、重定向和外部回退均受限，供应商进程的本地端口或 socket 只属于本轮。用合成的拒绝目标和代理日志核验生产 workspace、宿主代理及现存共享服务均不可达，探针使用假地址。登录由获授权人员在隔离环境内走正式流程，测试夹具中的 Dovun/节点 token、文本、图片与文件均为临时合成数据。 |
| 宿主选择 | 可选择专用 Mac、能通过同等文件及网络边界检查的本机隔离用户/进程，或已有可用的独立宿主和 Linux 命名空间。选择前检查架构、缓存和依赖、浏览器原生沙箱、无宿主目录挂载、无共享凭据或宿主 socket，以及分区网络和清理能力。DSH 与 stock ZCode 真实端需要合适的 Mac 入口，允许浏览器与原生端采用不同隔离宿主。Colima 已知安装且未连接，是否可用留待获授权的宿主负责人核验。 |

1. **主控与授权人**确定供应商及允许域、正式登录负责人、运行提交和受控宿主，给每家的用例开出独立记录。
2. **宿主验证负责人**验明进程、文件、网络边界及容量，先签收浏览器和供应商两条出站策略，再交对应夹具。
3. **浏览器与适配器验收人**按上表分别执行，用原始回执、原生会话和退出证据回填本页。遇到结果未知，按原命令查原生历史。
4. **独立复核人**逐条核对版本、运行日志和矩阵证据，把已签收结果交主控汇总。6.9 完整任务流及 6.10 整体验收使用同一证据链再更新状态。

## 本机真实 CLI 最小实跑（2026-12-11，item 23 最终验收）

入口为 `server/src/real-vendor-node-process.test.ts`（仅在 `DOVUN_REAL_VENDORS=1` 时运行）。它用真实 NodeAgent 子进程、临时 SQLite、回环 Express 和合成 Git 项目，向本机已安装且已有官方登录的正常 CLI 派发一次最小任务，记录终稿映射；Dovun 不读取、打印、复制或修改供应商凭据，也不使用正式 Dovun 数据目录或真实项目。命令：

```sh
cd server
DOVUN_REAL_VENDORS=1 ../node_modules/.bin/vitest run src/real-vendor-node-process.test.ts \
  -t 'Codex real|Claude Code real|ZCode real|Grok real|DSH real|Kimi Code real'
```

结果：7 passed / 0 skipped。Codex `codex-cli 0.172.0`（codex app-server）、Claude Code `2.1.345`（stream-json）、ZCode `4.2.0 (4.2.0.11320)`（app-server）、OpenCode `v2.4.1`（shared HTTP/SSE，`opencode/deepseek-v4.1-flash`）、Grok `1.0.50`（ACP）、DSH `0.2.2-rc.5`（ACP）、Kimi `2.9.0`（ACP）均返回预期 `REAL_VENDOR_OK_<HARNESS>` 终稿、原生 turn 和 64 位 resultId。OpenCode 必须用 `OPENCODE_DB` 的隔离服务，项目级 `opencode.json` 显式选择模型；隔离库消息记录确认 provider/model 和非零 firstToken/streamed/completed。

以上只是派发、流式和终稿的最小真实证据，不是 6.2–6.8 的完整矩阵。各家的原生审批、取消、设置、重启续接、会话占用、历史分页和完整能力仍未逐项实跑，相关任务保持未勾选。

## 真实 Codex 原生操作补证（2026-12-12）

`server/src/real-vendor-operations.test.ts`（`DOVUN_REAL_OPS=1`）用真实 Codex app-server 和真实 NodeAgent 子进程，验证：配置 `approvalPolicy: untrusted` → 请求执行 `printf REAL_VENDOR_APPROVAL_OK` → 原生审批出现并被接受 → 长计数轮 `interrupt` 得到 `interrupted` → 杀死并重启执行器后记录到 `会话已重连，请刷新后重试` 和原 native thread。结果：`approval=approved`、`cancel=interrupted`；重启后立即发送时得到 `reconnected_requires_refresh`，等待真实执行器恢复并用 `events` 取到新 epoch 后，同一 native thread 完成 `RECOVERY_OK`，最终 `recovery=ok`。

这只是 Codex 的原生审批/取消/重连证据；Claude Code、ZCode、OpenCode、Grok、DSH、Kimi Code 的同类操作本轮未跑，6.2–6.8 继续保持未勾选。


## 能力矩阵（本机真实 CLI，2026-12-12）

| Adapter | dispatch/stream/final | 原生审批 | 原生取消 | 重启/续接 | 说明 |
| --- | --- | --- | --- | --- | --- |
| Codex 0.172.0 | PASS | PASS（accept） | PASS（interrupted） | PASS（同 thread，恢复后） | `real-vendor-operations` |
| Claude Code 2.1.345 | PASS | 未跑 | 未跑 | 未跑 | 仅基础探针 |
| ZCode 4.2.0 | PASS | 未跑 | 未跑 | 未跑 | 仅基础探针；fresh ZCode 仍是合成协议 |
| OpenCode 2.4.1 | PASS（deepseek-v4.1-flash） | 未跑 | 未跑 | 未跑 | 仅基础探针；项目规则/SSE 断线未跑 |
| Grok 1.0.50 | PASS | 未跑 | 未跑 | 未跑 | 仅基础探针 |
| DSH 0.2.2-rc.5 | PASS | 未跑 | 未跑 | 未跑 | 仅基础探针 |
| Kimi Code 2.9.0 | PASS | 未跑 | 未跑 | 未跑 | 仅基础探针 |

## 定向原生补证：OpenCode 6.5 与 Claude Code 6.3（2026-12-12）

- OpenCode `2.4.1`，`opencode/deepseek-v4.1-flash`，临时 `OPENCODE_DB`、项目级 `opencode.json`（`permission.bash=ask`）和回环代理：项目权限真实触发并批准原生 approval，长轮原生 `interrupt` 得到 `interrupted`；受控断开代理上的全部 SSE/HTTP 连接后，适配器没有建立新连接，会话变为 `unavailable`（`本机会话已断开`）且同一 native turn 仍 `inProgress`，属于未修复的 SSE 重连缺口。
- Claude Code `2.1.345`，真实 stream-json：写合成文件的提示触发并批准原生 approval；长轮 `interrupt` 得到 `interrupted`；隔离运行中执行器重启后，用 live snapshot 的同一 native thread 完成 `CLAUDE_RECOVERY_OK`。组合运行中若新 epoch 在安全栅栏窗口内尚未就绪，发送会得到 `会话已重连，请刷新后重试`，属于有意的旧 epoch 栅栏。
- 回归：`harness-sessions.test.ts` 10/10、`harness-opencode.test.ts` 11/11、`harness-claude-library.test.ts` 5/5；服务端 `tsc --noEmit` 和 `git diff --check` 通过。
- 本轮未重跑全量/37 条旧红；ZCode/Grok/DSH/Kimi 原生能力仍是后续独立任务。报告：`docs/reports/2026-12-11-item23-targeted-native.md`。

### OpenCode SSE 重连修复与 Claude 恢复 UI 补证（2026-12-12 续）

- OpenCode `2.4.1` 的受控 SSE/HTTP 断线现在由适配器用有界退避重新订阅，并在同一 native session 上重新接回进行中的轮次；复验 `sseReconnect=recovered`、`liveTurn=completed`、代理连接 6→8，未重发已接受的 prompt。用户关闭/取消仍走 `closing` 终止路径。
- Claude 恢复窗口的真实 Chromium UI 测试显示 `本机会话已断开`、`会话正在恢复，已提交的消息不会自动重发。` 和显式 `重新同步` 按钮，原会话内容保留；点击只增加新的 events 请求，未发送任何 command POST。1/1 通过。
- 聚焦回归：`harness-sessions` 10/10、`harness-opencode` 11/11、`harness-claude-library` 5/5；服务端 `tsc`、`git diff --check` 通过。未重跑七家基础或 37 条旧红。


## 原生能力补测：ZCode/Grok/DSH/Kimi（2026-12-12）

`server/src/real-vendor-zgdk.test.ts`（`DOVUN_REAL_ZGDK=1`）用真实 CLI、合成项目和临时 NodeAgent 数据目录逐家运行 approval → cancel → 重启续接。结果：ZCode 取消 interrupted、重启后同一 `sess_…` 完成；Grok 取消请求被接受但 30 s 内仍 inProgress，重启未恢复；DSH 取消 interrupted、重启未恢复；Kimi 原生 approval approved、取消 interrupted、重启未恢复。未出现 approval 的三家只记录为 `not_surfaced`，不宣称为不支持；重启未恢复的均为安全旧 epoch 栅栏，需后续真实 UI/重开路径核查。详细命令、版本和证据见 `docs/reports/2026-12-11-item23-targeted-native.md`。

## Grok 取消修复与 Grok/DSH/Kimi 重启边界（2026-12-12 第三轮）

- 探针已拆成 approval / cancel / restart 三个独立 `-t` 用例，receipt 轮询会跳过 `queued`/`dispatched` 过渡态；重启用例先在同一原生会话完成并持久化一轮，只有服务端快照出现新 epoch 才继续，未就绪时只留证、不发探测 send。
- Grok `1.0.50`：原生 ACP 里 `session/cancel` 作为通知可在 23 ms 得到 `stopReason=cancelled`（`MidTurnAbort`），带 id 的请求形式 30 s 不终止。适配器已改为通知形式；真实 Dovun 探针得到 send/interrupt receipt 均 `accepted`、`turn=interrupted`、同一 thread。
- 重启恢复（纯完成轮）：Grok、DSH、Kimi 在 60 s 内都没有新 epoch。执行器持续轮询（`lastSeenAt` 每 ~4 s 前进），所以不是执行器停止；DSH 停在 `dsh acp spawned` 后无 `initialize` 响应，Grok 生成 CLI 后收不到 initialize 响应，Kimi 停在同一 native resume 调用。Grok 原生日志显示进程已 `agent initialized`，而原生独立重启（Grok ~150 ms、DSH ~1.1 s）均正常，说明原生会话与 resume 能力可用，阻塞在重启后执行器的原生启动/stdio 握手。
- 适配器附带加固：Grok 子进程 `exit` 现在会拒绝 pending 调用，`close()` 等待 `close` 事件有上限，避免死 CLI 永久挂住 restore；未伪造任何轮次状态，也未解决上述重启边界。
- 聚焦回归：`harness-grok` 6/6、`harness-grok-library` 4/4、`harness-sessions` 10/10；服务端 `tsc`、`git diff --check` 通过。未重跑七家基础矩阵、ZCode/Kimi 已绿项和 37 条旧红。

## 执行器重启恢复定位与修复：Grok/DSH/Kimi 完成轮（2026-12-12 第四轮）

- 三路对照（DSH 最完整，Grok/Kimi 复验）：首次连接时执行器 → `dsh-desktop-host` ACP 子进程，fd 0/1/2 为 Node `stdio` 的 socketpair，`initialize` 有响应；重启后的执行器 45 s 内没有任何子进程，fd 类型恒定（未新增 socketpair 对端），每次 lease 的 `caps/accepts/nodeId` 都为真但响应里没有 `harness`/`harnesses`；同一 launcher 在普通 Node 父进程下能启动并 resume（DSH ~1.1 s、Grok ~150 ms）。
- 首个实际差异在**服务端 lease 选择**：会话为 `library: true` 时，`leaseHarnessLibrary` 只选择有排队命令、creating、有排队输入或已标记 `refresh` 的会话。执行器重启后这些条件都不满足，`refresh` 为空，restarted executor 根本拿不到任务，因此从未 spawn CLI 或调用 resume；此前观察到的“原生握手卡住”来自少数被选中的轮次。
- 最小修复：执行器启动时读取 `<dataDir>/harness/*/session.json` 里持久化的 sessionId，在前三次 lease 用 `X-Dovun-Harness-Resume` 上报；服务端只对 `nodeId`/`activeNodeId` 属于该认证节点且未归档的会话加入 `refresh`（与客户端重连同一栅栏），不派发命令、不绕过 epoch。
- 修复后真实结果（探针不做客户端 refresh）：DSH 1→2、同一 thread、`NATIVE_RECOVERY_OK`、旧消息仅一次、1.16 s；Grok 0.68 s；Kimi 0.64 s；Grok 运行中/取消后重启 0.67 s 且终态 completed。
- 聚焦回归：`harness-resume` 1/1、`harness-sessions` 10/10、`harness-session-list` 1/1；服务端 `tsc`、`git diff --check` 通过。未重跑七家基础矩阵、已绿取消/审批项和 37 条旧红。

## 多会话恢复覆盖与 6.9 受影响流程（2026-12-12 第五轮）

- 执行器改为 `persistedSessionIds()` 跳过无效/撕裂绑定后去重，按 12 个一页、每 lease 一页、最多 3 轮（≤12 次 lease）分批上报；服务端用独立 `resumeNeeded` 保存恢复请求，客户端快速订阅/退订只清 `refresh`，不会再吞掉恢复。归属、归档过滤和 epoch 防护不变，不派发命令。
- `harness-resume` 4/4：5 个合法绑定全被租到且 `snapshotRequested`、无命令；归档/别家/未知 id 被忽略；快速订阅/退订后仍恢复；12 个排队命令占满首个 library lease 后，下一 lease 仍返回待恢复会话；7 个有效绑定排在空目录/坏 JSON 之后仍被读取，12-id 分页覆盖 7/13/25 个 id 且无重复。
- 代表性真实复验：DSH `0.2.2-rc.5` 完成轮重启自动恢复，epoch 1→2、同一 thread、旧消息一次、`NATIVE_RECOVERY_OK`、1.17 s。
- 受影响 6.9：`harness-sessions` chromium 7/7、`harness-entry`+`harness-dispatch-authorization` chromium 20/20、`playwright.orchestration.config.ts` 15/15、`harness-recovery-ui` chromium 1/1。恢复 UI 改为真实服务端 + Harness sync：unavailable → 显式重新同步 → epoch 2 快照 → 已连接，且只在就绪后发出一次显式 `send`（`expectedEpoch: 2`），之前无命令 POST。
- 37 条基线红灯中仅 22 条消息呈现红与本轮交叉，复跑 chromium 8/11、mobile 7/10、webkit-html 7/9，全部仍是既有 `连接中断` 断言失败，与 `8baaaeb` 同因；不宣称整套通过，原始 15 条保留既有依据。
- 服务端回归 `harness-sessions` 10/10、`harness-session-list` 1/1、`orchestration` 7/7、`work-activity-live-artifacts` 5/5；server/client `tsc`、`git diff --check` 通过。未跑完整 `npm run e2e` 与 `test:all`。

## 3e25ef9 全量验收（2026-12-12 第六轮）

- 隔离 `E2E_DATABASE_FILE=agent-studio-item23-r9.db`，`npm run test:all` 真实退出码 1、4936.44 s：服务端 1829 通过 / 27 跳过（205 文件通过、6 跳过），客户端 946/946；E2E 1386 通过 / 254 跳过 / 43 失败。
- 43 失败分类：22 条 `assistant-html-blocks`/`assistant-process` 与 15 条原始稳定红全部同基线同原因；4 条 `item23-hub-trust-browser` 在主 E2E 配置缺少专用 Hub fixture（已加 `DOVUN_HUB_TRUST_SPEC` 守卫，专用配置 2/2、主配置 4 skipped）；1 条恢复 UI mobile 因固定 id 跨项目冲突（改唯一 id，chromium+mobile 2/2）；1 条 mobile `global-assistant` 为已知共享服务抖动，隔离 2/2 通过；`ai-repair`、`conversation-visual-unification` 本轮全量已通过。修两组 item23 E2E 接线后预期剩余 37 条稳定红，未重跑整轮 monolithic，不宣称整套通过。
- `npm run build` 退出 0（31.17 s）；`openspec validate ... --strict` 有效；`git diff --check`、`i18n:check` 通过。
- OpenCode `2.4.1` 原生模型设置探针（隔离 `OPENCODE_DB` + 项目 `opencode.json`）：项目模型只出现在原生 assistant message（session 对象为 null）；显式 `POST /api/session/:id/model` 后 session、适配器 `readSelection` 与 Dovun settings 一致，原生改到 `opencode/gpt-6.3-astra` 可读回并已恢复；权限写入被拒（项目规则），未把本地配置当原生设置。
- 6.2–6.8 剩余真实能力已按供应商列明（Codex steer/rerun/compact/approvePlan/fork；Claude 历史缺失与权限模式；ZCode 空草稿/占用/live attach/分页/审批触发；OpenCode unknown/更广规则；Grok 模式切换/审批/图片反馈；DSH 有无 bridge/占用/权限档/错误分类；Kimi 图片/fork/占用/晚到），未因基础与恢复通过而勾选。

## Codex 6.2、Claude 6.3、ZCode 6.4 剩余真实能力（2026-12-12 第七轮）

- Codex `0.172.0`（`DOVUN_REAL_OPS=1`）：steer 被真实 app-server 接受且同一轮完成；rerun 在原 thread 上经 fork/revert 产生新轮并完成 `RERUN_OK`；compact 接受后等待异步压缩，下一次发送可完成 `COMPACT_OK`；plan 模式产生 ready 计划，带 `expectedSettingsRevision` 的 approvePlan 接受并完成执行轮；fork 产生新的子会话（`resultSessionId`）且父会话消息不变。五项目前均为 PASS（早期两次失败是探针漏字段/旧 epoch，不是产品缺口）。
- Claude `2.1.345`（`DOVUN_REAL_CLAUDE_OPS=1`）：原生权限模式为 default/acceptEdits/plan/dontAsk；acceptEdits 配置回读成功，Write 提示无审批卡、落盘并完成；steer/rerun/compact/approvePlan/fork 均被本地拒绝为 `本机不支持这个会话操作` 且视图不变；删除仅合成项目的原生 transcript 并重启后，会话 `unavailable` 且明确报 `找不到 Claude Code 原会话，无法恢复`，未重建空 transcript/空会话。
- ZCode `4.2.0`（`DOVUN_REAL_ZGDK=1`）：空草稿带 `zcodeDraftCommandId`，首次发送物化同一 `sess_…` 并清空绑定标记；模型目录 2 项，越界模型被拒 `这个模型在本机 ZCode 中不可用`；guarded 被接受并回读，但安全 shell 写提示 30 s 内未触发原生审批（触发条件缺口，未宣称不支持）；历史读取 200、3 条消息、无下一页；live attach/占用仍未验。
- 未改产品代码，未跑构建；探针文件：`real-vendor-codex-ops2.test.ts`、`real-vendor-claude-ops2.test.ts`、`real-vendor-zgdk.test.ts` 新增用例。合成 Codex rollout 与 Claude 合成项目 transcript 已清理，真实登录/配置未动。

## ZCode 6.4 占用/live/分页与 OpenCode 6.5 规则/unknown（2026-12-12 第八轮）

- ZCode `4.2.0`（`DOVUN_REAL_ZGDK=1`）：合成原生 presence 占用时重启恢复明确报 `这条对话正在 ZCode 中使用`；释放后经客户端 stale-cursor 刷新恢复（新 epoch）并完成新轮。运行中第二个 SSE viewer 收到同一原生轮的 9 帧并看到最终 `ZCODE_LIVE_OK`，提示只出现一次（无重复启动）。14 个后续轮次产生 32 行，原生历史读取 **2 页**、数字游标、32 行无重复且覆盖 live 全部消息。guarded 可配置（build/guarded/yolo），但合成文件写提示未出现审批卡且未落盘，仍记触发缺口。steer/rerun/compact/approvePlan/fork 均在服务端/控制器边界 409 本地拒绝，无原生派发。
- OpenCode `2.4.1`（`DOVUN_REAL_OPENCODE_UNKNOWN=1`）：同隔离服务下两个项目分别 `bash=ask`/`allow`，前者出现并批准原生审批、后者无审批完成，规则不串项目。受控只丢 prompt 响应后，回执为 `unknown`（非 accepted/failed/completed）、视图无终态、无自动重发；原生仅接收该提示一次，客户端 stale-cursor 刷新后原回复可见且后续新轮完成；另一个正常会话在断连后仍完成。
- 聚焦回归：`harness-zcode-draft` 1/1、`harness-zcode-live` 7/7、`harness-zcode-session-model` 3/3；服务端 `tsc`、`git diff --check` 通过。未改产品代码，未跑构建；合成存储/进程已清理，真实登录与全局配置未动。

## Grok 6.6、DSH 6.7、Kimi 6.8 剩余真实能力（2026-12-12 第九轮）

- Grok `1.0.50`（`DOVUN_REAL_ZGDK=1`）：直接适配器 `permissionMode:auto` 原生重开（pid 74825→74858）、同一 thread、meta `{autoMode:true}`、轮次 completed；合成 1×1 PNG 在本地被拒 `Grok 会话暂不支持图片附件` 且无原生轮次；Dovun 层 configure auto 在节点已声明 advanced 权限时仍返回 409「需要新版页面和电脑执行器」，记为控制面候选缺口；安全 shell `printf` 与文件写均未触发原生审批，记触发缺口；重复事件仅合约证据。
- DSH `0.2.2-rc.5`（`DOVUN_REAL_DSH_OPS=1`）：真实 bridge 连接，三档 preset 读取/切换/恢复；坏模型 `AcpError -32602`；文本轮 end_turn；第二个 ACP 进程被 `already owned by an active write handle` 拒绝，关闭持有者后新进程恢复并完成；bridge 目录清理；删除插件文件后 `ready=false` 但文本轮仍 end_turn（无桥回退）；杀进程后 pending 报 `DSH 连接已断开，操作结果待核实`，新进程恢复完成；ACP 无计划模式为明确限制。
- Kimi `2.9.0`（`DOVUN_REAL_KIMI_OPS=1`）：initialize 声明 loadSession/image/session list/resume/close/delete/fork；1×1 PNG 以 image block 发送并 `end_turn`；fork 子会话 id 不同、父会话仍可完成；第二 CLI 被占用拒绝，持有者退出后新 CLI 恢复完成（旧实例需关闭重开）；杀 CLI 后 pending `Kimi Code 连接已断开，操作结果待核实`，新 CLI 恢复完成；重复/晚到仅合约证据。
- 聚焦回归：`harness-dsh` 15/15、`harness-kimi` 7/7；服务端 `tsc`、`git diff --check` 通过。未改产品代码、未跑构建；DSH 桥/投影与进程已清理，Kimi 合成原生记录为新增，未改真实会话或配置。

## Grok advanced query/native mode 修复与审批触发（2026-12-12 第十轮）

- 上轮 Grok 409 归因纠正：真实页面把命令 POST 到 `/commands?advancedPermissions=1`，服务端以该 query 作为客户端能力开关；探针裸 `/commands` 才被拒。按真实 query（并在 send 带 `expectedSettingsRevision`）后 configure 接受（rev=1），设置回读 `auto`。
- 发现并修复真实缺陷：`HarnessController.startTurn` 未把保存的 Grok `permissionMode` 传给 `turn/start`，设置只保存不生效。最小修复在 Grok turn overrides 增加 `permissionMode`，未放宽生产 capability gate。
- 复验：裸 query `configure auto` 409 且原生子进程不变；真实 query 后 configure 接受，实际 Grok 子进程 83338→83415（重复运行 83713→83790）、同一 thread、`GROK_AUTO_OK` completed；`bindingFile().pid` 不用于判定。直接适配器证据仍为同一 thread、meta `{autoMode:true}`。
- Grok 默认权限下 shell printf、文件写和新的项目外合成写均未出现审批卡；ZCode guarded configure 接受（revision 3086950890），项目外合成写也未出现审批卡，均记触发缺口，未伪造卡片或扩权。
- 重复/晚到无可控原生边界，仅引用 `harness-grok` 6/6、`harness-dsh` 15/15、`harness-kimi` 7/7 合约证据，标注未做原生验证。
- 聚焦回归：`harness-grok` 6/6、`harness-grok-library` 4/4、`harness-dsh` 15/15、`harness-kimi` 7/7、`harness-sessions` 10/10；`npm run build` 31.32 s，OpenSpec 严格校验和 `git diff --check` 通过。OpenCode 并发/旧共享未补。


## OpenCode 并发、断线隔离与旧会话导入（2026-12-12 第十一轮）

- 隔离 OpenCode 2.4.1 单服务、两合成项目并发：ask 项目审批通过并完成 `CONC_ASK_OK`；仅 allow 项目的 prompt 响应被代理按 session 丢弃，回执 `unknown`，另一项目不受影响；allow 原生只接收一次，客户端刷新后原回复 `CONC_ALLOW_OK` 可见且无重发。
- 代理对真实 `session.execution.succeeded` 事件做 1.2 s 迟到重放：终态 `REPLAY_OK`、消息数 3→3、命令一次 accepted，未新增结果；标注为代理重放而非供应商自然重复。
- 旧会话：先由隔离原生客户端创建并完成 `OLD_NATIVE_OK`，再经正常项目 `native` catalog 与 `native/open` 导入，同一 native thread、旧回复仅一次，新发送完成 `NEW_AFTER_IMPORT_OK`。本轮误读 `native/index` 响应，下一轮已纠正：该接口只返回 `nextCursor`，行数据由默认列表读回。
- 聚焦 `harness-opencode` 11/11；`tsc`、`git diff --check` 通过；未改产品代码、未跑构建。6.2–6.10 状态与 37 条基线红影响已整理进 targeted-native Round 14。


## 默认页发现纠正、Codex 旧/共享会话与受影响 E2E（2026-12-12 第十二轮）

- 纠正上轮 `native/index`“无 thread”判断：`indexNativeHarnessThreads()` 扫描后 upsert 本地行，HTTP 仅返回 `{ nextCursor }`；真实页面再读 `GET /harness-sessions`。OpenCode 2.4.1 隔离探针（`DOVUN_REAL_OPENCODE_INDEX=1`）：原生先建旧会话、确认 DB/列表均无行；按页面参数调用 `native/index` 并分页 2 页（响应只有 `nextCursor`）；默认列表在 `native/open` 前找到该行（ready/native、绑定项目），历史 `INDEX_OLD_OK` 一次，`native/open` 同一行/thread，显式新发送 `INDEX_NEW_OK` 完成，旧回复仍一次。
- Codex `0.172.0`（`DOVUN_REAL_CODEX_OLD=1`）：由 host 共享 app-server control socket（`shared:true`）先建并完成合成旧 thread；`native/index` + 默认列表发现、`native/open` 接回同一 thread、历史一次、显式新发送 `CODEX_NEW_OK` 完成。慢轮用两个独立 Dovun SSE 视图同时观察：同一原生 turn id、同一终稿 `CODEX_SHARE_OK`；host turn list 仅 1 条匹配、视图用户提示 1 次，未重复发送。socket 不可用时的独立 app-server 回退已在探针标注。
- Grok `1.0.50` CLI 现声明 `default/acceptEdits/auto/dontAsk/bypassPermissions/plan` 权限模式；Dovun 原生 settings 上轮仍读回 `default/auto/bypassPermissions`。未发现新的可复现审批触发，未重复提示；Grok/ZCode 审批继续记触发缺口。ZCode `4.2.0` 声明仍为 `build/guarded/yolo`。
- 受影响 6.9 E2E：`harness-sessions` 7/7、`harness-entry`+`harness-dispatch-authorization` 20/20、`playwright.orchestration.config.ts` 15/15、`harness-recovery-ui` 1/1、专用 `playwright.hub-trust.config.ts` 2/2。聚焦单测 `harness-opencode` 11/11、`harness-session-list` 1/1、`harness-sessions` 10/10、`harness-resume` 4/4、`harness-grok` 6/6；`tsc`、`git diff --check` 通过。本轮未改产品代码，未跑构建；隔离库/合成项目/进程已清理，前后 `activeSyncBinding`/`readSyncBinding` 为 null。

## 冻结候选 6437391 全量与验收入口（2026-12-12 第十三轮）

- 候选 `6437391` 冻结（`5432e47` 为最后一次产品变更）；干净工作树，前后 `activeSyncBinding`/`readSyncBinding` 均为 null，64 GiB→59 GiB。
- 唯一一次 `E2E_DATABASE_FILE=agent-studio-item23-final-20261212-091158.db npm run test:all`：退出码 1、5100 s（约 85 min）。服务端 1829 passed/41 skipped（205 文件通过/15 skip）、客户端 946/946、E2E 1385 passed/258 skipped/**40 failed**。skip 由 27 升到 41 是新 opt-in 真实探针在未设 env 时计入 skip，不是既有用例被跳过；主配置 hub-trust 4 条按设计 skip，专用 fixture 2/2。
- 40 条失败逐项对照：37 条与既有清单一致（22 消息呈现 + 15 原始移动/WebKit）；新增 3 条中，mobile `global-assistant` inbox swipe 单库隔离 2/2 也失败，且 item23 产品改动不涉及导航抽屉，记环境/基线红；mobile `task-parent-navigation` 长标题与 webkit-chat `harness-sessions` Kimi 历史单库隔离 2/2 通过，记共享服务/顺序偶发。`ai-repair`、`conversation-visual-unification` 本轮通过。未弱化断言，未把预期数字当实测。
- 同候选验收入口：`npm run build` 0（31.13 s）、OpenSpec strict 有效、`i18n:check` 通过、`controls:check` 通过（重生成的设计证据已还原）、`git diff --check` 干净。
- 仍缺：Grok/ZCode 需一条由已安装 CLI 在合成项目实际弹出原生审批卡的工具路径；Grok/Codex/Claude/DSH/Kimi 供应商自然重复/晚到需真实可控边界。两者未出现前保持触发缺口/合约证据，不重复审批提示、不把合约当真实。
