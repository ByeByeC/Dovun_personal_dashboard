# 阶段 3D／4 工作记录只读转发

沿用阶段 3D 核查回执 `ctx_7eb4e9624d75`，基线为 `ef8d7fbf311d17a1681f013b1266d6e30c1336ba`。下列五个地址接受 owner GET／HEAD。

| 资源 | 路径 |
| --- | --- |
| 工作请求列表 | `/api/v1/work-requests` |
| 工作请求详情 | `/api/v1/work-requests/:id` |
| 工作请求回执 | `/api/v1/work-requests/:id/receipt` |
| 活动列表 | `/api/v1/work-activities` |
| 活动详情 | `/api/v1/work-activities/:id` |

明确未绑定的桌面查询本机原工作区。绑定后使用绑定文件中的地址、设备凭据和 `workspaceId` 访问 Hub。客户端提供工作区标识时须与绑定相符，Hub 再通过已登记设备和已有工作区标识验证。设备 relay 和直登 owner 共用原路由与读模型。缺标识、配置异常、请求范围不符或 Hub 不可用时返回错误。已有副本状态但绑定文件缺失也会拒绝查询。工作记录响应不进入桌面缓存。本机历史记录仍保存在原库。

绑定桌面和设备 relay 拒绝工作记录写入。本机未绑定时保留已有 owner 和 CSRF 入口。Hub 直登 owner 可查询活动，活动写入仍受原有本机限制。外部连接继续经过现有身份认证与用量审计。

## 复审 P1 配置生命周期

基于 `9b4bf57` 和只读复审 `ctx_59ce1520bb90`。桌面 `POST /api/v1/sync/bind` 在现有配对锁内，先持久化 `SyncState('local')`，再发出首次探测。凭据仍只在通过原有认证、协议、本机历史和执行状态检查后写入 `sync-device.json`。建立记录时保留已有同步游标；新记录从未对齐状态开始。工作记录沿用 `WORK_BINDING_INVALID`（409）；Hub 失联沿用 `SYNC_UNAVAILABLE`（502），查询继续使用 Hub 的 `/api/v1/sync/identity` 返回的标识。

| 桌面状态 | 工作记录行为 |
| --- | --- |
| 旧库从未配对，无绑定文件、环境配置和副本状态 | 读取本机记录。 |
| 配对探测中、认证失败或配置写入中断，未得有效配置 | 保留副本状态，拒绝读取本机工作记录。可用原配对入口重试。 |
| 配对成功，文件随后缺失或损坏 | 首次同步前后均拒绝回落本机。 |
| 重配 | 沿用 owner、CSRF 和 Hub 校验。原有效文件仍在时保持凭据替换保护；成功配置后继续查询经核验的 Hub。 |
| 明确解绑 | 这条基线无解绑入口。后续显式解绑必须在同一配对锁内完成旧绑定配置清理，再提交明确的未绑定状态。文件缺失、配置归档、失败或重配中断都不能当作解绑完成。 |

旧版本已经同时丢失文件且未留下副本状态的库缺少可识别证据。配对补丁从本版本受理配对开始持久化证据，已有副本状态的旧库也受保护。

## 合入顺序

1. 以 `ef8d7fb` 的合并路由为底座。`app.ts` 中设备验证和桌面转发须先于 `/api/v1` 身份中间件，`workRequestsRouter` 须位于身份中间件之后。该 router 已挂 `workActivitiesRouter`，阶段 4 的注册位置继续只保留一次。
2. 以 `df12438` 的 `workRecordRoute`、只读 relay 和配对持久化为准。阶段 4 的 `1f51f4e` 增加 `readWorkActivityLegacyHistory`、事务内的 `aiHistory` 读取和 `GET /:id/legacy-history`。由 `workActivitiesRouter` 在 `ownerMiddleware` 之后及 `GET /:id` 之前注册该入口。保留现有 `workRecordRoute` 和对写入的 `localWriteOnly` 设置，阶段 4 原先的整组本机限制会误拒绝 Hub 的五条正常查询。`isLocalWorkHistoryPath` 匹配 `/api/v1/work-activities/:id/legacy-history`，将 GET 和 HEAD 交本机权威检查；设备 relay 白名单维持五条查询。原 Handoff、Run、Orchestration 和 Harness 深链沿用原路由。
3. 独立 authority validator 在合并树复跑合成用例。给两库的同 ID 写入不同内容，核对原五条 GET／HEAD 使用各自权威库。给本机旧历史夹具放一条只存在本机的记录，核对 owner 的 GET／HEAD 成功，缺身份和外部连接被拒，配对桌面、直登 Hub 和设备 relay 均拒绝，且没有请求被发到 Hub。把配对和首次同步拆开验证，检查成功后删合成绑定、重新打开 SQLite、认证失败与配对写入失败，以及重试恢复查询。
4. 保留 `acceptReplicaRelay` 在设备认证之后调用 `markReplicaRequest(req)` 的顺序。普通 owner 认证会把设备 relay 映射到 owner 身份；直登 Hub 和转发的聊天在 Hub 上均无 `activeSyncBinding()`，由同一请求上的 `isReplicaRequest(req)` 识别已验证的转发来源。合成检查在聊天处理前结束，并验证客户端标头无法伪造该身份。合入阶段 3C 时保留这个来源，并保持已绑定的内置助手写入及工作记录 relay POST 禁止。绑定写入待 C 冻结派发、幂等和尝试归属合同后单独验收；客户端回执缓存和作用域留给后继改动。

## 隔离验证

- P1 回归在原 `9b4bf57` 配对实现上复现。首次配对后未执行同步，移除合成绑定文件并重开 SQLite 客户端，工作记录返回了 200。修复后同一回归返回 409，恢复正确的合成绑定后读到 Hub 记录。
- 本次用匹配锁文件的已有依赖和当前 schema 的临时 Prisma Client。为测试进程禁用网络连接与监听，配对、认证、路由、旧历史及聊天来源检查均在进程内使用合成数据。`work-record-relay.test.ts` 9 项、`work-activity.test.ts` 7 项、`application/workspace-relay-chat-stop.test.ts` 10 项、`test-isolation.test.ts` 2 项。服务端类型检查、OpenSpec 严格校验和 `git diff --check` 同步检查。
- 已核对应用内手册。本次沿用现有页面与助手工具，旧历史适配器只有合成路由，正式接口随阶段 4 接线验收。

以下为 `9b4bf57` 的基线验证。

- Node 22.17.1，使用现有依赖、当前 schema 生成的 Prisma 夹具和新建的桌面／Hub SQLite。`work-record-relay.test.ts` 在进程内运行实际 Express `app`，用内存 fetch 投递到合成 Hub。两库同 ID、不同内容，五条 GET／HEAD、配对与直登读值、历史范围、错误绑定、断线、权限与连接审计均通过。两库工作记录及执行行无变化，桌面缓存目录无新增，全部 fetch 留在合成 Hub。
- `work-record-relay.test.ts` 5 项、`work-request.test.ts` 21 项、`work-activity.test.ts` 7 项、`application/workspace-relay-chat-stop.test.ts` 10 项通过。`tsc --noEmit -p server/tsconfig.json`、OpenSpec 严格校验和 `git diff --check` 通过。
- 现有页面和助手工具没有新增入口，应用内手册沿用现有说明。真实 Hub、NodeAgent、模型、浏览器、全量构建和全量测试没有运行。
