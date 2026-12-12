# Design

## Context

现行底座不是空白：`docs/architecture-current.md` 明确 React、Express、Prisma/SQLite 与 MCP 复用应用层权限；`CONTEXT.md` 已区分 Task、Handoff、Run、验收和 Artifact。全局助手的 `ChatContextV3` 会在发送时冻结页面范围、版本和主动附件（`docs/global-ai-assistant.md`）；Handoff 已冻结输入并用 Run、RunEvent、Artifact、HandoffReview 保存尝试与人工采纳（`server/src/application/handoff-contracts.ts`、`server/src/application/handoff.test.ts`）；Orchestration 已有主任务快照、步骤、NodeJob、事件和待验收／验收／打回（`server/src/application/orchestration/service.ts`）。

Harness 不是另一个模型聊天实现。`server/src/node-agent/harness-runtimes.ts` 当前注册 Codex、Claude Code、ZCode、OpenCode、Grok、DSH、Kimi Code；`HarnessController` 复用配对节点、已验证目录、原生线程、命令幂等、epoch／seq、审批、流式事件、中断、恢复和 `unknown` 回执。`HarnessSession.sourceSessionId/sourceTurnId` 已用于“从哪条 Harness 会话派生分支”，不能拿来冒充聊天来源。`TaskActivityDialog` 是任务字段历史，也不是本变更的活动。

老板确认的方向见 `proposal.md#confirmed-direction`。以下标为“推荐默认”的内容是 Worker 根据现行代码提出的可逆设计推断，不冒充老板逐字指定了表名、接口或按钮。

## Goals / Non-Goals

**Goals:**

- 建立一个可覆盖整张架构图的来源—工作请求—执行尝试—回执—验收边界，首条任务／排期／聊天链路和其他入口都投影同一事实。
- 新路径只调用现有 owner 身份、配对电脑、项目位置、Harness 会话命令和业务审批能力；旧记录不迁移也能读。
- 每个实现切片都有可运行异常测试、明确结束状态和回滚路径；真实端与桩测试证据分开。

**Non-Goals:**

- 不替换 React／Express／Prisma/SQLite，不另建任务、记忆、资料或会话底座，不重写七类 Harness 协议适配器。
- 不让模型自行扩大目录、电脑、工具或业务权限，不让外部 MCP 获得 owner-only 的编排和 Harness 控制能力。
- 不用执行结束自动推定人工验收或任务完成；不自动推送、合入、部署或修改真实用户数据。
- 不在本设计阶段删除“问 AI”“交给 AI”“开始运行”“AI 执行”等稳定入口，也不要求一次切完所有旧写入路径。

## Decisions

### 1. 用现有底座承载新聚合，先证明复用再扩展

推荐默认是增量增加工作流聚合和来源字段，不拷贝任务、资料、记忆或聊天正文形成第二套业务库。底座复用必须有以下证据，而不是仅靠 import 关系：

| 底座 | 现行证据 | 重构验收 |
| --- | --- | --- |
| Task／清单／排期 | `server/prisma/schema.prisma` 的 Task 与 `CONTEXT.md`；`server/src/todo.test.ts`、`server/src/recurrence.test.ts`、`e2e/schedule.spec.ts` | 同一 Task ID／revision 在清单、今天、规划和聊天来源中一致；保存、版本冲突、重复任务和时区旧测试不退化 |
| 会话与冻结上下文 | Conversation／Message／AgentRun；`docs/global-ai-assistant.md`、`server/src/assistant-context.test.ts` | 新工作请求引用原 Conversation／Message 和已冻结上下文；旧 V2／无快照消息仍可读，密钥和白名单外字段不入快照 |
| 资料与记忆 | 现有 knowledge／memory access 应用层；`openspec/specs/assistant-memory/spec.md`、`bdd/memory-access.feature` | 新 Bot 与原助手走同一读取入口；越身份读取、撤回后续跑和版本变化仍被阻断，不为了派发绕过权限 |
| 业务写入与 MCP | `server/src/application/commands.ts`、`docs/stages-2-5-api.md`、`e2e/platform.spec.ts` | 同一 requestId／revision／preview／Proposal 语义；外部连接仍只能访问授权清单，不能调用新 owner-only 派发工具 |
| 执行与验收 | Handoff／Run／Review、Orchestration、HarnessSession／Command | 旧记录原义不变；新执行只复用 Harness 接口，统一 DTO 由真实后端状态生成，不在三个 UI 入口分别写状态 |

### 2. 一个内部工作请求边界，直接和单独跟踪是两种模式

推荐新增逻辑聚合 `WorkRequest` 与 `WorkAttempt`（实现命名可服从仓库约定）：

- `WorkRequest` 保存不可变交代快照及 hash、来源 Conversation／Message 或 Task、来源上下文版本、目标电脑／位置／Harness、幂等 requestId／requestHash、返工 group／前驱和创建信息。`tracking=direct` 是最小执行记录，不在活动列表出现；`tracking=activity` 才是用户可见活动。
- `WorkAttempt` 保存一次执行与 HarnessSession、原生 thread／turn、HarnessCommand 的稳定关联及 continuation／attempt 序号。它不另写一份可编辑进度；进度和终态从 Harness 回执与原生事件投影。
- 活动增加独立的人工验收记录和产物引用。产物内容仍位于原生会话、授权项目文件或现有受控存储，新记录只保存可校验引用、hash 和元信息，不把任意路径变成公开 URL。
- 直接路径事后可升级为活动：沿用原 WorkRequest、来源和尝试组，补开跟踪与验收，不重新执行、不伪造活动创建时间。活动返工新增 Attempt 或关联的新交代版本，旧结果与验收意见不覆盖。

替代方案是把 Handoff.taskId 改可空并兼作聊天活动，或让直接路径暗建 Handoff。前者改变旧 Handoff 含义且回滚版本可能误读新行，后者违背“不要求可见活动”并混淆跟踪语义，因此不采用。新聚合是增量表，不是替换现有持久化底座。

### 3. 已发出的交代冻结，来源工作现场与业务正文分离

发送前由服务端重新解析来源对象、当前已保存版本和授权上下文，生成不可变 brief：目标、范围、验收、明确附件及目标选择。客户端传来的 hash 或服务端重新计算结果不一致时拒绝；同一 requestId 同内容重放原回执，不同内容拒绝。后续编辑原聊天、任务或资料不会改变已发出的交代；返工生成新快照并关联前驱。

页面现场沿用 `useChat`、任务草稿库、稳定 portal 和现有阅读位置机制。推荐默认把“会话 ID、来源路由、任务／排期视图、滚动或展开状态、输入草稿引用”组成每浏览器的工作现场；业务正文仍以服务端保存版本为准，草稿恢复不等于保存。首版不承诺把临时滚动位置跨设备同步，也不把模型密钥、节点 token、连接 token 或原生登录信息写入现场。

### 4. Bot 是现有助手上的受控派发能力，不是权限更高的新身份

推荐在服务端助手工具层增加受控派发工具，由当前 owner 会话调用。用户在当前聊天明确交代“做这件事”即构成一次派发授权，不要求再点一次相同的确认；但只有只读讨论、模型自行建议或含糊提及时不得派发。目标按以下顺序解析：用户明确选择 → 来源任务已验证项目绑定 → 当前授权上下文中唯一且可用的已配对目标；多个目标同等有效、节点离线、位置未验证或 Harness 不支持时先澄清，不猜测。

派发前卡片固定显示交代版本和实际目标；发出后原聊结果卡持续投影同次请求。Bot 可选择 Harness，但不能修改该 Harness 的权限来促成执行，不能代为批准原生工具审批，也不能选择被旧执行器或管理策略禁止的高级权限。模型不可用时，已有任务／排期／资料操作与手动 Harness 会话仍可使用。

外部 MCP 不注册这个 owner-only 工具。其任务、资料、记忆读取和写入继续走连接 scope 与 Proposal；Harness 自身的 MCP 配置也不因 Dovun 派发而新增。Bot 产生的业务修改仍进入现有命令／提议审批，原生工具审批与业务审批是两层独立边界。

### 5. 新路径只经现有 HarnessSession／Command 接口驱动执行

服务端工作流服务负责选择或创建 HarnessSession，再以稳定 commandId 发送冻结 brief。执行端仍由 `HarnessController` 校验配对节点、共享目录、epoch、设置 revision、权限和命令有效期；不得另开一条绕过这些检查的子进程通道。新建、恢复原生会话和续聊都保存明确 threadId，不使用“最近会话”猜测。

统一回执至少区分：服务器已收件、等待电脑、Harness 已受理、执行中、执行完成、执行失败、已中断、已过期和结果未知。`accepted` 只表示操作受理，不表示结果采纳；连接中断、超时或崩溃后的未知结果先按 commandId、原生用户消息 ID 和历史核实，不自动重发。晚到事件只更新其所属 Attempt；重复事件幂等，旧 epoch 不覆盖新绑定。

### 6. 活动负责跟踪与人工验收，Task 状态仍由现有业务行为决定

活动从聊天或清单发起时使用同一 WorkRequest／Attempt 和 Harness 执行接口。来源卡可查看进度、产物、待确认与历史尝试；AI 执行页是另一投影，不复制状态。活动返回结果后进入待人工确认，只有用户验收才记录 accepted；打回必须保留理由，并可从原活动返工。

新活动默认不因执行开始或结束改变 Task。来源任务的验收界面可显式选择“同时完成任务”，并复用 expectedTaskRevision、子任务预览和命令审批；未选择时不改任务。现有 Handoff 的 `completeTask` 和 Orchestration“开始运行后 doing、验收后 done”保持原行为，不能被新默认 retroactively 改掉。直接路径没有人工验收含义，执行完成卡不得显示“已验收”或“任务完成”。

### 7. 旧记录通过只读适配器进入共同视图，不先做数据迁移

为 WorkRequest／Attempt、Handoff／Run、Orchestration／Step／NodeJob 和独立 HarnessSession 分别实现回执适配器，输出共同的来源、目标、尝试、进度、产物和验收集合，同时保留 `originKind` 与原始详情深链。旧 Handoff 的 claim／report／review、旧 Orchestration 的 accept／reject／redispatch 仍操作原服务，不能由共同 DTO 反向猜写。

第一阶段只读兼容；新写入全走 WorkRequest。等权限、状态、返工、产物和验收对等证据齐全后，才评阅是否把旧入口的写入切到新服务。即便切换，旧行仍从原表读取，不做清空或不可逆回填。独立 Harness 会话没有活动时不伪造验收状态。

### 8. UI 复用原聊天结果卡和共同面板，不在三个入口复制交互

直接路径只增加原聊结果卡；活动路径在聊天或任务来源显示同一回执卡的跟踪版本，详情复用 AI 执行页的活动视图。旧 Handoff／Orchestration／Harness 记录使用同一展示组件但保留原操作。入口收敛顺序为：先共用上下文与回执，再走查重复入口，最后在完整回归下归并导航；不做一次性删除。

所有新面板先读并遵守 `dovun-frontend-design`：复用 PanelHeader、现有卡片、按钮和表单；返回／关闭／放大／缩小位于左上，不进“…”菜单。桌面、手机、窄窗口统一验收返回来源、关闭未保存草稿、保存失败、离线、运行中切换、结果未知、审批待处理和错误重试；视觉收敛不得改变权限或保存边界。

### 9. 测试按模块、集成、任务流和真实端四层独立判定

每个新模块必须有正常与异常单测；跨 Task／Conversation／WorkRequest／Harness／审批必须有集成测试；任务流必须有 Playwright。`npm test`、`npm run build`、主 `npm run e2e` 与 `npm run e2e:orchestration` 是回归底座，不能用只看测试文件或 `--list` 代替执行。

当前适配器与证据入口如下；“桩覆盖”不是“真实端通过”。后续真实端派单必须为每个适配器记录版本、隔离项目、账号由用户预先提供且不改认证配置，并分别验收握手、新旧会话、派发、权限、流式、取消、断线恢复、重复／晚到和结果未知。

| Harness | 当前协议与模块 | 当前桩／合约入口 | 本变更后续真实验收与明确边界 |
| --- | --- | --- | --- |
| Codex | `codex app-server` stdio JSON-RPC；共享 socket；`harness-codex.ts` | `harness-sessions.test.ts`、`e2e/harness-sessions.spec.ts`、编排 stub | 真实 app-server 全矩阵；独有 steer／rerun／compact／approvePlan、共享会话占用和供应商分支 |
| Claude Code | CLI `--print` stream-json 与 control initialize；文件历史；`harness-claude.ts` | `harness-claude-library.test.ts`、`harness-sessions.test.ts`、Harness E2E | 真实 CLI 全矩阵；重启续接、原生历史缺失、模型／权限模式；不支持 Codex 独有操作 |
| ZCode | stock `app-server`、原生 SQLite／索引与 live attach；`harness-zcode*.ts` | 4 个 ZCode 专项测试文件及 Harness E2E | 真实 app-server 全矩阵；占用释放、空草稿、模型目录不支持桌面账号完整列表等现行限制 |
| OpenCode | 共享服务 HTTP `/api/*` 与全局 SSE；`harness-opencode*.ts` | `harness-opencode.test.ts`、`harness-sessions.test.ts` | 真实服务全矩阵；SSE 丢失、共享服务运行中接回、项目权限规则；不伪造 Dovun 沙箱设置 |
| Grok | `grok agent stdio` ACP 风格 JSON-RPC；`harness-grok.ts` | `harness-grok.test.ts`、`harness-grok-library.test.ts` | 真实 CLI 全矩阵；认证、模式切换重启、权限映射；现行手册明确不支持图片附件 |
| DSH | `dsh --profile acp` + 可选 bridge 插件；`harness-dsh*.ts` | `harness-dsh.test.ts`、`harness-dsh-client.test.ts` | 真实 macOS DSH 全矩阵；有／无 bridge、占用锁、失败分类；无计划模式，能力按真实版本记录 |
| Kimi Code | `kimi acp`，共用 `AcpConnection`；`harness-kimi*.ts` | `harness-kimi.test.ts`、`harness-sessions.test.ts` | 真实 CLI 全矩阵；ACP capability、图片、审批选项、占用和 fork；不支持的操作明确拒绝 |

公共协议异常还需补独立 `AcpConnection` 合约测试（坏帧、错误响应、spawn 失败、超时、断线、close 幂等）；Codex 与 Claude runtime 不能只靠页面测试证明内部异常。共同控制器当前明确拒绝非 Codex 的 steer／rerun／compact／approvePlan，fork 仅 Codex／Kimi；这些“不支持”必须测试并展示，不得在 Bot 路径静默降级为别的操作。

## Risks / Trade-offs

- [新 WorkRequest 看似又造一套执行系统] → 它只保存交代、来源、目标和关联，不承载另一套进程或协议；执行事实仍在 Harness，旧记录只读投影，并用跨模块测试检查同次 Attempt 的 ID 和状态一致。
- [增量表增加迁移成本] → 只加可空关联和新表，不改旧行；回滚时旧代码没有新行解析负担，新表保留供恢复，不执行破坏性 down migration。
- [Bot 自动选择目标误派] → 仅在明确授权且目标唯一时自动选择，其他情况澄清；冻结并展示目标，权限不提升，误派可按现有中断能力停止且保留记录。
- [原生事件与服务端回执短暂不一致] → 回执标出来源和更新时间，unknown 不猜终态；以 epoch／seq／commandId 去重，重连后从历史校正投影而不是再发一次。
- [活动产物引用越权或失效] → 读取时重新校验 owner、配对节点和授权目录；失效显示不可用，内容不进入聊天快照，外部连接不获得新读取入口。
- [旧入口并存继续显得重复] → 每个 UI 切片有明确去重走查和跨模块验收，但不能用删入口掩盖语义尚未对齐。

## Migration Plan

1. 在合成数据库副本运行 Prisma 增量迁移，只创建 WorkRequest／Attempt／验收／产物引用结构及必要索引；旧 Task、Conversation、Handoff、Run、Orchestration、HarnessSession 行保持不变。记录迁移前后行数、ID、revision、hash 和外键检查。
2. 先上线旧记录只读适配器和回滚开关，再开放新写入。直接和活动的 API 均为新增路径；失败时关闭新入口即可回到旧功能，新执行记录仍保留供只读检查。
3. 每次迁移前使用测试备份，不在真实用户库上开发或试验。回滚优先停止新写入并保留新表；不得在运行中的数据库覆盖文件，不删除新表来“恢复”。
4. 旧入口若最终切换写入，按来源类型逐项灰度并保留原详情深链。只有兼容与端到端整体验收通过后才评阅废弃；本变更没有授权破坏性数据清理。

## Verification and Handoff Gates

阶段依赖固定为：现状与测试基线 → 数据／权限／回执骨架 → Bot 直接派发与 Harness 接口 → 活动与来源／验收 → UI 主线和小交互 → 旧路径兼容及整体验收。UI 可在接口骨架后并行走查，但不能绕过数据权限门禁；真实 Harness 验收可在对应适配器合约就绪后独立派单，最终整体验收必须收齐结果。

每个实现切片交接必须给出：基于哪个 HEAD、实际改了哪些模块、正常与失败场景、迁移／回滚证据、精确命令与日志、Mock／真实端范围、未跑项和下一步最小输入。任何红灯、超时、跳过或环境缺失按原样报告，不计为通过。
