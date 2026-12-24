# 个人助手授权与交办的转发写入

由变更 `personal-workspace-status-and-hub-delegation` 引入，基线 `2662ef4d`。此前「配对桌面和设备 relay 拒绝工作记录写入」没有例外；现在只有个人助手的两条写入例外，其余入口不变。

| 入口 | 未绑定桌面 | 已绑定桌面 | Hub 直登 |
| --- | --- | --- | --- |
| 交办确认与记事确认（加入收集箱、保存到资料库）`POST /api/v1/work-requests/personal/:seq/authorize` | 本机处理 | 核对本机 owner 会话、CSRF 和工作区标识，用桌面 owner 密钥签名后转发 | 本机处理；转发来的请求在每个分支都先核对签名、两分钟新鲜度和已批准的桌面信任 |
| 交付跟进（回答、追问、重试、结束、打断）`POST /api/v1/work-requests/:id/respond` | 同上 | 同上，签名覆盖交付、版本、动作和正文 | 同上 |
| 工作区授权与撤销 `/api/personal/workspace-grants` | 本机处理 | 普通个人写入，凭同步凭据转发 | 本机处理 |
| 清单活动的创建、派发、尝试、复核等写入 | 本机处理 | 拒绝 | 拒绝 |
| `legacy-history` | 本机读取 | 拒绝 | 拒绝 |

专用入口是 `server/src/routes/hub-personal-deliveries.ts`，与 `hub-work-dispatch-plans` 并列，挂在通用转发中间件和工作记录路由之前。只持同步凭据的设备不能确认执行或跟进：Hub 侧没有签名一律 `HUB_OWNER_CONFIRMATION_REQUIRED`。

Hub 上的交办确认写入待租约派发，由调度器发放租约后执行。交付跟进发起的续派发在同一事务内补租约，否则 `blockedDirectCommands` 会拦住这条没有租约的命令。Hub 以 `HUB_OWNER_TRUST_REQUIRED` 或 `DESKTOP_TRUST_REVOKED` 拒绝桌面时，桌面只重置信任请求标记并保留已登记的密钥；把请求开始时读到的绑定文件写回去会丢掉这次请求里刚生成的密钥，信任永远对不上。

## 证据

- `server/src/work-record-relay.test.ts`：无签名被拒，有签名且信任有效才通过，本机库不产生工作记录，挂载顺序。
- `server/src/assistant-deliveries.test.ts`：Hub 上确认后停在待租约，激活后交付可见，回答与追问可用。
- `e2e/personal-runtime-api.test.mjs`：已绑定桌面的授权与交办只落在 Hub，本机与 Hub 的电脑状态相反时模型只看到 Hub 的状态。
