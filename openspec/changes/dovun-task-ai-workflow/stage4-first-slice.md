# 第 4 阶段首个切片

基于 `21af0ec` 和 Orca 工作项 23 接缝复核回执 `ctx_825a8b21514a`。本切片允许未绑定的本机 owner 创建、查询工作活动，并显式把同一来源的一组既有工作请求升级为活动。创建保存已发送聊天消息或已保存任务的冻结交代。升级在事务中只改同组记录的跟踪标记，保留原请求、brief/hash、创建时间、尝试和命令身份。

## API

路径均位于 `/api/v1`，沿用 owner 会话和写入 CSRF 校验。连接凭据返回 403，已绑定桌面和服务器模式上的活动入口返回 `WORK_ACTIVITY_LOCAL_ONLY`。同一 workspace 的活动权威落点与 owner relay 待确认。

| 路径 | 行为 |
| --- | --- |
| `POST /work-activities` | 提交工作请求的 `requestId`、`source`、`brief`、`target` 和可选 `briefHash`。任务按已保存 ID 和当前 revision 冻结。聊天要求同会话的已发送用户消息，显式附件按该消息保存的页面上下文查验。同一请求和内容重放返回现有活动。 |
| `GET /work-activities` | 可按 `sourceTaskId` 或 `sourceConversationId` 查询，聊天还可带 `sourceMessageId`。按 owner、组和精确来源聚合，再按组首请求的原始 `createdAt` 和 ID 倒序分页，返回 `items` 和 `nextCursor`。 |
| `GET /work-activities/:id` | 传已开启跟踪的工作请求 ID，返回组首 ID、来源是否仍可用，以及本组同来源的冻结请求和已存尝试链接。列表返回的 ID 可直接打开详情。 |
| `POST /work-activities/:id/promote` | 空请求体。显式开启原组同一来源的跟踪，返回详情及 `replayed`。同组中另一来源和另一 owner 的记录不参与。已经升级的原 direct POST 可按原请求继续重放。 |

活动服务复用阶段 2 的 `WorkRequest` 与 `WorkAttempt`，无需新增迁移。来源删除后 owner 仍可查看冻结交代。活动详情的尝试暂只提供已存的 request/attempt/session/command 链接。已有 Harness 最新轮和已受理状态都不能证明同一次尝试返回了结果。旧任务 Activity、Handoff、Run、Orchestration 和 Task 仍从原入口访问。应用内手册核对了现有页面和助手工具文案，活动卡与操作接入时再同步。

## 隔离验证

- Node 22.17.1，采用新建临时目录、合成 SQLite 和冻结工作树的 Prisma schema。以本机已有依赖的符号链接复用，无依赖安装或手工复制。Server 类型校验使用锁定的 `server/node_modules/@xmldom/xmldom` 0.9.12。
- `work-activity.test.ts` 7 项通过。覆盖本机 owner、连接拒绝、CSRF、已绑定桌面、任务与聊天冻结、草稿与跨会话拒绝、附件范围、来源删除、幂等冲突、升级并发和尝试保留、旧跨来源组隔离、时间相同时分页、跨筛选游标拒绝。进程内请求直接执行 Express 路由。
- `work-request-migration.test.ts` 1 项通过。阶段 2 的合成旧数据迁移、外键和回滚兼容得到复核。
- `tsc --noEmit -p server/tsconfig.json`、OpenSpec 严格校验和 `git diff --check` 通过。阶段任务要求的全量测试、应用构建、浏览器与真实 Harness 验收待后续接线。

同一工作树具备匹配锁文件的已有依赖和当前 schema 的 Prisma Client 时，可从仓库根目录创建一份新的合成库复跑。

```sh
activity_scratch=$(mktemp -d)
export NODE_ENV=test DATABASE_URL="file:$activity_scratch/fixture.db"
export DOVUN_DATA_DIR="$activity_scratch" AGENT_WORKSPACE_ROOT="$activity_scratch"
export DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 CHECKPOINT_DISABLE=1
node --import tsx server/src/db-migrate.ts
(cd server && ../node_modules/.bin/vitest run src/work-activity.test.ts src/work-request-migration.test.ts)
node_modules/.bin/tsc --noEmit -p server/tsconfig.json
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive
```

## 需要阶段 3 合同的接线

- 共用改动单独提交 `93cf419`。可能重叠的是 `work-requests.ts` 的创建 schema、requestHash 和冻结写入、详情 DTO、尝试附加保护，以及路由注册 `routes/work-requests.ts`。合入时以阶段 3 对命令、授权与回执的实现为准，保留同一身份重放、精确来源隔离与升级只写 tracking 的行为。原卡通过原请求 ID 查同一记录，不能只用可变的 tracking 或裸 groupId 定位。
- 阶段 3 提供 attempt/session/command/native thread/native turn/epoch 的持久归属和可验证结果身份后，把新活动创建接既有真实派发入口，再接进度、取消、续跑、返工、结果和产物。取消应复用对应原生命令和确认。回执未知的尝试沿原身份查询。
- 4.3 的审核测试输入为两个共享原生会话、命令和 turn 不同的已存尝试，以及可独立核实的回执。只有当前活动中精确归属、已完成且有结果的尝试能审核。构造晚到旧轮、缓存中最新 completed、不同 epoch、unknown、仅 accepted、纯 direct、异源和异 owner 作为负例。分别核对拒绝空理由、同决定重放、并发冲突、旧意见保留，以及默认验收前后来源任务 status 和 revision 相同。
- 显式完成任务使用现有命令预览和审批，确认来源为活跃任务、父 task revision 和预览时完整有效子任务的 ID 与 revision。正例在一个事务内写入验收和任务完成。负例覆盖父子版本变化、子任务增删、来源删除、未审批，并验证验收记录和任务均无半写。旧 Handoff 的 completeTask 和旧 Orchestration 的 doing/done 回归沿旧用例验证。
- 接入 4.4 时再从原聊天消息、任务与共同详情显示同一活动，验证返回和草稿恢复，同步应用内手册。接通真实派发及相应回归后再勾选 4.1。4.2–4.4 当前待接线。

## 只读活动页

基于 `ef8d7fb` 和同一 Orca 回执。现有「AI 执行」页在当前 owner 会话成功读取活动集合后显示「工作活动」。页签沿用 `#/runs?tab=activities`，详情使用 `activityId`。列表和详情调用 `/api/v1/work-activities` 及其 ID 路径，分页沿用服务端游标。旧工作区、绑定中的桌面和无权限会话不会因缓存数据获得活动页签。已有详情地址在访问失败时显示拒绝或暂不可用，网络和分页失败提供重试。

同组详情保存原交代的可见版本、来源、已记录请求、时间及摘要 hash。已存尝试显示尝试 ID 和其已关联命令，并明确标为「结果待核实」。当前证据能证明请求保存和链接存在。原任务通过现有任务详情侧栏打开，原会话通过助手已有的历史选择进入 `#/chat`。来源删除后仍可浏览冻结内容。原会话打开时沿用现有待处理操作守卫。任务字段历史和旧执行页签继续用原入口。应用内手册的「运行」条目说明了此只读入口。

- `ddd3cef` 新增 `WorkActivities.tsx`、`work-activity-api.ts` 和组件单测，补中英文文案，并在 owner 列表投影加 160 字符的冻结交代预览。
- `4da9605` 只接 Runs 页签、`App.tsx` 的原任务/会话动作、`useChat.ts` 的会话选择返回值和应用手册。阶段 5 吸收此提交时重点核对 `RunsPage` 参数、App 的任务切换保护、助手打开入口以及书签参数。阶段 3 不需要接入现时 Harness 会话作为活动结果。
- 客户端类型检查、控件检查、i18n、OpenSpec 严格校验均通过。聚焦组件及 hash 路由单测 14/14 通过。SQLite 内存复核通过同组投影、非法 JSON 回退、非 owner 和 direct 隔离。
- `e2e/work-activities.spec.ts` 从原 Runs 页签进入，以合成 owner 数据走真实读接口和原任务/会话。另有拒绝、未提供能力和失败重试场景。Chromium 与 mobile 发现 6 个新增用例，连同 Harness 入口及 Platform 共 42 个。编排专用配置另发现 4 个。以上为用例发现，浏览器、视觉与实际点击流程待运行验证。
- 直派来源卡进入正当产品流程后再接 promote。实际派发、命令进度、取消、返工、产物、审核及显式任务完成继续等稳定尝试和同轮回执归属。阶段 5 继续负责原消息定位、返回及草稿恢复，已绑定桌面待权威路由。OpenSpec 4.1–4.4 保持未勾选。

## 6.1 旧记录兼容首个检查点

基于 `06efb46`。任务来源活动从详情打开已有的「任务 AI 历史」。`GET /api/v1/work-activities/:id/legacy-history` 在未绑定本机的 owner 入口按活动 ID 查所属任务，并验证来源仍可用、当前清单权限及活动所有者。此入口复用 `aiHistory` 的旧编排/步骤/NodeJob 与旧接力/运行投影。旧历史读取和选择仍按原权限工作，旧库和迁移保留原结构。

- 原交接和运行链接使用 `#/runs?tab=handoffs&handoffId=…`，指定运行时同时带 `runId`。详情从原 `GET /api/v1/handoffs/:id` 读取，再走既有事件、产物及操作入口。运行 ID 不属于该交接时显示不可用。读取活动兼容视图及打开原交接时都走既有只读查询，绕开会对本机活动运行 reconcile 的 `GET /api/v1/runs/:id`。
- 原编排沿现有精确轮次选择回到编排面板。指定轮次失效时显示加载失败或不可用。旧编排的验收操作及其任务状态规则走原入口。独立 Harness 原生会话仍沿既有 `#/runs?tab=sessions&sessionId=…`。任务字段历史仍从原任务的「任务活动」打开。两者不会作为活动尝试或历史人工验收写入新记录。
- 从活动打开原交接、原运行或原编排前会重新请求本机 owner 历史，并在当前活动的响应中核对同一个旧 ID。绑定后请求拒绝时不跳转。首次能力探测暂时失败可在现有「AI 执行」页面重试。工作活动已有的来源按钮、聊天选择和草稿逻辑由后续独立 P1 修订接手，本次保持同一导航结构。
- 合成服务端 9/9 通过，含旧迁移兼容。混合夹具核对旧运行状态、原产物 ID、旧审核意见、编排步骤的 NodeJob、独立会话、任务字段历史和异源隔离。读取前后核对旧记录、工作活动、审核、命令与事件，并确认未调用会 reconcile 的 Run 详情。进程内路由还覆盖 owner、连接拒绝和绑定拒绝。
- 前后端 TypeScript、控件、i18n、OpenSpec 严格校验通过。聚焦客户端 14/14。Chromium 发现活动、Platform、Harness 入口 21 个用例，编排专用配置另发现 4 个。浏览器、E2E 运行和全量测试未执行，6.1 仍待这些验收。当前阶段 C 无需提供执行回执供旧历史使用，新尝试可信结果和原消息定位仍沿阶段 3/5 接入。

使用匹配当前 schema 的 Prisma Client、既有依赖及新建合成 SQLite，可按本文件前面的环境命令准备后复跑。

```sh
(cd server && ../node_modules/.bin/vitest run src/work-activity.test.ts src/work-request-migration.test.ts)
(cd client && ../node_modules/.bin/vitest run src/components/workspace/WorkActivities.test.tsx src/hooks/useHashRoute.test.ts)
node_modules/.bin/tsc --noEmit -p server/tsconfig.json
node_modules/.bin/tsc --noEmit -p client
npm run controls:check
npm run i18n:check
node_modules/.bin/playwright test e2e/work-activities.spec.ts e2e/platform.spec.ts e2e/harness-entry.spec.ts --project=chromium --list
node_modules/.bin/playwright test -c playwright.orchestration.config.ts e2e/orchestration-history.e2e.ts --project=chromium --list
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive
```

## 活动页作用域复审

基于 `1f51f4e` 和 Orca 复核 `ctx_a32eebd6ad9a`。活动集合、分页、详情和旧历史以 `EditorRuntime.scopeKey`、当前认证、已验证绑定状态及其世代共同确定读边界。只有绑定状态成功确认且本机 owner 查询通过后，页面才展示数据。绑定请求开始时停止使用当前世代。现有工作区事件、认证变化、绑定身份变化、活动 API 拒绝及 Hub 经现有 relay 报告的授权失败会使旧请求和来源动作失效。迟到响应不会回填新作用域或锁掉新 owner。旧世代查询取消并移除，活动查询离开最后一个订阅者后回收。活动页复用现有事件流，探测 5xx 保留手动重试。

任务来源按钮使用同一读边界重新查活动，并核对原浏览位置及来源任务后才能走现有入口。旧历史链接仍使用原详情，跳转前重验。原消息编号保留在聊天来源的冻结详情中。原来的仅按会话打开会绕过消息定位和草稿隔离，因此本检查点暂停聊天来源跳转。原有任务、助手和其余 Runs 页签的导航接线保持原样。

### 阶段 5.1 接入点

从冻结提交 `9886e057fe5c01b2aef401e5139adff67044ba21` 和测试手册 `9f73efc1e69a006aad679a6feb5657acf713a4fc` 在同一后续集成检查点接入。本分支已有类型化的 `sourceMessageId`。接入顺序如下。

1. 点击后像任务来源一样重新读取当前活动，检查旧详情 URL 仍有效、世代未变化、聊天来源可用，并核对同一活动返回的 `sourceConversationId` 与 `sourceMessageId`。
2. 调用冻结接口 `requestChatSource({ scope: EditorRuntime.scopeKey, conversationId, messageId })`，其中 `scope` 使用当前已验证的 `feed.read.scope`。活动调用点要求两个 ID 都存在。公共接口的可选 `messageId` 不用于活动跳转。
3. 公共处理器接到活动来源请求时保留当前读世代，在保存确认、目标会话验证、历史分页与实际定位前后重验。保留源会话的草稿、助手身份、来源页面和定位信息，由阶段 5 的会话和 visit 逻辑恢复。只有精确原消息已定位才处理 `opened`。收到 `cancelled` 保持原现场，收到 `unavailable` 且原活动仍在同一作用域才显示不可用。始终保留阶段 5 的旧消息分页、授权与焦点处理。

低占用验证覆盖 20 项客户端聚焦单测、客户端类型、控件、i18n 和 OpenSpec 严格校验。合成 Fetch 场景覆盖绑定期间全部迟到读取、观察解除绑定后的新状态、旧账号迟到 401、同窗口身份变化、直接 403、Hub 权限拒绝的 relay 错误码和 5xx 重试。当前基线提供绑定入口，未提供可操作的解除绑定 API，解除绑定由合成响应与新的状态观察验证。浏览器焦点、实际 Hub、E2E 和公共精确消息跳转仍待集成验收。这次没有启动服务或浏览器。

```sh
(cd client && ../node_modules/.bin/vitest run src/components/workspace/work-activity-scope.test.ts src/components/workspace/WorkActivities.test.tsx src/hooks/useHashRoute.test.ts)
node_modules/.bin/tsc --noEmit -p client
npm run controls:check
npm run i18n:check
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive
```
