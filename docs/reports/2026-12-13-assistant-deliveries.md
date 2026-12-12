# 个人助手如何把工作交出去再收回来

2026-12-13 · Orca #56 · 本地隔离验收

工作树与分支均为 `dovun-personal-assistant-core`，绝对路径 `/Users/byc/orca/workspaces/work-with-agent/dovun-personal-assistant-core`。本地 origin/main 为 `1127985109a92b14c7b5df6efd62a9942310bc53`，已核对包含 #23 的 `8baaaeb` 和 `c270f8f`。Codex 本轮元数据 `gpt-6.3-astra`，原生会话 `01a26ba8-25ef-7f10-a305-9b74f4c9d119`，Orca 工作者 `e7c8fc86-6253-4262-b22e-249d16f87488`。未找到本目标唯一获授权的目标目录，过程只记在新工作树。

| 本地提交 | 内容 |
| --- | --- |
| `2b8db23` | 先记录 Orca 观察依据、架构图、权限、状态推导、迁移回退与验收要求 |
| `78ed07a` | 个人原话进入工作请求，执行回执和本人决定绑定同一线程 |
| `100fab7` | 业务命令、前台唤醒、办理组件、原始依据、隔离校验和应用内手册 |
| `d8007b1` | 真实重启夹具、工作列表空态修复和四张截图 |

## 审阅顺序

1. 从个人助手发「添加任务：周六归还图书」和「保存资料：读书会在二楼集合」。分别确认，刷新后两个变更编号仍在。[原处回执](assistant-deliveries/00-personal.png)
2. 再发「请让 Codex 在读书会项目里整理报名表，按日期汇总人数」。检查待发全文、在线电脑和项目目录，确认一次。执行端问候补读者是否计入总数。[手机深色待决定](assistant-deliveries/01-decision.png)
3. 离开原话，重启 API。打开「AI 执行 → 工作活动 → 助手交付」，选择「单独列出」。[重启后在工作列表答复](assistant-deliveries/01b-inbox.png)
4. 点击前台提醒中的「查看交付」定位，回到个人助手，展开「查看交代与证据」。[问题、决定和终答的原生编号与哈希](assistant-deliveries/02-return.png)

样例的报名数字和依据由合成执行端提供。哈希能证明页面展示的终答与留存文本一致，不能证明外部报名表的真实性。未使用真实表格、私人对话、日常数据或外部模型。

## 交付范围

| 责任 | 已有能力 | 本次改动 |
| --- | --- | --- |
| 个人入口 | 同一时间线、个人事实与记忆受众、提醒、定时检查、设备单次授权 | 分工查询、明确任务与资料命令、从原话直接确认交办。普通对话走原路径 |
| 专职能力 | personal、work、study 的工具与记忆边界 | 按固定职责发现工作能力。工作助手服务负责业务命令与委派。学习主题仍在学习入口办理 |
| 执行 | 直派、目标发现、节点租约、会话、原生快照及证据 | 共用目标匹配，按候选集合和冻结内容重新校验。用同一会话的后继尝试承接决定、追问、失败重试 |
| 恢复 | 工作请求、执行尝试、历史消息、工作活动及复核 | 原话和工作列表共用交付投影。前台事件只带标识，重新核对后提供定位。中断依实际回执，结束跟进不代替任务验收 |

清单任务由业务命令修改。WorkRequest 表示承诺，一次授权的 HarnessDispatch 对应一次出站。WorkAttempt 记录执行，消息和终答作为事实。状态由当前出站、对应命令和执行证据推导。只有本人能回答或继续，节点只能上报事实。本人选择不能替代工具授权。没有额外维护一张容易分叉的状态表。

## 实现和复核入口

- `server/src/personal/assistant-routing.ts`、`personal/runtime/{runtime,integration}.ts` 与 `application/personal-delegation.ts` 负责原话分工、内容核对与创建。只识别本轮明确指令。引用、否定、续接指定线程分别处理。委派只转交用户看过的正文和规则，不附上个人记忆。
- `server/src/application/{assistant-deliveries,delivery-question}.ts` 实现读取、冲突检查和同事务续办。完整的 `decision.v1` 终答才是结构化选择。拒绝越界选项。重新配对、工作区变化、原生轮次变化或未重连时不消费决定。同一决定重放返回当前交付，冲突提交被拒绝。
- `server/src/routes/work-requests.ts` 和 `application/work-record-authority.ts` 限定所有者和未绑定本机。个人原话的预览、确认、列表、交付与回答均受保护。旧工作聊天保留原来源和指定尝试的回执。旧活动独立返工与同会话续办分别校验。
- `client/src/components/workspace/AssistantDelivery.tsx` 由个人原话、工作聊天、活动与列表共用。SSE 经过 `client/src/hooks/useWorkspaceEvents.ts`，不向操作系统或外部服务发送通知。手册位于 `server/src/agent/app-knowledge.ts`。仅按新版手册更新个人请求黄金样本，保留逐字比较。
- `server/prisma/migrations/20261213000000_delivery_response/migration.sql` 只增加可空列。既有出站不回填，直接请求、活动、链接、命令与旧证据均保留。恢复旧版本前冻结写入、排空或隔离新增命令并备份。旧服务不理解新来源，不能直接接管新增执行。保留扩展列，优先前向修复。本次只迁移了合成数据库。

## 可复现的隔离验收

在独立工作树使用 Node 22.17.1、锁文件依赖、已生成的 Prisma Client 和已缓存的 Playwright 浏览器。以下脚本创建临时 HOME，限定本地端口。如引擎尚未就绪，应先把当前 Prisma 版本对应的本机缓存放到临时 HOME 的 .cache/prisma 下。若端口被占用，请整体换成空闲端口。配置拒绝复用监听服务，重启脚本只能停止自己的 API 子进程。

```sh
set -eu
base=$(mktemp -d /private/tmp/dovun-demo.XXXXXXXX)
mkdir -p "$base/home" "$base/tmp" "$base/runtime"
nodebin=$(dirname "$(node -p 'process.execPath')")
env -i PATH="$PWD/node_modules/.bin:$nodebin:/usr/bin:/bin:/usr/sbin:/sbin" \
  HOME="$base/home" TMPDIR="$base/tmp" CI=1 CHECKPOINT_DISABLE=1 \
  DOVUN_DATA_DIR="$base/runtime" DATABASE_URL="file:$base/test.db" \
  DOVUN_SYNC_URL= DOVUN_SYNC_TOKEN= DOVUN_SERVER_MODE=0 \
  PLAYWRIGHT_BROWSERS_PATH="$HOME/Library/Caches/ms-playwright" \
  E2E_API_PORT=35256 E2E_UI_PORT=35257 E2E_MOCK_PORT=35258 STAGE6_PROXY_PORT=35259 \
  E2E_DATABASE_FILE=item23-restart-demo-$$.db \
  playwright test -c playwright.item23-real.config.ts assistant-deliveries
```

`playwright.item23-real.config.ts` 使用专用浏览器目录、回环白名单、拒绝代理、新库与独立运行目录。测试前和重启后检查 `mode=local`、`bound=false`。真实链路涵盖 Vite 页面、Express 服务、所有者鉴权、Prisma、个人运行时、业务命令、出站队列、节点租约、回执、原生快照同步和工作列表。模型用本机 mock，电脑和已验证项目位置为合成数据，节点协议由 Playwright 发起。未启动实际 Codex 或其他外部 Harness。

## 实测记录

- 本机使用 `/private/tmp/dovun56.eBgD8QKK` 隔离 HOME、TMPDIR 和测试目录。依赖使用本地缓存，Prisma 引擎为本地缓存的 darwin-arm64 版本。浏览器数据库名均以 item23- 开头，端口分别使用 35156–35159 和 35256–35259。
- 受影响 Chromium 组 `playwright test -c playwright.item23-real.config.ts --project=chromium` 28/28 通过。包含 9 条既有个人助手回归、旧聊天与工作活动、直派确认、授权失效和原文定位。第一次 19 项中独立返工曾被同一线程的防重逻辑阻止，已收窄检查，保留对原尝试和决定的保护。
- 含前台唤醒的 `assistant-deliveries` 专组 3/3 通过。Chromium 进程 8668 → 9283，手机视口 9283 → 9778，WebKit 9778 → 10579。这里列出的是三次切换的 API 进程号。停机窗口 Vite 记录到短暂的连接拒绝，随后重新验证未绑定，节点重连前就已从磁盘读回原决定。
- 最终空态修复后 `--project=chromium assistant-deliveries work-activities` 4/4 通过。API 12606 → 12995。数据库中一条请求、两次尝试、同一会话。原节点重连与旧消息晚到后均无额外命令。桌面截图来自本次，手机截图来自上一组独立合成数据。
- `npm test` 首轮服务端 22 + 13 + 1850 项通过、48 项跳过，两项个人记忆请求比对因手册内容变化失败。对照捕获结果，仅更新个人系统提示中的手册文本。三个逐字比对用例随后均通过。
- 第二轮全量中 3 个用例触发 5 秒上限，进程间同步的 8 库迁移准备触发 30 秒上限。没有把跳过的 4 个同步用例计作通过。4 个受影响文件全部纳入下面的复测。
- 服务端 8 个文件复测 75/75 通过。包括 7 条交付测试、4 条迁移测试、13 条中继测试、3 条记忆等价测试、4 条进程间同步测试、10 条会话测试、9 条复核调整测试和 25 条 Agent 测试。单独复测使用 `vitest run --testTimeout=30000 --hookTimeout=90000`，没有改仓库超时或断言。同步启动夹具自带的 30 秒上限保持原样。
- 最终在 `d8007b1` 上重新运行 `npm test`，仅通过环境变量将 Vitest 的线程和进程并发设为 1，使用默认超时。退出码 0。服务端 22 + 13 + 1855 项通过，前端 948 项通过，合计 2838 项通过、48 项默认跳过。包括完整运行的旧库迁移、助手记忆、个人运行时、调度、原生执行和同步。
- 默认跳过的两条隔离派发测试另开新库运行。设置 `DOVUN_DISPATCH_BOUNDARY_FIXTURE=1`，本机 `work-dispatch-boundary.test.ts` 与仅监听回环地址的模拟 Hub `work-dispatch-hub-boundary.test.ts` 均通过，后者额外设置 `DOVUN_SERVER_MODE=1` 和回环 `DOVUN_PUBLIC_URL`。这里用真实 NodeAgent 与仓库 stub Codex，覆盖旧链路的中途崩溃、命令租约、路径漂移及回收终答。剩余 46 项真实供应商和设置测试未运行。
- `npm run test -w client -- --maxWorkers=1 --minWorkers=1 --testTimeout=30000` 前端 148 个文件，948/948 通过。
- `npm run build` 通过。核对了编译后的 `server/dist/agent/app-knowledge.js` 和 `client/dist/assets/index-Dd40cMFe.js` 中的新版手册和提醒文字。Vite 仍提示有超过 500 kB 的产物分块。
- `npm run controls:check` 通过，`npm run test:workflow` 18/18 通过。

- `node --test server/test/work-relay-loopback.test.mjs` 在清空继承环境的独立回环进程中 8/8 通过，覆盖旧工作记录查询与派发信任链。
- [架构、Orca 依据及回退](../../openspec/changes/archive/2026-12-13-own-assistant-deliveries/design.md) 和 [现行交付规格](../../openspec/specs/assistant-deliveries/spec.md) 已核对。归档完成 6/6 项任务，新增 3 条要求、7 个场景。归档后 `openspec validate --all --strict` 4 项通过、0 失败，原有规格和其他变更未修改。
- 浏览器验收只覆盖受影响的测试集。旧工作列表组和主回归组有重复用例，未把各轮次数相加当作独立场景总数。

## 使用边界

- 以 Dovun 内建身份和服务实现长期分工。没有开放任意 Bot 创建、多 Agent 自由递归委派或自动扩权。目标确认最多显示 24 个候选。简单事项支持明确的新增任务和保存资料句式。已有日程、个人记忆、只读设备审批与学习入口继续使用原实现。
- 等决定时可以关闭对话。重启后能先看原问题，实际续发要等同一代次的原线程重连。前台提醒依赖当前窗口在线，错过时从工作列表打开。原处展开显示最近 20 次回应的依据，数据库保留旧记录。
- 已核实的执行失败可重试，身份不明不自动重发。运行中请求打断与实际停止有区别。工作列表不推断业务验收通过。新能力限未绑定本机，多设备冲突使用同一所有者的并发请求验证，未验真实异机或绑定跨端执行。
- 此工作树只做代码、合成验收和本地提交。未写旧目标或工作记忆，未推送、合并、安装、发布或操作日常服务。
