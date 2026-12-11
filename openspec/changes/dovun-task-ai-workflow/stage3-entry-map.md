# Stage 3 entry map (first checkpoint)

Baseline handoff checkpoint: `450817b` (stage-2 checkpoint `334c493` + cherry-picked shadow test fix `063ed30`). Working tree clean before this note.

## Smallest safe slice for the next worker

1. Add a `direct-dispatch` application service next to `server/src/application/work-requests.ts`; reuse `createWorkRequest`, `queueHarnessCommand`/`createHarnessSession`, and `attachWorkAttempt`. Do not add a second send path.
2. Resolve an explicit owner Bot intent to one target: user-selected target first, then the source task's verified project binding, then a single available paired target. Ambiguous/offline/unverified/unsupported targets stop before any command.
3. Use a stable client `requestId` plus the existing `WorkRequest` idempotency. Send with a stable Harness `commandId`; attach that command as the request attempt. Replays must return the original request/receipt, not resend.
4. Keep `tracking=direct`: no visible activity, no Task mutation, no stage-4 review/artifact writes. Acceptance stays out of scope.
5. Expose the service only through the owner entry/tool layer; never register it for external MCP connections.

## First acceptance checklist

- [ ] Owner explicit intent with one valid target creates/reuses one frozen direct WorkRequest and one Harness command.
- [ ] Same requestId + same content returns the original request/receipt; different content is rejected; observed command count stays 1.
- [ ] No target / multiple targets / offline node / unverified location / unsupported Harness stops with no HarnessSession or HarnessCommand.
- [ ] External connection cannot call the dispatch entry; existing task scope and Proposal approval remain unchanged.
- [ ] Direct dispatch creates no Task, activity, review, or artifact row; Task status/revision unchanged.
- [ ] Reconnect/unknown receipt is read from the original command and native history; no automatic resend.
- [ ] Low-occupancy focused tests use a fresh absolute `DOVUN_DATA_DIR` and SQLite with sync env cleared.

## Tested at this checkpoint

- `server/src/memory-access/shadow.test.ts` 31/31 with isolated SQLite/data dir after cherry-pick.
- Stage-2 focused set and isolation guard were green at `334c493` (see `test-results/work-execution-core-report.md`).

## Not tested / paused

- No real Harness model call, external HTTP instance, full browser suite, full database suite, install, push, merge, or deployment.
- Full `npm test`, full `npm run build`, and the remaining stage-3 acceptance items above are for the next checkpoint.

### 5.1 旧草稿与未确认发送恢复

- 新记录的发送请求保留原幂等键和请求体，按工作区、助手、会话及浏览器标签页保存。会话建立前用该标签的临时草稿标识。刷新同一标签可接续，当前编辑另存。
- 旧的工作区共享发送记录保留原字节。只有请求体中的助手和非空会话 ID 均吻合，并且在线快照确认该会话归属时才恢复。完成只记录原请求 ID；另一个标签页的新旧版记录都不会被清掉。
- 无工作区、助手或会话归属的旧记录留在原存储，以便原机人工核对。再次发送前先在原对话找结果。旧空草稿及旧附件留在原记录，应用不把它们带进新会话。原会话读取返回 404 时，输入继续留在该会话槽，用户可复制后新建。

旧存储排障时，使用同一系统账号和浏览器配置，原样保留 `dovun.chat.unscopedPending`、`dovun.chat:[scope,"pendingRequestKey"]`、`dovun.chat:[scope,"pendingRequestBody"]` 和该工作区的 `composer:work`、`composer:study` 记录。键里的数组按 JSON 编码。对能够确认归属的旧记录先打开原会话，并按原请求 ID 核对已发送结果。旧空草稿或身份不明的附件须由用户核对后手动取回，原数据无需删除。

### 5.1 浏览器恢复与来源定位

- 浏览器前进、后退和应用内打开任务共用任务编辑器的离开确认。确认保存失败留在原任务，后完成的旧确认对新弹窗无效。规划页的后退及前进记录按任务 ID 恢复所选任务，原任务面板、列表位置和排期视图跟着原历史条目恢复。
- 来源调用通过 `requestChatSource` 提供工作区、会话和原消息 ID。使用现有鉴权端点在线读取，从最新窗起最多往前读 25 页，有 15 秒总时限。只有原消息进入可见视口并真正获得焦点才返回 `opened`。无权限、无消息或无法呈现返回 `unavailable`，超时返回 `timed-out`，来源访问失效、请求替代及页面卸载返回 `cancelled`。活动与直派在集成树接入。

### 工作活动与原聊天回执的 verify 分支

`verify/dovun-navigation-activity-receipts` 从导航提交 `a90118c` 接线。活动页采用 `ddd3cef`、`4da9605`、`06efb46` 和 `f43eae1` 的客户端行为及旧记录入口。活动详情再次读取后核对同一工作区、活动编号、会话和消息编号。活动路由留在原位置，助手聚焦原消息后才确认打开。跨工作区、权限变化和原位置离开时取消请求。

原会话回执采用 `87490f5` 的消息格式。只有回执中的同次尝试及原生证据可以支持已完成状态。旧消息缺少尝试编号时，仅在原请求可唯一核实该次尝试时展示结果。打开 Harness 时在线重读同一回执，再核对原会话 ID、会话世代和会话读取权限。切换界面前通过现有任务离开确认。

活动真实接口和旧任务历史需要阶段 4 的 `93cf419`、`ef8d7fb` 至 `f43eae1` 后端组合，包括绑定变化事件。直派真实事件、尝试和终态证据需要核心截至 `87490f5` 的后端组合。verify 分支的 `work-source-continuity.spec.ts` 用合成的活动、会话及回执响应走真实前端路由，`work-activities.spec.ts` 在组合分支验证真实活动 API。独立浏览器宿主需执行两条路径，并补验同一工作区切换、任务元数据保存失败后的原现场及移动端焦点。5.1、5.2 和 4.4 的整体验收记录仍待完成。

### 正常聊天中的明确派发授权

verify 分支按 `cb42155` 和 `b50027b` 接卡片。方案读取经当前本机拥有者会话，并核对方案编号与操作编号。完整交代来自同一操作编号的原用户消息，目标、工作目录和续接标识来自同一张卡绑定的工具记录。聊天引用版本和真实冻结版本分别展示。冻结版本可通过授权后的工作请求核对。

冻结的方案 GET 只有方案编号、操作编号、状态、有效期和工作请求编号。授权前的实际附件版本及完整字段绑定仍待后端接入。为避免让用户授权无法核对的附件版本，当前卡片对带附件的方案保留待确认。有完整原消息且没有附件的方案可通过拥有者明确点击授权。授权提交前重新读绑定和方案，按工作区及操作编号原子登记本次提交。回执丢失后只重新查询原方案和工作请求。

待确认、已过期、已记录授权和 Harness 已受理各有独立状态。组合验收需在独立浏览器宿主使用真实方案及授权后端，检查旧方案在绑定变更后服务端拒绝，并核对实际授权字段及附件版本相同。合成 GET 和 POST 用例覆盖原聊天提议、授权、拒绝和原回执。
