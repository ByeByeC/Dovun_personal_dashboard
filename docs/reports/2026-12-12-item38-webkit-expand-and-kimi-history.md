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

## 3. I 组：Kimi 历史重载后同一回复出现两次（已复现定位，未修）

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

### 3.4 状态与边界（不得当作已修）

- 已复现、已定位，**未修**；不在本轮改动任何 merge/去重语义（内容级去重会影响“连续发送同一句话”等正常场景，需要产品与规格确认）。
- 该用例是 stub（`server/test/stub-kimi-acp.mjs`），只证明 Dovun 侧解析/合并管线；**不声明真实 Kimi 供应商已验**。
- 真实 Kimi 原生回放是否也产生两套 id（ACP `session/load` 的 `user_message_chunk` 不带客户端消息 id，推测同样无法对齐）未在真实供应商上验证，保持未证实。
- 现有测试的取样窗口问题保留原样（不新增一条必红断言）；修复该缺陷时应在历史页加载完成后补一条“reload 后同文本仍是 1 份”的断言。

证据文件：

- `/tmp/item38-20261212/kimi-repro/<case>/trace.zip`（16.9s 采样窗口的完整 trace）
- `/tmp/item38-20261212/kimi-repro2/<case>/trace.zip` + `test-failed-1.png`（延后断言复现原失败）
- 诊断用例源码：`/tmp/item38-20261212/artifacts/item38-kimi-repro.spec.ts`、`item38-diag.spec.ts`、`item38-scroll-diag.spec.ts`、`playwright.item38-diag.config.ts`、`playwright.item38-kimi.config.ts`

## 4. 实际写入

| 文件 | 改动 |
| --- | --- |
| `client/src/components/chat/ChatComposer.tsx` | 展开/收起箭头与展开态发送按钮改用 `onMouseDown` 保住焦点（WebKit 触摸下 `onPointerDown` 取消会吞掉 click） |
| `e2e/composer-mobile-layout.spec.ts` | 长草稿末行改用真实按键；WebKit 键盘路径按平台 Tab 约定分流（仍用真实按键激活）；未改任何期望值 |
| `e2e/composer-expand.spec.ts` | mock 端口改读 `E2E_MOCK_PORT`（默认 4010 不变），支持隔离端口复核 |
| `docs/reports/2026-12-12-item38-webkit-expand-and-kimi-history.md` | 本报告 |

## 5. 剩余阻塞

1. I 组未修：reload 后实时快照与原生回放的 id 空间不一致导致同一轮重复渲染；需要确定去重口径（按内容对齐最近一轮，或让 reload 后不再渲染实时快照的旧消息）后再改，并在历史页加载完成后补断言。
2. I 组只有 stub 证据，真实 Kimi 供应商未验。
3. 完整全量（Chromium/mobile/WebKit 全项目）留给后续独立任务在集成候选上跑一次；本轮只跑 webkit-chat 全项目与两个 composer 文件的跨项目回归。
4. 同机另有任务占用默认 mock 端口 4010，后续跑本仓库 e2e 时需显式指定 `E2E_MOCK_PORT`，否则会与那个任务的 mock 互相干扰（本轮已遇到并已绕开）。
