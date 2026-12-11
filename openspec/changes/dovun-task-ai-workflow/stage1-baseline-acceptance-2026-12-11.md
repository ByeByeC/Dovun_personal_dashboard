# 阶段 1 原版基线收口记录（2026-12-11）

本页只记录阶段 1（1.2–1.4）的原版基线复跑，不代表 1.1 的文档复核或阶段 2–6 的完成。所有命令在本地分支执行，未推送、未合入、未发布；未启停 VM、未改宿主安全配置。

## 分支与环境

| 项目 | 值 |
| --- | --- |
| 分支 | `ByeByeC/dovun-stage1-baseline-close`（从已验证的 `e3a904b` 新建） |
| 基线提交 | `e3a904b0e9026d92a753ae93ab50886f6c4c83f8` |
| 隔离入口 | 复用 `e3a904b` 的真实浏览器个人目录/回环阻断方案，抽到 `e2e/stage1-browser-isolation.ts` |
| 旧分支 | `ByeByeC/dovun-shadow-baseline-fix`、`ByeByeC/dovun-harness-process-isolation`、`ByeByeC/dovun-stage6-browser-acceptance` 均未改动 |
| 系统 | macOS 26.4（25E246）arm64；Node 22.17.1；npm 10.9.2；tsx 4.23.13；Playwright 1.63.0 |
| 依赖 | 复用工作树既有 `node_modules`（未执行 `npm ci`，见下）；Prisma Client 已生成且与 schema 匹配 |
| 磁盘 | 开始时共享 APFS 可用 93 GiB；临时 SQLite 在 `e2e/.data/baseline-stage1.db` 与系统临时目录 |

`npm ci` 未执行：本工作树复用已安装依赖（客户端/服务端 `node_modules` 为本机共享依赖），重装会删改其他 Worker 正在使用的依赖树，且不在本次“复用既有依赖”范围内。该层按未运行记录，不计为通过。

## 原有用例覆盖核对

- 历史记录（`2d29a0f` 的 `tasks.md` 2.5）为服务端 1700/1705 通过、5 个既有编排 `drive timeout`、隔离复跑 9/9；客户端 892/892；BDD 45/45；Platform 4/4；Harness 5/7（2 个“项目位置验证 pending”在基线 `b5eb017` 复现）。
- 当前基线 `e3a904b` 的 `npm test` 实测为服务端 191 文件/1683 测试全部通过（无 drive timeout），客户端 136 文件/892 测试通过，退出码 0；`src/orchestration.test.ts` 7/7 通过（45.3 s），`orchestration-phase2.test.ts` 2/2 通过。
- 六个 location 类红灯的仓库内可定位证据只有 `tasks.md` 2.5 的 2 个 Harness “项目位置验证 pending”。本轮核心与编排复跑中相关用例均通过：`harness-sessions.spec.ts` 7/7（含位置验证的 811、1397 两项），`orchestration-history.e2e.ts` 4/4。未出现 location 类失败；此前 2 个红灯在该树不再复现。

## 原版命令与结果

隔离配置要点：真实 Chromium/WebKit，`chromiumSandbox: true`，每轮独立 HOME/TMPDIR/XDG（`test-results/stage1-browser-home-<db>`），deny-only 回环代理与 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`；API/UI/mock 固定本机 3015/5175/4010（与用例内硬编码一致），SQLite 为本轮独立文件。运行前 `globalSetup` 用合成 owner 会话确认 `/api/v1/sync/status` 为 `bound:false`。

| 顺序 | 命令 | 结果 | 日志 |
| --- | --- | --- | --- |
| 1 | `npm test` | 通过：server 1683/1683（191 files）、client 892/892（136 files），exit 0 | `test-results/stage1-baseline/npm-test.log` |
| 2 | `npm run build` | 通过：`release:preflight` + server tsc + client vite build，exit 0 | `test-results/stage1-baseline/build.log` |
| 3 | `npm run test:bdd` | 通过：45 scenarios / 449 steps，exit 0 | `test-results/stage1-baseline/bdd.log` |
| 4 | `npx playwright test -c playwright.baseline.config.ts e2e/global-assistant.spec.ts e2e/assistant-errors.spec.ts e2e/schedule.spec.ts e2e/platform.spec.ts e2e/harness-sessions.spec.ts --project=chromium` | 41 passed / 10 skipped / 0 failed（3.0m）；其中 global-assistant 9 passed+10 skipped，其余四项全过 | `test-results/stage1-baseline/core-e2e.log` |
| 5 | `npx playwright test -c playwright.baseline-orchestration.config.ts` | 15 passed / 0 failed（2.9m）；stderr 的 `fatal: ambiguous argument 'refs/heads/orch/e2e-r1'` 是用例自身探测不存在引用，未致失败 | `test-results/stage1-baseline/orchestration-e2e.log` |
| 6 | 全量原版 Playwright（chromium、mobile、5 个 WebKit 项目） | 见下节分片结果 | `test-results/stage1-baseline/full-*.log` |

## 全量原版 Playwright

为降低单次长跑被宿主重启打断的风险，并保持并发为 1，chromium 与 mobile 各按 9 个 shard 顺序执行，其余 WebKit 项目一次串行执行。每个 shard/项目是同一配置、同一用例集，仅 shard 切分。

```sh
# i = 1..9
npx playwright test -c playwright.baseline.config.ts --project=chromium --shard=$i/9
npx playwright test -c playwright.baseline.config.ts --project=mobile --shard=$i/9
npx playwright test -c playwright.baseline.config.ts \
  --project=webkit-editor --project=webkit-html --project=webkit-svg \
  --project=webkit-chat --project=webkit-controls
```

全量汇总：chromium 654 passed / 92 skipped / 1 failed（失败项单用例复跑通过）；mobile 587 / 149 / 11（11 项逐项复跑均复现）；WebKit 133 / 1 / 4（4 项复跑均复现）。合计 1632 项中 1374 passed、242 skipped、16 failed，其中 1 项为时序抖动、15 项为稳定既有红灯。所有失败均不阻断构建与其余套件；没有把跳过计为通过。

### chromium（747 项，9 shard）

| shard | 通过 | 跳过 | 失败 | 耗时 |
| --- | --- | --- | --- | --- |
| 1/9 | 82 | 2 | 0 | 4.3m |
| 2/9 | 88 | 1 | 0 | 4.1m |
| 3/9 | 70 | 11 | 0 | 4.5m |
| 4/9 | 51 | 34 | 0 | 1.7m |
| 5/9 | 68 | 8 | 0 | 2.3m |
| 6/9 | 74 | 23 | 1 | 2.5m |
| 7/9 | 56 | 12 | 0 | 1.5m |
| 8/9 | 82 | 1 | 0 | 2.7m |
| 9/9 | 83 | 0 | 0 | 6.1m |
| 合计 | 654 | 92 | 1 | ~31m |

唯一失败为 `e2e/production-streaming.spec.ts:115 › a new conversation recovers when its first sequenced SSE event is missing`，断言 `[data-block-type="svg"] img` 5 s 内未出现；按一次有变量复跑（同配置、单用例）通过（6.1 s），判为流式时序抖动，不是稳定基线缺陷。原始失败日志保留为 `test-results/stage1-baseline/chromium-sse-missing-event-failed.log`，复跑日志 `chromium-sse-missing-event-rerun.log`。逐 shard 日志：`full-chromium-shard-1..9.log`。

### mobile（747 项，9 shard）

| shard | 通过 | 跳过 | 失败 | 耗时 |
| --- | --- | --- | --- | --- |
| 1/9 | 46 | 37 | 1 | 3.1m |
| 2/9 | 80 | 7 | 2 | 4.9m |
| 3/9 | 50 | 27 | 4 | 4.2m |
| 4/9 | 46 | 36 | 3 | 3.6m |
| 5/9 | 66 | 10 | 0 | 2.7m |
| 6/9 | 81 | 17 | 0 | 3.1m |
| 7/9 | 61 | 7 | 0 | 2.2m |
| 8/9 | 80 | 3 | 0 | 3.2m |
| 9/9 | 77 | 5 | 1 | 7.3m |
| 合计 | 587 | 149 | 11 | ~36m |

11 项在一个隔离变量下逐项复跑（同配置、同机、`--project=mobile`，11 项一次串行调用）全部复现，见 `mobile-failures-rerun.log`；不是随机抖动，是当前树在窄屏布局下的既有红灯。分类：

| 业务 | 用例 | 复现原因 | 判定 |
| --- | --- | --- | --- |
| 移动资料库新建文档 | document-editing 161/191、document-workspace 126/229/305、document-large-upload 44（6 项） | 窄屏下主按钮变为 aria-label「新建或导入」的菜单，`新建文档` 在菜单项内；用例仍直接找桌面按钮 | 既有测试与窄屏交互漂移，不是本次基线引入；不改断言，交业务确认 |
| 移动资料库添加链接 | library-composer 21 | 窄屏下「添加」入口并入「新建或导入」菜单 | 同上 |
| 移动玻璃材质 | glass-chrome 62 | 实测 `blur(26px) saturate(1.6)`，断言仍要求 `blur(15px)` | 设计 token 与断言漂移，既有红灯 |
| 移动助手返回与导航 | app.spec 216、learning-assistant 23 | 助手头部未出现「返回当前页面／返回学习」 | 属另一 Worker 的活动/导航新逻辑范围，仅记录，不重复修 |
| 移动工作上下文 | knowledge-memory 54 | `context-toolbar` 的「工作上下文」入口在窄屏未找到 | 记录；疑似同一窄屏入口收敛 |

这些失败都在 `e3a904b` 原代码上复现；其中资料库窄屏菜单与玻璃 token 属既有产品/测试漂移，助手返回与活动导航按任务分工留给另一 Worker。修复本分支夹具前的结果已保留在各 shard 日志中。

### WebKit（5 个项目，138 项）

`webkit-editor`、`webkit-html`、`webkit-svg`、`webkit-chat`、`webkit-controls` 一次串行运行：133 passed / 1 skipped / 4 failed（8.1m）。

4 项失败全部在 `e2e/composer-mobile-layout.spec.ts:73`，即 320/390px 工作/学习助手的「专注编辑」；`--project=webkit-chat` 单独复跑同文件仍 4/4 失败（`webkit-composer-rerun.log`），是稳定复现的 WebKit 移动输入条既有红灯。实测表现：点击「展开输入框」后 `data-expanded` 仍为 false；WebKit 不聚焦被点击的按钮，输入区失焦后箭头在点击落地前隐藏/替换，事件未生效。该业务是移动助手输入条，不属于另一 Worker 的活动/导航新产品逻辑。

本轮做过三种局部修复尝试（仅用于定位，均已 `git checkout` 回退，不留在分支）：touch pointerdown 直接切换、按下期间保持控件可见、显式回滚 textarea 到底部。前两种能把失败点后移，但仍会在展开后的聚焦/点击回放断言失败；第三种无效。结论是根因位于 WebKit 的 tap/focus 与控件显隐时序，需要产品层重新设计交互或补 WebKit 专用处理，不在阶段 1 基线收口内改预期。

### 设计截图产物

部分视觉用例会重写 `docs/design/**/evidence/*.png`。本轮已把测试生成的改动与新增文件全部回退/删除，只保留本页与隔离脚本，避免把截图差异混入基线证据；失败截图与 trace 仍在 `test-results/` 下。

## 全量汇总

| 项目 | 通过 | 跳过 | 失败 | 说明 |
| --- | --- | --- | --- | --- |
| chromium | 654 | 92 | 1 | 1 个流式时序抖动，单用例复跑通过 |
| mobile | 587 | 149 | 11 | 11 个稳定复现的窄屏/WebKit 既有红灯 |
| WebKit 5 项目 | 133 | 1 | 4 | 稳定复现的 WebKit 移动输入条红灯 |
| 合计 | 1374 | 242 | 16 | 1632 项，1 个抖动，15 个稳定失败 |

全量分片命令（同一配置与用例集，仅 shard 切分；顺序执行、并发 1）：

```sh
npx playwright test -c playwright.baseline.config.ts --project=chromium --shard=N/9 --reporter=line
npx playwright test -c playwright.baseline.config.ts --project=mobile   --shard=N/9 --reporter=line
npx playwright test -c playwright.baseline.config.ts --project=webkit-editor --project=webkit-html   --project=webkit-svg --project=webkit-chat --project=webkit-controls --reporter=line
```

### 全量汇总

| 项目 | 通过 | 跳过 | 失败 | 说明 |
| --- | --- | --- | --- | --- |
| chromium | 654 | 92 | 1 | 流式时序抖动，单用例复跑通过 |
| mobile | 587 | 149 | 11 | 全部稳定复现，窄屏/助手入口漂移 |
| WebKit（5 项目） | 133 | 1 | 4 | 全部稳定复现，移动输入条 |
| 合计 | 1374 | 242 | 16 | 1 抖动 + 15 稳定既有红灯 |

chromium 与 mobile 的逐 shard 命令：

```sh
npx playwright test -c playwright.baseline.config.ts --project=chromium --shard=N/9 --reporter=line
npx playwright test -c playwright.baseline.config.ts --project=mobile --shard=N/9 --reporter=line
```

WebKit 五个项目一次串行：

```sh
npx playwright test -c playwright.baseline.config.ts --project=webkit-editor --project=webkit-html \
  --project=webkit-svg --project=webkit-chat --project=webkit-controls --reporter=line
```

本机隔离浏览器：Chromium 153.0.8010.12（`chromiumSandbox: true`，与 `e3a904b` 的 `--seatbelt-client` 证据同一入口），WebKit 26.6；HOME/TMPDIR/XDG 指向 `test-results/stage1-browser-home-baseline-stage1.db`，deny-only 代理 4020，`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`；API/UI/mock 使用原版默认 3015/5175/4010，SQLite 为独立 `e2e/.data/baseline-stage1.db`。每条全量日志都含 `{"event":"stage1-sync-status","mode":"local","bound":false,...}`。

## 已排除的无效运行

- 首次全量使用自定义端口 3215/4310，导致 27 个硬编码 `127.0.0.1:4010`、77 个硬编码 `127.0.0.1:3015` 的用例连错服务，122 failed；该运行是夹具配置错误，不作产品结论。日志：`test-results/stage1-baseline/full-chromium-custom-ports-invalid.log`。
- 第二次全量在核心跑未退出时启动，端口冲突/服务被提前回收，产生 59 个失败后中断；日志：`test-results/stage1-baseline/full-chromium-port-conflict.log`。修正为先确认端口清空、串行执行。

## 失败分类原则

- 环境/夹具（端口、并发、服务未就绪）：单独记录，修夹具后复跑，不计产品缺陷。
- 原版基线缺陷（在 `e3a904b` 原代码可复现）：保留原始日志与用例名，在本分支修夹具或缺陷，并保留修复前结果。
- 后续重构风险：记录到交接，不在本任务改预期。
- 跳过：保留跳过计数与原因，不计为通过。

## 未跑项与交接

- `npm ci` 未运行：复用既有共享依赖，避免删改其他 Worker 正在使用的依赖树；该层未运行，不计为通过。
- `e2e/offline-browser.spec.ts` 被原主配置 `testIgnore` 排除，需要离线配置单独运行，本页不计为通过。
- 6.2–6.8 供应商真实端矩阵、6.9 完整任务流与 6.10 整体验收仍未执行，本页不能替代。
- 15 项稳定既有红灯：移动资料库窄屏入口 7 项、移动玻璃材质 1 项、移动助手返回/导航 2 项、移动工作上下文 1 项、WebKit 移动输入条 4 项；均属基线产品/测试漂移或另一 Worker 的活动/导航范围，未改断言、未改产品行为。
- WebKit 未取得与 Chromium 同级的沙箱进程实证；旧 Seatbelt 前置继续保留为红证据。
- 原始日志、失败截图与 trace 在 `test-results/stage1-baseline/`（gitignored）；设计证据图已还原，未混入本轮产物。

## 附：659/747 截断与 4020 代理的定位（2026-12-11 补记）

- 截断日志为 `test-results/stage1-baseline/full-chromium.log`：最后一条是 659/747 的 `task-inline-sidebar.spec.ts:63`，最后一条服务端日志时间 12:14:50，文件 mtime 12:14:59，直接写 `FULL_CHROMIUM_EXIT=1`，没有 Playwright 的失败清单与汇总。该形态是测试运行器收到外部终止信号，不是用例失败退出。
- 4020 上的 `e2e/loopback-deny-proxy.mjs` 确属本工作区该次全量：本工作区 `playwright.baseline.config.ts` 是唯一使用 `loopback-deny-proxy.mjs` + 4020 的配置（阶段 6 用 `stage6-deny-proxy.mjs`/4210，item23 用自己的配置/端口）。另一工作区报告（`dovun-item23-real-verify/test-results/item23-owner-acceptance-report.md:88`）记录为释放 4020 终止了一个约 24 分钟前残留的该脚本；其启动时间与本次 11:50 开始、12:14 截断相吻合。归属可以确认。
- 但归属不等于根因：受控实验在同类最小运行中主动终止 4020 代理（`proxy-kill-experiment.log`，PID 72035，父进程为本轮 Playwright），19 项仍跑完，9 passed / 10 skipped / exit 0。即单独终止该代理不会让 Playwright 以无汇总方式退出，代理被终止只能算时间重合。
- 因此 659/747 截断归类为宿主/Orca 重启或外部信号终止（与同阶段其他被取消运行一致），不是 mock 生命周期或隔离护栏缺失，也不作为产品结论。该次运行遗留的 API（PID 99290，3015）与 Vite（PID 99334，5175）已按 cwd/命令行确认属于本工作区后终止；另有一个无监听的孤儿代理（PID 70511）同样确认归属后终止。当前 3015/5175/4010/4020 均无监听，无本工作区遗留测试进程。
- Shard 护栏复核：9 个 chromium、9 个 mobile shard 和 WebKit 日志均含 `{"event":"stage1-sync-status","mode":"local","bound":false}`；在一次最小运行中实查 4010（mock）、3015（API）、5175（Vite）、4020（deny 代理）均由本工作区 Playwright 启动并在监听，4020 对 `http://example.invalid/steal` 返回 403 与 `dovun-loopback-proxy-denied`，外联阻断有效。修正后的最小复跑：`task-inline-sidebar.spec.ts` 4/4（12.8 s，含截断点用例）、`assistant-errors.spec.ts` 9/9（48.3 s）。
