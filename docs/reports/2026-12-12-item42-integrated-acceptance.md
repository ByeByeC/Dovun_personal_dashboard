# 工作项 42：四路修复本机集成与正式全量验收

## 0. 范围与结论

- 工作项：42（工作项 23 收尾集成；依赖 38/39/40/41 与 Kimi 重复修复）。工作项 23 保持开放。
- 工作区：`/Users/byc/orca/workspaces/work-with-agent/dovun-item23-integrated-acceptance`，本地集成分支 `integrate/dovun-item42-20261212`。
- 基线：`3d280753e8d7734b2907a38b711878047134c861`（工作项 37 首轮误报修复已在基线内）。
- 主控回执（`msg_78e3ef774ea6`）核准的 10 个提交全部按父链核对后合入，四条分支均无冲突；原始分支、提交和证据目录保留不动。
- 结论：正式 `npm run test:all` 中**原 40 项全部转为通过**（40/40），另有 **2 项本轮新增失败**，都属可复现的既有/共享服务波动，未发现由本次集成引入的确定性产品回归。构建、OpenSpec 严格校验、关键回归和三项真实原生探针在集成分支上通过。未推送、未合并 PR、未发布。

## 1. 可集成 SHA、父链与集成提交

| 来源分支 | 核准提交（按父链顺序） | 合入结果 |
| --- | --- | --- |
| `dovun-mobile-e2e` | `dfec415`、`69e192d` | 无冲突 |
| `dovun-webkit-e2e` | `5a3f0f6`、`72135b2`、`2743932` | 无冲突 |
| `dovun-native-approval` | `a7cff55`、`59489af`、`dcc5f58` | 无冲突 |
| `dovun-native-events` | `ed7bdb3`、`91a5ff7` | 无冲突 |

集成结果（本地合并提交）：

```text
496c1fd Merge branch 'dovun-native-events'
4de9e94 Merge branch 'dovun-native-approval'
2147a03 Merge branch 'dovun-webkit-e2e'
da78471 Merge branch 'dovun-mobile-e2e'
3d28075 fix(chat): keep a streaming first turn from being marked interrupted
```

核对结果：10 个 SHA 均满足 `git merge-base --is-ancestor <sha> HEAD`；四路父链分别终止于基线 `3d28075`；`git diff --stat 3d28075..HEAD -- package.json package-lock.json` 为空；`git diff --check` 退出 0。合并只带来产品、测试、OpenSpec 任务说明和四份子项报告，没有改包、锁文件或运行配置。

## 2. 运行条件与隔离

| 项 | 值 |
| --- | --- |
| 运行时间 | `2026-12-12T05:52:24Z` → `07:06:05Z`（real 4421.32 s） |
| 本轮集成 SHA | `496c1fd81518b5bec7246af53a0087046f28f419` |
| 命令 | `E2E_DATABASE_FILE=agent-studio-item42-20261212-496c1fd.db DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 npm run test:all` |
| 命令 PID | `95282`（后台包装进程；`npm run test:all` 的退出码与耗时由该包装进程记录） |
| 退出码 | `1`（唯一原因是下述 2 项 E2E 失败；服务端/客户端单测均为 0 失败） |
| 端口 | API `3015`、UI `5175`、mock `4010`；启动前均确认空闲，mock 保持默认 `4010` |
| 数据库 | 仓库内独立 SQLite `e2e/.data/agent-studio-item42-20261212-496c1fd.db`（849 MB，含 E2E 数据） |
| 临时目录 | `e2e/.data/<db>-runtime`、`-blobs`、`-runner`；`npm test` 使用自己的 `/tmp/dovun-unit-*` 临时库并在结束后删除 |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0`；运行后 `sync_state=0`，测试数据目录无 `sync-device.json`；`sync_devices` 仅 2 行本轮隔离浏览器回归设备，不是远端绑定 |
| 真实数据 | `~/Library/Application Support/dovun/dovun.db` 前后均为 352,083,968 字节 / mtime `2026-12-11T11:20:32`；`sync-device.json` 171 字节 / mtime `2026-10-26T02:03:23`，未被读写 |
| 磁盘 | 运行前 55 GiB 可用，运行后 54 GiB 可用 |

日志：`/tmp/item42-20261212/02-testall.log`；元数据：`/tmp/item42-20261212/02-testall.meta`；失败 trace 已从仓库 `test-results/` 复制并保留在 `/tmp/item42-20261212/full-run-test-results/`。

## 3. 正式 `npm run test:all` 结果

| 阶段 | 结果 |
| --- | --- |
| 服务端单测 | `1835 passed / 44 skipped`（206 文件通过 / 16 文件跳过） |
| 客户端单测 | `946 passed`（148 文件） |
| E2E | `1425 passed / 258 skipped / 2 failed`（1.1 h） |

与冻结候选 `6437391` 的上一轮（服务端 1829/41、客户端 946、E2E 1385/258/40）相比：

- 服务端通过数 +6，来自子项新增/扩写的 `harness-history`、`harness-kimi` 与 OpenCode durable-seq 回归；跳过数 +3，来自新增的 opt-in 真实探针及 `real-vendor-zgdk` 新增真实用例，**没有原本运行的测试被改成跳过**。
- E2E 的 40 项原失败全部转为通过；同时出现 2 项不在原 40 清单内的失败（见 §5）。
- 原 40 项逐条比对脚本与结果：`/tmp/item42-20261212/compare40.cjs`、`40-compare.json`，输出 `entries=40 pass=40 missing=0`。

## 4. 原 40 项逐组复核

40 项来自 `docs/reports/2026-12-11-item23-targeted-native.md` 记录的冻结候选全量失败清单。本分支在其上叠加了工作项 37/38/39/40/41 的修复，逐项结果如下。

| 组 | 数量 | 覆盖修复 | 本轮结果 |
| --- | --- | --- | --- |
| `assistant-html-blocks` 20（chromium 7 / mobile 6 / webkit-html 7）+ `assistant-process` 2 | 22 | 基线 `3d28075`（工作项 37 首轮误报「连接中断」） | 22/22 passed |
| 原稳定红灯：11 项 mobile | 11 | 工作项 40：`app`、`document-editing` 2、`document-large-upload`、`document-workspace` 3、`glass-chrome`、`knowledge-memory`、`learning-assistant`、`library-composer` | 11/11 passed |
| 原稳定红灯：4 项 webkit-chat `composer-mobile-layout` | 4 | 工作项 38：`ChatComposer` 触摸下 `pointerdown` 取消吞掉 click | 4/4 passed |
| 原 37 之外的 3 项：mobile `global-assistant` 收件箱滑动、mobile `task-parent-navigation` 长标题、webkit-chat `harness-sessions` Kimi 历史重复 | 3 | 工作项 40（前两项）、工作项 38（Kimi 跨来源同轮身份归并） | 3/3 passed |

逐条证据见 `40-compare.json`；例如：

```text
✓ [webkit-chat] › e2e/composer-mobile-layout.spec.ts:74:9 › 390px 学习助手：… (2.x s)
✓ [mobile] › e2e/global-assistant.spec.ts:323:44 › mobile full-page swipes … (inbox) (8.4s)
✓ [mobile] › e2e/task-parent-navigation.spec.ts:… › 长标题：尺寸固定，单行省略，键盘可以跳转
✓ [webkit-chat] › e2e/harness-sessions.spec.ts:655:5 › opens Kimi Code history … (4.4s)
```

本次没有放宽任何断言；子项对测试的修改是把入口/文案/平台事实对齐现行合同，或在同一断言语义下等待稳定状态（详见各子项报告）。

## 5. 本轮新增失败（2 项，均非集成引入的确定性回归）

### 5.1 `production-streaming` 首帧丢失恢复（chromium，1 项）

- 全量失败位置：`e2e/production-streaming.spec.ts:115 › a new conversation recovers when its first sequenced SSE event is missing`，在等待 `[data-block-type="svg"] img` 时 5 s 超时（trace/截图已保留）。
- 隔离复跑（集成分支，独立库）：
  - `--repeat-each=3`：3/3 passed；
  - `--repeat-each=10`：10/10 passed（27.1 s）。
- 上一轮冻结候选的全量中该项通过；本轮只在整个套件的共享服务长跑中出现一次。归类为**共享服务/顺序波动**，未改产品断言。

### 5.2 mobile 全页面手势保留任务草稿（1 项）

- 全量失败位置：`e2e/global-assistant.spec.ts`（集成分支行号 584）› `mobile full-page navigation preserves the task editor draft`：从任务详情 tab 区域 `x=180` 起手后 `.assistant-navigation-sheet` 未出现。
- 隔离复跑：
  - 集成分支：首跑 1/1 passed；`--repeat-each=3` 为 **2 passed / 1 failed**（失败固定在 repeat1）；
  - 基线 `3d28075`（detached，测试代码同义）：`--repeat-each=10` 为 **9 passed / 1 failed**（同样在 repeat1），错误与集成分支完全一致。
- 结论：**基线已有的冷启动/时机波动**，不是四路合并引入；起手点落在任务详情 tab 控件区域，首个手势的导航判定在冷启动时不稳定。未在本轮改产品或测试断言，保留原样并记录 trace：`/tmp/item42-20261212/{repeat-global,base-global}/…/trace.zip`。

## 6. 构建、OpenSpec 与关键回归

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| `npm run build` | exit 0（release:preflight + server tsc + client `tsc -b && vite build`，客户端 9.82 s） | `/tmp/item42-20261212/03-build.log` |
| `openspec validate dovun-task-ai-workflow --type change --strict --no-interactive` | `Change 'dovun-task-ai-workflow' is valid` | `/tmp/item42-20261212/04-openspec.log` |
| `npm run i18n:check` | passed：16 命名空间、en/zh-CN、488 源文件、1463 条服务端消息 | `/tmp/item42-20261212/05-i18n.log` |
| 聚焦服务端回归（12 文件） | 67/67 passed（`harness-history`、`harness-kimi`、`harness-timeline`、`harness-opencode`、`harness-sessions`、`harness-zcode-{live,draft,session-model,client}`、`harness-grok{,-library}`、`final-result-node-process`） | `/tmp/item42-20261212/keyreg/server-tests.log` |
| 客户端时间线归并 | 3/3 passed | `/tmp/item42-20261212/keyreg-client.log` |
| 客户端类型检查 | `tsc --noEmit` exit 0 | `/tmp/item42-20261212/keyreg-client-tsc.log` |
| `git diff --check` | 退出 0，工作树干净 | — |

### 6.1 集成分支上的真实原生复验

本轮在合并后的分支上显式重跑了三项 opt-in 真实探针（全套 `test:all` 中它们按设计跳过）：

| 探针 | 结果 | 关键证据 |
| --- | --- | --- |
| 真实 ZCode 4.2.0 原生审批（`real ZCode native approval`） | 1 passed（6.4 s） | `approval=approved`、`kind=fileChange`、`shownOnTurn=true`、`turn=completed`、`approvalsAfter=0`、文件内容 `NATIVE_APPROVAL_OK`；原生 `requestId` 与 Dovun 审批 id 一致 |
| 真实 Grok 1.0.50 原生审批（`real Grok native approval`） | 1 passed（14.8 s） | `approval=approved`、`kind=command`、`shownOnTurn=true`、`turn=completed`、`marker=NATIVE_APPROVAL_OK`、`approvalsAfter=0` |
| 真实 OpenCode 2.4.1 重复/晚到（`real-vendor-opencode-duplicate`） | 1 passed（33.0 s） | 同 id 重复提示词原生只执行 1 次；重复/晚到终态各 1 条终稿；SSE 断线重连同轮完成；执行器重启后同一 thread 历史回读；旧终态跨轮注入被 `durable.seq` 丢弃；`isolation.syncBinding=null` |

证据目录：`/tmp/item42-20261212/real-zcode-approval/`、`real-grok-approval/`、`real-opencode-dupe/`。三次都使用独立 SQLite、临时 `DOVUN_DATA_DIR`、空同步配置，未改真实登录或厂商全局配置。

### 6.2 真实原生与合约证据边界

| 能力 | 真实原生证据 | 合约/回放证据 | 仍未验 |
| --- | --- | --- | --- |
| 38 WebKit 专注编辑 | 真实 WebKit（Playwright WebKit）4/4 | — | — |
| 38 Kimi 历史重复 | **仅 stub 传输** | `kimiHistoryTurns` 单测 + 服务端归并单测 + 浏览器 Kimi 用例 | 真实 Kimi 供应商 `session/load` 是否产生两套 id，未验 |
| 39 Grok 审批 | 真实 Grok 1.0.50，accept + decline（子项）+ 本轮 accept | — | Grok `Edit` 类审批未单独实测；未在浏览器里点击审批按钮 |
| 39 ZCode 审批 | 真实 ZCode 4.2.0，accept + decline（子项）+ 本轮 accept | 聚焦 `harness-zcode-*` 单测 | ZCode plan 审批未接入；断线/重启边界的审批未验 |
| 40 移动浏览器 | 真实 Chromium mobile emulation 13/13 + 压力 30/30（子项） | 全量 40 项中的 12 项本轮通过 | — |
| 41 OpenCode 重复/晚到 | 真实 OpenCode 2.4.1 六类边界（子项 + 本轮复验） | 新增 `durable.seq` 确定性回归 | 供应商自然重复未观察到；delta 重放风险未处理；更广规则矩阵未跑 |
| 41 Codex 重复/晚到 | **未验**：本机 ChatGPT 账号拒绝 `gpt-6.3-astra` / `gpt-5.1-codex`（隔离 `CODEX_HOME`，exit 1） | — | 需可控账号/模型或官方可控回放边界 |
| 其他 Harness 重复/晚到 | 未验 | 合约级 | Claude/DSH/Kimi/Grok/ZCode 的真实重复/晚到 |

## 7. 实际写入文件（相对基线）

产品（7）：

- `client/src/components/chat/ChatComposer.tsx`
- `server/src/application/harness-sessions.ts`
- `server/src/node-agent/harness-history.ts`（新增）
- `server/src/node-agent/harness-kimi-library.ts`
- `server/src/node-agent/harness-opencode.ts`
- `server/src/node-agent/harness-zcode-client.ts`
- `server/src/node-agent/harness-zcode-live.ts`

测试与夹具（20）：

- `e2e/library-entry.ts`（新增）、`e2e/app.spec.ts`、`e2e/composer-expand.spec.ts`、`e2e/composer-mobile-layout.spec.ts`、`e2e/document-editing.spec.ts`、`e2e/document-large-upload.spec.ts`、`e2e/document-workspace.spec.ts`、`e2e/glass-chrome.spec.ts`、`e2e/global-assistant.spec.ts`、`e2e/harness-sessions.spec.ts`、`e2e/knowledge-memory.spec.ts`、`e2e/learning-assistant.spec.ts`、`e2e/library-composer.spec.ts`、`e2e/task-parent-navigation.spec.ts`
- `server/src/node-agent/harness-history.test.ts`（新增）、`server/src/node-agent/harness-kimi.test.ts`、`server/src/node-agent/harness-opencode.test.ts`、`server/src/real-vendor-opencode-duplicate.test.ts`（新增）、`server/src/real-vendor-zgdk.test.ts`、`server/test/stub-opencode-service.mjs`

文档与 OpenSpec（6）：

- `docs/reports/2026-12-12-item38-webkit-expand-and-kimi-history.md`
- `docs/reports/2026-12-12-item39-grok-zcode-native-approval.md`
- `docs/reports/2026-12-12-item40-mobile-e2e-closure.md`
- `docs/reports/2026-12-12-item41-duplicate-late-events.md`
- `openspec/changes/dovun-task-ai-workflow/tasks.md`（只更新 6.2/6.4/6.5 的任务说明，未改规格勾选状态）
- `docs/reports/2026-12-12-item42-integrated-acceptance.md`（本报告）

## 8. 未验与边界

- 全量套件**不是全绿**：2 项失败已定性为共享服务波动（production-streaming，隔离 10/10）和基线冷启动波动（mobile global-assistant，基线 1/10 同错）；未在集成中修测试或产品来掩盖。
- 真实 Kimi 供应商回放未验；Codex 重复/晚到被账号/模型策略阻断；其余厂商重复/晚到仍为合约级。
- ZCode plan 审批、Grok Edit 审批、审批的浏览器点击路径、审批在断线/重启边界的行为未验。
- 6.2–6.8 的完整权限组合、更多并发会话/项目规则矩阵仍未跑，工作项 23 保持开放。
- 未推送、未合并 PR、未发布；真实数据目录、真实登录、同步绑定均未触碰。

## 9. 复核命令

```sh
git rev-parse 496c1fd     # 产品/测试集成 tip：496c1fd81518b5bec7246af53a0087046f28f419
git log --oneline --graph -7   # 顶端是本报告提交，其父为 496c1fd
node /tmp/item42-20261212/compare40.cjs   # entries=40 pass=40 missing=0
npm run build
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive
```
