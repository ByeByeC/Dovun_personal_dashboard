# 工作项 39：Dovun 的 Grok / ZCode 原生审批补验（2026-12-12）

- 工作区：`/Users/byc/orca/workspaces/work-with-agent/dovun-native-approval`
- 分支：`dovun-native-approval`；基线 `3d280753e8d7734b2907a38b711878047134c861`
- 验收时 HEAD：`59489afac76b0a046ba291bc013bc703e7366acc`
  - `a7cff55` fix(harness): let ZCode native tool approvals resolve through the v4 interaction
  - `59489af` test(work): verify Grok and ZCode native tool approvals
  - 本报告为随后一个仅文档的本地提交（不改产品代码或测试）。
- 范围：只补验工作项 23 收尾子项里的 Grok/ZCode 原生审批；未推送、未合并、未发布，真实登录、全局权限配置和真实数据未改。
- 结论：**Grok 与 ZCode 的原生审批都实际出现、同轮展示、可批准/拒绝，并有确定的终态**。ZCode 在修复前存在一个真实适配器缺陷（原生权限请求被当成 unsupported 立即失败），本轮做了最小修复并实测。

## 0. 结论摘要

| 端 | 原生触发条件（本次使用的受支持方式） | 原生审批 | Dovun 同轮展示 | 批准 | 拒绝 | 终态 |
| --- | --- | --- | --- | --- | --- | --- |
| Grok 1.0.50 | 合成项目内 `.grok/config.toml` 的 `[permission] ask=["Bash(printf *)"]`；探针进程 `GROK_FOLDER_TRUST=0`（不写全局信任） | `session/request_permission`，4 个原生选项 | 是（`approval.turnId == turn.id`） | 是：执行并写文件，`completed` | 是：不执行，`interrupted`（原生 `stopReason=cancelled`） | 明确 |
| ZCode 4.2.0 | 原生 `build` 权限模式 + 合成文件写入（`mode.build.sideEffect`） | `interaction/requestPermission`，选项 `allowOnce/allowAlways/deny` | 是（修复后；修复前 `not_surfaced`） | 是：写文件，`completed` | 是：不写文件，`completed`（模型确认被拒） | 明确 |

## 1. 实际版本与触发条件

- `grok 1.0.50 (c58f321264ba)`（volta shim；`~/.grok` 原生存储）
- `ZCode.app` `4.2.0`（`/Applications/ZCode.app`，`Resources/glm/zcode.cjs`）
- Node `v22.17.1`；macOS。

### Grok

已安装 CLI 声明 `--permission-mode`：`default, acceptEdits, auto, dontAsk, bypassPermissions, plan`（历史报告已记录；本轮未改）。本机用户配置是：

```toml
[ui]
permission_mode = "always-approve"
```

因此普通工具调用不会弹审批。受支持的可靠触发是**项目级 `ask` 规则**：按安装文档，always-approve 下 shell 的 `ask` 规则仍然生效。合成项目写：

```toml
[permission]
ask = ["Bash(printf *)"]
```

项目级配置受 folder trust 门控；探针仅在**进程环境**设置 `GROK_FOLDER_TRUST=0`，不写入 `~/.grok/trusted_folders.toml`，也不改 `~/.grok/config.toml`。原生 ACP 直连探针与 Dovun 端使用同一条件。

### ZCode 4.2.0

ZCode 声明 `build/edit/guarded/yolo`。`guarded` 只对固定危险命令列表暂停（`rm -rf`、强制 push 等），普通 `printf`/文件写入不会弹审批，这解释了之前几轮用 `guarded + printf` 得到 `not_surfaced`。`build` 的定义是“在改动前暂停”，本轮改用 **build + 合成文件写入**，原生规则命中 `mode.build.sideEffect`（另一条尝试命中 `mode.build.highRisk`）。这是受支持的审批模式，没有改任何全局权限设置。

## 2. 原生端证据

### 2.1 Grok：原生 ACP 直连（不经过 Dovun）

临时脚本 `/tmp/item39-native-approval/grok-native-probe.mjs` 直接 `grok agent stdio`，完成 `initialize → session/new → session/prompt`，记录完整的 `session/request_permission`。

批准一次（`allow-once`）：

```json
{"event":"native-permission-request","toolKind":"execute",
 "title":"Execute `printf ITEM39_GROK_APPROVAL_OK > grok-approval.txt`",
 "options":[
   {"optionId":"always-allow","kind":"allow_always"},
   {"optionId":"allow-once","kind":"allow_once"},
   {"optionId":"reject-once","kind":"reject_once"},
   {"optionId":"reject-always","kind":"reject_always"}]}
{"event":"native-prompt-result","stopReason":"end_turn","permissionSeen":true}
{"event":"native-file","content":"ITEM39_GROK_APPROVAL_OK"}
```

拒绝一次（`reject-once`）：

```json
{"event":"native-permission-answer","decision":"deny","optionId":"reject-once"}
{"event":"native-prompt-result","stopReason":"cancelled","permissionSeen":true}
{"event":"native-file","content":null}
```

原始日志：`/tmp/item39-native-approval/final/native-grok-accept.log`、`native-grok-decline.log`。

### 2.2 ZCode：app-server 自身审计日志

ZCode 的审批是 app-server 的 `interaction/requestPermission` 请求，同时在 v4 interaction 表登记，审计日志给出与 Dovun 完全相同的 `requestId`：

```json
{"label":"accept","event":"tool.permission.resolved","toolName":"Write",
 "requestId":"perm_66ed52a5-d63f-4c91-92d4-32b0863bc603",
 "mode":"build","ruleId":"mode.build.sideEffect","decision":"allow","reason":"Approved once"}
{"label":"decline","event":"tool.permission.resolved","toolName":"Write",
 "requestId":"perm_a24b419d-abf9-4644-8d1a-b5c78edb6ad4",
 "mode":"build","ruleId":"mode.build.sideEffect","decision":"deny",
 "reason":"The user doesn't want to proceed ..."}
```

修复前同一路径的记录（同一模式、同一工具）：

```json
{"label":"pre-fix-failed","toolName":"Write","requestId":"perm_ce9b2986-1fc0-4d74-ad9f-f3b9c946f0e6",
 "mode":"build","ruleId":"mode.build.sideEffect","decision":"deny","reason":"Permission request failed"}
```

原始记录：`/tmp/item39-native-approval/final/native-zcode-permission.jsonl`；修复前失败完整日志：`/tmp/item39-native-approval/final/zcode-prefix-defect.log`。

## 3. Dovun 端逐项结果

测试入口：`server/src/real-vendor-zgdk.test.ts` 的 opt-in 真实探针（`DOVUN_REAL_ZGDK=1`），通过真实 NodeAgent + 会话 HTTP API 驱动，读取会话快照（UI 渲染的就是这份快照）。

| 用例 | 审批请求 | 同轮 | 决定 | 终态 | 副作用 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| `real Grok native approval` | `kind=command`，`Execute printf …` | 是 | `resolveApproval/accept` | `completed` | 文件=`NATIVE_APPROVAL_OK` | PASS |
| `real Grok approval decline leaves no side effect` | 同上 | 是 | `resolveApproval/decline` | `interrupted` | 无文件 | PASS |
| `real ZCode native approval` | `kind=fileChange`，选项 `allowOnce/allowAlways/deny` | 是 | `choosePermission/allowOnce` | `completed` | 文件=`NATIVE_APPROVAL_OK` | PASS |
| `real ZCode build-mode approval decline leaves no side effect` | 同上 | 是 | `choosePermission/deny` | `completed` | 无文件 | PASS |

关键字段摘录（完整 JSON 在各 `.log`）：

```json
{"harness":"grok","approval":"approved","approvalRecord":{"kind":"command",
 "decisions":["decline","cancel","accept"]},"shownOnTurn":true,"turn":"completed",
 "marker":"NATIVE_APPROVAL_OK"}
{"harness":"grok","approval":"declined","shownOnTurn":true,"turn":"interrupted","marker":null}
{"harness":"zcode","configured":"accepted","approval":"approved","approvalRecord":{"kind":"fileChange",
 "options":[{"id":"allowOnce","scope":"once"},{"id":"allowAlways","scope":"project"},{"id":"deny","scope":"deny"}]},
 "shownOnTurn":true,"turn":"completed","marker":"NATIVE_APPROVAL_OK\n"}
{"harness":"zcode","approval":"declined","shownOnTurn":true,"turn":"completed","marker":null}
```

- `approvalsAfter=0`：处理后审批从快照消失，没有悬挂。
- 拒绝后 Grok 的 `interrupted` 来自原生 `cancelled`；这是 ACP 的既有语义，未改产品映射。
- ZCode 拒绝后模型明确回复“写入被拒绝，未创建文件”。

## 4. 发现并修复的适配器缺陷（ZCode）

### 现象

同一 native `build` 模式与合成写入：

- 原生审计：`tool.permission.resolved`，`ruleId=mode.build.sideEffect`，`decision=deny`，`reason="Permission request failed"`；
- Dovun 快照：`approval=not_surfaced`；
- 模型回复：需要用户在审批提示里批准，或检查为什么权限处理器失败。

### 根因

ZCode app-server 在把审批登记到 v4 interaction 表之后，又向客户端发送 `interaction/requestPermission` 请求。`openZCode` 对未知请求统一回 `app.unsupported(id)`，于是该请求立刻以 JSON-RPC 错误结束，工具的权限请求在 v4 `pendingInteractions` 出现前就被判失败。原有 `pendingInteractions + resolveInteraction` 路径因此从未在真实 build 审批上生效。

### 修复

`server/src/node-agent/harness-zcode-client.ts` / `harness-zcode-live.ts`：

- `openZCode` 增加可选的 `deferRequest(method, params)` 判定；
- 仅对**当前已订阅会话**的 `interaction/requestPermission` 不回复，让它保持 pending，由 v4 interaction 的 `resolveInteraction` 结束（app-server 会在答案落定后自行结束该请求）；
- 其它请求和未订阅会话保持原来的 `unsupported` 行为，未放宽任何权限门控，也未新增自动批准。

修复后同一用例：审批出现（`fileChange`）、同轮、批准/拒绝都生效，原生日志的 `requestId` 与 Dovun 审批 id 一致，`decision=allow`（`Approved once`）/`deny`（用户拒绝）。

## 5. 环境隔离与数据保护

- 四个用例各自独立 SQLite：`/tmp/item39-native-approval/final/{grok-accept,grok-decline,zcode-accept,zcode-decline}.db`；
- 各自临时 `DOVUN_DATA_DIR`：`…/final/<name>-runtime`；
- `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0`；
- 四个库运行后回读：`activeSyncBinding()=null`、`readSyncBinding()=null`；
- 服务为 vitest 进程内 `127.0.0.1:0`（操作系统分配的空闲端口）。开始前核对 `3415/5575/4310` 均未被监听；本轮没有占用任何共享/固定端口；
- 真实安装数据 `~/Library/Application Support/dovun/dovun.db` 为 `352083968` 字节、mtime `2026-12-11T11:20:32`，与 #36 的 `pre-real-state.txt` 一致；`sync-device.json` 亦未变化；
- 未改 `~/.grok/config.toml`、`~/.grok/trusted_folders.toml`、`~/.zcode` 配置或登录；Grok 的合成项目会话目录在收尾时清理；`~/.zcode/cli/log` 仅追加正常运行日志；
- 工作树在验收时干净；没有残留的 node-agent/grok/zcode 探针进程。

## 6. 尝试与验收命令（均返回退出码 0）

```sh
# 依赖（工作区原无 node_modules）
npm ci
npm run prisma:generate -w server

# 独立迁移（每个用例使用独立库副本）
DATABASE_URL=file:/tmp/item39-native-approval/final/<name>.db \
DOVUN_DATA_DIR=/tmp/item39-native-approval/final/<name>-runtime \
npm run db:migrate -w server

# 四个真实审批用例（在 server/ 下）
DATABASE_URL=file:/tmp/item39-native-approval/final/<name>.db \
DOVUN_DATA_DIR=/tmp/item39-native-approval/final/<name>-runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 DOVUN_REAL_ZGDK=1 \
npx vitest run src/real-vendor-zgdk.test.ts -t '<title>' --reporter=verbose
```

| 用例标题 | 结果 | 日志 |
| --- | --- | --- |
| `real Grok native approval` | 1 passed，exit 0 | `final/grok-accept.log` |
| `real Grok approval decline leaves no side effect` | 1 passed，exit 0 | `final/grok-decline.log` |
| `real ZCode native approval` | 1 passed，exit 0 | `final/zcode-accept.log` |
| `real ZCode build-mode approval decline leaves no side effect` | 1 passed，exit 0 | `final/zcode-decline.log` |

原生 Grok 探针：

```sh
cd /tmp/item39-native-approval
PROBE_CONFIG=ask-only GROK_FOLDER_TRUST=0 node grok-native-probe.mjs /tmp/item39-native-approval allow
PROBE_CONFIG=ask-only GROK_FOLDER_TRUST=0 node grok-native-probe.mjs /tmp/item39-native-approval deny
```

聚焦回归与类型检查（exit 0）：

```sh
cd server
DATABASE_URL=file:/tmp/item39-native-approval/final/units.db \
DOVUN_DATA_DIR=/tmp/item39-native-approval/final/units-runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx vitest run src/node-agent/harness-zcode-live.test.ts src/node-agent/harness-zcode-draft.test.ts \
  src/node-agent/harness-zcode-session-model.test.ts src/node-agent/harness-zcode-client.test.ts \
  src/node-agent/harness-grok.test.ts src/node-agent/harness-grok-library.test.ts
# 6 files / 23 tests passed

npx tsc --noEmit   # 0 errors
```

## 7. 实际写入目录与文件

- 产品修复：`server/src/node-agent/harness-zcode-client.ts`、`server/src/node-agent/harness-zcode-live.ts`
- 测试：`server/src/real-vendor-zgdk.test.ts`（Grok 合成项目 `ask` 规则、`GROK_FOLDER_TRUST=0`、ZCode build 触发、批准/拒绝、同轮与副作用记录、Grok 合成会话规范化清理）
- 报告：本文件
- 证据根目录：`/tmp/item39-native-approval/`
  - `final/*.log`、`final/*.db`、`final/*.cmd`、`final/native-grok-*.log`、`final/native-zcode-permission.jsonl`、`final/zcode-prefix-defect.log`、`final/focused-unit.log`、`final/tsc.log`
  - `grok-native-probe.mjs`（原生 ACP 探针）
  - `logs/`（修复前/中间轮日志）

## 8. 仍缺的证据 / 未做项

- ZCode 的 plan 审批（`interaction/requestUserInput` 的 `plan_approval`）仍未接入，也保持原先的显式不支持；本轮只覆盖工具权限审批。
- ZCode 审批在断线/重启/重连边界的行为未验；本轮不涉及恢复路径。
- Grok 只验证了 shell `ask` 触发的 `command` 审批；文件编辑类 `Edit` 的审批走同一 ACP `session/request_permission` 路径但没有单独实测。
- 没有在浏览器里实际点击审批按钮；证据是 UI 直接渲染的会话快照（`turn`/`approvals`/`settings`）以及 NodeAgent 命令回执，二者一致。
- 完整全量测试由后续独立任务在集成候选上跑一次；本任务只跑上述四例与聚焦回归。工作项 #23 保持开放，由主控核对；工作项 39 可关闭。
