# 工作项 44：排期「显示已完成」菜单被提示条遮挡

## 0. 范围与结论

- 工作项：44（Dovun 重构 #23 的全量剩余项；#23 保持开放）。工作区 `/Users/byc/orca/workspaces/work-with-agent/dovun-schedule-toast-e2e`，分支 `dovun-schedule-toast-e2e`。
- 起点：`cf8c2b1`（仅上一轮报告提交）→ 父 `d5fe5c1`（工作项 43 的受测产品候选 `d5fe5c19af43b4383a305ed02e941a8b22b273f3`）→ `496c1fd`。`git merge-base --is-ancestor 496c1fd HEAD` 成立，工作树干净。
- 结论：这不是"共享服务波动"，也不是"toast 恰好飘过"的一次偶然。手机宽度下（Sonner 的 ≤600px 媒体查询让横幅占满整行）创建/完成两条 8 秒可撤销横幅**在几何上确实压住**排期页右上角「更多规划操作」及其菜单前两项；`已创建 1 项任务` 横幅的「撤销」按钮正好落在「更多规划操作」按钮中心。夹具的失败是**夹具时序**：它在横幅 400ms 入场动画结束前就点菜单项，冷/热机不同步时横幅先落到菜单上；而点击重试又把指针停在横幅上（Sonner 悬停暂停收起计时），于是 30s 打满。
- 用户实际：横幅存活的 8 秒内，右上角「更多」和前两项菜单确实不可点、不可见；在这 8 秒里点「更多」的位置会命中横幅的「撤销」，把刚完成/刚创建的任务撤销掉（已用真实 touch 手势复现）。这不是偶发，是宽度和层级决定的可重复现象。
- 本项已修：在 e2e 里等两条横幅按设计自行收起（`toHaveCount(0)`）再打开菜单；没有 force click、没有放宽点击超时、没有改产品、没有删任何断言。产品侧的「撤销」按钮压在「更多」触发点上的问题**未改**，作为后续项记录在 §8（改动位置/时长属于全局浮层设计决策，不在本项扩大范围）。
- 未推送、未合并 PR、未发布、未关 #23；真实数据、真实登录、全局配置、其他工作区均未触碰。

## 1. 分支、父链与提交

| 项 | 值 |
| --- | --- |
| 分支 | `dovun-schedule-toast-e2e` |
| 起点 | `cf8c2b1`（工作项 43 报告，仅文档） |
| 受测产品 | `d5fe5c1`（工作项 43 修复提交；本项未改产品代码） |
| 本项提交 | 本分支 HEAD：`e2e/schedule.spec.ts` + 本报告；产品代码未改 |

```text
cf8c2b1 docs(work): record item 43 browser failure closure and full-run evidence
d5fe5c1 test(e2e): settle the two remaining integrated browser red lights
496c1fd Merge branch 'dovun-native-events' into integrate/dovun-item42-20261212
```

`git diff cf8c2b1..HEAD --stat` 只有 `e2e/schedule.spec.ts` 与 `docs/reports/2026-12-12-item44-schedule-toast-overlap.md`（本报告）。

## 2. 运行条件与隔离

| 项 | 值 |
| --- | --- |
| 端口 | API `3715`、UI `5875`、mock `4610`（`E2E_API_PORT/E2E_UI_PORT/E2E_MOCK_PORT`，`playwright.config.ts` 支持；`e2e/fixtures.ts` 会把 spec 里的 `3015` 改写到 `E2E_API_URL`）。每次启动前后确认三者均空闲，无旧进程 |
| 数据库 | 独立 `E2E_DATABASE_FILE=agent-studio-item44-*.db`（仓库内 `e2e/.data/`） |
| 临时目录 | `DOVUN_DATA_DIR=e2e/.data/<db>-runtime`、`-blobs`、`-runner`（playwright 配置固定） |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0`；运行后 `sync_state=0`、`sync_devices=0`，`e2e/.data` 下无 `sync-device.json` |
| 真实数据（前后一致） | `~/Library/Application Support/dovun/dovun.db` 352,083,968 B / mtime `2026-12-11T11:20`；`sync-device.json` 171 B / mtime `2026-10-26T02:03` |
| 版本 | Node 22.17.1 / npm 10.9.2 / Playwright 1.63.0 / sonner 2.0.8 |
| 设备 | `mobile` 项目 = Pixel 7 设备描述，实测视口 `412×839`，dpr 2.625 |

## 3. 复现

修复前，在 `d5fe5c1` 的同一 spec 上用 `--project=mobile --repeat-each=4`：

```sh
E2E_API_PORT=3715 E2E_UI_PORT=5875 E2E_MOCK_PORT=4610 \
E2E_DATABASE_FILE=agent-studio-item44-20261212.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx playwright test e2e/schedule.spec.ts --project=mobile -g "空白处创建支持输入法和取消" --repeat-each=4
# 1 failed / 3 passed（repeat3 失败），exit=1，日志 /tmp/item44-repro-1.log
```

失败与工作项 43 全量 trace 完全同因：`getByRole('menuitemcheckbox', { name: '显示已完成' })` 的 `locator.click` 打满 30s，日志里 `54 × retrying click` 全部是 `<li data-sonner-toast data-type="success" data-expanded="true" data-index="1" …>` 和 `已创建 1 项任务` 拦截 pointer events。

全量 trace（`/tmp/item43-20261212/full-run-test-results/schedule-…-mobile/`）里的同一时刻截图显示：两条横幅叠在顶部，「显示已完成」「显示时间段背景」两项被完全盖住，只剩「按时间格显示」「管理时间段…」。

## 4. 证据（页面级探针，临时用例已删除）

探针复刻失败用例，在 `page.evaluate` 里读 `getBoundingClientRect`、`dataset`、`document.elementFromPoint`、`:hover` 链，并用 `page.touchscreen.tap` 做真实触摸点击。

### 4.1 寿命与状态

| 观察 | 结果 |
| --- | --- |
| 横幅来源 | `client/src/hooks/useTodo.ts` 的 `emitUndoBatch`：`toast.success(..., { duration: 8000, action: 撤销 })`；创建与完成各一条，互不合并（`undo-create` / `undo-complete`） |
| 指针停在别处 | 两条横幅 8s 后开始退出，DOM 在完成点击后约 **9.6s** 清空（8s duration + 0.4s 动画 + 1s 卸载；实测采样 8938ms 还有 1 条、9955ms 为 0） |
| 指针停在横幅上（点击重试后的真实状态） | `data-expanded="true"`，`hovered` 链为 `OL.toaster → LI.dovun-toast--undo → BUTTON.dovun-toast-action`；**12s 内一条都不收**（Sonner 在 `expanded/interacting/document.hidden` 时 `pauseTimer`） |
| 指针移开之后 | 再等 **8.6s** 才清空；本用例 `page.clock.setFixedTime` 让 `Date` 停住，Sonner 的 `remainingTime -= now - start` 恒为 0，所以恢复时是**重新计满 8s**，不是剩余时间 |

### 4.2 视口与几何（412×839，全部实测）

| 元素 | rect（x, y, w, h） |
| --- | --- |
| 顶部横幅（完成，front） | 16, 16, 380, 48 |
| 第二条横幅（创建，index=1，展开时） | 16, 78, 380, 48；横幅间 14px 空隙由 Sonner 的 `[data-expanded=true]::after` 桥接，命中测试仍归到横幅 |
| 横幅内「撤销」按钮 | 335, 26, 51, 28 |
| 「更多规划操作」触发按钮 | 360, 24, 36, 36（中心 378, 42） |
| 下拉菜单 | 255.4, 56, 140.6, 139.6 |
| 菜单项「显示已完成」 | 260.1, 60.8, 131.1, 30.4（中心 325.6, 76.0） |

命中测试：

- 触发按钮中心（378,42）→ `BUTTON.dovun-toast-action|撤销`，`closest('[data-sonner-toast]') = true`。横幅「撤销」与「更多」的位置重合，不是"差一点"。
- 菜单项中心（325.6,76.0）→ 横幅落地后是 `LI[data-sonner-toast][data-index=1]`；横幅还在入场（y 为负）时是菜单项本身。

### 4.3 宽度边界

只创建一条横幅时，逐宽度读「更多」按钮中心的命中：

| 视口宽 | 横幅 rect | 触发点命中 |
| --- | --- | --- |
| 375 | 16, 16, 343, 48 | `BUTTON.dovun-toast-action`（横幅） |
| 412 | 16, 16, 380, 48 | `BUTTON.dovun-toast-action`（横幅） |
| 600 | 16, 16, 568, 48 | `BUTTON.dovun-toast-action`（横幅） |
| 601 | 141.8, 24, 352, 48 | `BUTTON.surface-action`（页面按钮） |
| 768 | 208, 24, 352, 48 | 页面按钮 |

分界点正是 Sonner 的 `@media (max-width:600px)`：≤600px 时横幅宽度变成 `100% - mobile-offset`，从 x=16 铺到右边距；>600px 仍是 `--width:352px` 居中，够不到右上的触发按钮。桌面 chromium 之所以一直通过，是宽度而不是时序。

页面滚动后 `plan-focus` 头部随内容滚出视口（也验证过 scrollY=400 时触发按钮不在可点区域），此时横幅不再压住它；问题只在"顶部、横幅存活期内"。

### 4.4 正常用户手势

| 手势 | 结果 |
| --- | --- |
| 横幅落地后，真实 `touchscreen.tap` 在「更多」按钮中心 | **执行了「撤销」**：任务 `status` 从 `done` 回到 `todo`，横幅变成「已撤销」。即用户在完成/创建后的 8 秒内去点右上角「更多」，会让刚才的操作被撤销 |
| 菜单刚打开、横幅还在入场（y 为负）时，真实 tap 在「显示已完成」中心 | 正常切换，菜单关闭、任务被隐藏；说明拦截与否完全取决于横幅是否已经落到菜单上 |
| 鼠标停在横幅上不动 | 横幅保持 `data-expanded=true`，不自动收起（Sonner 的悬停暂停，产品行为） |
| 鼠标移开 | 按 §4.1 再计满 8s 后收起 |

### 4.5 夹具时序（为什么偶发）

工作项 43 全量 trace 的相对时间：创建点击 → 完成点击 `+289ms` → 点「更多规划操作」`+356ms` → 点「显示已完成」`+392ms`。创建/完成横幅在各自 POST 返回后挂载，入场动画 **400ms**（Sonner CSS）。

也就是说，夹具在横幅落地**前**约几十毫秒去点菜单项：机器快时点击先落下（命中菜单项，通过）；机器慢/有重试时横幅先落地（命中横幅，失败）。失败后 Playwright 原地重试，指针停在横幅上，`data-expanded=true` 让 8s 计时暂停，`page.clock.setFixedTime` 又让恢复后的剩余时间恒为满额，所以 30s 超时是"必然"的，不是又慢了一次。

## 5. 结论：夹具与用户分别如何被挡

- **夹具**：点击落在"横幅入场动画还没结束"的窗口里，属于**测试时序假设**；失败后又被 Sonner 的悬停暂停 + 固定时钟钉死 30s。这不是"菜单点不开"，也不是服务端问题。
- **用户**：不是"只有夹具会被挡"。≤600px 宽度下横幅存活 8 秒，右上角「更多」和菜单前两项确实被盖住；在这 8 秒里点「更多」的位置会撤销刚做的操作。8 秒后自行恢复，鼠标悬停会延长。用户不会被永久挡住（除非把指针一直停在横幅上），但"点更多却撤销了任务"是实际风险。

因此本项做两件事：把夹具改成"等横幅按设计收起"（§6），并把产品侧的重合作为后续项记录（§8），不在本项改全局浮层位置/时长。

## 6. 修改（`e2e/schedule.spec.ts`）

```ts
  const block = page.locator(`[data-task-id="${rows[0].id}"]`);
  await block.getByLabel('完成任务：输入法创建', { exact: true }).click();
  await expect(block.getByLabel('重开任务：输入法创建')).toBeChecked();
  // 创建/完成横幅是 8 秒的可撤销提示，手机上横跨整个顶部，压住右上角“更多规划操作”及其菜单前两项；
  // 指针停在横幅上还会暂停它的收起计时（Sonner 悬停暂停）。等横幅按设计自行收起再打开菜单，
  // 否则点击会落在横幅上并一直重试，而不是测到“隐藏选择可恢复”本身。
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 15_000 });
  await page.getByRole('button', { name: '更多规划操作', exact: true }).click();
```

- 这不是"放宽超时"：`toHaveCount(0)` 是一条正向断言（横幅必须按设计收起），失败时 15s 内就会红；15s 覆盖 8s duration + 动画 + 1s 卸载。
- 没有 force click，没有跳过菜单，也没有改产品。
- 原有断言全部保留：输入法组合期回车不提交、取消不落库、创建后的字段（`topicId:null`、`15:00–16:00`）、完成勾选、菜单切换、`reload` 后 `aria-checked=false`、再打开后任务恢复。
- 用例耗时从约 3s 变为约 11–12s（单次），仍在 30s 测试预算内。

## 7. 定向复验

| 检查 | 命令要点 | 结果 | 证据 |
| --- | --- | --- | --- |
| 修复前复现 | `--project=mobile --repeat-each=4` | 1 failed / 3 passed（与全量同因） | `/tmp/item44-repro-1.log` |
| 修复后 mobile | `-g "空白处创建支持输入法和取消" --repeat-each=6` | 6/6 passed | `/tmp/item44-fixed-mobile.log` |
| 修复后 mobile（最终） | 独立库 `agent-studio-item44-final.db`，`--repeat-each=10` | 10/10 passed（2.1 min，exit=0） | `/tmp/item44-final-mobile10.log` |
| 修复后 chromium | `--project=chromium --repeat-each=3` | 3/3 passed | `/tmp/item44-fixed-chromium.log` |
| 整个 `schedule.spec.ts`（mobile） | 单进程顺序跑 | 10 passed / 2 skipped | `/tmp/item44-schedule-mobile-full2.log` |
| 提交后再跑一次 | 独立库 `agent-studio-item44-postcommit.db` | 1/1 passed（13.2s） | `/tmp/item44-postcommit.log` |

说明：中途有一次把 mobile 与 chromium 两个 playwright 进程并行跑，两个进程共用仓库内 `test-results/`，报了 `playwright-artifacts` 的 ENOENT（3 failed），与本 spec 无关；该次不计入结论，已改单进程顺序重跑。单次运行只用一套端口与独立库。

## 8. 未处理与边界

- **产品侧未改**：≤600px 时横幅内「撤销」（335..386, 26..54）与排期「更多规划操作」（360..396, 24..60）重合，横幅落地后点击「更多」会撤销。修法涉及全局浮层位置或时长（`Toaster`/Sonner `position`、`offset`、`duration`），属于设计决策，与"不扩大既有设计/交互"相冲突，本项只记录并给出触发条件与证据。建议后续单独决定：手机端横幅改底部/让开页头右侧动作，或缩短可撤销窗口。
- **宽度边界只测了 375/412/600/601/768 五档**；分界与 Sonner 的 600px 媒体查询一致，未测横屏与平板中间态。
- **未测 iOS/WebKit**：本项只用 Chromium mobile emulation（Pixel 7）。
- **悬停暂停叠加固定时钟**：本 spec 的 `page.clock.setFixedTime` 会让 Sonner 恢复计时时用满额 8s（§4.1）。真实时钟下恢复后是剩余时间，会更短；本项没有改测试时钟，只把这一点写清。
- **全量未跑**：按任务要求只做定向复验，避免与另一路重复；`production-streaming`、`global-assistant` 等无关用例未动、未跑。
- 探针用例（`e2e/zz-item44-probe*.spec.ts`）已删除，未提交。
- 未推送、未合并 PR、未发布、未关 #23；真实数据、真实登录、同步绑定、全局配置均未改动。

## 9. 实际写入文件

- `e2e/schedule.spec.ts`（等创建/完成横幅按设计收起后再打开「更多规划操作」）
- `docs/reports/2026-12-12-item44-schedule-toast-overlap.md`（本报告）

## 10. 复核命令

```sh
git log --oneline -3                     # 本项提交 / cf8c2b1 / d5fe5c1
git diff cf8c2b1..HEAD --stat            # 仅 e2e/schedule.spec.ts (+ 本报告提交后)
E2E_API_PORT=3715 E2E_UI_PORT=5875 E2E_MOCK_PORT=4610 \
E2E_DATABASE_FILE=agent-studio-item44-final.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx playwright test e2e/schedule.spec.ts --project=mobile -g "空白处创建支持输入法和取消" --repeat-each=10
E2E_API_PORT=3715 E2E_UI_PORT=5875 E2E_MOCK_PORT=4610 \
E2E_DATABASE_FILE=agent-studio-item44-final.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npx playwright test e2e/schedule.spec.ts --project=mobile
```
