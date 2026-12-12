# 工作项 49：手机排期提示条遮挡修复与最终候选全量验收

## 0. 范围与结论

- 工作项：49（Dovun 重构 #23 的续项；#23 保持开放）。工作区 `/Users/byc/orca/workspaces/work-with-agent/dovun-item23-integrated-acceptance`。
- 起点：`integrate/dovun-item47-20261212` 的 `9d45b32`（工作项 47 报告提交），受测产品代码 `2b6183b`；开工时工作树干净。原分支保留不动。
- 本项新建本地分支 `fix/dovun-item49-20261212`，修复提交 `2233953`；随后按主控清单新建集成分支 `integrate/dovun-item49-48-20261212`，从 `2233953` 按父链顺序 `cherry-pick -x` 工作项 48 的六项提交，并补一条缺失的服务端英文词条提交 `21ae20c`。
- 结论：
  - 手机排期页的创建/完成/移入回收站提示条现在按**实际几何**让开页头菜单、暂存栏可拖动行、助手输入与发送、3/4 抽屉里的控件；显示时长仍为 8 秒，横幅「撤销」、导航/助手浮动按钮、键盘和原有布局约束均保留，没有做全站 Toast 迁移。
  - 412×839 修前用真实浏览器复现 4 项失败；修后定向 15/15（repeat 3）、`schedule.spec.ts` 全量 29 passed / 7 skipped；375/360/600 窄屏与桌面复验通过。
  - 工作项 48 的 Kimi 活跃会话历史修复已接入并通过逐文件一致性核对；26 项聚焦回归、构建、controls、i18n、OpenSpec 通过。
  - 正式全量：`2233953` 上 exit 1（1432 passed / 263 skipped / 2 failed，两项均为本项外的共享服务时序抖动，隔离复跑 3/3 通过）；最终候选 `21ae20c` 上 exit 0（1434 passed / 263 skipped / 0 failed，1.1 小时）。
- 未推送、未合并 PR、未发布、未安装；真实数据、真实登录、同步绑定、日常 Dovun 均未触碰。

## 1. 分支、父链与提交

| 项 | 值 |
| --- | --- |
| 修复分支 | `fix/dovun-item49-20261212`（起点 `9d45b32`） |
| 修复提交 | `2233953` fix(plan): keep phone banners clear of the staging dock and open sheets |
| 集成分支 | `integrate/dovun-item49-48-20261212`（从 `2233953` 新建） |
| 最终候选 | `21ae20c` fix(i18n): translate Kimi active-history messages |
| 保留分支 | `integrate/dovun-item47-20261212` 仍在 `9d45b32`；工作项 48 的原分支与 worktree 未动 |

### 1.1 工作项 48 合入提交（新 SHA ↔ 来源 SHA）

| 新 SHA | 来源 SHA | 标题 |
| --- | --- | --- |
| `a8904de` | `1fb3b8c` | test(work): verify Codex reconnect and Kimi/Claude history recovery |
| `7742157` | `d24d090` | docs(work): record item 48 native gap evidence |
| `b6ee75e` | `209ad63` | fix(harness): reuse the live Kimi connection for active history |
| `73f2590` | `49953a0` | docs(work): record item 48 Kimi fix SHA |
| `bddcc5d` | `2acc4c9` | test(work): verify Kimi busy-turn history boundary |
| `bf27669` | `d3e5897` | docs(work): record item 48 busy-turn evidence SHA |
| `21ae20c` | 集成补充 | fix(i18n): translate Kimi active-history messages |

亲缘与内容核对：

```text
1fb3b8c → d24d090 → 209ad63 → 49953a0 → 2acc4c9 → d3e5897   父链连续，起点 9d45b32
git log 2233953..HEAD --format=%B | grep -c "cherry picked from commit"   # 6
git diff --stat d3e5897 HEAD -- <item48 的 10 个文件>                    # 空
git diff --stat 2233953 HEAD -- client/src/components/ui/sonner.tsx \
  e2e/schedule.spec.ts server/src/agent/app-knowledge.ts                  # 空
```

### 1.2 集成补充：缺失的英文服务端词条

工作项 48 新增了 3 条中文服务端消息，但没有对应英文词条，接入后 `npm run build` 在 `release:preflight` 的 i18n 检查处失败：

```text
server/src/node-agent/agent.ts:455: 无法读取 Kimi 对话
server/src/node-agent/harness-controller.ts:1111: Kimi Code 正在读取历史，请稍后再试
server/src/node-agent/harness-controller.ts:1113: Kimi Code 正在处理当前轮，请稍后再读取历史
```

在 `server/src/i18n/locales/en.ts` 补齐三条英文后 `npm run i18n:check` 通过（1466 条服务端消息），构建恢复 exit 0。该提交只动词条，不改行为。

## 2. 修改内容

### 2.1 手机排期横幅（`client/src/components/ui/sonner.tsx`）

- 保留 `phone && hashRouteHead(hash) === "plan"` 才启用排期专用落点；桌面与其他页面仍是顶部居中。
- 新增 `usePlanBannerPlacement`，按当前 DOM 实际矩形计算：
  - 有 `.dovun-mobile-sheet`（任务详情 / 助手 / 待安排）时，取最小 `top`；上方放得下整组横幅就底部锚定到抽屉顶边之上 8px；接近全屏、上方放不下时改为抽屉页头下方顶部锚定，让开抽屉页头、输入框和发送。
  - 没有抽屉而有 `.plan-mobile-dock` 时，底部锚定到整条暂存栏上方 8px，最后一行拖动入口和栏头按钮都不被盖。
  - 其余情况保持原 `--dovun-float-clearance`（76px + 安全区）。
- 几何跟踪使用 `MutationObserver`（class/style/抽屉与暂存属性）、resize、scroll、visualViewport、以及 `animationend/transitionend` 的最终补测；动画期间另跟有限帧，避免抽屉升起/吸附停在中间档。
- 不改变 z 层、8 秒寿命、撤销 action、导航/助手浮动按钮或共享 Toast 材质；没有新增全局 Toast 迁移。

### 2.2 工作项 48 Kimi 修复（接入，未重写）

- `server/src/node-agent/harness-controller.ts`：新增 `readActiveHistory`，仅在 Kimi 活跃 runtime、线程与 cwd 精确匹配时复用同一条 ACP 连接读取历史；忙态/并发读取拒绝，关闭或线程不匹配返回 `null` 走原 library fallback；`processLease` 等 `historyRead`，`parkIfIdle` 在读取期间不关闭。
- `server/src/node-agent/agent.ts`：`answerHarnessRead` 对 `history + kimi` 先查活跃 controller，匹配则用实时连接结果，不再落到会 409 的第二 CLI。
- 复核结论：正常入口、队列串行、忙态拒绝、并发拒绝、关闭/切线程回退都有确定性覆盖；真实 Kimi 2.9.0 的 200、忙态 409、关闭后读取和终稿不重复证据由工作项 48 原分支提供，本次合入文件与来源逐字节一致。

## 3. 修前复现（412×839，真实浏览器）

在 `2b6183b` 产品代码 + 本项新增回归上，4 项回归全部失败（`/tmp/item49-prefix-fail.log`）：

| 场景 | 修前几何 | 修前命中 |
| --- | --- | --- |
| 暂存栏 3 行 + 两条横幅 | 横幅 `16,715,380,48` / `26,702,361,46`；暂存栏 `0,564,412,199`，最后一行 `18,709,376,44` | 最后一行中心命中 `LI[data-sonner-toast]` |
| 助手 3/4 抽屉 + 两条横幅 | 抽屉 `0,210,412,629`；输入框 `12,675,388,152` | 输入框中心命中 `LI.dovun-toast`；发送中心未命中 |
| 任务详情 3/4 抽屉，滚到底部 | 子任务输入 `704..740` | 中心命中横幅 |
| 375×667 窄屏 + 暂存栏 | 横幅在底部覆盖暂存栏 | 几何与命中均失败 |

失败输出：

```text
4 failed
  mobile › 提示条显示时暂存栏最后一行仍能拖动，栏头仍可展开
  mobile › 提示条显示时助手输入与发送不被盖住
  mobile › 提示条显示时任务详情底部控件仍可点
  mobile › 窄屏 375×667 下提示条仍让开暂存栏和页头
```

## 4. 修后几何与动作验证（412×839）

| 场景 | 修后几何 | 命中/动作 |
| --- | --- | --- |
| 暂存栏 | 横幅底部 556，暂存栏顶 564 | 最后一行中心命中行内 `SPAN`；真实触摸从该行起手，拖动遮罩出现、时间格 `data-over`，取消后 3 行仍在 |
| 助手 | 横幅 `141..202`，抽屉顶 210 | 输入框中心命中 `TEXTAREA`，tap 后聚焦并可输入；发送中心不命中横幅 |
| 任务详情 | 横幅 `155..203`，抽屉顶 210 | 滚到底部后子任务输入中心不命中横幅，tap 后聚焦 |
| 抽屉接近全屏（补充探针） | 顶部锚定 139px | 关闭、详情页签、发送均不被盖，横幅仍在视口内，撤销可达 |
| 360×740 / 600×800（补充探针） | 360：横幅底 457 / 暂存栏顶 465；600：457 / 517 | 均整体让开暂存栏；助手抽屉 185/200 时横幅在其上方，输入不命中 |
| 桌面 1280 | `data-y-position=top`，横幅水平居中 | 与「更多规划操作」无水平交集；原页头/菜单/撤销回归通过 |

## 5. 定向复验与检查

| 检查 | 命令要点 | 结果 | 退出码 |
| --- | --- | --- | --- |
| 新增排期回归 | `schedule.spec.ts -g "提示条显示时暂存栏\|提示条显示时助手\|提示条显示时任务详情\|窄屏 375\|提示条显示时排期页头" --project=mobile --repeat-each=3` | 15/15 passed | 0 |
| 排期全量 | `schedule.spec.ts --project=mobile --project=chromium` | 29 passed / 7 skipped | 0 |
| 桌面提示条 | `-g "桌面提示条仍在顶部居中\|提示条显示时排期页头" --project=chromium` | 2/2 passed | 0 |
| 非排期页手机横幅 | `reminders.spec.ts --project=mobile -g "设置页修改默认提前量"` | 1/1 passed | 0 |
| 上传续传单测 | `cd client && npx vitest run src/lib/documents/session.test.ts` | 54/54 passed | 0 |
| 上传续传 e2e | `document-workspace.spec.ts -g "上传中切换文档并刷新" --project=mobile --project=chromium --repeat-each=10` | 20/20 passed | 0 |
| 工作项 48 聚焦回归 | `harness-active-history` + `harness-kimi` + `harness-history` + `harness-sessions` | 4 files / 26 tests passed | 0 |
| 构建 | `npm run build`（release:preflight + server tsc + client tsc/vite） | 通过；仅有既有 chunk 体积告警 | 0 |
| 公共控件 | `npm run controls:check` | `Shared control boundary passed` | 0 |
| 国际化 | `npm run i18n:check` | 16 命名空间、488 源文件、1466 服务端消息 | 0 |
| OpenSpec | `openspec validate --all --strict` | 2 passed / 0 failed | 0 |
| 空白 | `git diff --check` | 无输出 | 0 |

## 6. 正式全量一：`2233953`（工作项 49 修复，未含 Kimi）

- 运行：`npm run test:all`，PID 45812，`2026-12-12T14:25:27Z` → `2026-12-12T15:39:09Z`，日志 `/tmp/item49-full-2233953/test-all.log`，SHA `2233953`。
- 退出码：**1**。
- 汇总：e2e **1432 passed / 263 skipped / 2 failed**（1.1 小时）；服务端 1835 passed / 44 skipped；客户端 948/948。
- 说明：首次用前台 shell 加 `&` 启动的进程随 shell 退出被终止，只完成迁移、没有测试输出和退出码，不计入证据；随后用后台原生命令启动上述唯一一次正式 run。

失败逐项分类：

| 失败 | 证据 | 分类与处理 |
| --- | --- | --- |
| chromium `assistant-html-blocks`「贴底：内容变高时停在底部」 | `distanceFromBottom=900`（期望 ≤2），trace 在 `/tmp/item49-full-2233953/assistant-html-blocks-…-chromium/` | 本项改动面之外。该用例在隔离新库 `--repeat-each=3` **3/3 通过**；判定为 1.1 小时共享 mock/服务的时序抖动，未改产品/断言，列为已复验抖动 |
| chromium `composer-mobile-layout`「320px 学习助手：聚焦增高…」 | `locator.evaluate: AbortError: The user aborted a request`（等待 `animation.finished` 时动画被取消） | 本项改动面之外，属测试内部等待动画完成的竞态；隔离新库 `--repeat-each=3` **3/3 通过**，未改产品/断言，列为已复验抖动 |

原工作项 23/43 记录的红灯（mobile 文档/知识/页头组、WebKit 输入条、production-streaming、global-assistant、document-workspace 上传、schedule 遮挡）在本轮全量中均已通过，未再出现。

## 7. 正式全量二：`21ae20c`（最终候选）

- 运行：`npm run test:all`，PID 19716，`2026-12-12T15:43:19Z` → `2026-12-12T16:57:34Z`，日志 `/tmp/item49-final-21ae20c/test-all.log`，SHA `21ae20c`。
- 退出码：**0**。
- 汇总：
  - 服务端：207 files passed / 21 skipped；**1839 passed / 49 skipped / 0 failed**（较 `2233953` 新增 4 条 Kimi 活跃历史单测，新增 opt-in 真实探针按设计 skipped）。
  - 客户端：148 files；**948/948 passed**。
  - e2e：**1434 passed / 263 skipped / 0 failed**，1.1 小时。
- 失败归因：无失败，无需修复或未收口项。

## 8. 隔离、数据与同步

| 项 | 值 |
| --- | --- |
| 端口 | 定向 `4010`（既有 mock）、`3815/5915` 等；全量 `4010`、`3821/5921`；启动前后 `lsof` 确认空闲 |
| 数据库 | 每次独立 `E2E_DATABASE_FILE`（`e2e/.data/`）：`agent-studio-item49-*`；全量 `agent-studio-item49-full-2233953.db`、`agent-studio-item49-final-21ae20c.db` |
| 临时数据目录 | `playwright.config.ts` 固定到 `e2e/.data/<db>-runtime/-blobs/-runner`；`npm test` 自己创建 `/tmp/dovun-unit-*` |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0` |
| 未绑定核对 | 两个全量库 `sync_state` 行数 0；`e2e/.data` 下无 `sync-device.json`。`sync_devices` 的 2 行名称为 `isolated-browser-regression`，来自配对/隔离浏览器用例，不是远端绑定 |
| 真实数据（前后一致） | `~/Library/Application Support/dovun/dovun.db` 352,083,968 B / mtime `2026-12-11 11:20` / md5 `6460f30684168a914a582eecd93991df`；`sync-device.json` 171 B / mtime `2026-10-26 02:03` / md5 `d49aa57aff65c0d00963bbff8cd2fcaa` |
| 测试产物 | 全量会覆盖仓库内 `docs/design/**/evidence/` 的截图与审计 JSON；运行前 `git status --porcelain` 为空，运行后已用 `git restore` 恢复，最终工作树干净。日志、退出码、失败 trace 均保留在 `/tmp/item49-*` |

## 9. 边界与未覆盖

1. 抽屉接近全屏（用户手动拉满或输入框展开）时上方没有整组横幅空间，横幅落在抽屉页头下方；此时会覆盖滚动内容，但不盖页头、输入与发送、底部浮动按钮，撤销仍可达。3/4 抽屉则完全不与抽屉相交。
2. 只测 Chromium（桌面 + Pixel 7 仿真）及 360/375/600 窄屏；未跑 WebKit/iOS、真机、横屏/平板中间宽度。
3. 工作项 48 的真实 Kimi 2.9.0 证据来自其原分支（200、忙态 409、关闭后读取、终稿不重复）；本次合入文件与来源逐字节一致，为避免触碰真实登录未重复跑真实 vendor 探针。
4. 其他页面的手机横幅仍在顶部（按设计未改）；排期页之外的输入区不受本次落点影响。
5. 全量中两项外部用例的共享服务抖动已在 §6 用隔离 3/3 复跑分类，未改产品、未放宽断言。

## 10. 实际写入文件

- `client/src/components/ui/sonner.tsx`（手机排期横幅动态落点）
- `e2e/schedule.spec.ts`（4 个新回归 + 桌面/窄屏覆盖 + 触摸拖动助手；原有回归保留）
- `server/src/agent/app-knowledge.ts`（应用手册：横幅让开暂存栏/抽屉/输入与发送）
- `server/src/i18n/locales/en.ts`（工作项 48 三条服务端消息英文词条）
- 工作项 48 的 10 个接入文件（`server/src/node-agent/*`、`server/src/real-vendor-*`、`docs/reports/2026-12-12-item48-*`）
- 本报告。

测试产物（均被忽略或已恢复，未入库）：`e2e/.data/agent-studio-item49-*`、`test-results/`、`/tmp/item49-*`。

## 11. 复核命令

```sh
git log --oneline -9
git diff --stat 2233953 HEAD
git diff --stat d3e5897 HEAD -- server/src/node-agent/agent.ts \
  server/src/node-agent/harness-controller.ts server/src/node-agent/harness-active-history.test.ts \
  server/src/real-vendor-kimi-history.test.ts server/src/real-vendor-kimi-busy-history.test.ts \
  server/src/real-vendor-codex-reconnect.test.ts server/src/real-vendor-claude-recovery.test.ts \
  server/src/real-vendor-kimi-history-lock.test.ts \
  docs/reports/2026-12-12-item48-kimi-active-history-fix.md docs/reports/2026-12-12-item48-native-gaps.md

cd server
DATABASE_URL='file:/tmp/item49-item48-unit/test.db' DOVUN_DATA_DIR=/tmp/item49-item48-unit/runtime \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx vitest run src/node-agent/harness-active-history.test.ts \
  src/node-agent/harness-kimi.test.ts src/node-agent/harness-history.test.ts src/harness-sessions.test.ts

cd ..
E2E_API_PORT=3820 E2E_UI_PORT=5920 E2E_MOCK_PORT=4010 \
E2E_DATABASE_FILE=agent-studio-item49-integrated.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx playwright test e2e/schedule.spec.ts --project=mobile --project=chromium

npm run build && npm run controls:check && npm run i18n:check
openspec validate --all --strict
git status --porcelain
```
