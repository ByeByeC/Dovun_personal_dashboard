# 工作项 43：集成后剩余两项浏览器失败收尾

## 0. 范围与结论

- 工作项：43（接续工作项 42；工作项 23 保持开放）。工作区 `/Users/byc/orca/workspaces/work-with-agent/dovun-item23-integrated-acceptance`。
- 承接已测试产品候选 `496c1fd81518b5bec7246af53a0087046f28f419`，新开本地修复分支 `fix/dovun-item43-20261212`；`integrate/dovun-item42-20261212`、其上的验收报告提交 `6ea0962` 及其他工作区未改动。
- 结论：工作项 42 全量里仅剩的两项失败都已定位到**可复现的具体原因**，并各自做最小修改后在冷启动重复运行中稳定通过；两项都不是“共享服务波动”一句话可以带过，也不能靠放宽断言掩盖。
  - Chromium `production-streaming`（首个带序号 SSE 事件丢失后恢复）：客户端恢复路径本身是正确的（丢帧后 22 ms 内按事务水位快照补回）；失败发生在**补回之后等模型首帧**，旧断言只给 5 s，而同文件其它用例对同一个被 mock 闸门按住的流给 20 s。修改：把“按水位快照补回”单独断言，首帧预算与同文件对齐。用 6 s 首帧延迟的对照实验可稳定复现旧失败、且新写法通过。
  - mobile `global-assistant`（全页导航保留任务草稿）：任务详情 sheet 还在从底部滑入时就读取 tab 条坐标，等到手势真正落下时该点已经变成标题输入框，产品按设计拒绝从文本框起手开导航抽屉。修改：等 tab 条位置稳定后再按当前位置起手。失败时 touchstart 实际命中 `TEXTAREA.task-title`，已用页面级探针取证。
- 在新 SHA `d5fe5c1` 上只跑了一次 `npm run test:all`：目标两项都通过；全量 `1424 passed / 258 skipped / 3 failed`（服务端 1835/44、客户端 946）。3 项失败都不在本项改动范围内，其中 1 项属原 40 项（`document-workspace` 上传续传，在冻结候选与本分支基线上同为 1/N 波动，隔离复跑 5/10、基线 3/10），2 项在 40 项之外（同一次全量的 chromium 变体、`schedule` 的 toast 遮挡）。没有为了变绿改产品、放宽断言或跳过用例。
- 未推送、未合并 PR、未发布、未关闭 #23；真实数据目录、真实登录、同步绑定均未触碰。

## 1. 分支、父链与提交

| 项 | 值 |
| --- | --- |
| 修复分支 | `fix/dovun-item43-20261212`（从 `496c1fd` 拉出） |
| 修复提交 | `d5fe5c1`（只改两个 e2e 规格文件） |
| 保留分支 | `integrate/dovun-item42-20261212` 仍在 `6ea0962`（报告提交），父链 `6ea0962 → 496c1fd` |
| 产品代码 | 本项未改 |

```text
d5fe5c1 test(e2e): settle the two remaining integrated browser red lights
496c1fd Merge branch 'dovun-native-events' into integrate/dovun-item42-20261212   ← 已测试产品候选
```

核对：`git merge-base --is-ancestor 496c1fd HEAD` 成立；工作树干净；`git diff 496c1fd..HEAD --stat` 仅两个 e2e 文件。

## 2. 运行条件与隔离

| 项 | 值 |
| --- | --- |
| 隔离库 | 每次运行独立 `E2E_DATABASE_FILE=agent-studio-item43-20261212-*.db`（`e2e/.data/`，仓库内、非真实数据） |
| 临时目录 | 由 `playwright.config.ts` 固定到 `e2e/.data/<db>-runtime`、`-blobs`、`-runner`（临时 `DOVUN_DATA_DIR`） |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0` |
| mock | 默认 `4010`；每次启动前确认 `3015/5175/4010` 无监听 |
| 真实数据（运行前后一致） | `~/Library/Application Support/dovun/dovun.db` 352,083,968 B / mtime `2026-12-11T11:20`；`sync-device.json` 171 B / mtime `2026-10-26T02:03` |

## 3. 失败 1：Chromium 首事件丢失后的恢复

### 3.1 原全量 trace 复核（只看证据，不先假定是共享服务）

证据来自工作项 42 保留的失败件：`/tmp/item42-20261212/full-run-test-results/production-streaming-a-new-f8c6b-uenced-SSE-event-is-missing-chromium/`（`trace.zip`、`error-context.md`、截图）。

| 观察点 | 事实 |
| --- | --- |
| 请求 | 全程只有 1 个 `POST /api/chat`（`06:17:24.234Z`，200，`text/event-stream`） |
| 恢复请求 | `GET /api/conversations/cmxk0w0em09lq2sh91gbce7r1/snapshot?limit=40` 在 `06:17:24.256Z`，即发送后 **22 ms**，200/3966 B —— 丢帧后的水位快照补回**确实发生且很快** |
| 终态 | 5.28 s 内没有第二个 snapshot、没有 `/api/agent/runs/:id/events`、没有 `done`/`error`；服务端 `run_state=running` 之后再无事件进入浏览器 |
| SVG 请求/可见状态 | `[data-block-type="svg"]` 元素根本不存在，因此没有 SVG 请求；页面快照只有用户气泡 + “正在处理…/停止生成” |
| 共享服务偏差 | 录制画面在上屏后 523 ms 静止，随后 **4.835 s 没有任何画面变化**，与“服务端该轮模型调用在这段时间没有产出首帧”一致 |

补充：客户端按 seq 缺口只做一次快照补回（`replayAfterSnapshot` 在水位覆盖已见事件时清掉 `bufferedGapRuns`）。trace 里发送后只有一个 snapshot、没有 `/events` 轮询、也没有 `done`，说明这 5 s 内**没有新事件进入浏览器**，不是客户端把事件丢掉后还在等下一次修复。

### 3.2 单独复跑（不能只凭这个下结论）

修复前在 `496c1fd` 上单独 `--repeat-each=10`：10/10 通过（`/tmp/item43-20261212/10-prodstream-repro.log`），与工作项 42 记录的 13 次一致。

### 3.3 最小对照实验（把原因钉死）

在 mock 的流式夹具上加一个**临时**环境变量延迟（`E2E_FIXTURE_FIRST_CHUNK_DELAY_MS`，把“第一段 SVG 内容”推迟 6 s，等价于全量里出现的那次首帧延迟），然后：

| 写法 | 结果 | 证据 |
| --- | --- | --- |
| 旧写法（5 s 隐式默认，`496c1fd` 版本） | 2/2 失败，错误与全量一模一样：`locator('[data-block-type="svg"]').locator('img')` 5 s 超时、`element(s) not found` | `/tmp/item43-20261212/30-control-legacy.log` |
| 新写法（先断言快照补回，再等首帧 20 s） | 2/2 通过（9.4 s / 7.9 s） | `/tmp/item43-20261212/31-control-fixed.log` |

结论：旧失败是“恢复已经成功、但等待模型首帧的预算只有 5 s”，不是恢复逻辑坏了，也不是 SVG 渲染坏了。临时夹具改动与对照用例已全部还原/删除，未进入提交。

### 3.4 修改（`e2e/production-streaming.spec.ts`）

```ts
// 只统计发送之后的历史快照请求：恢复路径用的是 `/api/conversations/:id/snapshot`。
const repairs: string[] = [];
let sentAt = 0;
page.on('request', r => {
  if (r.url().endsWith('/api/chat') && r.method() === 'POST') sentAt = Date.now();
  else if (sentAt && /\/api\/conversations\/[^/]+\/snapshot/.test(r.url())) repairs.push(r.url());
});
...
await expect.poll(() => repairs.length, { message: '按水位快照补回缺失的首个事件' }).toBeGreaterThan(0);
await expect(block.locator('img')).toBeVisible({ timeout: 20_000 });
```

- 新增的“按快照补回”断言把这条用例真正要证的行为提前固定住：恢复一旦坏掉，5 s 内就会失败，而不是靠后面等 20 s 的预算兜着。
- 20 s 与同文件 `pending` 块断言（`production-streaming.spec.ts` 主循环里的 `toBeVisible({ timeout: 20_000 })`）一致，仍然是“等同一个被 mock 按住、等待 release 的流”，没有放宽到 `waitForTimeout` 或跳过。
- 其余断言（`__droppedFirstEvent===1`、`data-block-status=pending`、release 后 `ready`、最终 SVG 含“最终节点”）全部保留。

修复后单独 `--repeat-each=10`：10/10 通过（`/tmp/item43-20261212/21-prodstream-fixed.log`）。

## 4. 失败 2：mobile 全页导航保留任务草稿

### 4.1 现象与基线对照

工作项 42 已记录：集成分支 `--repeat-each=3` 为 2/3（失败固定在 repeat1），基线 `3d28075` `--repeat-each=10` 为 9/10（同样 repeat1），错误相同，均为从任务详情 tab 区 `x=180` 起手后 `.assistant-navigation-sheet` 未出现。

### 4.2 页面级探针（临时用例，已删除）

探针复刻原用例，并在 `addInitScript` 里用捕获阶段监听 `touchstart/touchmove/touchend/touchcancel`，记录：触摸点 `elementFromPoint`、是否命中 `contentOwnsPan` 的元素（输入框/横向滚动容器/可拖动等）、任务详情 sheet 的 `getBoundingClientRect`、抽屉是否挂载。

结果（`/tmp/item43-20261212/11-mobile-probe.log`、`12-mobile-probe2.log`）：

- 失败次数的 touchstart 全部命中 `TEXTAREA.surface-inline-input task-writing task-title`，`owns=true`（12 次里 5 次失败，5/5 都是这个命中；通过的那些命中 tab 条）。
- 同一用例里连续读 tab 条位置：`384.2 → 326.8 → 296.2`（40 ms 一档，之后稳定在 296），即**读坐标时 sheet 还在从底部滑入，还会再上移约 88 px**。
- 读到的 tab 条是 `scrollWidth == clientWidth == 412`（没有横向溢出），`aria-modal="false"`、无 `data-dragging`、选择已折叠、字体已加载——手势守卫的其它分支都没有拦。

结论：用例读到的是动画中间态的 tab 条坐标，手势落下时该点已经是标题输入框；产品“文本框不触发全页导航”是既定行为（`contentOwnsPan`，有单测）。属于**测试的时序/操作假设**问题，产品不改。

### 4.3 修改（`e2e/global-assistant.spec.ts`）

```ts
// 任务详情从底部滑入，聚焦标题后仍会继续上移。先等 tab 条停稳再按当前位置起手；
// 否则手势落点会在动画中变成标题输入框，产品按设计拒绝在文本框上开导航抽屉。
const anchor = detail.locator('.dovun-detail-tabs');
let previousBox = '';
await expect.poll(async () => { /* 连续两次 boundingBox 相同才算稳定 */ }, { message: '任务详情 tab 条位置稳定' }).toBe(true);
const bounds = (await anchor.boundingBox())!;
```

与同文件已有做法一致（`dfec415` 里“完成复选框位置稳定”也是先 `expect.poll` 抽稳再取坐标）。断言全部保留：抽屉出现、返回页面后抽屉消失、标题仍是“全页面手势保留的草稿”。

修复后 `--repeat-each=16`（含首次冷启动）：16/16 通过（`/tmp/item43-20261212/20-mobile-fixed.log`，首次 4.8 s、其余 3.3 s）。

## 5. 直接相关回归

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| `production-streaming.spec.ts` + `global-assistant.spec.ts` 全文件（chromium + mobile） | 58/58 passed（3.0 min） | `/tmp/item43-20261212/43-keyreg-browser.log` |
| `npm run build` | exit 0（release:preflight + server tsc + client `tsc -b && vite build`，客户端 9.87 s） | `/tmp/item43-20261212/40-build.log` |
| `npm run i18n:check` | passed：16 命名空间、en/zh-CN、488 源文件、1463 条服务端消息 | `/tmp/item43-20261212/41-i18n.log` |
| `openspec validate dovun-task-ai-workflow --type change --strict --no-interactive` | `Change 'dovun-task-ai-workflow' is valid` | `/tmp/item43-20261212/42-openspec.log` |

## 6. 新 SHA 上的一次全量 `npm run test:all`

| 项 | 值 |
| --- | --- |
| 运行时间 | `2026-12-12T07:46:12Z` → `09:00:29Z`（real 4456.38 s） |
| SHA | `d5fe5c19af43b4383a305ed02e941a8b22b273f3`（本项修复提交） |
| 命令 | `E2E_DATABASE_FILE=agent-studio-item43-20261212-d5fe5c1.db DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 npm run test:all` |
| PID | `76486`（包装脚本 `/tmp/item43-20261212/run-testall.sh`） |
| 退出码 | `1` |
| 端口 | `3015/5175/4010`，启动前确认空闲，mock 保持默认 `4010` |
| 数据库 | `e2e/.data/agent-studio-item43-20261212-d5fe5c1.db`，883,204,096 B |
| 同步回读 | `sync_state` 0 行、`sync_devices` 2 行（本轮隔离浏览器设备）、`e2e/.data` 下无 `sync-device.json` |
| 真实数据 | `~/Library/Application Support/dovun/dovun.db` 前后均 352,083,968 B / mtime `2026-12-11T11:20`；`sync-device.json` 171 B / mtime `2026-10-26T02:03` |
| 磁盘 | 运行前 55 GiB → 运行后 52 GiB |

| 阶段 | 结果 |
| --- | --- |
| 服务端单测 | `1835 passed / 44 skipped`（206 文件通过 / 16 跳过） |
| 客户端单测 | `946 passed`（148 文件） |
| E2E | `1424 passed / 258 skipped / 3 failed`（1.1 h） |

日志 `/tmp/item43-20261212/50-testall.log`，元数据 `50-testall.meta`，失败 trace 已复制到 `/tmp/item43-20261212/full-run-test-results/`。

**目标两项都通过**（`✓ … production-streaming.spec.ts:115 … first sequenced SSE event is missing`、`✓ … global-assistant.spec.ts:584 … preserves the task editor draft`）。全量仍有 3 项失败，均不在本项改动范围内：

### 6.1 `document-workspace.spec.ts:230 › 上传中切换文档并刷新，附件只插回原文档`（chromium + mobile 各 1 次）

- 现象：从另一份文档返回后 15 s 内 `.document-resource-file` 一直不出现；失败时的页面快照里已恢复出 `evidence.zip` + “正文已存本机，等待附件上传”占位，但 trace 里返回后没有任何 `PUT /api/v1/library/uploads/*/content`，上传没有续传。
- 该用例在冻结候选 `6437391` 的 40 项清单里（`[mobile] › e2e/document-workspace.spec.ts:229`，现在行号为 230），工作项 42 的全量里它通过。
- 同 SHA 隔离复跑：mobile `--repeat-each=10` 为 **5 failed / 5 passed**；chromium+mobile 各 4 次为 1 failed / 7 passed。
- 基线对照（`496c1fd`，产品代码与本分支完全相同）mobile `--repeat-each=10` 为 **3 failed / 7 passed**，错误一致。
- 结论：这是**冻结候选上就存在的时序波动**，不是本项引入，也不是我改的两个文件能影响到的（不同 spec、无共享 helper）。本项没有足够证据把它归因到具体产品缺陷（上传状态停在 `uploading` 而不是 `failed`，续传触发条件没有逐次日志），因此**没有改产品、没有放宽该用例断言**，只记录并保留缺口。

### 6.2 `schedule.spec.ts:299 › 空白处创建支持输入法和取消，完成后保留且隐藏选择可恢复`（mobile，1 次）

- 现象：30 s 测试超时；点击“显示已完成”菜单项时，常驻 toast “已创建 1 项任务”（`data-sonner-toast`）持续拦截 pointer events（日志里有 55 次重试与被拦截截图）。
- 不在 40 项清单内。同 SHA 隔离复跑 chromium `--repeat-each=4` 为 4/4 通过。
- 结论：toast 遮挡造成的偶发失败，与本项改动无关，未改。

## 7. 原 40 项覆盖复核

`/tmp/item43-20261212/compare40.cjs` + `51-compare40.json`：`entries=40 pass=39 missing=1`。

唯一缺失就是 §6.1 的 mobile `document-workspace`（上传续传波动）；其余 39 项（含本轮修复的两项相关组、11 项 mobile 稳定红灯、4 项 webkit-chat composer、3 项 37 之外）全部通过。没有为了变绿而跳过、删除或放宽任何一项。


## 8. 实际写入文件

- `e2e/global-assistant.spec.ts`（等 sheet 停稳后再取 tab 条坐标）
- `e2e/production-streaming.spec.ts`（新增“按快照补回”断言；首帧预算对齐同文件 20 s）
- `docs/reports/2026-12-12-item43-browser-failures.md`（本报告）

临时件（未提交、已删除）：`e2e/zz-item43-probe.spec.ts`、`e2e/zz-legacy-prodstream.spec.ts`、`e2e/streaming-fixture.mjs` 的延迟开关。

## 9. 未验与边界

- 全量不是全绿：3 项失败见 §6，其中 1 项属原 40 项（`document-workspace` 上传续传，冻结候选与基线同为 1/N 波动），2 项为 40 项之外（同一次全量里该 `document-workspace` 的 chromium 变体、`schedule` toast 遮挡）。均未改产品、未放宽断言。
- 失败 1 只覆盖“按水位快照补回”这条路径。补回窗口内到达的事件会进入 `seenEvents` 并在水位判断里被当作连续/重复吸收（`runEventOrder`），如果某帧恰好落在“快照已读、补回未完成”的几个毫秒里且未进快照，UI 可能少应用一帧直到下一帧；本次没有证据表明该竞态发生过（trace 里补回 22 ms 完成、之后无事件），未改产品，只记录边界。
- 失败 1 里“服务端为什么那次 5 s 没产出首帧”仍未拿到直接证据（该轮数据库已被后续用例 reset 清空）：只能确认“浏览器侧 5.28 s 内没有任何新事件、恢复请求正常”。模型调用本身没有逐次计时日志，无法区分是 mock 进程、SQLite 写锁还是别的原因；未改产品。
- 失败 2 只覆盖真实 Chromium mobile emulation（Pixel 7）；iOS/WebKit 的手势与 sheet 动画未验。
- 真实 Kimi 供应商回放、Codex 重复/晚到、ZCode plan 审批、Grok Edit 审批等边界与工作项 42 结论一致，本项未扩大范围。
- 全量运行会重写 `docs/design/**/evidence/` 下 63 个截图/路由审计文件（含随机 topic id），已 `git checkout --` 还原，未提交。
- 未推送、未合并 PR、未发布；真实数据、真实登录、同步绑定均未触碰。

## 10. 复核命令

```sh
git log --oneline -2                     # d5fe5c1 / 496c1fd
git diff 496c1fd..HEAD --stat            # 仅两个 e2e 文件
npx playwright test e2e/production-streaming.spec.ts --project=chromium -g "first sequenced SSE event is missing" --repeat-each=10
npx playwright test e2e/global-assistant.spec.ts --project=mobile -g "preserves the task editor draft" --repeat-each=16
```
