# 工作项 44：排期「显示已完成」菜单被提示条遮挡

## 0. 范围与结论

- 工作项：44（Dovun 重构 #23 的全量剩余项；#23 保持开放）。工作区 `/Users/byc/orca/workspaces/work-with-agent/dovun-schedule-toast-e2e`，分支 `dovun-schedule-toast-e2e`。
- 起点：`cf8c2b1`（仅上一轮报告提交）→ 父 `d5fe5c1`（工作项 43 的受测产品候选 `d5fe5c19af43b4383a305ed02e941a8b22b273f3`）→ `496c1fd`。`git merge-base --is-ancestor 496c1fd HEAD` 成立。
- 结论：这不是"共享服务波动"，也不是"toast 恰好飘过"的一次偶然。手机宽度下（Sonner 的 ≤600px 媒体查询让横幅占满整行）创建/完成两条 8 秒可撤销横幅**在几何上确实压住**排期页右上角「更多规划操作」及其菜单前两项；`已创建 1 项任务` 横幅的「撤销」按钮正好落在「更多规划操作」按钮中心（实测中心点命中 `BUTTON.dovun-toast-action`）。
- 夹具失败的直接原因是**点击时序**：在横幅 400ms 入场动画结束前就点菜单项，冷/热机不同步时横幅先落到菜单上；失败后的点击重试又把指针停在横幅上（Sonner 悬停暂停收起计时），30s 打满。
- 用户实际会受影响：横幅存活的 8 秒内，右上角「更多」和前两项菜单被盖住；在「更多」的位置点下去会命中「撤销」，把刚完成/刚创建的任务撤销掉（已用真实 touch 手势复现）。≤600px 成立，≥601px 时横幅是 352px 居中、碰不到右上角。
- 本项已做**移动端产品修复**：排期页在手机上把横幅放到浮动按钮行上方（`position="bottom-center"` + `--dovun-float-clearance`），页头动作、菜单和横幅自己的「撤销」都保持可点；桌面和其他页面仍是顶部居中，时长 8s 和撤销能力不变。e2e 侧：原用例恢复为修复前的写法，并新增"横幅在场时真实点击页头/菜单/撤销"的回归。修复前该回归在命中点断言处失败，修复后通过。
- 未推送、未合并 PR、未发布、未关 #23；真实数据、真实登录、全局配置、其他工作区均未触碰。

## 1. 分支、父链与提交

| 项 | 值 |
| --- | --- |
| 分支 | `dovun-schedule-toast-e2e` |
| 起点 | `cf8c2b1`（工作项 43 报告，仅文档） |
| 受测产品 | `d5fe5c1`（工作项 43 修复提交） |
| 本项提交 | 本分支 HEAD（见 §9）：`client/src/components/ui/sonner.tsx`、`client/src/main.tsx`、`server/src/agent/app-knowledge.ts`、`e2e/schedule.spec.ts` + 本报告 |

```text
cf8c2b1 docs(work): record item 43 browser failure closure and full-run evidence
d5fe5c1 test(e2e): settle the two remaining integrated browser red lights
496c1fd Merge branch 'dovun-native-events' into integrate/dovun-item42-20261212
```

## 2. 运行条件与隔离

| 项 | 值 |
| --- | --- |
| 端口 | API `3715`、UI `5875`、mock `4610`（`E2E_API_PORT/E2E_UI_PORT/E2E_MOCK_PORT`，`playwright.config.ts` 支持；`e2e/fixtures.ts` 会把 spec 里的 `3015` 改写到 `E2E_API_URL`）。每次启动前后确认三者均空闲 |
| 数据库 | 独立 `E2E_DATABASE_FILE=agent-studio-item44-*.db`（仓库内 `e2e/.data/`） |
| 临时目录 | `DOVUN_DATA_DIR=e2e/.data/<db>-runtime`、`-blobs`、`-runner`（playwright 配置固定） |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0`；运行后 `sync_state=0`、`sync_devices=0`，`e2e/.data` 下无 `sync-device.json` |
| 真实数据（前后一致） | `~/Library/Application Support/dovun/dovun.db` 352,083,968 B / mtime `2026-12-11T11:20`；`sync-device.json` 171 B / mtime `2026-10-26T02:03` |
| 版本 | Node 22.17.1 / npm 10.9.2 / Playwright 1.63.0 / sonner 2.0.8 |
| 设备 | `mobile` 项目 = Pixel 7 设备描述，实测视口 `412×839`，dpr 2.625 |

## 3. 复现（修复前）

在 `d5fe5c1` 的同一 spec 上用 `--project=mobile --repeat-each=4`：

```sh
E2E_API_PORT=3715 E2E_UI_PORT=5875 E2E_MOCK_PORT=4610 \
E2E_DATABASE_FILE=agent-studio-item44-20261212.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx playwright test e2e/schedule.spec.ts --project=mobile -g "空白处创建支持输入法和取消" --repeat-each=4
# 1 failed / 3 passed（repeat3 失败），exit=1，日志 /tmp/item44-repro-1.log
```

失败与工作项 43 全量 trace 完全同因：`getByRole('menuitemcheckbox', { name: '显示已完成' })` 的 `locator.click` 打满 30s，日志里 `54 × retrying click` 全部是 `<li data-sonner-toast data-type="success" data-expanded="true" data-index="1" …>` 和 `已创建 1 项任务` 拦截 pointer events。全量 trace（`/tmp/item43-20261212/full-run-test-results/schedule-…-mobile/`）截图显示：两条横幅叠在顶部，「显示已完成」「显示时间段背景」被完全盖住，只剩「按时间格显示」「管理时间段…」。

## 4. 证据（页面级探针，临时用例已删除）

探针复刻失败用例，在 `page.evaluate` 里读 `getBoundingClientRect`、`dataset`、`document.elementFromPoint`、`:hover` 链，并用 `page.touchscreen.tap` 做真实触摸点击。

### 4.1 寿命与状态

| 观察 | 结果 |
| --- | --- |
| 横幅来源 | `client/src/hooks/useTodo.ts` 的 `emitUndoBatch`：`toast.success(..., { duration: 8000, action: 撤销 })`；创建与完成各一条，互不合并（`undo-create` / `undo-complete`） |
| 指针停在别处 | 两条横幅 8s 后开始退出，DOM 在完成点击后约 **9.6s** 清空（8s duration + 0.4s 动画 + 1s 卸载；实测采样 8938ms 还有 1 条、9955ms 为 0） |
| 指针停在横幅上（点击重试后的真实状态） | `data-expanded="true"`，`hovered` 链为 `OL.toaster → LI.dovun-toast--undo → BUTTON.dovun-toast-action`；**12s 内一条都不收**（Sonner 在 `expanded/interacting/document.hidden` 时 `pauseTimer`） |
| 指针移开之后 | 再等 **8.6s** 才清空；本用例 `page.clock.setFixedTime` 让 `Date` 停住，Sonner 的 `remainingTime -= now - start` 恒为 0，所以恢复时是**重新计满 8s** |

### 4.2 视口与几何（412×839，修复前，全部实测）

| 元素 | rect（x, y, w, h） |
| --- | --- |
| 顶部横幅（完成，front） | 16, 16, 380, 48 |
| 第二条横幅（创建，index=1，展开时） | 16, 78, 380, 48；横幅间 14px 空隙由 Sonner 的 `[data-expanded=true]::after` 桥接，命中测试仍归到横幅 |
| 横幅内「撤销」按钮 | 335, 26, 51, 28 |
| 「更多规划操作」触发按钮 | 360, 24, 36, 36（中心 378, 42） |
| 下拉菜单 | 255.4, 56, 140.6, 139.6 |
| 菜单项「显示已完成」 | 260.1, 60.8, 131.1, 30.4（中心 325.6, 76.0） |

命中测试（修复前）：

- 触发按钮中心（378,42）→ `BUTTON.dovun-toast-action|撤销`，`closest('[data-sonner-toast]') = true`。横幅「撤销」与「更多」的位置重合，不是"差一点"。
- 菜单项中心（325.6,76.0）→ 横幅落地后是 `LI[data-sonner-toast][data-index=1]`；横幅还在入场（y 为负）时是菜单项本身。

### 4.3 宽度边界（修复前）

只创建一条横幅时，逐宽度读「更多」按钮中心的命中：

| 视口宽 | 横幅 rect | 触发点命中 |
| --- | --- | --- |
| 375 | 16, 16, 343, 48 | `BUTTON.dovun-toast-action`（横幅） |
| 412 | 16, 16, 380, 48 | `BUTTON.dovun-toast-action`（横幅） |
| 600 | 16, 16, 568, 48 | `BUTTON.dovun-toast-action`（横幅） |
| 601 | 141.8, 24, 352, 48 | `BUTTON.surface-action`（页面按钮） |
| 768 | 208, 24, 352, 48 | 页面按钮 |

分界点正是 Sonner 的 `@media (max-width:600px)`：≤600px 时横幅宽度变成 `100% - mobile-offset`；>600px 仍是 `--width:352px` 居中，够不到右上的触发按钮。桌面 chromium 之所以一直通过，是宽度而不是时序。

页面滚动后 `plan-focus` 头部随内容滚出视口（也验证过 scrollY=400 时触发按钮不在可点区域），此时横幅不再压住它；问题只在"顶部、横幅存活期内"。

### 4.4 正常用户手势（修复前）

| 手势 | 结果 |
| --- | --- |
| 横幅落地后，真实 `touchscreen.tap` 在「更多」按钮中心 | **执行了「撤销」**：任务 `status` 从 `done` 回到 `todo`，横幅变成「已撤销」 |
| 菜单刚打开、横幅还在入场（y 为负）时，真实 tap 在「显示已完成」中心 | 正常切换，菜单关闭；说明拦截与否取决于横幅是否已经落到菜单上 |
| 鼠标停在横幅上不动 | 横幅保持 `data-expanded=true`，不自动收起 |
| 鼠标移开 | 按 §4.1 再计满 8s 后收起 |

### 4.5 夹具时序（为什么偶发）

工作项 43 全量 trace 的相对时间：创建点击 → 完成点击 `+289ms` → 点「更多规划操作」`+356ms` → 点「显示已完成」`+392ms`。创建/完成横幅在各自 POST 返回后挂载，入场动画 **400ms**。

夹具在横幅落地**前**约几十毫秒去点菜单项：机器快时点击先落下（通过）；机器慢/有重试时横幅先落地（失败）。失败后 Playwright 原地重试，指针停在横幅上，`data-expanded=true` 让 8s 计时暂停，`page.clock.setFixedTime` 又让恢复后的剩余时间恒为满额，所以 30s 超时是"必然"的。

## 5. 结论：夹具与用户分别如何被挡

- **夹具**：点击落在"横幅入场动画还没结束"的窗口里，属于**测试时序假设**；失败后又被 Sonner 的悬停暂停 + 固定时钟钉死 30s。
- **用户**：不是"只有夹具会被挡"。≤600px 宽度下横幅存活 8 秒，右上角「更多」和菜单前两项被盖住；在这 8 秒里点「更多」的位置会撤销刚做的操作。8 秒后自行恢复，鼠标悬停会延长。

因此本项既修夹具时序，也修移动端横幅位置（§6）。

## 6. 修改

### 6.1 产品：手机排期页的横幅改到底部（`client/src/components/ui/sonner.tsx`、`client/src/main.tsx`）

```tsx
const phone = useMediaQuery("(max-width: 639px)")
const hash = useSyncExternalStore(subscribeToHash, hashSnapshot, hashServerSnapshot)
const planBanner = phone && hashRouteHead(hash) === "plan"
const bottomOffset = "var(--dovun-float-clearance, calc(76px + env(safe-area-inset-bottom)))"

<Sonner
  position={planBanner ? "bottom-center" : "top-center"}
  offset={{ bottom: bottomOffset }}
  mobileOffset={{ bottom: bottomOffset }}
```

- 只改**手机（≤639px）的排期页**：桌面和其他页面仍是顶部居中，横幅时长 8s、文案和「撤销」全部不变。
- 位置在手机浮动导航/助手按钮行之上（复用 `--dovun-float-clearance` = 76px + 安全区），按钮不被挡；`data-y-position` 也变成 `bottom`，横幅从下往上堆叠、进位方向正确。
- `main.tsx` 不再写死 `position="top-center"`，由组件按页面/宽度决定。
- 不涉及 z 层、时长、撤销逻辑，也不是"去掉撤销"或"等它自己消失"。

| 修复后实测（412×839） | 值 |
| --- | --- |
| toaster `data-y-position` | `bottom` |
| 横幅 rect | 16, 715, 380, 48（第二条 16, 663…，向上堆叠） |
| 浮动导航/助手按钮 | 16, 779, 44, 44 / 352, 779, 44, 44（不被覆盖） |
| 「更多规划操作」中心命中 | `BUTTON.surface-action`（页面按钮，不是横幅） |
| 菜单项中心命中 | 菜单项本身 |
| 桌面 1280×900 | toaster `data-y-position=top`，横幅 464, 24, 352, 48（不变） |

截图（浅色/深色/窄屏）在 `/tmp/item44-fix-light-412.png`、`/tmp/item44-fix-dark-412.png`、`/tmp/item44-fix-390.png`、`/tmp/item44-fix-600.png`、`/tmp/item44-fix-620.png`。

### 6.2 测试：恢复原用例 + 新增"横幅在场时真实点击"回归（`e2e/schedule.spec.ts`）

- 上一轮临时加的"等横幅消失"（`toHaveCount(0)`）已撤掉，原用例回到修复前的写法，直接在横幅存活期内打开菜单并切换「显示已完成」，全部原断言保留（输入法组合期回车不提交、取消不落库、创建字段、完成勾选、刷新后 `aria-checked=false`、再打开后任务恢复）。该等待只作为对照保留在上一轮记录里，不作为修复证据。
- 新增 `提示条显示时排期页头与菜单仍可点，撤销仍可用`：
  1. 创建并完成任务，断言 `[data-sonner-toast]` 有 2 条；
  2. 等横幅位置稳定（连续两次 `boundingBox` 相同），用 `elementFromPoint` 断言「更多规划操作」中心和「显示已完成」中心都**不是**横幅；
  3. 用真实 `tap()`（手机）或 `click()`（桌面）打开菜单、点「显示已完成」，断言完成项被隐藏；
  4. 横幅仍在场时点「已完成 1 项任务」的「撤销」，用 API 断言任务回到 `todo`（显式撤销仍可用）。

验收证据：**修复前该回归失败**在 `coveredByBanner('button[aria-label="更多规划操作"]')` 的 poll（`/tmp/item44-regress-nofix.log`，`Timeout 5000ms exceeded`），修复后通过。它断言的是命中点，不依赖入场动画的时序。

## 7. 定向复验

| 检查 | 命令要点 | 结果 | 证据 |
| --- | --- | --- | --- |
| 修复前复现 | `--project=mobile --repeat-each=4` | 1 failed / 3 passed（与全量同因） | `/tmp/item44-repro-1.log` |
| 新回归，修复前 | `-g "提示条显示时"` | 1 failed（命中点被横幅覆盖） | `/tmp/item44-regress-nofix.log` |
| 新回归，修复后 | mobile `--repeat-each=3` | 3/3 passed | `/tmp/item44-regress-mobile.log` |
| 原用例 + 新回归（mobile） | `-g "空白处创建支持输入法和取消\|提示条显示时" --repeat-each=6` | 12/12 passed（原用例约 3.1–3.3s） | `/tmp/item44-both-mobile.log` |
| 原用例 + 新回归（chromium） | 同上 `--repeat-each=3` | 6/6 passed | `/tmp/item44-both-chromium.log` |
| 整个 `schedule.spec.ts`（mobile） | 单进程顺序跑 | 11 passed / 2 skipped | `/tmp/item44-schedule-mobile-fix.log` |
| 整个 `schedule.spec.ts`（chromium） | 单进程顺序跑 | 13 passed | `/tmp/item44-schedule-chromium-fix.log` |
| 非排期页面的横幅 | `reminders.spec.ts --project=mobile -g "设置页修改默认提前量"` | 1/1 passed（顶部横幅仍正常） | `/tmp/item44-reminders.log` |
| `npm run build` | release:preflight + server tsc + client `tsc -b && vite build` | exit 0（客户端 14.17s） | `/tmp/item44-build.log` |
| `npm run controls:check` | 设计 token + 公共控件检查 | passed | `/tmp/item44-controls.log` |
| `npm run i18n:check` | 16 命名空间、488 源文件 | passed（未改文案） | `/tmp/item44-i18n.log` |
| 应用手册相关单测 | `vitest run server/src/assistant-context.test.ts server/src/work-request.test.ts`（临时库） | 48/48 passed | `/tmp/item44-appknowledge-test2.log` |

说明：中途有一次把 mobile 与 chromium 两个 playwright 进程并行跑，两个进程共用仓库内 `test-results/`，报了 `playwright-artifacts` 的 ENOENT，与本 spec 无关；该次不计入结论，后续全部单进程顺序执行。

## 8. 未处理与边界

- **其他页面的手机横幅仍在顶部**：今天、收集箱、清单等页面的页头也有右上角动作，理论上同样可能被横幅盖住；本项只按已证实范围改排期页，未扩大。若要把应用手册里"页面下方弹出横幅"统一到所有页面，需要单独决定（手机聊天页底部是输入框，底部横幅会盖住输入区，不能直接全站下移）。
- **排期页底部暂存栏**：底部横幅在暂存栏出现时会盖住暂存区的拖动行（栏头的隐藏和展开按钮仍可见、可点，暂存栏行本身没有按钮）。这是"临时浮层盖住内容"的一般情况，没有误触动作；如果要求暂存区也不被盖，需要再按暂存栏高度抬高偏移。
- **助手底部抽屉打开时**：排期页上打开助手抽屉后再触发创建/完成，横幅会出现在抽屉底部内容之上（toast 层高于抽屉），可能短暂盖住抽屉底部输入区。
- **宽度边界只测了 375/412/600/601/768/620**；分界与 Sonner 的 600px 媒体查询一致，未测横屏与平板中间态。
- **未测 iOS/WebKit**：本项只用 Chromium mobile emulation（Pixel 7）。
- **悬停暂停叠加固定时钟**：本 spec 的 `page.clock.setFixedTime` 会让 Sonner 恢复计时时用满额 8s（§4.1）。真实时钟下恢复后是剩余时间。
- **全量未跑**：按任务要求只做定向复验；服务端其余单测、客户端其余单测未跑（只跑了手册相关的两个文件）。
- 探针用例（`e2e/zz-item44-*.spec.ts`）已删除，未提交。
- 未推送、未合并 PR、未发布、未关 #23；真实数据、真实登录、同步绑定、全局配置均未改动。

## 9. 实际写入文件

- `client/src/components/ui/sonner.tsx`（手机排期页横幅改到底部浮动按钮之上）
- `client/src/main.tsx`（不再写死 `position="top-center"`）
- `server/src/agent/app-knowledge.ts`（应用手册：手机规划的撤销横幅位置与不挡页头动作）
- `e2e/schedule.spec.ts`（恢复原用例；新增"横幅在场时真实点击页头/菜单/撤销"回归）
- `docs/reports/2026-12-12-item44-schedule-toast-overlap.md`（本报告）

## 10. 复核命令

```sh
git log --oneline -3                     # 本项提交 / cf8c2b1 / d5fe5c1
git diff cf8c2b1..HEAD --stat
E2E_API_PORT=3715 E2E_UI_PORT=5875 E2E_MOCK_PORT=4610 \
E2E_DATABASE_FILE=agent-studio-item44-final2.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx playwright test e2e/schedule.spec.ts --project=mobile \
  -g "空白处创建支持输入法和取消|提示条显示时" --repeat-each=6
E2E_API_PORT=3715 E2E_UI_PORT=5875 E2E_MOCK_PORT=4610 \
E2E_DATABASE_FILE=agent-studio-item44-final2.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx playwright test e2e/schedule.spec.ts --project=mobile
```
