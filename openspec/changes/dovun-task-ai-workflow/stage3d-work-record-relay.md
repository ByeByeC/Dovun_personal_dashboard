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

## 合入顺序

1. 以 `ef8d7fb` 的合并路由为底座。`app.ts` 中设备验证和桌面转发须先于 `/api/v1` 身份中间件，`workRequestsRouter` 须位于身份中间件之后。该 router 已挂 `workActivitiesRouter`，阶段 4 的注册位置继续只保留一次。
2. 接入工作记录守卫及只读转发。阶段 3C 可继续改 `application/work-requests.ts` 的写入和回执投影。本切片没有修改该服务；若 `routes/work-requests.ts` 同时增改，合入时保留共享 `workRecordRoute`、既有 owner 守卫及 3C 的参数和回执合同。
3. 阶段 3C 冻结实际派发、幂等命令与尝试归属后单独联调。已绑定环境的创建、发送、附加、升级写入需要各自的权威合同与验收。完整阶段 3／4 任务继续使用现有任务清单。

## 隔离验证

- Node 22.17.1，使用现有依赖、当前 schema 生成的 Prisma 夹具和新建的桌面／Hub SQLite。`work-record-relay.test.ts` 在进程内运行实际 Express `app`，用内存 fetch 投递到合成 Hub。两库同 ID、不同内容，五条 GET／HEAD、配对与直登读值、历史范围、错误绑定、断线、权限与连接审计均通过。两库工作记录及执行行无变化，桌面缓存目录无新增，全部 fetch 留在合成 Hub。
- `work-record-relay.test.ts` 5 项、`work-request.test.ts` 21 项、`work-activity.test.ts` 7 项、`application/workspace-relay-chat-stop.test.ts` 10 项通过。`tsc --noEmit -p server/tsconfig.json`、OpenSpec 严格校验和 `git diff --check` 通过。
- 现有页面和助手工具没有新增入口，应用内手册沿用现有说明。真实 Hub、NodeAgent、模型、浏览器、全量构建和全量测试没有运行。
