# 工作项 41：Dovun 真实 Harness 重复与晚到事件补验（2026-12-12）

## 0. 范围与结论

- 工作区：`/Users/byc/orca/workspaces/work-with-agent/dovun-native-events`，分支 `dovun-native-events`。
- 基线：`3d280753e8d7734b2907a38b711878047134c861`（`git rev-parse HEAD` 一致；工作区开始时干净）。本轮产品修复与测试提交在本地，未推送、未合并、未发布。
- 本轮做了两件事：
  1. 用真实 OpenCode `v2.4.1` 隔离服务 + 本机回环代理 + 正常 NodeAgent 入口，补了**重复提示词、重复/晚到真实事件、断线重连、执行器重启后历史回读、旧终态注入**六类边界；每类都保留原生事件 id、`durable.seq`、session/turn 和最终消息关联。
  2. 由最后一项暴露的产品边界做了最小修复：OpenCode 运行时按原生 `durable.seq` 丢弃重复/过期帧，避免旧终态结束新轮。新增一条确定性单测，去掉保护时该测试失败，加回后通过。
- Codex 真实重复/晚到本轮**没有跑成**：本机 Codex `0.172.0` 的 ChatGPT 账号拒绝当前配置模型（`gpt-6.3-astra`），已隔离复现并保留退出码与原始错误（见 §6），因此不写成已完成。
- Grok/ZCode 未占用（按要求避免与原生审批 Worker 冲突）；其余 Harness 的重复/晚到仍为合约级证据，未在本轮升级为真实证据。
- 未修改真实安装数据、真实登录、全局配置和同步绑定；测试使用独立 SQLite、临时 `DOVUN_DATA_DIR`、独立 OpenCode DB/state 和 3515/4410 端口。

## 1. 与源报告的关系

`#36` 报告（`/tmp/item36-redtriage-20261212-111134/REPORT.md`）的 I 组把「Kimi 历史 reload 后同文本出现 2 次」归为供应商重复/晚到事件，并明确当时没有 trace、无法定性。`docs/reports/2026-12-11-item23-targeted-native.md` Round 14 已有一条代理重放：把真实 `session.execution.succeeded` 延迟 1.2 s 再写一次，结果 turn 仍为 `completed`、文本 `REPLAY_OK`、原生消息 `3->3`、回执 `accepted`，并明确标注「proxy replay of a real event, not a vendor natural duplicate」。本轮沿用并扩展这条线：

- Round 14 只重放了一个真实终态帧，没有重复提示词、没有同 id 帧计数、没有断线重连的 turn 关联、没有执行器重启后的历史回读。
- 本轮把「重复提示词（供应商幂等）」「同 id 重复/晚到帧」「真实文本帧晚于终态」「传输断线重连」「重启后历史回读」「旧终态跨轮注入」分开测量，并给出每项的原生 id/seq 与产品侧帧计数。
- 边界标注沿用三类：**供应商自然产生**、**真实事件经本地回放**、**合成合约**。本轮没有观察到供应商自然重复；所有重复/晚到都来自本地回放或注入，不能当作供应商自然行为。

## 2. 边界分类（本轮实际证据属于哪一类）

| 路径 | 本轮性质 | 说明 |
| --- | --- | --- |
| 重复原生 `prompt`（同一 `msg_` id，运行中再 POST） | 供应商自然幂等 | 重复请求由测试/客户端重试触发，去重由 OpenCode 自己完成；没有代理改写事件 |
| 重复/晚到 `session.text.ended`、`session.execution.succeeded` | 真实事件，本地回放 | 代理逐帧转发，再按原字节写第二/第三次；事件 id 相同、`durable.seq` 相同 |
| 文本帧晚于终态（`succeeded` 先到、`text.ended` 后到） | 真实事件，本地重排 | 仅由代理延迟/重排；供应商 `durable.seq` 顺序是 text(20) < succeeded(23) |
| 运行中断开 SSE 再重连 | 真实传输丢失，产品重连路径 | 代理销毁连接；后续事件仍是供应商真实事件，恢复走产品 `adoptForeignTurn` |
| 执行器重启 + 历史回读 | 供应商自然历史 | 走原生 `/api/session/{id}/message` 分页和产品 `/history` |
| 旧终态在新轮中再次到达 | 真实事件，本地注入 | 旧帧是真的，注入时机是合成的；供应商顺序不会这样发 |
| 合约/单测（含新增 seq 回归） | 合成合约 | stub 服务模拟事件顺序，不是真实端 |

## 3. 隔离环境与数据保护

- 依赖：工作区原来没有 `node_modules`，按 `package-lock.json` 执行 `npm ci --no-audit --no-fund`，退出 0（975 包）。
- Prisma：`npm run prisma:generate -w server` 退出 0；每个隔离库执行 `npm run db:migrate -w server` 退出 0。
- 每个验证批次单独目录（示例 `/tmp/item41-verify-132504`）：
  - `DATABASE_URL=file:/tmp/item41-verify-.../test.db`
  - `DOVUN_DATA_DIR=/tmp/item41-verify-.../runtime`
  - `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0`
  - OpenCode：`OPENCODE_DB=<out>/opencode-duplicate/data/opencode.db`、`OPENCODE_STATE_DIR=<out>/.../state`、`OPENCODE_DATA_DIR=<out>/.../data`，服务监听 `127.0.0.1:3515`。
- 服务/代理端口：`3515`（OpenCode 隔离服务）、`4410`（测试专属回环 HTTP 代理）；运行前后均核对未被其他进程占用。未使用 4789/4790（源报告 Round 14 端口），也未占用 Orca 自身的 OpenCode ACP 进程。
- 同步绑定：测试开始和结束都断言 `activeSyncBinding() === null`、`readSyncBinding() === null`（结果见 §4 `isolation`）。
- 真实安装数据：`~/Library/Application Support/dovun/dovun.db` 与 `sync-device.json` 在运行前后大小/mtime 不变（db 仍为 12 月 11 日、sync-device 仍为 10 月 26 日）；未读取或改动真实绑定 `wwa.cby.red`。
- 测试进程清理后，`3515`/`4410` 无监听、无 `oc41`/测试 `opencode serve` 残留进程。

## 4. 尝试命令、退出码与逐项结果

### 4.1 真实 OpenCode 重复/晚到用例

```sh
cd server
DATABASE_URL="file:/tmp/item41-verify-132504/test.db" \
DOVUN_DATA_DIR=/tmp/item41-verify-132504/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
DOVUN_ITEM41_OUTPUT=/tmp/item41-verify-132504 \
DOVUN_REAL_OPENCODE_DUPLICATE=1 \
npx vitest run src/real-vendor-opencode-duplicate.test.ts
```

退出码 `0`；`1 passed`，测试耗时约 37.4 s（含 6 轮真实模型调用、2 次执行器重启）。

| # | 场景 | 结果（实测） | 关键原生证据 |
| --- | --- | --- | --- |
| A | 同一原生 prompt id 在运行中重复 POST | `duplicatePostStatus=200`；回执 `accepted`；原生用户消息 1 条、助手终稿 1 条；`execution.started/succeeded` 各 1 帧 | started `evt_268b66405001a0GC1gFxJyUkiE` seq 2；succeeded `evt_268b672b5001qP4XN7asPbQBsQ` seq 13 |
| B | 真实 `text.ended` 与 `succeeded` 各重复写 2 次（立即 + 0.6/1.2 s 晚到） | 产品终稿 1 条、完成轮 1 次；原生消息 `3->6`；同 id 帧出现 3 次 | succeeded `evt_268b68589001ZXZirdp0xzpJds` seq 23 ×3（原帧 + 2 次回放） |
| C | 真实 `text.ended` 延迟到真实 `succeeded` 之后 0.9 s | 轮状态 `completed`；正文经 delta 可见；但助手消息保持 `streaming=true`，没有终稿消息帧（见 §7） | `session.execution.succeeded` 仍只 1 帧；text 帧 `seq 30` 晚于终态 |
| D | 运行中销毁 SSE 连接一次 | 回执 `accepted`；同一 command 轮完成；终稿 1 条；原生回显 1 条；新建 SSE 连接 1 条（总 2 条） | `execution.started/succeeded` 各 1 帧；`newSseConnections=1` |
| E | 杀掉 NodeAgent 后重启 + `POST /history` | 同一原生 thread（`ses_d97499e65ffeuox2MS3zCGmdd9`）；先前 4 个终稿各 1；新发送 1 次完成 | `restartHistory.sameThread=true`，`restartSend.executionStarted=1` |
| F | 在新轮运行中注入上一轮真实 `succeeded`（真实帧、合成时机） | 修复前：新轮被提前标 `completed`、终稿 0（见 §5）；修复后：旧帧被丢弃，新轮正常完成、终稿 1 | 注入帧 `evt_268b672b5001qP4XN7asPbQBsQ` seq 13 < 当前轮已见 seq |

产品侧帧计数（全部为 6 个 command）：

```json
"product": {
  "started":   [{"dup":1},{"replay":1},{"late":1},{"reconnect":1},{"restart":1},{"stale":1}],
  "completed": [{"dup":1},{"replay":1},{"late":1},{"reconnect":1},{"restart":1},{"stale":1}],
  "finalMessages": [
    {"token":"DUP_SEND_OK","messages":1},
    {"token":"REPLAY_LATE_OK","messages":1},
    {"token":"LATE_TEXT_OK","messages":0},
    {"token":"RECONNECT_OK","messages":1},
    {"token":"RESTART_OK","messages":1},
    {"token":"STALE_BOUNDARY_OK","messages":1}
  ]
}
```

原生历史回读（`/api/session/{id}/message?limit=2` 小页游标遍历）：18 条、18 个唯一 id、6 个用户轮、6 个助手终稿、时间倒序单调、6 个 token 各 1 次；`executions=6`（重复 prompt 没有产生第 7 次执行）：

```json
"nativeHistory": {"rows":18,"uniqueIds":18,"users":6,"assistants":6,"executions":6,
 "orderDescending":true,
 "tokensOnce":[{"token":"DUP_SEND_OK","rows":1},{"token":"REPLAY_LATE_OK","rows":1},{"token":"LATE_TEXT_OK","rows":1},
  {"token":"RECONNECT_OK","rows":1},{"token":"RESTART_OK","rows":1},{"token":"STALE_BOUNDARY_OK","rows":1}]}
```

隔离断言（同一测试输出）：

```json
"isolation": {"database":"file:/tmp/item41-verify-132504/test.db",
 "dataDir":"/tmp/item41-verify-132504/runtime","syncBinding":null,"storedBinding":null}
```

### 4.2 产品修复回归

```sh
cd server
DATABASE_URL=... DOVUN_DATA_DIR=... DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx vitest run src/node-agent/harness-opencode.test.ts src/harness-sessions.test.ts src/final-result-node-process.test.ts
```

退出码 `0`；3 个文件 30 个测试全部通过（含新增回归 1 条）。新增回归在去掉保护时：

```sh
npx vitest run src/node-agent/harness-opencode.test.ts -t 'ignores a replayed older terminal frame'
# 1 failed | 11 skipped；断言 answers 期望 1 实得 0
```

### 4.3 构建与静态检查

```sh
npm run build -w server    # tsc，退出 0
git diff --check           # 退出 0
npx tsc --noEmit -p server/tsconfig.json  # 退出 0
```

## 5. 产品修复：OpenCode 运行时按原生 durable seq 丢弃重复/过期帧

**问题（只在本轮的回放/注入路径可复现）**：`OpenCodeHarnessRuntime.receive` 收到 `session.execution.succeeded` 时直接把**当前** `this.turn` 置完成，不核对这个终态帧属于哪次执行。供应商真实顺序下 `durable.seq` 单调，不会出现旧终态晚到；但只要出现重复/晚到的真实帧（本轮用代理重放，跨轮注入），新轮会被提前标完成、后续真实正文被丢弃。修复前实测：产品 `productTurn=completed`、`productFinal=0`、时间线为 `inProgress → user → completed`（没有助手消息）。

**最小修复**（`server/src/node-agent/harness-opencode.ts`）：记录每个原生 session 已见的 `durable.seq`，在处理任何状态帧前丢弃 `seq <= lastSeq` 的帧；新建 thread 或 resume 到不同 thread 时重置计数。OpenCode 的 delta/usage 帧没有 `durable`，不受影响；`pendingEvents` 缓冲在 replay 时按原顺序过同一道检查。

**回归**：
- `server/test/stub-opencode-service.mjs` 像真实服务一样给状态帧加单调 `durable.seq`，并新增开关 `HARNESS_TEST_OPENCODE_STALE_TERMINAL=1` 在新轮开始时重发上一轮**同一终态帧**。
- `server/src/node-agent/harness-opencode.test.ts` 新增：第二轮只能有 1 个 `turn/completed`，且助手终稿恰好 1 条；去掉 seq 保护时该测试失败（0 条终稿），加回后通过。
- 真实回归：§4.1 的 F 项修复后 `productFinal=1`，其余 A–E 与 6 次原生执行计数不变。

## 6. Codex 真实边界：本轮被账号/模型策略阻断

尝试用隔离 `CODEX_HOME`（临时目录内复制现有 `auth.json`，权限 0600；只放最小配置；跑完删除）执行一次真实 Codex 轮：

```sh
CODEX_HOME=<tmp> codex exec --skip-git-repo-check --json \
  "Reply with the exact token CODEX41_PROBE_OK and nothing else."
# exit=1
{"type":"item.completed","item":{"type":"error","message":"Model metadata for `gpt-6.3-astra` not found. ..."}}
{"type":"error","message":"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."}
{"type":"turn.failed","error":{"message":"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."}}
```

同时 `codex --version` 为 `codex-cli 0.172.0`；`auth.json` 的 `auth_mode=chatgpt`、无 API key。更换 `gpt-5.1-codex` 也得到同一条「not supported when using Codex with a ChatGPT account」。因此本轮无法建立 Codex 的真实重复/晚到边界，也没有为 Codex 写产品改动；该边界仍为**未验证**，不能沿用旧的 Codex 真实结论。原始输出保留在 `<out>/codex-boundary.log`（不含凭据）。

## 7. 观测到的其它边界与未完成项

1. **文本帧晚于终态**（真实帧、本地重排）：产品把轮标完成，正文经 delta 仍可见，但助手消息停在 `streaming=true`，没有 `item/completed` 终稿帧；执行器重启后的历史回读会把它修正为终稿 1 条。供应商 `durable.seq` 顺序不会自然出现该时序，本轮未改产品；若后续要覆盖，需要在终态前后做短宽限缓冲或按原生 turn 归属重排，属于行为设计变更。
2. **供应商自然重复未观察到**：OpenCode `durable.seq` 在所有观测中单调，SSE 重连只收新事件；本轮所有重复/晚到都是本地回放或注入。因此不能把本轮结果表述为「供应商会自然重复」。
3. **Codex 未验证**（§6）；Grok/ZCode/DSH/Kimi/Claude 的重复/晚到仍是合约级，未在真实端补验。
4. **未跑全量**：按要求完整 `test:all` 由后续独立任务在集成候选跑一次；本轮只跑受影响的 OpenCode 运行时、Harness 会话和 final-result 用例。
5. **delta 帧重放风险未处理**：真实 delta 没有 `durable.seq`；若把旧 delta 注入新轮会生成旧 `assistantMessageID#ordinal` 的消息。供应商不会重放 delta，本轮未改，记录为回放边界。

## 8. 实际写入的文件与提交

- 新增测试：`server/src/real-vendor-opencode-duplicate.test.ts`
- 修改产品：`server/src/node-agent/harness-opencode.ts`（durable seq 保护）
- 修改测试夹具：`server/test/stub-opencode-service.mjs`（真实服务式 `durable.seq` + 旧终态重发开关）
- 修改合约测试：`server/src/node-agent/harness-opencode.test.ts`（新增 1 条回归）
- 新增报告：`docs/reports/2026-12-12-item41-duplicate-late-events.md`（本文件）
- 提交：产品修复、夹具、合约回归、真实用例与本报告的主体提交为 `ed7bdb3473dff0a27bc3bd8895eb13d3ad8c839f`；本节 SHA 说明单独随后提交，未推送、未合并。
- 基线：`3d280753e8d7734b2907a38b711878047134c861`。
- 测试产物（仓库外，保留供复核）：
  - `/tmp/item41-verify-132504/test.log`（真实用例完整输出，含上述 JSON）
  - `/tmp/item41-verify-132504/regression.log`（30 个回归测试）
  - `/tmp/item41-verify-132504/opencode-duplicate/serve.log`（隔离 OpenCode 服务日志）
  - `/tmp/item41-verify-132504/opencode-duplicate/sse-frames.jsonl`（代理逐帧记录：原生 id、type、durable seq、session、是否注入）
  - `/tmp/item41-verify-132504/opencode-duplicate/sse-actions.jsonl`（回放/延迟/丢弃/注入动作时间）
  - `/tmp/item41-verify-132504/opencode-duplicate/sse-streams.jsonl`（SSE 连接建立）
  - `/tmp/item41-verify-132504/opencode-duplicate/proxy-requests.jsonl`
  - `/tmp/item41-verify-132504/codex-boundary.log`
  - `/tmp/item41-verify-132504/migrate.log`

## 9. 复核命令（从工作区根目录）

```sh
git rev-parse HEAD
cd server
DATABASE_URL="file:/tmp/item41-check/test.db" DOVUN_DATA_DIR=/tmp/item41-check/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
  npm run db:migrate
DATABASE_URL="file:/tmp/item41-check/test.db" DOVUN_DATA_DIR=/tmp/item41-check/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
  npx vitest run src/node-agent/harness-opencode.test.ts src/harness-sessions.test.ts src/final-result-node-process.test.ts
DATABASE_URL="file:/tmp/item41-check/test.db" DOVUN_DATA_DIR=/tmp/item41-check/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
DOVUN_ITEM41_OUTPUT=/tmp/item41-check DOVUN_REAL_OPENCODE_DUPLICATE=1 \
  npx vitest run src/real-vendor-opencode-duplicate.test.ts
```

真实用例要求 `3515`、`4410` 空闲；每次使用全新的输出目录（OpenCode prompt id 在原生库内幂等，命令 id 也按运行前缀隔离）。
