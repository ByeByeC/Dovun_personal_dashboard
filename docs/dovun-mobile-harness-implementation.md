# Dovun 手机接续 Codex 会话首版实现方案

首版实现随 Dovun 0.6.5 交付。[手机遥控调研报告](2026-11-20_mobile-agent-relay-research.md)

## 当前配对与原生项目使用

本文其余「首版」内容保留 0.6.5 的历史设计与验收记录；其中选择共享目录、验证目录和逐项目添加的流程已不是当前操作方式。当前在「设置 → 主控与电脑」只需填写目标工作区的服务器地址和一次性执行端令牌即可配对电脑，不要求选择共享目录。配对后自动发现各 Harness 原生项目，旧 `roots` 不限制项目范围；本机副本同步独立控制，不是项目出现或使用的前提。

个人助手沿用同一自动项目列表，每次读取仍需逐轮批准设备、项目、操作和范围。在未绑定的本机工作区交办时，可以不预先指定电脑、Harness 或项目；生成预览会主动刷新在线电脑实际报告的 Harness 原生项目，唯一匹配直接预览，多个匹配列出电脑、项目、Harness 和完整路径供本人选择。发现阶段只刷新只读索引，不创建工作请求、执行会话或发送命令；最后仍须点「确认交办」。部分来源失败或结果分页时会提示发现不完整，可刷新重试。

设备配对和自动项目发现不改变任何 Harness 的原生权限，沙箱、写入、命令审批及高级权限仍由原会话控制。

## 目标与首版范围

用户在电脑打开 Dovun 网页，选一台已配对的电脑和一个已验证的项目位置，开启 Codex 会话。手机登录同一云端工作区后，可以打开原会话、看历史与实时输出、发送下一轮消息、追加或打断当前轮，以及回应 Codex 的权限请求。回到电脑能看到同一段历史，底层 `threadId` 始终一致。

首版每台电脑同时持有一条由 Dovun 启动的 Codex 会话。电脑本地运行 Codex，云端 Dovun 负责鉴权、投递和事件转发，电脑和手机共用网页。控制后台由已配对的 `wwa-node` 承担。退出网页后，已经启动的轮次由电脑继续处理。

三端分工参考 ZCode。首版沿用 Dovun 的 HTTP 接口和 `/lease` 轮询投递操作，网页通过 SSE 收事件。`stdio` 用于电脑内部的 `wwa-node` 与 `codex app-server` 通信。扩展到其他 harness 时复用网页与中继的会话协议，由本机适配器处理各自的运行协议。

## 本机 harness 接入顺序

以下版本和命令入口来自 2026-11-21 的本机盘点。首版验收聚焦 Codex，后续按会话适配能力分批接入。

| 批次 | 本机 harness | 适配依据与验收重点 |
|---|---|---|
| 首版 | **Codex 0.166.0** | 使用 App Server。已在隔离项目验证握手、开轮、追加和打断。真实 Codex 流式完成两轮，重启后恢复原线程和历史，并通过适配器回复原生审批。 |
| 第二批 | **Claude Code 2.1.328** | Dovun 已有批处理入口。本机 CLI 有流式 JSON 输入、输出和 `--resume`，优先验证多轮接续、打断和权限回复，再接入远控会话。[现有运行器](../server/src/runner/contracts.ts) |
| 第二批 | **ZCode 3.18.2** | 本机 `ZCode.app` 内有 `Contents/Resources/glm/zcode.cjs`。按同版本 V4 会话协议验证接续和命令回执，再接入远控会话。[ZCode V4 会话协议](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/zcode-protocol.md) |
| 后续候选 | **OpenCode、Kimi Code、Gemini CLI、Pi** | 本机 CLI 帮助已确认前三个有 ACP 入口，Pi 有 RPC 模式。逐个验证同一会话恢复、打断和审批，再确认接入范围。 |
| 待评估 | **DeepSeek Harness、Grok Build、Kiro CLI、CodeBuddy** | 已找到本机安装或命令入口。运行协议和可接续的会话类型待核验。 |

## 现有入口与改动位置

| 位置 | 复用入口 | 首版改动 |
|---|---|---|
| 电脑控制端 | [执行器轮询和关停](../server/src/node-agent/agent.ts)、[CLI 查找](../server/src/node-agent/cli.ts)、[本机目录校验](../server/src/node-agent/git.ts) | 在 `NodeAgent` 增加会话指令处理，接一个本地 Codex 适配器。适配器持有 `codex app-server` 的 stdio、线程和命令回执。 |
| 云端 Dovun | [节点路由](../server/src/routes/orchestration.ts)、[节点领任务与鉴权](../server/src/application/orchestration/nodes.ts)、[项目位置](../server/src/application/orchestration/projects.ts)、[应用路由鉴权](../server/src/app.ts) | 为会话单独建路由和服务。扩展现有节点协议，保存会话绑定和命令投递状态，转发电脑生成的事件和快照。 |
| 电脑和手机网页 | [运行页](../client/src/components/workspace/HandoffPanel.tsx)、[网页路由](../client/src/hooks/useHashRoute.ts)、[现有 EventSource 用法](../client/src/hooks/useWorkspaceEvents.ts) | 在「运行」页加「会话」入口，沿用 `#/runs?tab=sessions&sessionId=…`。复用现有 Button、NativeSelect、Textarea 和 Surface。两端共用会话详情，通过专用 SSE 接收会话事件。 |

现有批处理 [worker](../server/src/runner/worker.ts) 发出 prompt 后关闭 stdin，继续服务编排任务。交互适配器单独管理长连接和多轮输入。首版网页直接访问云端工作区，云端向电脑下发操作走节点接口。

## 接口与数据

### 网页接口

沿用浏览器 owner 会话鉴权和 CSRF。列表和详情包含会话状态、电脑状态、项目和最近活动时间。网页通过 Dovun `sessionId` 访问会话。

| 接口 | 请求与结果 |
|---|---|
| `GET /api/v1/harness-sessions` | 列出用户可用的会话及电脑状态。用现有电脑和项目接口选择在线、已协商支持、项目位置已校验的执行器。 |
| `POST /api/v1/harness-sessions` | 入参为 `nodeId`、`locationId`、稳定 `commandId`。在同一事务创建会话记录和启动指令，返回 `sessionId` 与投递状态。 |
| `GET /api/v1/harness-sessions/:id` | 读会话详情和当前同步状态，供初次进入与页面刷新使用。 |
| `POST /api/v1/harness-sessions/:id/commands` | 提交 `commandId`、`expectedEpoch`、操作及参数，返回投递状态。目标节点、项目和 Codex 线程由服务端从绑定解析。 |
| `GET /api/v1/harness-sessions/:id/commands/:commandId` | 查询同一操作的回执，供弱网超时、页面刷新和重复送达时恢复界面。 |
| `GET /api/v1/harness-sessions/:id/events` | SSE 返回快照、增量和命令回执。订阅携带最后应用的 `(epoch, seq)`，命令回执按 `commandId` 更新。 |

操作只接收 `send`、`steer`、`interrupt` 和 `resolveApproval`。`send` 要求会话空闲。追加和打断需要 `turnId`，审批需要原请求 ID 和决定。服务端校验请求格式，电脑根据本机状态裁决。命令 ID 复用冲突、代次过期、轮次或权限请求变化均返回明确原因，供网页刷新状态后展示。

### 节点接口

新执行器用 `X-Dovun-Node-Features` 请求能力协商。服务端支持时在 `/api/v1/node/lease` 的 `accepts` 中返回会话能力，执行器下一次轮询才在 `capabilities` 声明支持。双端确认后，`lease` 响应才附带 `harness`，其中包含会话命令和快照请求。旧端继续处理 `jobs` 和 `cancel`，请求和响应结构兼容。节点轮询间隔沿用默认 3 秒，已启动会话的输入、打断和审批可在批处理槽位满时领取。[节点协议](../server/src/node-agent/protocol.ts)

新增 `POST /api/v1/node/harness-sessions/:id/sync`，沿用 `nodeMiddleware`。请求按类型上报线程绑定、命令回执、快照或一批事件。每次检查认证得到的电脑 ID 与会话绑定一致。回传重试沿用原回执 ID 或事件序号，响应返回已接收的水位。节点撤销后，服务端停止派发，节点走现有的撤销处理关闭本地会话适配器。

### 存储职责

| 记录 | 存储与约束 |
|---|---|
| 会话绑定 | 服务端持久化 `sessionId`、`nodeId`、`locationId`、`threadId` 和最新有效 `epoch`。创建请求按工作区与 `commandId` 去重，并通过唯一约束确保节点同时只有一条活动会话。电脑先上报含线程 ID 的快照，再上报启动回执。恢复时校验返回同一个 ID。 |
| 命令投递 | 服务端以 `(sessionId, commandId)` 为唯一键，保存标准化命令及目标代次、投递状态与电脑回执。投递记录与会话索引持久化，服务重启后继续用于查重和查回执。 |
| 本地会话 | 执行器数据目录保存原 `threadId`、已校验的 `cwd`、日志代次和已受理命令记录。Codex 原生历史保存在电脑上。服务器持有有界快照和增量缓存，缓存不足时向电脑重新取快照。 |

## 从电脑开会话到手机接续

```mermaid
sequenceDiagram
    participant Web as 电脑或手机网页
    participant Relay as 云端 Dovun
    participant Node as 电脑 wwa-node
    participant Codex as 本地 Codex

    Web->>Relay: 提交操作与 commandId
    Relay-->>Web: 返回已排队或有效回执
    Node->>Relay: 现有 lease 轮询
    Relay-->>Node: 投递同一条会话指令
    Node->>Codex: 校验目标后操作原 threadId
    Codex-->>Node: 返回受理结果并持续发事件
    Node->>Relay: 回传回执和事件
    Relay-->>Web: SSE 更新两端会话页
```

1. 启动时，服务器从已验证的 `ProjectLocation` 解析项目路径。电脑用 `assertAllowed` 校验真实路径，将 `cwd` 固定在会话绑定。适配器启动本地 `codex app-server`，完成握手后调用 `thread/start`，保存并上报返回的 `threadId`。
2. 网页打开同一个 `sessionId`。当会话空闲时，发送 `send`，电脑在原线程上调用 `turn/start`。运行中使用 `steer` 或 `interrupt`，分别对应 `turn/steer` 和 `turn/interrupt`，并核对目标 `turnId`。迟到的操作返回状态冲突，输入留在草稿。
3. Codex 发出权限请求时，适配器保存对应的代次、轮次和原请求 ID。网页显示操作详情与当前可选决定。首版提供允许一次或拒绝，依据本机 Codex 策略和该请求支持的选项处理。电脑先占用请求，再回复原请求。最终状态以 Codex 的请求关闭和操作事件为准。工作目录校验负责限定会话入口，工具权限由本机 Codex 策略执行。
4. 执行器重启时先确认只有一个进程持有该会话，再根据本地绑定校验项目路径，调用 `thread/resume` 恢复原线程和已保存历史。原轮结果根据 Codex 回读标记已完成、中断或待核实。若原线程无法打开，保留绑定并显示失败原因。[Codex App Server 协议](https://developers.openai.com/codex/app-server/)

## 断线与命令重试

### 恢复网页状态

- 命令之外的会话变化用电脑发出的事件表达。每条事件含 `sessionId`、`epoch`、`seq`、类型和正文。首版处理消息增量、轮次状态、权限请求及其结果。电脑对同一代次按顺序回传事件，服务器按事件坐标去重后转发。
- 手机刷新、切回前台或 SSE 断开时带上最后应用的游标。同代次且能补齐缺口，就补 `seq+1` 起的增量。缓存缺失或代次变化时，服务器经下一次 `lease` 向电脑请求快照。快照带当前代次和捕获时的序号，并给出最近消息、当前轮次和待处理请求。
- 网页用快照替换会话视图，再从快照水位之后接增量。代次由电脑持久化并在重建会话投影时递增，手机单独断网沿用原代次。服务端收到更高代次的快照后才切换，两端都丢弃旧代次的迟到数据。浏览器分别按事件游标和 `commandId` 恢复会话视图和命令回执。
- 电脑离线时显示最后已知状态并保留草稿。重连后先恢复会话状态，再由用户决定是否发送草稿。[ZCode 快照和增量恢复](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-topic-publisher.ts#L674-L726)

### 去重和不确定结果

1. 网页在首次提交前保存 `commandId`。HTTP 超时、刷新和重试继续查原 ID。服务端重复收到相同内容时返回原投递状态，同 ID 换参数返回冲突。
2. 电脑收到指令后先查本地记录，已处理的指令跨代次仍返回原回执。新指令先按会话串行检查代次、空闲或运行状态、目标轮次及审批请求，再持久化将要调用的操作，随后交给 Codex。串行范围到 Codex 受理或拒绝为止，生成期间可以继续受理打断。
3. UI 区分「服务器已收到」「Codex 已受理」「轮次已结束」。如果电脑在调用后和记录回执前退出，重启先读取原会话与已有回执。回读能证实结果就更新原记录，仍不明确时标记「待核实」并暂停自动重试。
4. 已排队但还未领取的命令超过投递期限后显示未送达。已经投递却迟迟没有电脑回执的命令继续按原 ID 查证。这样能区分真正未送达和可能已执行。[ZCode 命令收件箱](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/command-inbox.ts#L174-L210)

## 实施顺序与验收

| 顺序 | 要做的改动 | 完成条件 |
|---|---|---|
| 1. 本机适配器 | 先用隔离项目和真实 Codex CLI 核对握手、线程启动与重开、流式输出、追加、打断和原生权限回复。把已验证的协议行为收进适配器。 | 由同一个 `threadId` 完成两轮交互。关闭本地适配器后按 ID 恢复原历史。 |
| 2. 中继投递与回执 | 增量新增会话和命令表，接入能力协商、`lease` 投递、本地命令记录与回执查询。 | 一个操作在响应丢失及重复投递时只交给 Codex 一次。旧执行器和原编排仍能跑完，批处理满槽时仍能控制已启动会话。 |
| 3. 事件同步与恢复 | 接入操作回传、SSE、快照和增量。用测试客户端覆盖快照水位与并发事件。 | 短断线补齐增量。跳号和新代次从快照恢复。旧事件、重复回执和旧轮打断都无法改变新状态。 |
| 4. 网页接入与真机 | 在运行页接电脑选择、会话详情、输入、打断、审批、离线草稿和回执反馈。电脑与真实手机使用同一云端测试工作区。 | 电脑 → 手机 → 电脑完整走通，同一 `threadId` 贯穿。换网、刷新、电脑重启和两端同时操作时结果符合下表。 |

| 验收场景 | 要观察的证据 |
|---|---|
| 同会话接续 | 电脑发第一句，手机看到历史和实时输出，用手机追加当前轮、空闲后再发一轮。回电脑确认两端输入与回复一致，绑定的线程 ID 相同。 |
| 断网、掉线与重启 | 手机短断线补齐增量，长断线走快照。电脑离线时保留草稿。重启后恢复原线程历史，并确认旧代次事件、待确认卡和打断操作按原目标处理。 |
| 命令重复与崩溃 | 模拟服务端响应丢失、电脑回执丢失和同 ID 携不同参数。记录底层调用次数，并验证无法确认的命令显示「待核实」。 |
| 两端同时控制 | 延迟送达上一轮的打断，新一轮继续运行。电脑和手机同时回应同一个权限请求，Codex 只接收一次有效决定，两端看到最终结果。 |
| 兼容与权限 | 分别验证新旧节点与服务端混用。用其他节点凭据回传和用未授权目录启动时均失败。管理员撤销电脑后不能继续投递。 |

服务和执行器回归沿用 [节点代理测试](../server/src/node-agent/agent.test.ts)及[现有编排测试](../e2e/orchestration.e2e.ts)的测试入口。真机结果与受控运行分别记录，发版前再按仓库规范更新应用功能手册。

### 本机 Harness 验收入口

使用 Node 22、现有依赖和已生成的 Prisma Client，从仓库根目录运行同步隔离回归。

```sh
node --test e2e/harness-isolation.test.mjs
```

运行自己的合成验收驱动时使用同一入口。驱动是一个默认导出异步函数的模块，接收 `{ origin, ownerHeaders, root, db, workspace, listenLoopback }`。

```sh
node e2e/run-harness-isolated.mjs ./path/to/harness-driver.mjs
```

启动器用每次新建的 `0700` 目录存放 SQLite、运行、资料和执行器数据。它用白名单启动子进程，子进程使用独立的工作目录和用户配置目录，遇到 Prisma 可能加载的 dotenv 文件会在读取前退出。驱动拿到服务地址时，实际 relay 已确认 `activeSyncBinding() === null`，本地 `/api/v1/sync/status` 已返回 `bound: false`。服务只监听系统分配的 `127.0.0.1` 端口。驱动可用 `listenLoopback(handler)` 创建并关闭同一轮受允许的模型 mock。启动日志会打印合成数据目录，便于复核。

此入口的 Node TCP 和 DNS 限制覆盖 Express 进程，用于进程内 API 和合成协议驱动。启动 NodeAgent 子进程用下面的专用测试。浏览器、原生 Harness、既有共享服务和后台调度均仍待独立签收。

### 本机执行器进程隔离回归

```sh
# 仅 Node 22 内建模块和 macOS Seatbelt，独立验证进程外约束
node --test e2e/harness-process-isolation.test.mjs

# 使用本工作树的依赖入口，运行真实 Dovun 路由及 NodeAgent 入口
node --test e2e/harness-node-process.test.mjs
```

第二条命令需要已生成且匹配当前 schema 的 Prisma Client、`tsx`、对应架构的 esbuild、服务端依赖和 macOS Command Line Tools 的 Git。已获授权的现成依赖可用当前工作树的 `node_modules` 临时软链复用。测试无需生成 Client 或安装依赖。Dovun 需要实际可用空间达到 2 GiB 才派发任务。默认使用 `/private/tmp`，空间不足时可设置 `DOVUN_HARNESS_FIXTURE_TMP` 为另一短绝对路径，指向可写且实测有足够空间的测试卷。每轮 SQLite、Git 工作区、执行器配置和 socket 均放入新建的 `0700` 目录。标准输出保留 SQLite `main`、实际注册配置路径及结果，可重定向到测试目录之外留存。

测试只允许启动本轮合成工作区的 NodeAgent。环境、工作目录、可执行文件及可读写路径由驱动明确配置。Seatbelt 拒绝子进程及其后代的 IP 直连，仅允许访问本轮私有 Unix socket。驱动持有一个独占的 `127.0.0.1` 监听端口，中继只转发生效节点的 lease 和这一条 probe 的 result，拒绝重定向。驱动先检查无 Dovun 同步绑定，再提交写入。外来配置会在 NodeAgent 心跳前退出，回归同时核对没有领取任务、没有落执行器状态、假共享端和代理没有收到请求。

真实签收前，每个客户端都要用其实际启动方式复验进程树和退出行为。浏览器需要独立临时配置和全新进程，HTTP/SSE 共享式 Harness 需要本轮专用实例，stdio 类 Harness 要从本轮执行器启动并验证后代约束。Dovun 业务只走本轮回环中继。未来如获授权使用真实模型，供应商出站需要独立的、按协议和目标限定的网关，不能复用 Dovun 业务中继。当前测试无供应商出站通道。Seatbelt 不可用、策略无法加载或探针未返回系统拒绝时终止。其他平台可先实现并复验独立网络命名空间或隔离虚拟机，关闭默认出站并用本轮监听地址和端口跑同样的正反探针。

### Chromium 启动前置检查

```sh
node --test e2e/run-harness-chromium-preflight.mjs
```

这条命令使用 macOS arm64 上已有的 Playwright `chromium-1243` 完整缓存。它在本轮 `0700` 目录中创建空白 `user-data-dir`、临时 HOME 和本轮固定 HTTP 代理，以现有 Seatbelt 策略约束 Chromium 及其后代，并保留 Chromium 自己的进程沙箱。命令显式运行，启动失败时返回非零并打印原生退出状态、监听统计、进程组和清理结果。执行完毕会移除本轮临时目录。

本机 macOS 26.4、Node 22.17.1、Chromium 153.0.8010.12 实测在请求前收到 `SIGABRT`。Chromium 未向本轮页面、代理或假服务发出请求。单独的 Node 内核探针确认三个 TCP 连接都被拒绝，驱动对合成代理做了两次控制请求，确认外来目的和重定向都未到达假端。清理后未发现本轮进程组或携带本轮路径的进程。前置失败发生在启动 Dovun、建 SQLite 和启用调度之前，普通产品流、Harness SSE、后台调度和关联回归均待执行。

下一轮可使用已经准备好的隔离 VM 或 Linux 网络命名空间，让全部浏览器和辅助进程留在同一隔离环境，保留 Chromium 自带沙箱。关闭默认出站，给本轮代理和 Dovun 分配独占地址及端口，并用真浏览器同时验证允许的 HTTP 与 SSE 流、被拒绝的合成目标与重定向，以及后代退出。浏览器过闸后再启动独立 SQLite，先实测无同步绑定，再跑普通产品写入和后台调度接到 Harness SSE 的用例，然后复跑 `79c705f` 的两项用例和既有九项。临时卷只用于合成小样本，卷内的 `freeBytes` 和宿主物理磁盘可用空间分别记录。

[Chromium 的 macOS 子进程沙箱设计](https://chromium.googlesource.com/chromium/src/+/main/sandbox/mac/seatbelt_sandbox_design.md)

### Chromium 宿主要求与独立编排验证

独立复审 `ctx_ab65651e32f4` 放行了 `756a17f` 的 macOS 合成回归。旧入口中的 Dovun 进程使用 Node TCP/DNS 限制，只加载可信驱动。Seatbelt 子进程仅有本轮 Unix socket、lease 和指定作业的 result。复审指出父进程异常退出时的全后代回收仍缺实证。`e6efa0c` 的浏览器前置检查停在 Chromium 原生 `SIGABRT`，产品页面、SSE 和调度暂无浏览器证据。

本机只读盘点发现 arm64 Playwright 1.63.0 对应的 Chromium 与 headless shell 1243、WebKit 2359 缓存，另有 headless shell 1254 和 WebKit 2388。macOS 报告硬件虚拟化可用，Docker CLI、Lima、Colima 及已有 Colima VM 数据与 socket 元数据可见。未接入现有 VM、容器或 socket，未找到明确给本轮使用且具备离线、无宿主目录挂载、含 Linux Chromium 的宿主。WebKit 可单独评估交互覆盖，Chromium 签收保留真 Chromium 要求。

最窄的 Chromium 路径是已获准复用且已有匹配依赖的 Linux arm64 测试 VM。VM 无外部网卡和宿主目录挂载。以下只在该专用 VM 内执行，用独占网络命名空间启动本轮数据、Dovun 和代理，用独立的非 root 浏览器账号运行 Chromium。[Apple Virtualization 网络配置](https://developer.apple.com/documentation/virtualization/network) · [Chromium Linux 沙箱](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/linux/sandboxing.md)

```sh
# 专用 VM 内。fixture-browser 为事先准备的无凭据普通用户。
set -eu
ns="dovun-stage6-$$"
sudo ip netns add "$ns"
sudo ip -n "$ns" link set lo up
sudo ip -n "$ns" -br address
sudo ip -n "$ns" route show
sudo ip netns exec "$ns" runuser -u fixture-browser -- unshare -U true
```

由可信驱动持有本轮 IPv4 回环监听后，再设置该命名空间的内核出站规则。浏览器账号只可连已持有的代理端口，未匹配的 IPv4、IPv6 和 UDP 全部拒绝。代理只转到本轮 Dovun 地址与允许路径，拒绝重定向，SSE 透传。启动新 profile 时保留 Chromium 自带沙箱，例如 Playwright 显式设 `chromiumSandbox: true`。先查实际进程与内核拒绝，再跑允许的 HTTP/SSE 与假端负例。收尾回读全部进程、listener 和临时目录，正常退出及领进程中断各验一次。`sudo ip netns pids "$ns"` 回读为空后再用 `sudo ip netns del "$ns"` 删除本轮命名空间。

worktree cleanup 可独立重跑。使用已审查的 NodeAgent 预加载与 Seatbelt 配置，分别给 Git 探测、两次 inventory 和 cleanup 开四个只允许 lease 与一个已知作业 result 的边界。运行前记录物理盘可用空间。租约仍读取测试卷实际可用字节，临时 RAM 卷仅用于合成小样本。

```sh
# 需现成匹配依赖。默认 /private/tmp，亦可显式指定本轮测试卷。
DOVUN_HARNESS_FIXTURE_TMP=/path/to/owned-fixture-volume \
  node --test e2e/orchestration-cleanup-isolation.test.mjs
```

编排服务端原套件由专用入口运行。它先复用已审查的工作区前置检查和数据库迁移，再串行启动原 Vitest 文件，各用一轮独立 SQLite。owner、`supertest` 和执行器共用一处已持有的 IPv4 回环 API。每个真实 NodeAgent 通过自己的 Unix socket 发请求，中继校验节点身份、作业归属和作业状态，只允许 lease、progress 和 result。规划与 CLI 使用原套件合成实现，合成 CLI 仍由真实 supervisor 启动，并用原生 `nc` 实测内核拒绝访问假端。Git 传输限本轮本地文件仓库。原断言与时限由原 Vitest 文件执行。

```sh
# 使用已生成且匹配的本机依赖。测试卷实际可用空间至少 2 GiB。
DOVUN_HARNESS_FIXTURE_TMP=/path/to/owned-fixture-volume \
  node e2e/run-orchestration-isolated.mjs --cleanup
DOVUN_HARNESS_FIXTURE_TMP=/path/to/owned-fixture-volume \
  node e2e/run-orchestration-isolated.mjs
```

第一条只选择原 cleanup 单例。第二条运行 `orchestration.test.ts` 七项和 `orchestration-phase2.test.ts` 两项。日志记录两个 SQLite `main` 路径、节点本轮配置、允许的作业回报、内核拒绝、假端连接和退出后残留。每个文件完成后回收其夹具。RAM 测试卷的空间数值只用于这两个小套件，物理盘容量独立记录。

## Dovun 0.6.5 验收记录

生产运行提交 `dde11c8`。已验证公网版本、会话入口资源、数据库迁移和 macOS 安装包。保留了切换前的数据库备份和上一版镜像。

| 场景 | 结果 |
|---|---|
| 同会话接续 | 桌面 Chromium 和手机尺寸 WebKit 分别发起一轮真实 Codex 对话，两端收到回复，`threadId` 一致。真实 Codex 还通过了原请求的允许一次、拒绝及执行器重启恢复。 |
| 断线、刷新和重启 | 短断线补增量，缓存不足取快照，刷新带原事件游标。电脑离线时保留草稿。执行器和中继分别重启后，恢复原线程和回执，旧代次事件被丢弃。 |
| 命令和审批 | 回执丢失及同 ID 并发重投时底层只执行一次。执行器在请求已发出、回执未落盘时退出，重启后显示「待核实」。迟到的打断和重复审批被拒绝。 |
| 批处理、兼容与权限 | 批处理占满唯一槽位时仍能追加当前轮，原批处理也正常完成。0.6.4 和 0.6.5 的执行器与中继双向混用均能完成原项目探测。其他节点回传、已撤销节点继续投递和越出本机允许目录均被拒绝。 |
| 手机真机 | 待验收。需要在同一个隔离测试工作区验证真实手机接续、切网和刷新。 |
### 真实浏览器的本机验收路径

`e6efa0c` 的 Chromium 前置在 `(deny default)` 外层沙箱下以 `SIGABRT` 停在首个请求之前。本机崩溃报告的故障线程给出完整原因：`ChromeMain` 调用 `TransformProcessType`，LaunchServices 的 `_RegisterApplication` 无法完成注册后 `abort()`。栈为 `__pthread_kill` → `abort` → `___RegisterApplication_block_invoke` → `_RegisterApplication` → `TransformProcessType` → `ChromeMain`。单独放行 `mach-lookup` 后该 abort 消失，随后才暴露被拒绝的 crashpad 子进程与该轮外面的 Chromium SingletonSocket 临时目录。也就是说，旧模板挡住的是浏览器启动所需的系统注册和自有临时目录，不是 Chromium 沙箱与本轮配置冲突；不能把它继续当作唯一入口。

本机验收改为把真实 Chromium/WebKit 当作独立宿主，保留浏览器自己的进程沙箱，不叠加外层 Seatbelt：

- Playwright 显式 `chromiumSandbox: true`（否则 Playwright 默认追加 `--no-sandbox`）。
- 每轮使用全新 `0700` 临时 profile、HOME 与 TMPDIR，不复用用户浏览器会话。
- 允许路径只在本轮 `127.0.0.1` 回环；其他目的走本轮 deny-only 代理并记录拒绝，另关闭 QUIC 与非代理 UDP。
- Dovun、NodeAgent、SQLite、工作区与 node 配置全部落在本轮合成目录，沿用 e2e 的合成 owner 会话、桩 CLI 与 mock 模型服务；不接正式 Dovun/Hub、既有设备绑定、真实项目或供应商账户。

先证明两条独立的接线（Chromium 与 WebKit 各自正向、反向）：

```sh
node --test e2e/run-real-browser-preflight.mjs
```

| 引擎 | 实测版本 | 正向 | 反向 | 进程证据 |
| --- | --- | --- | --- | --- |
| Chromium | 153.0.8010.12（Playwright 1.63.0 `chromium-1243`） | 允许的 `/preflight` 页面渲染标记，`/events` SSE 收到事件 | `blocked.invalid` 直连与允许地址 307 重定向都只到 deny 代理并返回 403，未直连 | 6 个 helper 带 `--seatbelt-client`，未出现 `--no-sandbox` |
| WebKit | 26.6（`webkit-2359`） | 同上 | 同上 | 未出现 `--no-sandbox`；托管进程不带本轮路径参数，故此处只记录接线结果 |

前置通过后再跑原有阶段 6 浏览器用例。专用配置复用 `e2e/harness-sessions.spec.ts`，固定本轮端口与独立 SQLite，对两个项目启用同一条 deny-only 代理；开跑前用合成 owner 会话确认本轮工作区 `bound:false`，浏览器 HOME、TMPDIR 与 XDG 也指向本轮目录。`/api/v1/sync/*` 绑定入口没有正式凭据。

```sh
npx playwright test -c playwright.stage6-browser.config.ts --project=chromium \
  -g "desktop and phone open and control the same Harness session|compresses a long phone screenshot"
npx playwright test -c playwright.stage6-browser.config.ts --project=webkit-chat \
  -g "desktop and phone open and control the same Harness session|compresses a long phone screenshot"
```

两条命令的逐项目结果、原始日志位置和产出文件见 [阶段 6 浏览器验收记录](../openspec/changes/dovun-task-ai-workflow/stage6-browser-acceptance-2026-12-11.md)。旧的 Seatbelt 前置脚本保留为历史证据，不再单独作为通过门槛。

## ZCode 本机账号模型

Mac 执行器仍使用 ZCode 的 V4 会话协议、原生会话 ID 和原会话占用检查。恢复会话时，执行器可启动与本机 ZCode 版本匹配的账号宿主。宿主自行解析 ZCode 当前版本的模型目录、检查 CLI 账号授权，并在本机完成模型请求鉴权。手机模型列表取原生会话返回的可选项。通过原生刷新入口可以重新读取目录与授权。

当前宿主基于 ZCode v4.0.0。将该版本检出到临时目录，用 Node 24 执行 `node scripts/zcode-account-host/build.mjs <检出目录>`，产物进入 `.cache/zcode-account-host`。Mac 打包时校验并收录该产物。Mac 缺少对应宿主时，执行器继续使用安装的 ZCode CLI。

账号宿主默认读取 ZCode CLI 的账号授权。为 Dovun 单独授权时，将官方 CLI 的 `ZCODE_CREDENTIALS_FILE` 指到 `~/.zcode/v2/dovun-account/credentials.json`，将本次登录的 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 指到同目录的 `provider_config.json`，执行 `login bigmodel`。首次授权时，系统钥匙串不可用的场景可以使用 ZCode 原生支持的同目录 `credential-secret` 私有文件，权限设为 `0600`。执行器发现专用凭据库后，会优先用它授权账号模型，并继续读取 ZCode 的个人模型目录。

验收需分别验证读取项目下的旧对话、恢复原会话 ID、刷新后显示已授权的模型、切换模型后同会话发送并收到流式回复，以及旧模型不可用时能切换到实际可用的模型。
