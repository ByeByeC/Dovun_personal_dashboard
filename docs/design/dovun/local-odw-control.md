# Dovun 本机 ODW 控制入口

ODW 是独立可执行程序，不是 Dovun Web 服务的依赖。主控在已连接并获授权的 Mac 上调用本仓入口；一次启动由 ODW 创建后台 worker，返回运行编号后聊天可结束。第一版不启动 `odw serve`，不开放端口，不改 `post_release`、不合并、不推送，也不安装生产服务。

## 主控调用

从 Dovun 仓库根目录执行。优先使用该 Mac 的固定版本；找不到才从 PATH 寻找；验证或自备版本可用绝对路径环境变量 `DOVUN_ODW_BIN`。本次本机验证版本为 ODW `0.5.0-dev+source`（源码 `3c48fb1a5be711a50a535608c1ec438332caedea`）；其他版本需先跑集成测试。该仓库不下载、不捆绑 ODW。这台 Mac 已具备独立的用户级验收安装，可通过 `DOVUN_ODW_BIN="$HOME/.local/libexec/dovun-odw/3c48fb1a5b/odw"` 使用，不需要变更 PATH。

```sh
node scripts/workflow/odw.mjs start probe test-request-001 pass
node scripts/workflow/odw.mjs status <runId>
node scripts/workflow/odw.mjs events <runId>
node scripts/workflow/odw.mjs result <runId>
node scripts/workflow/odw.mjs stop <runId>
node --test scripts/workflow/odw.integration.test.mjs
```

集成测试需要显式设置 `DOVUN_ODW_BIN`；不调用模型。实际审查使用 `DOVUN_ODW_REVIEW_MODEL` 显式指定已配置的 Codex 模型，再运行 `start component_contract_review <requestId>`。模板目前固定检查 Dovun 桌面任务栏，要求只读且返回结构化报告；执行器不派发实现、不运行项目命令。调用者不能传入脚本路径、shell 命令、仓库目录、Harness 参数或审批指令。

同一请求 ID + 相同输入直接返回已有运行编号。启动未收到可信回执时保留锁，不擅自再启动。状态保持 ODW CLI 的口径，停止返回“已请求”而非“已停止”，终态再由 ODW 回执核对。进程异常中断的恢复和回执对账目前仍需通过 ODW 确认，不自动重派。

## 状态和事件

本机状态默认在 `~/.local/state/dovun-odw`；可将测试定向到独立绝对路径 `DOVUN_ODW_HOME`。ODW 的状态、过程和结果是事实来源；向 `events/` 写入极小的本地回执（运行编号、waiting/done/failed/stopped、时间）。不记录提示词到事件箱，不把日志外发，不自动审批。

聊天之外的运行生命周期由 ODW 管理。事件回执已落地，Dovun UI、手机控制、事件转发到聊天、断点续跑和跨 Harness 写入工作流不在这一阶段启用，后续可消费本地事件箱。通知钩子在首次使用时固定复制到本机状态目录，后台 worker 不依赖聊天或其当前工作目录。实际执行的项目目录与工作树仍须留到运行结束。
