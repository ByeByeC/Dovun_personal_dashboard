# 工作项 48 修复：Kimi 活跃会话历史读取复用实时连接（2026-12-12）

## 0. 范围与结论

- 授权：主控 `msg_3c8fc4fc61c8` 授权修复工作项 48 实测确认的 Kimi 活跃会话 `/history` 409；只改 Kimi 历史读取必要路径、聚焦回归和报告。
- 工作区：`/Users/byc/orca/workspaces/work-with-agent/dovun-native-events`，分支 `verify/dovun-item48-20261212`。
- 基线：`d24d090`（工作项 48 前一轮报告提交；产品代码在 `1fb3b8c` 前为 `9d45b32`）。
- 修复提交：`209ad63`（产品、测试、本报告主体；**合入所需的产品提交**）；本节 SHA 说明单独随后提交。
- 忙态补验提交：`2acc4c9`（只新增真实忙态探针与报告更新，**不包含产品改动**；与 `209ad63` 是证据追加关系）。
- 结论：修复后，Kimi 2.9.0 合成会话在 runtime 仍持有原生会话时，实际 `POST /history` 返回 200，历史 turn/message 身份归并到实时 command id，终稿不重复；关闭 runtime 后原有 `readKimiTurns` 仍可读。会话忙、并发读取、线程不匹配和关闭状态都有确定性回归。
- 未推送、未合并 PR、未安装或发布；未改登录、权限、全局配置；未触碰 #49 工作区或端口。

## 1. 修复前证据（同一隔离合成会话）

修复前代码（基线 `d24d090` + 前一轮探针）在 Kimi 2.9.0 上稳定返回 409：

```json
{"event":"real-kimi-history","version":"2.9.0",
 "live":{"turn":"completed","turns":[["kimi48-one","completed"],["kimi48-two","completed"]]},
 "history":{"http":409,"code":"HARNESS_READ_UNAVAILABLE","error":"Internal error","messages":0}}
```

证据：`/tmp/item48-verify-20261212/kimi2/test3.log`。

原因：`KimiHarnessRuntime` 持有会话时，产品 history 读取走 harness-library，另起 `kimi acp` 进程执行 `session/load`；Kimi 拒绝第二个进程加载被占用的会话。关闭 runtime 后同一读取成功，说明数据格式本身可读。

## 2. 修复内容（最小边界）

### 2.1 活跃 runtime 复用

`server/src/node-agent/harness-controller.ts` 新增 `readActiveHistory(task)`：

- 仅当 `harness === 'kimi'`、`task.kind === 'history'`、控制器存在活跃 `KimiHarnessRuntime` 和 `binding` 时生效。
- 严格校验 `task.threadId === binding.threadId` 且 `task.cwd === binding.cwd`；不匹配返回 `null`，继续走原有 library fallback。
- 通过同一 ACP 连接调用 `thread/turns/list`（内部就是同进程 `session/load`），再用与 library 相同的 `projectCodexHistory(..., 'kimi')` 投影，返回相同的 `{ view, nextCursor }`。
- 读取期间设置 `historyRead`；命令 lease 在 `processLease` 开始处等待它完成，避免与 prompt/命令共享连接。
- 当前轮 `inProgress` 或已有命令在运行时拒绝读取，错误为“Kimi Code 正在处理当前轮，请稍后再读取历史”；并发读取拒绝“正在读取历史”。
- `parkIfIdle` 在历史读取期间不 park/close；runtime 关闭或线程切换后返回 `null`，恢复原有 library 读取。

`server/src/node-agent/agent.ts` 的 `answerHarnessRead`：

- 仅对 `history + harness==='kimi'` 先在当前 NodeAgent 的活跃 controller 中查找匹配的会话。
- 匹配则使用活跃连接结果；不匹配/已关闭则保持原来的 `readHarnessLibrary` fallback。
- 活跃读取出错时返回错误，不再静默回退到会 409 的第二 CLI 路径。

### 2.2 身份归并保持

服务端 `readHarnessHistory` 原有的 `adoptLiveTurnIdentities(page.view, live)` 未改；修复只是让 Kimi 的 page 能真实返回。实测把 `kimi-turn-1/2` 归并为 `kimi48-one/two`，消息 id 和 `clientCommandId` 都与实时快照一致。

## 3. 回归与真实验证

### 3.1 单元回归（确定性）

新增 `server/src/node-agent/harness-active-history.test.ts`，4 个用例：

| 用例 | 断言 |
| --- | --- |
| 活跃连接读取 | 只调用一次 `thread/turns/list`，返回 turn/消息；不启动第二 CLI |
| 忙 | `inProgress` 或 `work` 存在时拒绝，错误含“正在处理当前轮” |
| 关闭/切换 | runtime 为 null 或 controller stopped 时返回 `null`（library fallback 可用）；不同 thread 不匹配 |
| 并发 | 已有 `historyRead` 时拒绝，错误含“正在读取历史” |

命令：

```sh
cd server
DATABASE_URL='file:/tmp/item48-verify-20261212/kimi-lock/test.db' \
DOVUN_DATA_DIR=/tmp/item48-verify-20261212/runtime-kimi-lock \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx vitest run src/node-agent/harness-active-history.test.ts --reporter=verbose
# exit 0；4 passed
```

证据：`/tmp/item48-verify-20261212/active-history-unit2.log`。

### 3.2 真实 Kimi 修后 `/history`

```sh
cd server
DATABASE_URL='file:/tmp/item48-verify-20261212/kimi3/test.db' \
DOVUN_DATA_DIR=/tmp/item48-verify-20261212/runtime-kimi3 \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
DOVUN_REAL_KIMI_HISTORY=1 \
npx vitest run src/real-vendor-kimi-history.test.ts --reporter=verbose
# exit 0；1 passed；11.2 s
```

结果（`/tmp/item48-verify-20261212/kimi3/test.log`）：

```json
{"event":"real-kimi-history","version":"2.9.0",
 "live":{"turn":"completed","turns":[["kimi48-one","completed"],["kimi48-two","completed"]],
  "one":[["kimi48-one:answer:1","kimi48-one","final_answer","KIMI48_HISTORY_ONE"]],
  "two":[["kimi48-two:answer:1","kimi48-two","final_answer","KIMI48_HISTORY_TWO"]]},
 "history":{"http":200,
  "turns":[["kimi48-one","completed"],["kimi48-two","completed"]],
  "one":[["kimi48-one:answer:1","kimi48-one","KIMI48_HISTORY_ONE"]],
  "two":[["kimi48-two:answer:1","kimi48-two","KIMI48_HISTORY_TWO"]],
  "userOne":[["kimi48-one:user","kimi48-one","kimi48-one"]],
  "userTwo":[["kimi48-two:user","kimi48-two","kimi48-two"]]},
 "paired":{"secondTurnAdopted":true,"secondMessageAdopted":true,"firstTurnAdopted":true,
  "firstMessageAdopted":true,"userTwoHasLiveCommand":true,"userOneHasLiveCommand":true,
  "sameTurnIds":true,"noDuplicateFinals":true}}
```

要点：

- runtime 仍持有时 `/history` HTTP 200，返回同轮 `kimi48-one/two`，不是原生 `kimi-turn-N`。
- 历史终稿 id 与实时快照一致；用户消息带 `clientCommandId`；每个 marker 恰好 1 条终稿。
- 没有新增用户消息或第二轮发送。

### 3.3 真实忙态 HTTP（与在途生成重叠）

新增 `server/src/real-vendor-kimi-busy-history.test.ts`，用一个需要原生权限确认的 shell 工具轮次把 turn 稳定保持在 `inProgress`，再在此时调用产品 `/history`：

```sh
cd server
DATABASE_URL='file:/tmp/item48-verify-20261212/kimi-busy/test.db' \
DOVUN_DATA_DIR=/tmp/item48-verify-20261212/runtime-kimi-busy \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
DOVUN_REAL_KIMI_BUSY=1 \
npx vitest run src/real-vendor-kimi-busy-history.test.ts --reporter=verbose
# exit 0；1 passed；17.3 s
```

结果（`/tmp/item48-verify-20261212/kimi-busy/test.log`）：

```json
{"event":"real-kimi-busy-history","version":"2.9.0",
 "busy":{"turn":{"id":"kimi48b-busy","status":"inProgress"},"approvals":1,
  "http":409,"code":"HARNESS_READ_UNAVAILABLE",
  "error":"Kimi Code 正在处理当前轮，请稍后再读取历史"},
 "approvalDecision":"reject",
 "settled":{"turn":{"id":"kimi48b-busy","status":"completed"},"finals":1,"userEchoes":1,"approvals":0},
 "historyAfter":{"http":200,"finals":1,"users":1,"turnAdopted":true}}
```

- 忙态由 `inProgress` + 1 个悬挂的原生权限请求共同确认，不是猜测的时间窗。
- 此时 `/history` 返回 409，错误文案是可控的“正在处理当前轮”，不再是底层 `Internal error`。
- 拒绝该权限后轮次正常 `completed`，只有 1 条终稿、1 条用户回显，审批清空。
- 结束后 `/history` 恢复 200，turn 归并为 `kimi48b-busy`，终稿/用户消息仍各 1 条。

### 3.4 关闭 runtime 后仍可读

同一真实探针在关闭 runtime 后仍走 library 读取并成功：

```json
{"event":"real-kimi-history-lock","version":"2.9.0",
 "whileLive":"error:Internal error",
 "afterClose":"ok:turns=1:ids=kimi-turn-1",
 "paired":{"turnId":"kimi48-lock-command","clientCommandId":"kimi48-lock-command"}}
```

命令与证据：`/tmp/item48-verify-20261212/kimi-lock-after.log`，exit 0。

- `whileLive` 的 error 是直接调用 library `readKimiTurns`（不经过产品活跃路径）的对照，证明占用事实仍在。
- 关闭后 library 读取仍成功，说明修复没有改变/破坏原有 fallback。
- 产品路径在 runtime 关闭后由 `readActiveHistory` 返回 `null` 自动回退；单元回归覆盖该分支。

### 3.5 聚焦回归与类型检查

```sh
cd server
DATABASE_URL='file:/tmp/item48-verify-20261212/kimi3/test.db' \
DOVUN_DATA_DIR=/tmp/item48-verify-20261212/runtime-kimi3 \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx vitest run src/node-agent/harness-kimi.test.ts \
  src/node-agent/harness-history.test.ts \
  src/node-agent/harness-active-history.test.ts \
  src/harness-sessions.test.ts
# exit 0；4 files / 26 tests passed

cd ..
npx tsc --noEmit -p server/tsconfig.json   # exit 0
git diff --check                           # exit 0
```

证据：`/tmp/item48-verify-20261212/kimi-regression.log`、`/tmp/item48-verify-20261212/tsc-after-fix2.log`。

## 4. 隔离与数据保护

| 项 | 值 |
| --- | --- |
| 数据库 | `/tmp/item48-verify-20261212/kimi3/test.db`（独立迁移，exit 0） |
| 临时数据目录 | `/tmp/item48-verify-20261212/runtime-kimi3` |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0` |
| 端口 | 测试服务 `app.listen(0, '127.0.0.1')`，系统分配回环端口；未占用 3015/5175/4010，未使用 #49 端口 |
| 真实数据 | `~/Library/Application Support/dovun/dovun.db` 352,083,968 B / mtime `1796959232`；`sync-device.json` 171 B / mtime `1792951403`，前后未变 |
| 同步回读 | `sync_state=0`、`sync_devices=0` |
| 登录/全局配置 | 未改；使用现有 Kimi 登录和合成专用会话 |

## 5. 实际写入文件

产品（2）：

- `server/src/node-agent/harness-controller.ts`：新增 `readActiveHistory`、`historyRead` 串行化、`parkIfIdle` 保护。
- `server/src/node-agent/agent.ts`：`answerHarnessRead` 对活跃 Kimi history 优先复用当前 controller，否则回退 library。

测试（2）：

- `server/src/node-agent/harness-active-history.test.ts`（新增，4 个回归）。
- `server/src/real-vendor-kimi-history.test.ts`（修前特征化 409 改为修后 200 + 身份归并断言）。
- `server/src/real-vendor-kimi-busy-history.test.ts`（新增，真实忙态 409 → 结束后 200 的整链验证）。

报告（2）：

- `docs/reports/2026-12-12-item48-kimi-active-history-fix.md`（本文件）。
- `docs/reports/2026-12-12-item48-native-gaps.md`（补充修复链接与状态）。

## 6. 剩余原生验证边界

1. **Kimi 会话忙时的真实 `/history`**：已用真实悬挂原生权限请求稳定制造 `inProgress` 重叠，`/history` 409 的受控文案与结束后 200 的归并均已验证（§3.3）。
2. **Kimi 供应商自然重复/晚到**：仍未观察到，也没有正式触发条件；本轮只验证同进程 `session/load` 回放、忙态拒绝和关闭后 library 读取。
3. **Codex/Claude 自然重复/晚到**：沿用前一轮边界；正常重连/恢复已验，供应商自然重复未验。
4. **Grok/ZCode/DSH 重连重复/晚到**：仍未跑有界真实实验；Grok/ZCode 审批与 OpenCode 回放沿用 #39/#41。
5. **全量**：按要求未跑；修复与验证提交已通知主控，供 #49 集成后跑正式全量。

## 7. 复核命令

```sh
cd /Users/byc/orca/workspaces/work-with-agent/dovun-native-events
git rev-parse --abbrev-ref HEAD   # verify/dovun-item48-20261212
git rev-parse HEAD                # 209ad63 之后的报告微调提交
git log --oneline -3

cd server
DATABASE_URL='file:/tmp/item48-fix-check/test.db' DOVUN_DATA_DIR=/tmp/item48-fix-check/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx vitest run src/node-agent/harness-active-history.test.ts
DATABASE_URL='file:/tmp/item48-fix-check-kimi/test.db' DOVUN_DATA_DIR=/tmp/item48-fix-check-kimi/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 DOVUN_REAL_KIMI_HISTORY=1 \
npx vitest run src/real-vendor-kimi-history.test.ts
DATABASE_URL='file:/tmp/item48-fix-check-busy/test.db' DOVUN_DATA_DIR=/tmp/item48-fix-check-busy/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 DOVUN_REAL_KIMI_BUSY=1 \
npx vitest run src/real-vendor-kimi-busy-history.test.ts
cd ..
npx tsc --noEmit -p server/tsconfig.json
```
