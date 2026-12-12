# 工作项 48：Dovun 原生缺口补齐（Codex / Kimi / Claude，2026-12-12）

## 0. 范围与结论

- 工作项：48。继续工作项 23 的 Harness 收尾，只补尚可验证的原生执行场景；不改产品代码，不推动登录、账号、全局模型/权限或日常真实会话。
- 工作区：`/Users/byc/orca/workspaces/work-with-agent/dovun-native-events`。
- 基线：从 `9d45b32`（工作项 47 报告提交；产品代码 `2b6183b`）新建本地验证分支 `verify/dovun-item48-20261212`；原分支 `dovun-native-events` 保留在 `91a5ff7`，未动。
- 本轮探针与本报告主体提交：`1fb3b8c`（只新增四个隔离探针与本报告；产品代码零改动；未推送、未合并、未安装或发布）；本节 SHA 说明单独随后提交。
- 本轮只新增隔离探针与报告，产品代码零改动；未推送、未合并 PR、未安装或发布。
- 结论：
  1. **Codex 0.172.0 用实际可用的 `gpt-6.2-sol` 跑通**：SSE 断线重连同一原生 turn、只出现一次终态、重复指令不产生第二个原生 turn；执行器重启后同一 thread 的历史仍只有 1 条终稿、1 条用户回显。
  2. **Kimi 2.9.0 的真实产品缺口已被主控授权修复**：修复前活跃 Kimi 会话被 `KimiHarnessRuntime` 持有时，产品 `/history` 另起 `kimi acp` 进程执行 `session/load`，稳定返回 `HARNESS_READ_UNAVAILABLE`（409，底层 `Internal error`）；关闭 runtime 后同一读取成功。修复后活跃会话复用当前 Kimi ACP 连接，`/history` 返回 200 并保留 `adoptLiveTurnIdentities` 的 command id/message id/`clientCommandId` 归并；忙、并发、线程不匹配和关闭状态都有回归。详见 `docs/reports/2026-12-12-item48-kimi-active-history-fix.md`。
  3. **Claude Code 2.1.345**：执行器重启后 `--resume` 同一原生会话，实时快照与 `/history` 都只有 1 条终稿、1 条用户消息，未观察到恢复重复。
  4. 供应商**自然**重复/晚到仍未观察到，也没有可用正式触发条件；本轮不把本地回放或 stub 报成供应商自然事件。

## 1. 已读报告与复用边界

先读了候选中的以下报告和既有专用探针，不重复已证实的矩阵：

| 来源 | 已证实内容 | 本轮如何使用 |
| --- | --- | --- |
| `docs/reports/2026-12-12-item41-duplicate-late-events.md` | OpenCode 2.4.1 真实帧回放（重复提示词、重复/晚到终态、断线重连、重启历史、旧终态注入） | 复用其边界分类和 `durable.seq` 结论；本轮不再跑 OpenCode |
| `docs/reports/2026-12-12-item39-grok-zcode-native-approval.md` | Grok 1.0.50 / ZCode 4.2.0 真实原生工具审批 accept/decline | 复用审批结论；本轮不再跑 Grok/ZCode 审批 |
| `docs/reports/2026-12-12-item42-integrated-acceptance.md` | 四路集成本地验收、真实 ZCode/Grok 审批、OpenCode 重复/晚到复验 | 复用“真实原生 vs 合约/回放”边界表；不重跑全量 |
| `docs/reports/2026-12-12-item47-integrated-acceptance.md` | 上传续传与手机排期横幅合入候选 | 只借用基线和验收候选，不涉及本轮 Harness 场景 |
| `server/src/real-vendor-opencode-duplicate.test.ts`、`real-vendor-zgdk.test.ts`、`real-vendor-targeted.test.ts`、`real-vendor-kimi-ops2.test.ts` | 既有真实探针的隔离方式与断言方式 | 复用了临时 SQLite/临时数据目录/OS 分配回环端口的做法 |

## 2. Codex 可用模型：先查官方目录，不再试不支持项

本机 `codex --version` = `codex-cli 0.172.0`；`~/.codex/config.toml` 的默认 `model = "gpt-6.3-astra"`。用已装 CLI 的官方目录查询：

```sh
codex debug models > /tmp/item48-verify-20261212/codex-models.json   # exit 0
```

目录共 12 项，`priority` 顺序前两项是：

```text
gpt-6.2-sol    | GPT-6.2-Sol  | visible | priority 1
gpt-6.2-astra  | GPT-6.2-Astra| visible | priority 2
```

**`gpt-6.3-astra` 不在该 CLI 的目录里**，这解释了工作项 41 的 `Model metadata ... not found` 和工作项 42 的“不支持”不是账号授权问题。`gpt-5.1-codex` 也不在当前目录。本轮选择目录中 `priority=1`、`supported_in_api=true` 的 `gpt-6.2-sol`，用一次真实 `codex exec` 验证：

```sh
codex exec --ephemeral --skip-git-repo-check -m gpt-6.2-sol --json \
  'Reply with the exact token CODEX48_MODEL_OK and nothing else.'
# exit 0，输出 agent_message = CODEX48_MODEL_OK
```

Dovun 的 Codex app-server 不读 `-m`，也不允许本轮改全局模型。因此用**仅本进程生效的包装脚本**注入 `-c model="gpt-6.2-sol"`（以及低推理档，避免长提示词在 high 档长时间无输出）：

```sh
# /tmp/item48-verify-20261212/codex-gpt-6.2-sol.sh
#!/bin/zsh
exec /Users/byc/.volta/bin/codex -c 'model="gpt-6.2-sol"' -c 'model_reasoning_effort="low"' "$@"
```

通过 `DOVUN_CODEX_BIN` 只影响本轮 NodeAgent 子进程；`~/.codex/config.toml` 未改，登录未改，未复制或打印凭据。

## 3. 隔离环境与数据保护

| 项 | 值 |
| --- | --- |
| 数据库 | `/tmp/item48-verify-20261212/{codex2,kimi2,kimi-lock,claude}/test.db`，各自独立迁移（`npm run db:migrate -w server`，exit 0） |
| 临时数据目录 | `/tmp/item48-verify-20261212/runtime-{codex2,kimi2,claude}` |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0` |
| 端口 | 四个探针都用 `app.listen(0, '127.0.0.1')`，由系统分配回环端口；未占用 3015/5175/4010，也未使用固定探针端口 |
| 真实数据 | `~/Library/Application Support/dovun/dovun.db` 352,083,968 B、mtime `1796959232`；`sync-device.json` 171 B、mtime `1792951403`，运行前后 `diff` 为空 |
| 同步回读 | 四个隔离库均 `sync_state=0`、`sync_devices=0`；临时目录无 `sync-device.json` |
| 登录/全局配置 | 未改登录、未换账号、未复制/打印凭据；未改 `~/.codex/config.toml`、Kimi/Claude 全局配置或权限 |
| 入口 | 全部通过真实 NodeAgent + 会话 HTTP API / 真实 ACP，不接入日常会话 |

## 4. Codex：正常重连、终态与同轮去重（真实，exit 0）

### 4.1 命令

```sh
cd server
DATABASE_URL='file:/tmp/item48-verify-20261212/codex2/test.db' \
DOVUN_DATA_DIR=/tmp/item48-verify-20261212/runtime-codex2 \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
DOVUN_REAL_CODEX_RECONNECT=1 \
DOVUN_CODEX_BIN=/tmp/item48-verify-20261212/codex-gpt-6.2-sol.sh \
npx vitest run src/real-vendor-codex-reconnect.test.ts --reporter=verbose
# exit 0；1 passed；190.0 s
```

### 4.2 结果（原始 JSON 见 `/tmp/item48-verify-20261212/codex2/test.log`）

| 场景 | 实测 | 证据 |
| --- | --- | --- |
| SSE 断线重连 | 第一条连接在 turn `inProgress` 时主动断开；第二条连接收到同一 turn id，并等到 `completed` | `firstTurnIds`/`secondTurnIds` 均为 `01a26a9b-b29e-7bb2-a239-5c1b27c59b74`；`firstSawInProgress=true`；`secondCompleted` 同一 id |
| 终态 | 产品 `turn=completed`，终稿 `CODEX48_RECONNECT_OK CODEX48_RECONNECT_OK` 恰好 1 条 | `tokenFinals=1`；`native` 中该 token 的 turn 数 = 1 |
| 同轮去重 | 同一 `commandId`/同一正文在完成后再次 POST：HTTP 200，原回执保持 `accepted`，原生仍 1 个 turn、1 条用户回显 | `native.before={turns:1,echoes:1}`；`native.after` 相同 |
| 执行器重启 | NodeAgent 重启、epoch `1→2`、thread 不变；`/history` 终稿 1、用户回显 1 | `sameThreadAfterRestart=true`；`historyTokenFinals=1`；`historyUserEchoes=1` |
| 产品消息唯一性 | 快照消息 id 无重复 | `uniqueIds=true` |

这条用例覆盖的是**正常重连 + 终态 + 同一 command 的同轮幂等**；Codex app-server 没有向客户端暴露“重放/延迟某一帧”的正式开关，因此没有把本地注入说成供应商自然重复。

## 5. Kimi：真实历史恢复与实时快照关联（发现真实缺口）

### 5.1 产品端路径：活跃会话下 `/history` 稳定 409

命令：

```sh
cd server
DATABASE_URL='file:/tmp/item48-verify-20261212/kimi2/test.db' \
DOVUN_DATA_DIR=/tmp/item48-verify-20261212/runtime-kimi2 \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
DOVUN_REAL_KIMI_HISTORY=1 \
npx vitest run src/real-vendor-kimi-history.test.ts --reporter=verbose
# exit 0；1 passed；13.4 s
```

结果（`/tmp/item48-verify-20261212/kimi2/test3.log`）：

```json
{"event":"real-kimi-history","version":"2.9.0",
 "live":{"turn":"completed","turns":[["kimi48-one","completed"],["kimi48-two","completed"]],
 "one":[["kimi48-one:answer:1","kimi48-one","final_answer","KIMI48_HISTORY_ONE"]],
 "two":[["kimi48-two:answer:1","kimi48-two","final_answer","KIMI48_HISTORY_TWO"]]},
 "history":{"http":409,"code":"HARNESS_READ_UNAVAILABLE","error":"Internal error","messages":0}}
```

- 两个真实 Kimi 轮均完成，实时快照中的 turn id 就是 command id，用户消息带 `clientCommandId`。
- `POST /history` 在会话仍在活跃 runtime 中时返回 409 `HARNESS_READ_UNAVAILABLE`，没有返回历史页；因此**产品路径下无法把真实历史恢复与实时快照关联**。

### 5.2 原因与数据层可关联性（真实，exit 0）

命令：

```sh
cd server
DATABASE_URL='file:/tmp/item48-verify-20261212/kimi-lock/test.db' \
DOVUN_DATA_DIR=/tmp/item48-verify-20261212/runtime-kimi-lock \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
DOVUN_REAL_KIMI_HISTORY_LOCK=1 \
npx vitest run src/real-vendor-kimi-history-lock.test.ts --reporter=verbose
# exit 0；1 passed；6.8 s
```

结果（`/tmp/item48-verify-20261212/kimi-lock/test2.log`）：

```json
{"event":"real-kimi-history-lock","version":"2.9.0",
 "liveTurnStatus":"completed",
 "sameProcess":{"turns":[["kimi-turn-1","completed"]]},
 "whileLive":"error:Internal error",
 "afterClose":"ok:turns=1:ids=kimi-turn-1",
 "paired":{"turnId":"kimi48-lock-command",
  "messageIds":["kimi48-lock-command:user","kimi48-lock-command:thought:0","kimi48-lock-command:answer:1"],
  "clientCommandId":"kimi48-lock-command"}}
```

- 同一 ACP 进程内 `thread/turns/list` 的 `session/load` 回放成功，得到 `kimi-turn-1`（completed）。
- `adoptLiveTurnIdentities` 用实时快照的尾部轮次配对后，把历史 turn id 改为 `kimi48-lock-command`，消息 id 改为实时侧 id，并给用户消息补上 `clientCommandId`。
- 关闭 runtime 后，另一 `kimi acp` 进程的 `readKimiTurns` 同一会话读取成功；持有期间失败。
- 结论：**数据层具备关联能力；缺口在产品的 history 读取路径**——它对活跃 Kimi 会话另起 CLI 进程，而 Kimi 2.9.0 会把该会话视为占用/不可并发 load。NodeAgent 只把底层错误归一成 `Internal error`，HTTP 层再变成 409。

### 5.3 已回主控的最小修复边界

已发送 `orca orchestration send --type escalation`（`msg_4e2fa0f4c5fe`）：

- 仅对 `harness === 'kimi'` 且存在活跃 `KimiHarnessRuntime` 的 history 读取，复用当前 runtime 的连接（`thread/turns/list` 本身就在同进程执行 `session/load`），或让 harness-library 在读取前检测活跃 runtime。
- 不改其他 Harness、不改登录/权限；如果活跃 runtime 不可用，仍走现有“另起 CLI”的保守路径。
- 本任务按“只写隔离探针、不动产品代码”的约束**未实施修复**；是否授权修复由主控决定。

## 6. Claude：执行器重启后的自然恢复回放（真实，exit 0）

命令：

```sh
cd server
DATABASE_URL='file:/tmp/item48-verify-20261212/claude/test.db' \
DOVUN_DATA_DIR=/tmp/item48-verify-20261212/runtime-claude \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
DOVUN_REAL_CLAUDE_RECOVERY=1 \
npx vitest run src/real-vendor-claude-recovery.test.ts --reporter=verbose
# exit 0；1 passed；127.6 s
```

结果（`/tmp/item48-verify-20261212/claude/test2.log`）：

```json
{"event":"real-claude-recovery","version":"2.1.345",
 "live":{"turn":"completed","finals":1,"users":1,"uniqueIds":true},
 "recovered":{"epoch":2,"threadId":"e989efa2-...","turn":"completed","finals":1,"users":1},
 "history":{"finals":1,"users":1,
  "messages":[["6fca...","6fca...","user",null,"Reply with CLAUDE48_RECOVERY_OK and nothing else."],
              ["msg_jkl9...","6fca...","assistant",null,"CLAUDE48_RECOVERY_OK"]]}}
```

- 这是 Claude Code 官方 `--resume` 的恢复路径：executor 重启后同一 thread、epoch `1→2`。
- 实时快照、恢复后快照、`/history` 都只有 1 条终稿和 1 条用户消息；未观察到恢复重复。

## 7. 其他 Harness 的核查与未跑项

| Harness | 本轮核查 | 结论/缺口 |
| --- | --- | --- |
| OpenCode 2.4.1 | 复用工作项 41 的真实帧回放和 `durable.seq` 修复 | 不重复跑；供应商自然重复仍未观察到，delta 重放风险仍是回放边界 |
| Grok 1.0.50 | 复用工作项 39 的真实审批 accept/decline | 审批矩阵不重复；重连/恢复中的自然重复/晚到未跑（ACP `session/load` 路径与 Kimi 同类，但没有可用的正式重复触发开关） |
| ZCode 4.2.0 | 复用工作项 39 的真实审批 | 审批矩阵不重复；plan 审批、断线/重启审批仍未验 |
| DSH 0.2.2-rc.5 | 代码核查：`session/resume` 恢复，history 走自身持久化 `readDshTurns`，不是另起 CLI 读活跃会话 | 本轮未跑真实重连重复；未发现官方自然重复/晚到触发条件，保留未验证 |
| Kimi 2.9.0 | 本轮真实跑通（§5） | 产品活跃会话 history 被占用（真实缺口）；自然重复/晚到未触发 |
| Claude Code 2.1.345 | 本轮真实跑通（§6） | 只验证 `--resume` 恢复回放；晚到事件未触发 |
| Codex 0.172.0 | 本轮真实跑通（§4） | 正常重连/终态/同轮幂等已验证；供应商自然重复/晚到未验证 |

## 8. 未完成项与确切缺口

1. **Kimi 活跃会话 `/history` 关联**：已由主控授权修复（`msg_3c8fc4fc61c8`）。修复前 409 证据为 `kimi2/test3.log`，修复后真实 200/身份归并与单测见 `2026-12-12-item48-kimi-active-history-fix.md`；真实忙态 HTTP 已用悬挂原生权限请求补验（409 受控文案，结束后 200 归并），剩余的是供应商自然重复/晚到。
2. **Kimi 供应商自然重复/晚到**：未观察到，也没有正式触发条件。现有证据只覆盖同进程 `session/load` 回放和关闭后读取成功；不能据此声明供应商会自然重复。缺 vendor 侧触发/真实 trace。
3. **Codex 供应商自然重复/晚到**：未观察到。Codex app-server 没有暴露重放/延迟帧的正式开关；本轮只验证了正常重连、终态和同 command 幂等。缺 vendor 侧正式触发或真实异常 trace；本地代理注入不能算自然事件。
4. **Codex 默认模型**：全局配置仍是 `gpt-6.3-astra`，不在 0.172.0 官方目录；本轮用 `gpt-6.2-sol` 的进程级覆盖。若产品要以 `gpt-6.3-astra` 运行，需要更新 CLI/账号提供该模型，或由用户确认把全局默认改到受支持模型；本轮未改。
5. **Claude 晚到事件**：未触发；只验证了 `--resume` 恢复回放不重复。
6. **DSH / Grok / ZCode 的重连重复/晚到**：未跑真实有界实验；没有找到官方自然重复/晚到触发条件。Grok/ZCode 审批和 OpenCode 回放已由 #39/#41 覆盖，不重复。
7. **全量**：本轮按要求只跑受影响的真实探针和类型检查，未跑 `npm run test:all`。

## 9. 命令、退出码与原始证据入口

| 检查 | 命令要点 | 退出码 | 证据 |
| --- | --- | --- | --- |
| Codex 模型目录 | `codex debug models` | 0 | `/tmp/item48-verify-20261212/codex-models.json` |
| Codex 单模型验证 | `codex exec ... -m gpt-6.2-sol` | 0 | `/tmp/item48-verify-20261212/codex-model-probe.log` |
| Codex 重连/终态/去重 | §4.1 | 0（1 passed） | `/tmp/item48-verify-20261212/codex2/test.log` |
| Kimi 产品 history 409 | §5.1 | 0（1 passed，特征化断言 409） | `/tmp/item48-verify-20261212/kimi2/test3.log` |
| Kimi 占用/同进程关联 | §5.2 | 0（1 passed） | `/tmp/item48-verify-20261212/kimi-lock/test2.log` |
| Claude 恢复回放 | §6 | 0（1 passed） | `/tmp/item48-verify-20261212/claude/test2.log` |
| 服务端类型检查 | `npx tsc --noEmit -p server/tsconfig.json` | 0 | `/tmp/item48-verify-20261212/tsc.log` |
| 空白检查 | `git diff --check` | 0 | — |
| 迁移 | 四个库各自 `npm run db:migrate -w server` | 0 | 各目录 `migrate.log` |
| 真实数据前后 | `stat` + `diff` | 0（无差异） | `real-data-before.txt`、`real-data-after.txt` |

## 10. 实际写入文件

新增隔离探针（均未改产品代码）：

- `server/src/real-vendor-codex-reconnect.test.ts`
- `server/src/real-vendor-kimi-history.test.ts`
- `server/src/real-vendor-kimi-history-lock.test.ts`
- `server/src/real-vendor-claude-recovery.test.ts`

新增报告：

- `docs/reports/2026-12-12-item48-native-gaps.md`（本文件）

仓外证据（保留供复核）：

- `/tmp/item48-verify-20261212/codex2/test.log`
- `/tmp/item48-verify-20261212/kimi2/test3.log`
- `/tmp/item48-verify-20261212/kimi-lock/test2.log`
- `/tmp/item48-verify-20261212/claude/test2.log`
- `/tmp/item48-verify-20261212/codex-models.json`、`codex-model-probe.log`
- `/tmp/item48-verify-20261212/tsc.log`、`real-data-before.txt`、`real-data-after.txt`
- `/tmp/item48-verify-20261212/{codex2,kimi2,kimi-lock,claude}/migrate.log`
- `/tmp/item48-verify-20261212/codex-gpt-6.2-sol.sh`（仅进程级模型包装，未改全局配置）

## 11. 复核命令

```sh
cd /Users/byc/orca/workspaces/work-with-agent/dovun-native-events
git rev-parse --abbrev-ref HEAD     # verify/dovun-item48-20261212
git rev-parse HEAD                  # 本轮报告/探针提交
git log --oneline -3                # 顶端为本轮提交，父为 9d45b32

cd server
DATABASE_URL='file:/tmp/item48-check-codex/test.db' DOVUN_DATA_DIR=/tmp/item48-check-codex/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 DOVUN_REAL_CODEX_RECONNECT=1 \
DOVUN_CODEX_BIN=/tmp/item48-verify-20261212/codex-gpt-6.2-sol.sh \
npx vitest run src/real-vendor-codex-reconnect.test.ts

DATABASE_URL='file:/tmp/item48-check-kimi/test.db' DOVUN_DATA_DIR=/tmp/item48-check-kimi/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 DOVUN_REAL_KIMI_HISTORY=1 \
npx vitest run src/real-vendor-kimi-history.test.ts

DATABASE_URL='file:/tmp/item48-check-kimi-lock/test.db' DOVUN_DATA_DIR=/tmp/item48-check-kimi-lock/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 DOVUN_REAL_KIMI_HISTORY_LOCK=1 \
npx vitest run src/real-vendor-kimi-history-lock.test.ts

DATABASE_URL='file:/tmp/item48-check-claude/test.db' DOVUN_DATA_DIR=/tmp/item48-check-claude/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 DOVUN_REAL_CLAUDE_RECOVERY=1 \
npx vitest run src/real-vendor-claude-recovery.test.ts
```

注意：Codex 复核需要 `DOVUN_CODEX_BIN` 指向进程级模型包装；Kimi/Claude 使用本机已授权的原生 CLI。所有复核都应使用新的空 SQLite 和临时数据目录，且不要指向真实 `~/Library/Application Support/dovun`。

## 12. 留待用户/主控的最小条件

1. **Kimi 缺口修复授权**：是否按 §5.3 让活跃 Kimi 会话的 history 读取复用当前 runtime；在授权前保留为未验证缺口。
2. **Codex 默认模型**：若必须使用 `gpt-6.3-astra`，需要 CLI/账号提供该模型，或由用户明确同意把全局默认改为官方目录中的模型（本轮用 `gpt-6.2-sol` 进程级覆盖，未改全局）。
3. **供应商自然重复/晚到**：需要 vendor 侧正式触发条件或真实异常 trace/日志；没有这些条件时，本轮只能保留为未验证，不能用本地代理回放替代。
