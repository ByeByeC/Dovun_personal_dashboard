# 直接 Harness 会话的跨端接手与审阅

2026-12-13 · main #57 · 本地分支 `dovun-harness-conversations` · [浏览器剧本](../../e2e/harness-review.spec.ts)

桌面开两个编程会话，离开后在手机看第一条改动、决定第二条权限，再带着补丁回第一条补充方向。最终答复旁的「审阅本轮」可回查当时失败的命令。所有写操作沿用原会话和原生权限，每次补充、批准、停止都需要人操作。

工作树为 `/Users/byc/orca/workspaces/work-with-agent/dovun-harness-conversations`。起点为开工时的 `origin/main`、`1127985109a92b14c7b5df6efd62a9942310bc53`，应用 0.6.21，Orca 1.4.301，当前 worker 的 Codex 模型为 `gpt-6.3-astra`。未找到唯一匹配的已授权目标，未写入旧目标或工作记忆。无推送、合并、日常安装或线上发布。

## 实际画面

| 桌面运行与补充方向 | 完成后按轮审阅 |
| --- | --- |
| [![桌面运行](harness-handoff/desktop-live.png)](harness-handoff/desktop-live.png) | [![桌面审阅](harness-handoff/desktop-review.png)](harness-handoff/desktop-review.png) |

| 手机看补丁 | 找待确认 | 允许一次 | 回查失败 |
| --- | --- | --- | --- |
| [![变更](harness-handoff/phone-diff.png)](harness-handoff/phone-diff.png) | [![切换](harness-handoff/phone-switch.png)](harness-handoff/phone-switch.png) | [![原生确认](harness-handoff/phone-approval.png)](harness-handoff/phone-approval.png) | [![命令结果](harness-handoff/phone-evidence.png)](harness-handoff/phone-evidence.png) |

来自 Chromium，桌面 1360×900 和手机深色仿真。文件内容、命令、测试数字和回答由固定协议样本提供，截图里的“6 项测试通过”是样本回答。真实测试结果另列。

## 参考与取舍

只读查看 [T3 Code 官方仓库](https://github.com/pingdotgg/t3code)，固定在 `2f9b3d97e93c8e232a300cec7d32b05cec46db14`，[Web 包](https://github.com/pingdotgg/t3code/blob/2f9b3d97e93c8e232a300cec7d32b05cec46db14/apps/web/package.json) 为 0.1.16。未运行外部代码。

- [TimelineWorkGroupRows.logic.ts](https://github.com/pingdotgg/t3code/blob/2f9b3d97e93c8e232a300cec7d32b05cec46db14/apps/web/src/components/chat/TimelineWorkGroupRows.logic.ts) 用服务端时间计算工作组耗时。Dovun 把当前计划步骤、运行中命令和待核对项直接放在输入区上方。供应商时间不一致，未用页面打开时间冒充执行耗时。
- [reviewTurnDiffs.ts](https://github.com/pingdotgg/t3code/blob/2f9b3d97e93c8e232a300cec7d32b05cec46db14/apps/mobile/src/state/reviewTurnDiffs.ts) 保留已返回的按轮差异和对应轮数。Dovun 从同一份历史和实时投影查证，明确标注缓存、仅路径和截断。重复编辑保留操作顺序，不推算工作树净差异。
- [thread-feed-scroll-position.ts](https://github.com/pingdotgg/t3code/blob/2f9b3d97e93c8e232a300cec7d32b05cec46db14/apps/mobile/src/features/threads/thread-feed-scroll-position.ts) 记录行标识、行内偏移和滚动量。Dovun 沿用按会话保存的轮次锚点、偏移和已加载页数，把搜索跳转也纳入这条恢复路径。
- [QueuedRunOrder.ts](https://github.com/pingdotgg/t3code/blob/2f9b3d97e93c8e232a300cec7d32b05cec46db14/apps/server/src/orchestration-v2/QueuedRunOrder.ts) 区分完成、通知和用户消息的排序。Dovun 保留现有执行端队列和模型选择，用户可选当前轮补充或下一轮。失败后暂停，避免错误条件下继续执行。
- [Orca Native Chat](https://orca.dev/docs/agents/native-chat) 区分普通排队和当前轮补充，支持失败后保留、权限决定、子任务和文件回看。核对本机官方 `orca skills get orca-cli` 对 `agent send`、`--now`、请求标识及状态查询的说明，和 `orca skills get orchestration` 的任务边界。通过本次 worker 的身份查询和编排命令核对真实入口。未读取其他会话或向其他 Agent 试发消息。随应用的 `Contents/Resources/native-chat-visuals/skills/orca-chat-visuals/SKILL.md` 说明聊天内独立可视化机制。Dovun 用现有 ConversationSheet、PanelHeader 和原生控件，手机无需快捷键，也未加入可执行的外部 HTML 或子会话控制。

## 从正常入口到执行器

| 动作 | 1127985 上的情况 | 交付后的行为与落点 |
| --- | --- | --- |
| 选择电脑、项目与实例，开新会话或找回旧线程 | 已有共享根目录、项目选择、按供应商导入和新建。按节点和原生 ID 复用行时可能落到另一目录 | 沿用原入口。原生打开的事务核对节点、Harness、原生 ID、原路径，兼容从旧创建命令恢复路径。执行器校验实际目录、实例、进程占用和原生返回 ID，拒绝错误恢复。见 `application/harness-sessions.ts`、`node-agent/harness-controller.ts` 和各适配器 |
| 多线程并行 | 最近菜单按更新时间排列，逐条看执行细节 | 输入区直接看本轮动态和其他待确认数。审阅的「切换」跨供应商检索，优先待确认、失败和运行项，显示项目、电脑、队列和完成的文件数。复用最近 100 条会话查询，前台约 15 秒刷新，只有前台线程开 SSE。列表新增可选 `progress`，无补丁或命令正文 |
| 编写与介入 | 已有模型与权限设置、项目文件、附件、斜杠命令和草稿。支持队列时无法直接纠偏 | 保留真实设置与现有 @ 引用。新增从答复、命令和补丁「引用到草稿」，最多取开头 1200 个字符并标省略，保留原稿。Codex 常规发送默认排队，单独的「追加到当前轮」携带当前 turnId。不会在轮次变化后改发新一轮 |
| 审批与停止 | 原生确认在流内，队列编辑与停止分离 | 从待确认项进入原会话，仍由原卡决定。暂停失败后的队列，明确选中队列项才能继续。队列版本和项 ID 防过期。打断当前轮不清空排队内容，原生确认打断后可推进队列，移除排队项需单独操作。取消被拒绝后仍显示运行 |
| 流式阅读和复核 | 工具、原文及差异分散，长过程占据阅读空间 | `HarnessTimeline` 与 `HarnessReview` 共用合并后的轮次。大组默认折叠，详情展开才渲染。已加载的原文、路径、补丁和输出可检索，点标题定位。按轮展示失败、退出码、协作操作及完成的文件改动，答复与过程可双向回看 |
| 断线与进程恢复 | 已有 epoch、seq、快照、命令回执与本地草稿。重连时迟到事件、重用 item ID 和历史重叠可能污染结果 | 断网关闭失效连接并保留可读投影，恢复时按代次与序号追赶，缺口取快照。增量逐条应用，绘制按帧合并。旧进程回调隔离，消息和工具按轮次及类别合并，已结束轮次不会被重复开始或晚到增量复活。切走后回执按原 commandId 核对，未知结果不自动重发 |

## 供应商与授权边界

| Harness | 既有真实路径及本次边界 |
| --- | --- |
| Codex | app-server 协议。支持时可排队、即时纠偏、原生提问和权限决定。协作工具只投影操作、数量和状态，不展示子会话消息。旧执行器无队列时保持原追加路径 |
| Claude Code | 原历史与继续执行。已交付过输入的会话缺少记录时拒绝静默空开。支持工作区时排队，模型和思考选择沿用原适配 |
| ZCode | 原生历史、原生发送和审批选项。取决于附接状态与会话设置，桌面占用时按原提示释放。没有虚构当前轮纠偏或 Dovun 队列 |
| OpenCode | 附接原共享服务，原会话可继续接收当前轮进展和权限请求。保留原生权限选项、排队时的模型选择与恢复 |
| Grok | 保留原适配、设置及队列能力，恢复时核对返回 ID。仅协议和适配层测试，未做独立浏览器全流程 |
| DSH | 保留原生锁和失败提示。返回其他 ID 时拒绝，原入口可重试。历史已提交正文优先于重放中的片段 |
| Kimi Code | 原会话及原生工具选项，恢复核对返回 ID，按支持情况排队。没有使用 API 套餐 |

非 Codex、非 ZCode 的执行器若未声明工作区队列能力，运行时提示等待。未上报的计划、子任务或补丁不会补造。历史和实时内容有上限，实时投影最大 40 条消息、64 个工具，工具输出末尾 4096 字符。可向前加载，审阅每次展示 16 轮。草稿按浏览器标签页和线程保存，附件沿用 IndexedDB，不跨设备同步草稿。失败暂停需要新执行器和原生失败状态，旧执行器行为以实际版本为准。

本机浏览器经 owner 路由访问 `/api/v1/harness-sessions`。绑定后由 `server/src/application/workspace-relay.ts` 转发允许的 owner 路径与事件流，配对 NodeAgent 领取命令并上报状态。未改变 bearer、工作活动只读通道、原生审批选项、共享目录或数据库结构。手机用隔离的同一测试所有者身份，未验证真实外网、实体手机、真实供应商账号或真实扣费任务。


## 复验

先准备 Node 22.13.0、现有 Chromium 与 WebKit 缓存、工作树依赖和 Prisma 客户端。本次用 `npm ci --prefer-offline --no-audit --no-fund` 与 `npm run prisma:generate`。以下脚本从仓库根目录执行，测试有重置数据库的操作，务必保留环境隔离与空库。不要指向日常目录、生产地址或已有数据库。运行前检查端口未被占用。

```sh
set -eu
test ! -e .env && test ! -e server/.env
T=$(mktemp -d /tmp/dovun57.XXXXXXXX)
mkdir -p "$T/home" "$T/tmp" "$T/node" "$T/data" "$T/runner"
NODE_DIR=$(dirname "$(command -v node)")
BROWSERS="$HOME/Library/Caches/ms-playwright"
isolated_harness() {
  test ! -e "$T/data/sync-device.json"
  env -i PATH="$NODE_DIR:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$T/home" TMPDIR="$T/tmp" \
    PLAYWRIGHT_BROWSERS_PATH="$BROWSERS" DOVUN_NODE_DATA="$T/node" DOVUN_DATA_DIR="$T/data" \
    DOVUN_RUNNER_DIR="$T/runner" DOVUN_SERVER_MODE=0 DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' \
    DATABASE_URL="file:$T/unit.db" CHECKPOINT_DISABLE=1 LANG=en_US.UTF-8 "$@"
}
isolated_harness npm run db:migrate
isolated_harness sh -c 'cd server && ../node_modules/.bin/vitest run harness- assistant-context.test assistant-identity-context.test learning-prompt-snapshot.test src/work-record-relay.test.ts'
isolated_harness sh -c 'cd client && ../node_modules/.bin/vitest run harness- MarkdownView --maxWorkers=2'
isolated_harness env DATABASE_URL="file:$T/hub.db" DOVUN_DATA_DIR="$T/hub" npm run db:migrate
isolated_harness env DATABASE_URL="file:$T/hub.db" DOVUN_DATA_DIR="$T/hub" DOVUN_SERVER_MODE=1 \
  DOVUN_PUBLIC_URL=http://127.0.0.1 DOVUN_DISPATCH_BOUNDARY_FIXTURE=1 \
  sh -c 'cd server && ../node_modules/.bin/vitest run src/work-dispatch-hub-boundary.test.ts'
isolated_harness npm run controls:check
isolated_harness npm run i18n:check
isolated_harness npm run build -w server
isolated_harness npm run build -w client
isolated_harness env E2E_DATABASE_FILE="handoff-$$.db" E2E_MOCK_PORT=24611 E2E_API_PORT=24612 \
  E2E_UI_PORT=24613 STAGE6_PROXY_PORT=24614 node_modules/.bin/playwright test -c playwright.harness-review.config.ts
```

浏览器配置继承 Stage 6 的本地 API、拒绝代理、隔离浏览器和测试所有者，使用 `e2e/.data/<测试库名>` 与独立的 runtime、runner、blobs 及 `test-results/stage6-<测试库名>`。启动日志应显示 `mode=local`、`bound=false`。只复现接手流程可在最后一条命令末尾追加 `e2e/harness-review.spec.ts --project=chromium`。

1. 从「Harness 会话 → Codex → orders」打开已有 36 轮的“订单列表 · 空状态”，发送“检查订单列表的空状态”，留下一份未发草稿。打开同项目“支付页 · 交互检查”，发送 `permission`，保留审批。
2. 在手机打开第一条会话，核对补丁并引用，切到第二条允许一次。切回后草稿仍在。断网时追加按钮不可用，恢复后主动追加“也检查窄屏”。
3. 核对两边最终答复各一份、刷新无迟到尾巴、原历史 37 轮且最后一轮含两条用户输入。查调用日志，只有一次 steer、一次允许，没有 thread/start。打开过程查看退出码和输出。
4. 桌面搜索“订单列表检查 22”，点标题，切走再回来核对原轮和草稿。发送“拒绝取消测试”，打断被拒绝后核对 UI 与 API 均仍为运行中。

## 验收记录

- 实际运行了 Dovun React 入口、HTTP、SSE、SQLite、配对 NodeAgent 进程及 Harness 适配器。各供应商返回来自测试进程或本地协议夹具。Codex 测试进程通过 stdio 记录请求与原生历史，注入失败后成功的命令、补丁、协作工具、审批、停止拒绝、晚到增量和重复开始。没有调用真实模型，没有实际修改用户代码项目。浏览器断线用 Playwright 离线模式。
- 服务端 24 个测试文件 135/135，含 13 项工作记录转发、执行器重启、回执丢失、跨项目错误绑定、旧数据、DSH 恢复失败、失败暂停与明确继续、运行中抢先和多种原生权限。另用全新数据库跑 Hub 派发边界 1/1，证明授权及租约释放到测试执行器的相邻路径。首次误用本机模式导致预览 409，切到规定的隔离 Hub 模式后复验通过。没有把真实 Hub 远程直聊算进验收。
- 客户端 6 个文件 32/32。1000 轮重叠分页、重复 item ID、消息和工具同名、检索合并的纯数据基准，两次本机观测 17 ms 与 59 ms，不包含网络、Markdown 或千轮 DOM 绘制。长手机截图压缩、图文草稿与长过程由浏览器用例覆盖。
- 首轮跨浏览器复用测试库时，删除电脑保留了旧线程，WebKit 按同名标题选中离线记录。中止旧批次后修正夹具，按本轮合成节点回收会话与目录，明确断言节点和线程，额外在手机注入不同线程且代次更高的旧缓存。
- 最终分两组重跑共 33/33。Chromium 为 `--project=chromium`，23/23，5.8 分钟，数据库 handoff62.db，端口 24621–24624。WebKit 和移动视口为 `--project=webkit-chat --project=mobile`，8+2 项全部通过，4.5 分钟，数据库 handoff61.db，端口 24611–24614。两组启动均确认本地且无同步绑定。双端剧本三组各跑一次。前文的复现命令可用一个新库依次跑三组。
- 服务端 TypeScript、客户端 TypeScript 和 Vite 构建、控件复用、16 个命名空间的中英检查、内置手册及助手上下文回归通过。Vite 提示存在超过 500 kB 的块，主脚本约 3752 kB，gzip 约 1130 kB。没有执行打包、安装或发布。
- OpenSpec 按 spec-driven 归档至 [2026-12-13-harness-handoff](../../openspec/changes/archive/2026-12-13-harness-handoff/)，[现行规格](../../openspec/specs/harness-conversation/spec.md) 包含三条要求、六个场景。

## 本地提交与集成注意事项

| 提交 | 内容 |
| --- | --- |
| `7f57ba4` | OpenSpec 提案、设计和初始验收场景 |
| `0c57914` | 项目校验、错线程恢复、进程回调与流式事件隔离 |
| `fa9f424` | 失败后的排队处理、附接历史及协议样本 |
| `e0da62c` | 会话审阅、跨端交互、当前轮补充、双语与应用内手册 |
| `929c0b2` | 浏览器验收剧本与隔离配置 |
| `7af7855` | 错误游标、审批上下文和过期事件，补齐浏览器隔离与回归 |

最终产品代码为 `7af7855c383b198e7139a8651a500655a289958c`。随后的文档提交只归档规格、报告及截图，可通过 `git log -1 -- docs/reports/2026-12-13_harness-handoff.md` 复核。

- #53 的全局主题和共用壳未改动。局部 `client/src/components/workspace/harness-review.css` 依赖现有 conversation 容器、assistant-header 三列、输入框展开标记与主题变量。整合后应核验 320/390 像素、桌面分栏和深浅主题。
- #56 的工作项和编排路径未改动。`server/src/agent/app-knowledge.ts` 的 runs 为单行长文，合并须同时保留工作活动与会话审阅。另核对两种语言的 `workspace.json`、`server/src/i18n/locales/en.ts` 与共用 `stub-harness-codex.mjs`。未修改 ConversationParts、ChatComposer、数据库、工作项或派发协议。
- `server/src/node-agent/harness-protocol.ts` 的事件归并同时影响服务端与浏览器，旧版未声明可选进度的列表仍可使用。合并后要重跑工作记录转发、原生恢复、审批、失败暂停和双端用例。未在另两条繁忙分支上执行合并验收。
