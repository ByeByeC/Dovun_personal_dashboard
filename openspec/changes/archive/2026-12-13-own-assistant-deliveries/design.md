# Design

## Context

2026-12-13 在 dovun-personal-assistant-core 的 origin/main 1127985109a92b14c7b5df6efd62a9942310bc53 核对，含 #23 的 8baaaeb、c270f8f 与直派修复。Orca #56 工作者 e7c8fc86-6253-4262-b22e-249d16f87488，Codex 本轮元数据为 gpt-6.3-astra，原生会话 01a26ba8-25ef-7f10-a305-9b74f4c9d119。未发现 docs/goal-workspace 下本目标，未登记其他目标。

本机依据（只读 CLI 帮助与本次派发协议，未读私人聊天）

|可观察入口|可证行为|Dovun 取舍|
|---|---|---|
|orca skills get orca-cli、bot --help|长期 Bot 有职责和可达地址，自有工具与宿主工具可不同，创建需确认|现有 personal、work、study 作为长期身份。记忆边界取本仓规格，不推断 Orca 存储实现|
|bot item --help|交付或决定可跟踪、关联、改派、按完成条件关闭|保留清单任务独立，交付用 WorkRequest，决定附在执行上|
|skills get orchestration、orchestration --help|任务与 dispatch 分离，询问结束回合，答复唤醒，进度可被动，worker_done 和业务好坏分离|临时执行者只负责一轮，等待释放计算资源，所有者回答再触发同一线程|
|automations --help|定时、事件触发、运行历史和取消|个人计划沿用事件、租约、去重，不让定时自动批准执行|

现状复核。personal/runtime/integration、worker、schedules 和 authorization 处理私有原话、定时及只读授权。agent/runs、capabilities 与 builtin-tools 处理工作任务、资料和学习工具。memory-access 和 assistant-memory 限定召回。chat-dispatch 约束原文，work-dispatch-sources 重查选段，work-dispatch 有租约队列，harness-sessions 负责命令和投影，work-attempt-evidence 与 work-final-results 保存原生事实。work-activities 负责可选跟踪、复核和取消。work-record-route 与 sync-replica 控制中继。未归档的 dovun-task-ai-workflow 仅作兼容参考，直派仍不暗建活动。

## Goals / Non-Goals

统一用户入口和责任链。保持独立安装、旧链接、绑定权威和审批。无新增跨端执行协议，无任意 Bot 自动获得其他身份记忆。

## Decisions

```mermaid
flowchart TD
  P[个人原话] --> R{本轮分工}
  R --> L[私有对话 / 定时 / 受限读取]
  R --> C[工作专职助手确认]
  W[工作聊天与任务] --> C
  C --> D[WorkRequest 冻结交代]
  D --> O[HarnessDispatch 持久队列]
  O --> A[WorkAttempt 一次执行]
  A --> E[命令 / 原生轮次 / 终答]
  E --> V[交付投影]
  V --> P
  V --> W
  V --> I[工作列表]
  V --> Q[本人决定或追问]
  Q --> O
```

清单任务由原任务命令修改。工作专职助手负责冻结目标、发现在线能力、匹配和追踪。只有所有者能确认，执行者只提交事实。聊天消息仅作来源及显示。个人原话单独按时间线定位，明确同意后工作域只收本轮正文。临时执行者借现有 Harness 会话，不继承私人上下文。

生命周期由最新出站和对应命令投影。收件 → 等设备 → 已接受 → 执行 → 有证据的终答或失败。终答可提出结构化问题，本人决定和下一次出站原子提交。旧尝试仅作历史。失联保持未知。重复操作以原出站唯一约束去重，回答绑定会话、原生线程和代次。取消等待与原生中断分开。回到原页从持久记录重建，不向模型回灌执行内容。

## Implementation

- 个人入口按当前原话分流。清单和资料通过 CommandService 的 requestId 与已有变更编号回读。专职助手以内建职责、工具边界和服务实现，不启动后台空转的模型。学习助手仍从学习入口使用。
- 个人委派只从未绑定的本机、当前所有者时间线发起。确认时重算候选集与目标哈希，使用原 WorkRequest → HarnessDispatch 队列。最多显示 24 个候选。已绑定设备不尝试本机替代执行。
- 终答须匹配命令、线程、轮次、代次和哈希。只有完整 decision.v1 对象可以等待选择。执行器不遵循约定时普通结果可追问。每条出站的 response_json 记录一次决定、时间和依据 ID，续发与旧记录条件更新共用事务。请求打断以原命令的独立 interrupt 表达，迟到的真实结果仍可处理。
- 事件仅通知变更，前台按身份与当前命令重新读取交付。重启后能读取问题，发送要求同代次的原线程已经重连。保留历史哈希、待办理列表和原任务独立验收。中继不传播新的本机操作。

## Risks / Trade-offs

外部执行者可能不按约定提问，普通终答仍可追问。在线会话和已归档结果的可用性分开。绑定桌面沿用旧读写策略。本机读按需刷新，离线无推送承诺。

## Migration Plan

增量增加决定记录，旧请求无需重写。保留 direct、activity、原 ID 和旧命令。回退前暂停新写并排空或隔离含后续决定的待发队列，旧版无法解释新授权，禁止直接用旧版发送。备份后回退应用，保留新增的可空 response_json 列供恢复，涉及新来源的库优先前向修复。测试只用新建库。

分期验证先核对协议和旧库，再验证真实本地多次执行、竞争和重启，再测原话与工作列表、手册和浏览器，最后跑全量单测、构建与规格。
