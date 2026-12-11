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

## 4.3 人工验收事务检查点

基于 `f43eae1`、Orca 接缝复核 `ctx_825a8b21514a` 和冻结的 `2d29a0f`。阶段 C 已持久化与 command 绑定的终态观察，`work_attempt_evidence` 保存 attempt/session/command/native thread/native turn/epoch。该行 ID 标识一次终态观察。冻结的 `WorkReceipt` 和 `readAttemptEvidence` 都没有可重新读取并验证的结果 ID 或内容身份，`WorkReceipt.epoch` 还可能来自当前会话。验收路由、UI 和现有活动结果投影保持关闭。

`recordWorkActivityReview(actor, expectedWorkspaceId, input, readResultEvidence)` 是内部应用服务。它在现有本机命令事务中比较认证时的工作区 ID 与本机 `sync_workspace` 身份，检查活动 owner、精确来源分组、最新冻结版本和版本内最新尝试。绑定桌面与 Hub 不进入此本机写入。已接受的 `send/enqueue` 命令保存的 `expectedEpoch`、尝试原生链接和两份独立证据必须全部相符。来自旧直派升级的历史链接也需要同样的独立证据。终态观察、旧链接、会话现状和调用方看到的结果 ID 均无法单独放行。

拒绝要求非空理由。记录保存验证通过的结果 ID、工作区、操作者、时间和操作 ID。同一工作区和 owner 下，原操作同内容返回原记录，改内容冲突。每个当前尝试只追加一个决定。后续尝试和冻结交代保留旧意见，迟到的新决定不覆盖旧记录。默认验收与打回都只写 `work_activity_reviews`，来源任务、命令和尝试保持原样。迁移只追加该表的可空字段和唯一索引，旧行不回填、不作为已核实结果对外显示。

接入时，用真实命令归属和可重新核实的持久结果实现 `readResultEvidence`，在同一事务内读取原 command/turn/epoch 与实际结果。待核实、过期、换轮或失去权限时返回空。结果 ID 可来自已有持久结果记录或能回读验证的原生结果引用。禁止用终态事件 ID、当前会话的 latest turn、普通接收回执或从这些字段拼接的 ID 代替。真实 UI 应先通过 owner 查询拿到待验收的确切结果 ID。接入审批写路由时，沿用实际 owner/CSRF 与认证时工作区校验，活动详情仅投影同组、同 attempt 的已证实结果和 review。Hub 写入仍待权威链和授权确认。

### 显式验收并完成任务

默认验收仍由 `recordWorkActivityReview` 写一条 Review。显式完成由内部 `workActivityCompletionService` 复用同一套验收校验和追加逻辑。预览只接受已核实结果以及活动的真实、可编辑来源任务，绑定来源任务 revision、全部有效子任务的 ID/revision 和是否一并完成子任务。已归档、已删除、已完成或当前不可见的来源无法走此路径，聊天里的任务引用也无法提供完成权限。实际任务预览与更新通过现有 `task.update` 命令，任务原有变更日志、子任务规则和周期行为沿用同一业务实现。

服务端调用方在创建内部服务时选择 owner 确认或 Proposal 审批。确认请求必须携带原预览 token，预览和确认的意图、结果、任务范围与审批方式一致。若要求审批，确认只创建现有的 pending Proposal。此内部服务的 `approve` 使用当前 owner 和实际工作区重新核对原结果、当前尝试、授权和父子版本，然后在现有命令事务中同时写下任务修改、Review、Proposal 状态及回执。拒绝审批沿用 Proposal 拒绝，任务与 Review 都不写。重复确认返回原提交回执，原提交若待批仍返回原 Proposal，批准调用以自身请求 ID 重放最终结果。普通命令服务和 Proposal 编辑不能提交、批准或改写这个内部命令。

阶段 C 和真实 UI 接通时，owner 需要先看到已核实的结果，再由现有预览确认交互提交明确选择。真实请求适配器须从已认证 workspace 取 ID，并从业务审批策略选择上述两条路径。绑定桌面、Hub 和真实验收路由仍待相应证据与授权链。原 Handoff 与 Orchestration 的验收及任务状态规则继续走原服务。

在新建的合成 SQLite 上通过 37 项聚焦测试，其中验收与显式完成 27 项、只读活动兼容 8 项、增量迁移 2 项，另有 3 项旧 Handoff 回归通过。显式完成测试覆盖直接确认、原 owner 审批、拒绝 Proposal、重放、换工作区和权限撤销、来源及父子范围变化、过期结果，以及写 Review 失败时同时回滚任务和 Proposal。服务端类型、i18n 与 OpenSpec 严格校验通过。未运行全量、浏览器、E2E、HTTP 服务或真实 Harness。4.3 保持未勾选，等待核心真实结果、产品路由和 UI 的终验，应用手册继续描述当前只读入口。

复跑使用上面合成库命令和匹配当前 schema 的 Prisma Client。

```sh
(cd server && ../node_modules/.bin/vitest run src/work-activity-review.test.ts src/work-activity.test.ts src/work-request-migration.test.ts)
(cd server && ../node_modules/.bin/vitest run src/application/handoff.test.ts -t 'freezes context|rejects stale acceptance|checks the complete child revision set')
node_modules/.bin/tsc --noEmit -p server/tsconfig.json
npm run i18n:check
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive
```

## 4.2 产物引用检查点

基于 `a0eee7a`。内部 `workActivityArtifactService` 复用验收的本机 owner、准确工作区、同来源分组和结果证据校验。只支持已配对 Codex 的受控 SVG。记录要求当前尝试，结果清单的条目必须与原 command、thread、turn、epoch 及结果的原生回复 ID 一致。重试在文件读取期间到达也会阻止旧结果补挂。已经保存的历史引用只能在原尝试下重新核实和打开。

`WorkArtifactReference` 保存不透明原生 ID、结果与消息身份、执行身份摘要、实际文件 SHA-256、类型及文件名。并发重复保存返回同一个引用，已保存记录不覆盖。返回指针只含活动、尝试和引用 ID。记录与指针均不保存或返回原路径、URL、SVG 内容或 bearer 授权。读取会核对目前的配对版本、已验证项目或已授权目录、设备当前共享根目录、返回的配对和执行身份，以及文件类型、大小和实际字节 hash。跨组、晚到、证据缺失、类型不支持、授权撤回、文件缺失、文件改动分别有不可用结果。

执行器复用原 SVG 链接解析和受控文件读取。活动入口只读取原始回复中已登记的相对 SVG 链接，拒绝绝对路径、外部 URL、目录穿越和符号链接别名。原生 Harness 的现有 SVG 发布策略及旧 Runs 读取继续走原入口。当前仅交内部服务与合成读取，无公共写入、读取或产品 UI。

后续由核心提供可回读的稳定结果 ID 和可信不可变条目，绑定原 attempt/session/command/thread/turn/epoch、结果消息 ID、原生引用及捕获时的原始字节 hash。配对执行器的生产适配器须以不透明 ID 查自己的原始条目，在每次读取时用当前本机共享根重新授权，经受认证通道返回经过核验的身份与字节。公开只读访问还需要绑定实际 owner 和工作区，并在展示时复用受控 SVG 安全处理。旧消息、旧 Runs、最新会话快照或终态观察不能补成活动产物。4.2 继续待真实结果接入及完整的尝试、续跑和返工验收。

50 项聚焦测试通过，包含 11 项产物引用、2 项原 Harness 时间线与 SVG 读取、27 项人工验收、8 项只读活动和 2 项迁移。另有 3 项旧 Handoff 回归通过。产物用例使用本轮新建的临时小 SVG，直接验证原生 ID 相同但文件字节不同、缺失、共享撤回、配对变化、异源、晚到与路径限制。服务端类型、i18n 和 OpenSpec 严格校验通过。没有运行正式服务、浏览器、真实 Harness 或全量测试。

使用上面合成库命令和对应 Prisma Client 复跑聚焦回归。

```sh
(cd server && ../node_modules/.bin/vitest run src/work-activity-artifacts.test.ts src/node-agent/harness-timeline.test.ts src/work-activity-review.test.ts src/work-activity.test.ts src/work-request-migration.test.ts)
(cd server && ../node_modules/.bin/vitest run src/application/handoff.test.ts -t 'freezes context|rejects stale acceptance|checks the complete child revision set')
node_modules/.bin/tsc --noEmit -p server/tsconfig.json
npm run i18n:check
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive
```

## 4.2 同次取消和后续执行约束

基于 `53aae48`。内部 `workActivityCancellationService.request` 接收显式取消的 `activityId / attemptId / operationId`。只有本机 owner 在当前工作区能取消同来源分组的最新尝试。服务校验原已接收的执行命令、精确 session/thread/turn/epoch、原配对和当前绑定，要求经认证的原轮运行证据。同一 session 最新轮缓存只能拦下已失效的请求。发出后，执行器还按既有规则核对 epoch 和当前运行的 turn。

取消复用 Harness 队列的 `interrupt`。应用操作回执与原生命令在同一个 SQLite 事务落库，提交后唤醒原配对执行器。相同操作同内容重新读取原回执，改内容冲突。同次执行重复点击也只对应一条稳定的原生命令。取消不追加打回或审核，不写任务、尝试或产物。关闭活动界面只收起界面。

`read` 复核之前保存的执行绑定和原生取消回执，再按原轮证据投影。设备接收命令时仍是请求中，原轮自然完成与失败按同一轮终态显示。只有原轮确已中断且有归属于该 `interrupt` 的认证证据时才标记取消成功。已知中断但无法确定由谁触发时显示中断，缺证据、失联或交付含糊时显示未知。已拒绝或未送达便过期的命令可显示未生效。读取回执不会过期写库、补发或重放执行。

产品接入条件是阶段 C/D 提供认证 owner、工作区及绑定权威、原命令到原生轮次的可信读回和断线后终态。若原生执行合同无法给出中断与具体命令的因果绑定，产品展示同轮中断。实际写路由和 UI 等这些信号接通后再开放。合成回归覆盖旧交接、编排及 Harness 命令入口。

### 续跑和返工接入契约

后续实际执行只接受 owner 新的明确提交，提交包含稳定操作 ID、同一活动作用域、预期前驱尝试、明确选择续跑或返工，以及此次确认的冻结交代。相同 ID 同内容重放原存储回执，异内容冲突。事务内核对当前组头、前驱身份、当前来源与目标授权及原命令已核状态。前驱仍运行或结果未知时优先查原 command/session/thread/turn/epoch。缺少可信的前驱终态时阻止新发送，断线恢复只补读原回执。打回或取消各自只记录其操作，用户再次提交才进入执行。

续跑保持既有冻结 brief，返工有补充交代时在同一分组关联新冻结版本，原来源锚点和前驱保持可追溯。原尝试、结果、人工意见和产物继续关联原记录。只在核心单一出站队列的事务中登记稳定操作与派发，按已认证原生命令绑定新增 Attempt；并发同输入不产生多次发送，晚到原轮的结果仍只落原尝试。本检查点未写入续跑或返工记录，实际 outbox 接口和前驱终态证据是其执行条件。

52 项合成 SQLite 聚焦测试通过，包含 14 项取消、27 项人工验收及 11 项产物。另有 3 项旧 Handoff 回归通过。取消测试调用现有 Harness 队列、领取和回执函数，使用合成认证节点及原轮证据，覆盖重复请求、异源、旧尝试、epoch 和配对变化、真实终态区分、回执缺失与失败事务回滚。服务端类型、i18n 和 OpenSpec 严格校验通过。4.2 保持未勾选，未运行真实 CLI、浏览器、网络服务、正式数据或全量测试。

使用上面合成库命令和对应 Prisma Client 复跑。

```sh
(cd server && ../node_modules/.bin/vitest run src/work-activity-cancellation.test.ts src/work-activity-review.test.ts src/work-activity-artifacts.test.ts)
(cd server && ../node_modules/.bin/vitest run src/application/handoff.test.ts -t 'freezes context|rejects stale acceptance|checks the complete child revision set')
node_modules/.bin/tsc --noEmit -p server/tsconfig.json
npm run i18n:check
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive
```

## 阶段 3 C 终态证据适配检查点

基于 `711f90b`，冻结核心 `b50027b`，Orca 工作项 23。先读了冻结分支的 `work-attempt-evidence.ts`、`schema.prisma` 及 `20261211010000_work_attempt_evidence`、`20261211020000_harness_dispatches`、`20261211040000_dispatch_input_evidence`、`20261211050000_dispatch_plans` 迁移，再对照本树的 `work-activity-results.ts`、`work-activity-review.ts`、`work-activity-artifacts.ts` 和 `work-activity-cancellation.ts`。

冻结的核心已经持久化一次尝试的终态观察：`work_attempt_evidence` 保存 attempt、session、command、epoch、native thread/turn、turn status、观察时间和来源；`evidenceResultId(attemptId, epoch, nativeTurnId, turnStatus)` 是稳定结果身份。它没有保存原生最终消息内容、产物条目或中断归属。`HarnessDispatch` 在显式授权时保存 `workspace_id`、`authorized_at`、`request_hash`、`brief_hash`、`target_json`、`session_id` 和 `send_command_id`，发送时先预留 attempt 再附相同 command。

本检查点新增内部 `workActivityCoreEvidence(actor, workspaceId, activityId, native)`，由验收、产物和取消三个服务共用，不新增路由、UI、公开读写或核心 outbox。

### 证据边界

- 观察只取同一 owner、同一本机 workspace、当前组内精确 activity/attempt，以及原已受理 `send/enqueue` 命令推导的 epoch。原 attempt 的 session、command、native thread、native turn 必须与证据行完全一致。
- 证据行还必须能连回 `harness_dispatches`：同 owner、同 workspace、同 session 与 send command，`authorized_at` 非空，`request_hash`、`brief_hash`、`target_json` 与活动请求一致；会话来源还必须带原 conversation/message。目标节点与位置对得上冻结 target，当前配对版本和 `agent_node` 仍有效。
- 只有该尝试唯一的硬终态（completed/failed/interrupted，且不互相矛盾）才生成 `resultId`。running 或 unknown 不带结果身份。晚到的旧轮、不同 epoch、不同 thread/turn、异 owner/workspace 或失去配对的观察返回不可用，不升格为终态。
- 稳定 `resultId` 只等同已观察终态的身份，不证明原生返回内容。验收、任务完成和产物仍要求独立的最终输出证明：原生消息 ID 与内容 hash、原执行身份、结果 ID 全部复核后，才返回 `WorkActivityResultEvidence.output`。
- 取消只在独立 `readLiveTurn` 证明同一执行仍在运行时才允许发原生命令。持久化的 running 观察本身不放行，同一 session 的 latest turn 也不作为归属证明。中断已确认但没有归属原 interrupt 命令时只显示 `interrupted`，不伪造 `cancelled`。
- 缺少任一端口或核心表/授权列时，共享适配器返回 `core_unavailable` 或 `unverified`；三个业务服务分别落到现有的拒绝边界，不写 review、产物、命令或任务。

### 需要核心追加的最少字段与适配器

1. 最终输出引用：在原 command/thread/turn/epoch 和结果 ID 上保存原生回复消息 ID 与不可变内容 hash（或可直接回读的原始消息），并提供 `readFinalOutput(tx, observed, nativeId?)`；读取时重新认证节点并核对 hash。仅靠终态观察、接收回执或当前会话最新消息不足。
2. 中断归属：在终态证据上追加可选的中断命令/来源（或由 `readLiveTurn` 从认证节点返回同一 turn 的归属），用于区分本活动发出的 interrupt 与自然中断。
3. 不可变产物条目：按结果/消息/turn 保存 native id、类型、文件名和捕获时的原始字节 hash，并提供认证节点按不透明 ID 读取原始条目的 `readSvg(binding)`；读取时重新授权当前共享根和实际字节。
4. 稳定读接口：核心把上述读取收成类型化服务（等价于本适配器的 `observe/readResult/readTurn/readArtifact`），替代本树为独立切片使用的只读 SQL；`work_attempt_evidence` 与 `harness_dispatches` 必须保持服务端只写、追加式和本切片使用的列语义。
5. 阶段 4 的显式执行与返工：整合 C 后从同一 plan 和 outbox 接续。只有 owner 再次明确提交、带稳定操作 ID、预期前驱尝试和冻结交代时才发新命令；前驱未核实终态时不发送，断线只补读原回执。返工保留原来源锚点和前驱，本单不复制 outbox，也不写续跑/返工记录。

### 验证与未完成项

- 新增 8 项合成 SQLite 测试：终态身份在会话推进后仍可读；running/unknown 不放行验收、产物或取消；异 turn/epoch/thread、异 owner/workspace、未授权派发、配对变化和矛盾终态被拒；最终输出与产物条目必须同时匹配执行、结果和消息；中断可读但不伪造取消归属；缺少 C 表或授权列时返回 `core_unavailable` 且不改证据。
- 现有聚焦回归 61 项通过（验收 28、只读活动 8、产物 11、取消 14），连同新增 8 项共 69 项。仅对既有测试夹具补上新的 `output` 身份，并新增“同一终态结果 ID 下最终输出变化需重新确认”的负例；没有放宽既有断言。服务端 `tsc --noEmit` 通过，`git diff --check` 通过。
- 未访问真实正文、配置、附件、生产、浏览器、模型或网络，未安装依赖、未跑全量或 E2E，未动核心、relay 和前端活跃树。现有依赖集中在新临时目录并复用锁文件；OpenSpec CLI 不在现有依赖中，未执行严格校验。
- 4.2–4.4 保持未勾选。真实结果、产物字节、中断归属和产品路由仍待核心端口、认证节点读取和相应产品信号接入；4.1 也仍待真实派发与回归。

## 冻结最终原生结果接入检查点

基于 `f8f88d8`，核心 `f0f7595` 与文档 `93b1c07`，迁移 `20261211070000_work_final_results`。本检查点没有把核心迁移合入活动工作树；核心表在当前分支尚不存在，因此先按边界证据用只读查询适配，待合并后换成核心的类型化读取。

### 接缝与适配器

- 新增 `work-activity-final-result.ts`，按 `attempt_id` 只读 `work_attempt_final_results`，并用与核心相同的 `finalResultId(attemptId, commandId, epoch, nativeTurnId, nativeMessageId, contentHash)` 复算稳定结果身份。表不存在、行不完整、状态不是 completed、文本为空或 hash 非法时返回空。
- `workActivityCoreEvidence.readResult` 现在以同次终态观察和冻结最终行共同成立为前提：owner、workspace、原授权派发、attempt/session/command/native thread/turn/epoch 必须全部吻合。只有观察为 completed 且最终行的 session、command、thread、turn、epoch 与执行身份一致，才返回带 `resultId`、原生消息 ID 和内容 hash 的 `WorkActivityResultEvidence`。完成但没有终稿时返回空，验收保持拒绝。
- 验收、产物继续共用这一读取。产物条目仍由认证配对节点提供不可变 manifest 条目（native id、类型、结果、turn、message、字节 hash），`readSvg` 仍重新读取并校验实际字节；本检查点没有用最终文本冒充产物，也没有引入原生字节或权限证据。
- 取消仍只接受独立 `readLiveTurn` 对同一运行的证明；最终结果和终态观察都不放行中断归属。完成、失败、中断从原命令与终态观察读取，不新增派发、写命令或核心 outbox。

### 只读展示与验收入口

- `GET /api/v1/work-activities/:id` 的尝试补上经上述绑定校验的 `finalResult`：结果 ID、文本、内容 hash、原生消息/turn/thread、来源、观察时间、受控 `native_message` 引用，以及 stored/node/session 可用性。表缺失或绑定不符时为 null，页面保持「结果待核实」。
- 活动页只读显示最终文本、内容 hash 和「可验收」标记；原设备离线时提示结果已保存在服务器。没有新增提交按钮或公开写路由。
- 普通 owner 入口的验证是：owner 通过活动详情拿到 `finalResult.resultId`，再经既有 `recordWorkActivityReview` 和同一 `readResult` 提交审阅。人工验收与显式完成任务继续走各自原服务、原事务和原审批路径，本检查点未改它们的合同。

### 验证与未完成项

- 新增 `work-activity-final-result` 与适配器合成测试共 11 项：冻结最终行可读并出现在 owner 活动详情；无终稿的 completed 不能验收；最终行与 attempt/session/command/thread/turn/epoch 任一不符、状态非 completed、空文本或非法 hash 均拒绝；产物条目必须匹配最终结果、turn 和消息；running/unknown 不放行；授权派发、配对和 C 表缺失的拒绝边界保持。
- 在新建合成 SQLite 上 72 项服务端聚焦测试通过（新增 11 项加既有 61 项），客户端 WorkActivities 5 项通过；服务端与客户端 `tsc --noEmit`、i18n 检查通过。测试需要每次新建合成库，复用旧库会因上一组测试的活动残留导致列表断言失败，不是代码回归。
- 未运行全量、E2E、浏览器、真实 Harness、真实原生字节/权限、生产数据或网络；未访问真实正文、配置、附件，未安装依赖，未改核心、relay、前端活跃树。4.1–4.4 仍未勾选。
- 后续接缝：合并核心迁移后把只读 SQL 换成 `readAttemptFinalResult`/`attempts[].finalResult` 的类型化读取，并补真实 Vendor 重启和产物 bytes/hash/provenance 验收。显式执行与返工仍待从同一 plan 和 outbox 接入；活动验收的真实路由、UI 提交、应用内手册和 4.2–4.4 一并保留待验。

## 本地验收集成分支与 owner 审阅入口

基于 `32e546f` 的执行底座，合并 `93b1c07`（含 `f0f7595`）和活动分支 `ea4fbdd`。本地分支为 `verify/work-activity-acceptance-23`，原活动分支和执行分支均保留，未推送、未合入、未发布。

### 执行底座与真实读取

- `server/prisma/migrations/20261211070000_work_final_results` 已随合并进入真实迁移；`work_activity_final_result` 不再用临时 SQL，改为在活动事务内 typed `tx.workAttemptFinalResult` 读取，并复用核心 `finalResultId`。同一 owner/workspace、attempt/session/command/native thread/turn/epoch、结果 ID 与内容 hash 必须同时吻合。
- `workActivityCoreEvidence` 以同次终态观察和冻结终稿共同放行验收；完成但没有终稿、跨 owner、陈旧尝试、终端缺失或结果 ID 不符都返回拒绝。取消仍要求独立 `readLiveTurn` 证明同一运行，持久化的 running 观察不放行，也不伪造取消归属。
- 产物仍要求认证配对节点提供不可变 manifest 条目和实际字节读取；本检查点没有用最终文本冒充产物。

### 普通 owner 入口

- 新增真实 Express 路由：`POST /api/v1/work-activities/:id/reviews`（Decision）、`POST /api/v1/work-activities/:id/cancel`、`POST /api/v1/work-activities/:id/completion/preview|confirm`、`POST /api/v1/work-activities/:id/completion/proposals/:proposalId/approve|reject`。全部沿用现有 owner 会话、CSRF、本机未绑定工作区限制和 `x-dovun-workspace-id` 校验。
- 默认验收只追加 Decision，禁止空理由打回，不改 Task、命令或尝试；同一操作同内容重放，异内容冲突，同一尝试再次验收被拒。
- 显式完成先预览并校验来源任务、当前 revision、完整子任务 ID/revision 和冻结终稿，再带 previewToken 确认。`owner_confirmation` 在同一命令事务写 Review 和 Task；`proposal` 先生成 Proposal，只有 owner 单独批准后才同时完成任务并写 Review，拒绝时不写 Task 或 Review。审批策略由活动入口选择，不放进冻结 review 内容。
- 活动新发、续跑和返工仍未接入，继续要求走核心同一 plan/outbox，本检查点没有新增发送渠道。

### 已跑命令与结果

- 新建隔离 SQLite 并运行真实 `server/src/db-migrate.ts`，合并迁移（含 `20261211070000_work_final_results`）全部应用成功。
- 同一合成库聚焦运行 `work-activity-review-http`、`work-activity-core-evidence`、`work-activity-artifacts`、`work-activity-review`、`work-activity-cancellation`、`work-activity`、`work-request`、`work-request-migration`、`work-dispatch`、`work-dispatch-boundary`、`harness-sessions`：**10 个文件通过、1 个按设计跳过；161 项通过、1 项跳过、0 失败**。
- 覆盖：有终稿才可审、缺终稿和错误结果 ID 拒绝、跨 owner 拒绝、陈旧/重复/异内容冲突、取消在仅有 persisted running 时拒绝且不排队命令、默认验收不动 Task、owner_confirmation 显式完成、Proposal 待批与批准、Proposal 拒绝、过期 Task revision、CSRF 缺失拒绝。
- 服务端和客户端 `tsc --noEmit` 通过；`client` 的 WorkActivities 与作用域聚焦测试 11/11 通过；`scripts/i18n-check.mjs` 通过；`git diff --check` 通过。
- 未运行全量、浏览器、Hub、真实 Vendor/CLI、真实原生字节或生产数据；未访问正式凭据，未推送、合入或发布。浏览器和 Hub 由其他 Worker 负责。4.1–4.4 仍保持未勾选，等待真实原生与产品验收。

## 4.2 活轮次与受控产物字节检查点

基于 `447b541`，本地分支 `verify/work-activity-acceptance-23`。本检查点只推进本机 owner 入口的活轮次取消和 SVG 产物读取，不重做活动派发、续跑、返工、Hub 首次确认或全量旧基线。

### 活轮次取消

- 新增 `harnessLiveTurnStatus`：只从同一 session epoch、同一原生 turn 的已认证节点快照读取状态；没有当前快照、epoch 或 turn 不一致时返回空。适配器不再把 live 的 completed/failed 归成 `unknown`，自然完成会走原 `TURN_NOT_RUNNING`。
- `POST /work-activities/:id/cancel` 接入该状态。运行中才复用原 Harness interrupt；已自然完成返回不可取消；unknown 保持原状态并拒绝；重复同一 operationId 返回原回执，不补发；任何拒绝都不写 Task、Review 或新命令。
- 中断归属仍按原规则：只有核心能证明 `interruptedByCommandId` 属于本 interrupt 时才显示 `cancelled`；当前协议只到 `interrupted`，不伪造因果归属。真实 Vendor/CLI 的活轮次矩阵仍未运行。

### 受控 SVG 产物

- 新增 `requestHarnessSnapshot`：在数据库事务外唤醒已认证配对节点并等待同 session 的新快照；产物读取使用 `requireFresh`，超时或节点离线返回空，不把缓存当作当前权限。节点写入需要同一 SQLite 写连接，因此读取前不占用事务。
- 新增 `readLiveActivityArtifact` 和 `GET /work-activities/:id/attempts/:attemptId/artifacts/:nativeId?resultId=…`。入口先证明同 owner/workspace、当前活动与最新尝试、已受理命令、终态证据、冻结终稿和结果 ID；再读取当前快照中的同 thread、同结果消息、同 turn 的 SVG。
- 只返回本轮现有受控 `svg` 原生引用、文件名、native ID、内容 hash 和 UTF-8 字节（base64）。读取时重新核对原生 ID（含原始 source 哈希）、文件大小、SVG 安全处理、相对 `.svg` 路径（拒绝绝对路径、协议、反斜杠和 `..`）。文件内容变化返回 `changed`，当前共享根不再发布返回 `permission_revoked`，节点断连/超时返回 `read_failed`，跨消息/跨轮返回 `unverified`，非 SVG、超限或非法路径返回 `unsupported`。不落 artifact reference、Review 或 Task。

### 验证

- 代码检查点为 `0218087`（含 `4ca28a8`）；验收环境 Node v22.17.1，Darwin arm64，本地临时合成 SQLite。
- 新建隔离 SQLite 并运行真实 `server/src/db-migrate.ts`，迁移全部应用。服务端和客户端 `tsc --noEmit` 通过，`i18n-check` 与 `git diff --check` 通过。
- 同一 SHA 的聚焦回归为每个测试文件新建隔离 SQLite 后运行：验收/证据/产物/取消/活产物/owner 路由 79 项，活动 8 项，工作请求 34 项，迁移 4 项，派发 32 项，Harness 会话 10 项，合计 **167 项通过，派发边界 1 项按设计跳过，0 失败**。覆盖：真实 Express owner 入口、CSRF、跨 owner、缺终稿、错误 resultId、运行中取消、自然完成、unknown、重复 operationId 不补发、产物正例、文件变动、共享根撤销、断连、越界路径、跨轮、超限和恶意 native ID。单库混跑会受既有活动测试共享数据影响，本检查点采用每文件新库隔离，未修改其他 Worker 的测试清理。
- 未运行全量、浏览器、Hub、真实供应商账户、真实 Vendor/CLI、正式数据或用户钥匙串；未推送、未合入其他分支、未发布。4.1–4.4 仍未勾选。剩余依赖：真实 Vendor/CLI 的活轮次与产物矩阵、浏览器/Hub Worker 的集成验收、活动新发/续跑/返工通过同一 plan/outbox，以及全量旧基线。
