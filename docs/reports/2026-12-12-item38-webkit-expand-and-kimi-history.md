# 工作项 38：Dovun WebKit 专注编辑展开与 Kimi 历史重载收尾

## 0. 范围与起点

- 工作项：38（工作项 23 的收尾子项），覆盖工作项 36 报告的 F 组 4 项与 I 组 1 项。
- 工作区：`/Users/byc/orca/workspaces/work-with-agent/dovun-webkit-e2e`，本地分支 `dovun-webkit-e2e`。
- 开工核对：`git rev-parse HEAD = 3d280753e8d7734b2907a38b711878047134c861`（首轮误报修复已包含），`git status --porcelain` 为空；本工作区原本未安装依赖，用 `npm ci`（锁文件）安装后开始。
- 只改本任务必要的产品代码、测试与文档；未推送、未合并、未发布；工作项 23 保持开放，完整全量由后续独立任务在集成候选跑。

## 1. 环境与隔离

| 项 | 值 |
| --- | --- |
| 端口 | `E2E_API_PORT=3315`、`E2E_UI_PORT=5475`、`E2E_MOCK_PORT=4210`（开工前确认 3315/5475/4210 空闲） |
| 数据库 | 每批独立 `e2e/.data/item38-*.db`，服务端 `DOVUN_DATA_DIR=<db>-runtime`、`KNOWLEDGE_STORAGE_ROOT=<db>-blobs`、`DOVUN_RUNNER_DIR=<db>-runner` |
| 同步 | 配置强制 `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0` |
| 输出 | 全部日志、trace、截图写在 `/tmp/item38-20261212/`，不使用仓库 `test-results/` |

隔离回读：

- 4 个最终测试库 `sync_state=0`、`sync_devices=0`（无远端绑定），`sync_workspace` 只有本机生成的工作区 id 行；`sync_state` 为空即未绑定任何同步地址。
- 真实数据未被读取或写入：`~/Library/Application Support/dovun/dovun.db`（352,083,968 字节，mtime 2026-12-11 11:20）与 `sync-device.json`（171 字节，mtime 2026-10-26 02:03）在全部运行前后保持不变；本轮全部服务都指向临时库与临时数据目录。
- 未触碰真实登录、全局配置与厂商配置，未运行真实厂商探针。
- 同机另一个任务（`dovun-mobile-e2e`，工作项 40）占用默认 mock 端口 4010；本轮全部批次改用 4210，不与该任务共用端口。`e2e/composer-expand.spec.ts` 原先写死 4010，本轮改为读取 `E2E_MOCK_PORT`（默认仍是 4010），否则无法在隔离端口下复核。

## 2. F 组：4 项 WebKit 专注编辑展开（已修，逐项复验通过）

### 2.1 复现

```sh
E2E_DATABASE_FILE=item38-f-webkit.db E2E_API_PORT=3315 E2E_UI_PORT=5475 E2E_MOCK_PORT=4210 \
  npx playwright test e2e/composer-mobile-layout.spec.ts --project=webkit-chat --grep "专注编辑"
# 4 failed，exit 1；断言 e2e/composer-mobile-layout.spec.ts:154
# 期望 data-expanded="true"，实得 "false"（320/390 × 工作/学习全中）
```

### 2.2 同环境对照：正常点击 vs 原测试 `tap()`

用同一隔离环境、同一页面状态（先 `input.tap()` 聚焦，箭头可见）分别用 `tap()`、鼠标点击、键盘激活，并记录按钮上的原生事件（诊断用例已归档到 `/tmp/item38-20261212/artifacts/`）：

| 操作 | 实际收到的事件 | `data-expanded` |
| --- | --- | --- |
| `expand.tap()`（原测试，触摸） | `pointerdown(pointerType=touch)`、`touchstart`、`pointerup`、`touchend`；**没有 mousedown/mouseup/click** | `false` |
| `expand.click()`（正常页面点击） | `pointerdown(pointerType=mouse)`、`pointerup`、**`click`** | `true` |
| 聚焦后 `Enter`（键盘路径） | `focusin`、`click`（键盘激活） | `true` |

进一步用同页注入的三个对照按钮分离机制：

| 按钮处理 | WebKit 触摸下收到的事件 |
| --- | --- |
| 不处理 | `pointerdown` → `touchstart` → `mousedown` → `mouseup` → `click` |
| `pointerdown` 里 `preventDefault()` | 只有 `pointerdown` → `touchstart`，**整套兼容手势被吞掉** |
| `mousedown` 里 `preventDefault()` | `pointerdown` → `touchstart` → `mousedown`(canceled) → `mouseup` → `click` |

结论：不是布局或定位问题，是产品控件在 WebKit 触摸下真的失效。`ChatComposer` 为了“按下时不丢焦点、避免箭头在 click 落地前被隐藏”在 `onPointerDown` 里 `preventDefault()`；WebKit 触摸会因此连带取消 `mousedown/mouseup/click`，`onClick={toggleEditor}` 永远不执行。鼠标指针不受影响，所以桌面用例与 Chromium（Chromium 触摸仍会派发 click）一直是绿的。

同一模式也被“展开态下点发送”继承（`submitPointerDown = reflow && editorExpanded ? holdTextFocus`），WebKit 触摸下会导致展开后点发送无效，属于同一共因。

### 2.3 修复

`client/src/components/chat/ChatComposer.tsx`：

- `holdTextFocus` 从 `onPointerDown` 改挂到 `onMouseDown`（展开/收起箭头与展开态发送按钮共用）。
- 保留原意：在 mousedown 阶段取消默认行为即可阻止焦点移动（textarea 不失焦、视觉视口不提前缩放），同时 mousedown 的取消不会吞掉 click；触摸与鼠标、WebKit 与 Chromium 都成立。
- 失焦兜底路径未改：`pointerDown` ref、`handleBlur` 的延迟清除、`toggleEditor` 重新聚焦都原样保留。

### 2.4 测试侧的两处修正（均为 WebKit 平台事实，不放宽断言）

1. `e2e/composer-mobile-layout.spec.ts:220`：长草稿最后一行由 `page.keyboard.insertText('\n最后一行')` 改为 `page.keyboard.type(...)`。
   证据：WebKit 中裸 `insertText` 只移动选区不滚动（`scrollTop=0, bottom=434`），紧接着一个真实按键即滚到底（`scrollTop=434, bottom=0`）；Chromium 的 `insertText` 会滚动，所以原写法只在 Chromium 成立。改为真实按键后断言的仍是“长草稿在框内滚动到光标”，未降低标准。
2. `e2e/composer-mobile-layout.spec.ts:259`：键盘路径按平台分流。WebKit 默认 Tab 只遍历文本域（macOS Safari 约定），实测从 textarea 按 Tab 直接到 `BODY`（`FOCUS 1 BODY`），按钮不在 Tab 序里；Chromium/mobile 仍完整走 `Tab → 箭头/收起 → Space/Enter`。WebKit 分支改用 `focus()` 进入控件，但**仍用真实按键 Space/Enter 激活**并断言 `data-expanded`，键盘可达性行为不变，只是不复刻 Safari 的 Tab 顺序。

### 2.5 逐项复验（工作项 36 编号 #36–#39）

| #36 | 项目 | 用例 | 结果 |
| --- | --- | --- | --- |
| 36 | webkit-chat | 320px 工作助手：聚焦增高、失焦保留草稿，专注编辑独立切换 | passed 4.8s |
| 37 | webkit-chat | 320px 学习助手：同上 | passed 2.3s |
| 38 | webkit-chat | 390px 工作助手：同上 | passed 2.5s |
| 39 | webkit-chat | 390px 学习助手：同上 | passed 3.2s |

回归（含修复后同一提交、我的隔离端口）：

| 批次 | 命令要点 | 结果 | 退出码 |
| --- | --- | --- | --- |
| webkit-chat 全项目 | `npx playwright test --project=webkit-chat`（含 composer-expand、composer-mobile-layout、harness-sessions、personal-assistant、work-assistant-v7） | 40 passed (3.2m) | 0 |
| chromium | `composer-mobile-layout.spec.ts + composer-expand.spec.ts --project=chromium` | 10 passed | 0 |
| mobile | 同上 `--project=mobile` | 10 passed | 0 |
| 类型检查 | `npx tsc -p client/tsconfig.json --noEmit` / `-p server/tsconfig.json --noEmit` | 无输出 | 0 / 0 |
| 控件边界 | `node scripts/check-control-reuse.mjs` | passed | 0 |

日志：`/tmp/item38-20261212/final-webkit-chat2.log`、`final-chromium.log`、`final-mobile.log`。

## 3. I 组：Kimi 历史重载后同一回复出现两次（前轮已复现定位；本轮修复并复验，仅 stub 传输）

### 3.1 先复核当时线索

原全量 `/tmp/item23-final-testall-20261212-091158.log` 第 40 项：`webkit-chat › harness-sessions.spec.ts:655`，`phone.reload()` 后

```
Locator: getByRole('region', { name: '会话详情' }).getByText('Kimi stub 记得 从手机接着聊', { exact: true })
Expected: 1   Received: 2   14 × locator resolved to 2 elements
```

失败前后 WebServer 日志有 `PERSONAL_WORKER_ERROR` 与 `Transaction API error: Unable to start a transaction in the given time`，即当时 SQLite 单写者争用明显。现有测试单独复跑 4/4 通过（本次也复核 `--repeat-each=4`，4 passed），说明失败依赖时序而不是稳定布局。

### 3.2 可重放时间线复现

用同一 Kimi stub 环境（`HARNESS_TEST_KIMI_STORE` + `stub-kimi-acp.mjs` + 独立 node agent）重放“打开历史 → 发送 → 允许一次 → reload”，reload 后每 100ms 采样同一文本的 DOM 副本：

```
KIMI REPRO first-two {"at":427,"count":2,"turns":["kimi-turn-1","03197ea3-be91-4f69-889e-3233c655b024"]}
KIMI REPRO last        {"at":16867,"count":2,"turns":["kimi-turn-1","03197ea3-be91-4f69-889e-3233c655b024"]}
```

即 reload 后约 0.43s 出现两份，并持续到 16.9s 仍未收敛。同时刻两个数据源的消息标识（同一句文本、两个 id 空间）：

```
snapshot(客户端实时视图)
  kimi-turn-1:user / kimi-turn-1:answer:0（原有历史）
  03197ea3-…:user / …:thought:0 / 03197ea3-…:answer:1 = "Kimi stub 记得 从手机接着聊"
history(原生回放)
  kimi-turn-1:user = "原 Kimi 历史消息\n从手机接着聊"
  kimi-turn-1:thought:1 / kimi-turn-1:answer:2 = "Kimi stub 记得 从手机接着聊"
```

再把“原测试的断言”延后 700ms 执行，得到与全量完全一致的失败：

```
Error: expect(locator).toHaveCount(expected) failed
Locator: getByRole('region', { name: '会话详情' }).getByText('Kimi stub 记得 从手机接着聊', { exact: true })
Expected: 1   Received: 2   14 × locator resolved to 2 elements
```

### 3.3 机制

- 浏览器 reload 后，客户端先拿到服务端内存里**仍在的实时快照**（本轮 live turn 的 id 是命令 id：`<commandId>:user` / `<commandId>:answer:N`），再拿原生历史页（Kimi 走 `session/load` 回放，id 是合成序号 `kimi-turn-N:answer:M`）。
- `HarnessTimeline.mergeTurns` 只按 turn id / message id 去重，两个 id 空间不同 → 同一轮渲染两遍。行级文本一致，界面上就是同一句回复出现两次。
- 现有用例在 reload 后先等 `header [role=status] = 已连接` 再断言 1 份。实测历史页与快照的合并约在 0.43s 完成：断言落在这之前就通过（本轮 4/4、全量多数通过），落在之后就得到 2（全量那次、DB 事务压力让连接/读取更慢）。
- 因此这不是“偶发数据损坏”，而是**reload 后稳定存在的重复渲染**，只是原断言取样窗口把它遮住了。SQLite 事务压力只是把断言时间点推到窗口之后的放大器。

### 3.4 修前状态与边界

- 修前已复现、已定位；不按内容全局去重（会影响“连续发送同一句话”等正常场景）。
- 该用例是 stub（`server/test/stub-kimi-acp.mjs`），只证明 Dovun 侧解析/合并管线；**不声明真实 Kimi 供应商已验**。
- 真实 Kimi 原生回放是否也产生两套 id（ACP `session/load` 的 `user_message_chunk` 不带客户端消息 id）未在真实供应商上验证，保持未证实；本轮仍只覆盖 stub 传输。

修前证据（仍保留）：

- `/tmp/item38-20261212/kimi-repro/<case>/trace.zip`（16.9s 采样窗口的完整 trace）
- `/tmp/item38-20261212/kimi-repro2/<case>/trace.zip` + `test-failed-1.png`（延后断言复现原失败）
- 诊断用例源码：`/tmp/item38-20261212/artifacts/item38-kimi-repro.spec.ts`、`item38-diag.spec.ts`、`item38-scroll-diag.spec.ts`、`playwright.item38-diag.config.ts`、`playwright.item38-kimi.config.ts`

### 3.5 本轮修复（最小跨来源同轮身份归并）

1. **原生回放把两轮并成一轮**（修前实测确实发生，直接妨碍按轮对齐）。`kimiHistoryTurns` 在遇到下一条 `user_message_chunk` 时，上一轮最后一个 `answer` 仍缓存在 `run` 里、尚未写进 `items`，导致“是否开新轮”的判断读到的是“上一轮只有 user”，于是把新轮的用户文本追加到上一轮。修法：在处理 user chunk 前先 `closeRun(true)` 提交上一轮，再判断是否开新轮；同一条用户消息的多个 chunk 仍合并（`run` 为空、`items` 只有 user）。修后原生回放稳定得到 `kimi-turn-1`、`kimi-turn-2` 两轮。
2. **同轮跨来源 id 归并**。实时快照里本轮 turn id 是客户端命令 id（`<commandId>:user` 等），原生回放是 `kimi-turn-N`。在服务端 `readHarnessHistory` 返回前，用当前会话内存快照做**尾部按轮对齐**：只取实时快照中带 `clientCommandId` 的轮次（即本 Dovun 会话发出的轮次），与原生历史页尾部逐轮配对；配对还必须同时满足：两轮状态相同且已结束（completed/interrupted）、消息条数与角色序列一致、每条用户消息文本一致。满足后把原生历史的 turn/id、message id、tool turnId、artifact turnId/messageId、plan turnId 改成实时侧身份，并给历史用户消息补上 `clientCommandId`。不满足就原样返回，绝不按文本全局去重。
   - 关联依据：同一 runtime 内 prompt 串行发送、原生存储每个 prompt 追加一轮，且该原生会话由本 runtime 独占（占用时 provider 会拒绝），所以“实时已发轮次 ↔ 原生尾部轮次”是按序一一对应的；状态、角色和用户文本再作为一致性校验。若期间有别的客户端向同一原生会话追加轮次，尾部文本不一致，配对整体放弃（宁可暂时重复，不合并错轮）。
3. 只对 `harness === 'kimi'`、请求最新一页（`cursor` 为空）、内存快照与数据库 epoch 一致的会话生效；更早分页不参与，避免把旧轮改成本轮身份。不改 `mergeTurns` 的通用去重语义，不改其他 Harness。

### 3.6 修后回归证据

本项从 `72135b2` 接续并保留 `5a3f0f6` 的 WebKit 修复，提交 SHA 见工作项 38 的本轮回执；未推送、未合并、未发布。

新增稳定回归（`e2e/harness-sessions.spec.ts` 的 Kimi 用例，reload 段）：

- 用 `waitForResponse` 明确等待原生历史 `POST /history` 成功返回，再断言，不再靠取样窗口遮住问题。
- 断言历史页尾部 turn id 等于历史用户消息的 `clientCommandId`，且该终稿 `phase === 'final_answer'`、实时快照尾部消息与历史同 turnId/文本（跨来源身份一致）。
- 确认 DOM 只有 1 份该回复；再等 1s 让历史合并稳定后仍为 1 份（修前重复在 ~0.4s 出现并持续）。

| 批次 | 命令要点 | 结果 | 退出码 | 日志 |
| --- | --- | --- | --- | --- |
| 修前·延后断言复现 | 诊断 repro + `ITEM38_DELAY_ASSERT=1` | failed：Expected 1，Received 2（14× resolved to 2） | 1 | `/tmp/item38-20261212/kimi-fix-before.log` |
| 修前·新回归 | 新断言 + 回退产品修复 | failed：历史用户消息无 `clientCommandId` | 1 | `/tmp/item38-20261212/kimi-regression-prefix.log` |
| 修后·诊断采样 | 诊断 repro + `ITEM38_DELAY_ASSERT=1` | passed；`first-two undefined`，最后 1 份；两来源 id 完全一致 | 0 | `/tmp/item38-20261212/kimi-fix-after.log` |
| 修后·单跑 | `harness-sessions.spec.ts --grep "opens Kimi Code history"`（定稿提交复跑） | 1 passed | 0 | `/tmp/item38-20261212/kimi-regression-final.log`、`kimi-regression-final2.log` |
| 修后·复跑 | 同一用例 `--repeat-each=4`；定稿提交再 `--repeat-each=3` | 4 passed (23.5s)；3 passed (18.6s) | 0 | `/tmp/item38-20261212/kimi-repeat.log`、`kimi-repeat-final.log` |
| 修后·Harness 历史/恢复 | `harness-sessions.spec.ts` 全文件（ZCode/OpenCode/DSH/Kimi/桌面+手机同一会话/Codex 历史/长截图；定稿提交复跑） | 7 passed (1.1m) | 0 | `/tmp/item38-20261212/kimi-harness-all.log`、`kimi-harness-all-final.log` |
| 单测（服务端会话） | `server/src/harness-sessions.test.ts` | 10 passed | 0 | 输出见报告命令 |
| 单测 | `harness-history.test.ts` + `harness-kimi.test.ts` + `harness-timeline.test.ts` | 14 passed | 0 | 见下方命令 |
| 单测（客户端 merge） | `client .../harness-timeline-merge.test.ts` | 3 passed | 0 | 见下方命令 |
| 类型检查 | `npx tsc -p server/tsconfig.json --noEmit` / `-p client/tsconfig.json --noEmit` | 无输出 | 0 / 0 | — |

修后同一时刻两来源（诊断 spec 输出，截取）：

```
snapshot: kimi-turn-1:user / kimi-turn-1:answer:0
          2039dd35-…:user / 2039dd35-…:thought:0 / 2039dd35-…:answer:1
history : kimi-turn-1:user / kimi-turn-1:answer:0
          2039dd35-…:user / 2039dd35-…:thought:0 / 2039dd35-…:answer:1
```

单测命令：

```sh
cd server && DATABASE_URL="file:$PWD/../e2e/.data/item38-kimi-harness-all.db" \
  npx vitest run src/node-agent/harness-history.test.ts src/node-agent/harness-kimi.test.ts src/node-agent/harness-timeline.test.ts
cd client && npx vitest run src/components/workspace/harness-timeline-merge.test.ts
```

归并的边界（有意保留）：

- 只归并“本 Dovun 运行时发出且已结束”的轮次；历史更早的轮次、工具事件、中间过程与终稿都从原生历史保留。
- 相同文本的不同轮次仍是不同轮次（单测覆盖：两轮同文，归并后还是两条终稿）。
- 尾部用户文本不一致（例如桌面端期间追加过轮次）则放弃整段配对，不做内容级猜测。
- 实时快照已截断掉用户消息的轮次不归并（无 `clientCommandId` 可对齐），可能仍显示两份；属保守失败，不误合并。

## 4. 实际写入

| 文件 | 改动 |
| --- | --- |
| `client/src/components/chat/ChatComposer.tsx` | 展开/收起箭头与展开态发送按钮改用 `onMouseDown` 保住焦点（WebKit 触摸下 `onPointerDown` 取消会吞掉 click） |
| `e2e/composer-mobile-layout.spec.ts` | 长草稿末行改用真实按键；WebKit 键盘路径按平台 Tab 约定分流（仍用真实按键激活）；未改任何期望值 |
| `e2e/composer-expand.spec.ts` | mock 端口改读 `E2E_MOCK_PORT`（默认 4010 不变），支持隔离端口复核 |
| `server/src/node-agent/harness-kimi-library.ts` | 原生回放遇到下一条 user chunk 前先提交上一轮 buffer，避免两轮并成一轮 |
| `server/src/node-agent/harness-history.ts` | 新增 `adoptLiveTurnIdentities`：尾部按轮对齐，归并跨来源同轮身份（turn/message/tool/artifact/plan） |
| `server/src/application/harness-sessions.ts` | `readHarnessHistory` 在 Kimi 会话返回前把本次会话已发轮次与原生历史归并 |
| `server/src/node-agent/harness-history.test.ts` | 新增：归并正例、同文不同轮保留、文本不一致放弃、运行中不合并 |
| `server/src/node-agent/harness-kimi.test.ts` | 新增：原生回放两轮不再合并 |
| `e2e/harness-sessions.spec.ts` | Kimi reload 段改为等原生历史返回后断言身份一致 + 稳定后仍 1 份 |
| `docs/reports/2026-12-12-item38-webkit-expand-and-kimi-history.md` | 本报告（3.5/3.6 与写入清单） |

## 5. 剩余阻塞

1. I 组已按 stub 传输修复并通过修前/修后对照；真实 Kimi 供应商传输未验（由另一工作项负责），不能据此声明真实供应商已验。
2. 完整全量（Chromium/mobile/WebKit 全项目）留给后续独立任务在集成候选上跑一次；本轮跑 webkit-chat 的 `harness-sessions.spec.ts` 全文件、Kimi 用例复跑 4 次、直接相关单测与双端 tsc。
3. 同机另有任务占用默认 mock 端口 4010，后续跑本仓库 e2e 时需显式指定 `E2E_MOCK_PORT`，否则会与那个任务的 mock 互相干扰（本轮已遇到并已绕开）。
4. 归并依赖“实时快照仍保留该轮 user 消息（带 `clientCommandId`）”；快照消息窗口截断掉 user 消息时保守不归并。
