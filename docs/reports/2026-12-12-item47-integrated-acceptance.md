# 工作项 47：续传与排期两项本地修复合入验收候选

## 0. 范围与结论

- 工作项：47。老板要求合入；按上一条语境只把工作项 45（文档上传续传）与工作项 44（手机排期横幅遮挡）两项本地修复纳入**同一个本地验收候选**。
- 基线：`cf8c2b1daabe812f3e92b53965fe4f948e46ef67`（父 `d5fe5c19af43b4383a305ed02e941a8b22b273f3`），工作区 `/Users/byc/orca/workspaces/work-with-agent/dovun-item23-integrated-acceptance`，合入前工作树干净（`git status --porcelain` 为空）。
- 新分支：本地 `integrate/dovun-item47-20261212`，从 `cf8c2b1` 新建，用 `git cherry-pick -x` 按各支父链顺序纳入 4 个提交（两条来源链的文件集合互不相交，无冲突）。
- 既有分支原样保留：`fix/dovun-item43-20261212` 仍指向 `cf8c2b1`；`dovun-upload-resume-e2e`（`5facb44`）、`dovun-schedule-toast-e2e`（`9affd38`）未动。`main`（`b5eb017`）、远端、日常 Dovun、其他工作区均未触碰；未推送、未合并 MR/PR、未安装或发布、未关 #23。
- 结论：两项修复可纳入验收候选。定向复验与构建全部通过；审查未发现阻塞合入的缺陷，但**手机排期页底部横幅会把“底部暂存栏最后一行的拖动入口”和“助手抽屉输入框上半部”各盖住一个提示条寿命（约 8 秒）**，已用真实几何与命中测试取证，作为待主控确认范围的残余风险记录在 §6。

## 1. 分支、来源与亲缘核对

| 项 | 值 |
| --- | --- |
| 验收分支 | `integrate/dovun-item47-20261212`（新建，基点 `cf8c2b1`） |
| 工作区 | `/Users/byc/orca/workspaces/work-with-agent/dovun-item23-integrated-acceptance` |
| 基线 | `cf8c2b1daabe812f3e92b53965fe4f948e46ef67`，父 `d5fe5c19af43b4383a305ed02e941a8b22b273f3` |
| 来源 1 | `dovun-upload-resume-e2e`：`88e78a8`（父 `cf8c2b1`）→ `5facb44`（父 `88e78a8`） |
| 来源 2 | `dovun-schedule-toast-e2e`：`55d0a87`（父 `cf8c2b1`）→ `9affd38`（父 `55d0a87`） |

亲缘核对（合入前）：

```text
git merge-base cf8c2b1 88e78a8   = cf8c2b1
git merge-base cf8c2b1 55d0a87   = cf8c2b1
git merge-base --is-ancestor cf8c2b1 88e78a8   # 成立
git merge-base --is-ancestor 55d0a87 9affd38   # 成立
comm -12 <上传链改动文件> <排期链改动文件>       # 空集
```

两条链都是基线的直接子链、各自两个线性提交、文件集合无交集，因此按父链顺序逐个挑取即可，不产生合并提交、也不需要解决冲突。

### 1.1 合入提交（新 SHA ↔ 来源 SHA）

| 新 SHA | 来源 SHA | 标题 |
| --- | --- | --- |
| `8fe032e` | `88e78a8` | fix(documents): keep an attachment whose receipt races a newer edit |
| `c0675ff` | `5facb44` | docs(work): record item 45 document upload resume evidence |
| `bf934da` | `55d0a87` | test(e2e): wait out the undo banners before opening the plan menu |
| `2b6183b` | `9affd38` | fix(client): keep phone plan banners clear of the header actions |

每个提交都带 `(cherry picked from commit …)` 溯源行（`git log --grep "cherry picked from"` 计数 4）。

内容一致性（合入后与来源支 HEAD 逐文件对比，均无差异）：

```text
git diff --stat 9affd38 HEAD -- client/src/components/ui/sonner.tsx client/src/main.tsx \
  server/src/agent/app-knowledge.ts e2e/schedule.spec.ts docs/reports/2026-12-12-item44-schedule-toast-overlap.md   # 空
git diff --stat 5facb44 HEAD -- client/src/lib/documents/session.ts \
  client/src/components/documents/DocumentWorkspace.tsx client/src/lib/documents/session.test.ts \
  docs/reports/2026-12-12-item45-document-upload-resume.md                                                        # 空
git diff --stat cf8c2b1 HEAD   # 9 个文件，+527 / -3，没有来源外改动
```

### 1.2 临时等待写法是否被覆盖

- `55d0a87` 在第一轮临时给原用例加了“等横幅收起”（`await expect(page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 15_000 })`）。
- `9affd38` 删除了这 4 行（合入后 `grep "toHaveCount(0, { timeout: 15_000 })" e2e/schedule.spec.ts` 无命中），原用例回到修复前写法（创建 → 完成 → 直接打开「更多规划操作」→ 切换「显示已完成」，刷新后 `aria-checked=false`、再切换任务恢复等原断言全部保留），并新增 `提示条显示时排期页头与菜单仍可点，撤销仍可用`：横幅在场时用 `elementFromPoint` 断言命中点、再用真实 `tap()`/`click()` 操作页头、菜单和横幅「撤销」，最后用 API 断言任务回到 `todo`。
- 最终状态：原排期用例保留 + 新实际点击回归，二者都在本候选内。

## 2. 合入前代码审查（`code-review-and-quality`）

按“先读测试与意图、再逐文件五轴（正确性/可读性/架构/安全/性能）、最后核对验证故事”的方式审查 4 个提交。

### 2.1 上传回执竞态（`88e78a8`）

| 轴 | 结论 |
| --- | --- |
| 正确性 | 检查点改为先记 `receiptVersion = record.recordVersion`，`flushLocal()` 返回 false 时只在 `durableVersion < receiptVersion` 才判定 `UPLOAD_INTERRUPTED`。核对 `flushLocal`：成功写入后 `durableVersion = max(durableVersion, record.recordVersion)`；失败时进入 `catch` 只设 `storageError`。因此“回执自身已落盘、只是更新正文未落盘”不再被误判，而“回执真的没落盘”仍然中断。 |
| durability 边界 | 真实本地存储失败时 `durableVersion` 不前进 → 仍抛 `UPLOAD_INTERRUPTED` → `runUpload` 归为 `queued`（可恢复），不会误标 `failed`，也不会丢占位。 |
| 只续传一次 | `runUpload` 入口 `this.uploading.has(id)` 直接返回；`resumeUploads` 只挑 `durable && state ∈ {queued, uploading}`，`ready/removed` 跳过。新单测 `resuming an attachment keeps one attempt and one inserted reference` 断言并发/重复调用只发 1 次请求、最终只有 1 个 `kind: "file"` 块。分栏（primary+secondary 同一 session）双挂载会各调一次 `resumeUploads`，由 `uploading` 去重。 |
| 结果只写回原文档 | 结果写进 `this.record`（每个文档各自一个 `DocumentSession`），且 `uploadIds(this.record.content).has(id)` 通过才替换占位；占位已被删除则标记 `removed`。既有用例 `keeps completed upload recoverable but does not reinsert a deleted placeholder`、`persists binary bytes … then inserts a fixed version`（断言 doc-2 不含该资源）仍通过；新用例断言更新正文保留。 |
| 无死循环 | `resumeUploads` 只在 `SessionSurface` 挂载时触发，没有轮询/退避重试；失败态保持 `queued`，等下一次挂载或用户显式重试。 |
| 可读性/架构 | 改动最小（7 行 + 3 行 effect + 2 个单测），注释说明“回执自身版本落盘即可”，符合文件内既有 `durableVersion` 语义；无新抽象、无新依赖。 |
| 安全/性能 | 未新增输入面、未新增查询；`resumeUploads` 每个挂载对 `uploads` 做一次线性扫描，成本可忽略。 |

Nit：`resumeUploads` 对多个待续传附件是串行 `await`（`for … await`）。同一文档一次只会有极少数待续传项，且串行更省并发，不要求改。

### 2.2 手机排期横幅（`9affd38`）

| 轴 | 结论 |
| --- | --- |
| 正确性 | `position={planBanner ? "bottom-center" : "top-center"}`，`planBanner = phone && hashRouteHead(hash)==="plan"`。`hashRouteHead('#/plan') === 'plan'`、带 query 也能正确取首段；`useSyncExternalStore` 订阅 `hashchange`，切页即时生效。桌面与其他页面保持顶部居中。 |
| 兼容性（已核对 sonner 2.0.8 源码） | `offset`/`mobileOffset` 传对象时，未给的方向回落到默认值（`VIEWPORT_OFFSET` / `MOBILE_VIEWPORT_OFFSET`）。只给 `bottom`，所以桌面顶部仍是 32px、手机非排期页顶部仍是 16px，没有把顶部偏移改掉。`--offset-bottom/--mobile-offset-bottom` 只在 `data-y-position=bottom` 时生效。 |
| 位置 | 底部偏移复用 `--dovun-float-clearance`（手机 = 76px + 安全区），正好在浮动导航/助手按钮（底 16 + 高 44）之上；实测 `data-y-position=bottom`。 |
| 时序/测试 | 新回归不依赖入场动画：先等横幅几何稳定，再断言「更多规划操作」与菜单项中心 `elementFromPoint` 不是横幅，然后用真实手势点击；修复前该断言失败、修复后通过（来源报告 §6.2 已记）。原临时 `toHaveCount(0)` 等待已撤，避免用“等横幅消失”掩盖问题。 |
| 可读性/架构 | 只改 `sonner.tsx`/`main.tsx` 两处，复用既有 `useMediaQuery`、`hashRouteHead`、`--dovun-float-clearance`；未引入新 z 层、未改时长和撤销逻辑。应用手册（`app-knowledge.ts`）同步补了手机规划横幅位置，符合本仓“功能验收时同步手册”的要求。 |
| 安全/性能 | 一个 `matchMedia` + 一个 `hashchange` 订阅，无额外请求。 |

### 2.3 审查结论

- **Approve**（可纳入本地验收候选）。未发现阻塞合入的正确性、内存/存储安全或静默数据丢失问题；上传侧对“回执落盘”与“正文落盘”的区分有单测钉住，排期侧把覆盖从页头移到了底部，并用真实点击回归钉住页头/菜单/撤销。
- 两个交互残余（§6.1、§6.2）属于同一修复的位置取舍，不是新引入的逻辑缺陷；按要求不扩大范围改全局设计，交由主控确认是否需要再跟一版。

## 3. 运行条件与隔离

| 项 | 值 |
| --- | --- |
| 端口 | 定向 e2e 用 API `3815`、UI `5915`、mock `4710`；几何探针用 API `3825`、UI `5925`。启动前 `lsof` 确认空闲 |
| 数据库 | 每次独立 `E2E_DATABASE_FILE`（仓库内 `e2e/.data/`，已被忽略）：`agent-studio-item47-20261212.db`、`agent-studio-item47-doc.db`、探针用 `agent-studio-item47-probe.db`（用后删除） |
| 临时数据目录 | `DOVUN_DATA_DIR=e2e/.data/<db>-runtime`、`-blobs`、`-runner` |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0`；运行后该库 `syncState=0`、`syncDevice=0`，`e2e/.data` 下无 `sync-device.json` |
| 真实数据（前后一致） | `~/Library/Application Support/dovun/dovun.db` 352,083,968 B / mtime `2026-12-11 11:20` / md5 `6460f30684168a914a582eecd93991df`；`sync-device.json` 171 B / mtime `2026-10-26 02:03` |
| 版本 | Node `v22.17.1`、npm `10.9.2`、Playwright `1.63.0`、Vitest `3.2.7`、sonner `2.0.8` |

登录与全局配置未触碰：e2e 只用配置里既有的隔离会话 cookie，日常 Dovun 进程与 `127.0.0.1:47317` 未重启、未改配置。

## 4. 定向复验结果

| 检查 | 命令要点 | 结果 | 退出码 |
| --- | --- | --- | --- |
| 文档 session 单测 | `cd client && npx vitest run src/lib/documents/session.test.ts` | 54 passed（54/54），含新增 2 个续传用例 | 0 |
| 文档上传切换与刷新 | `npx playwright test e2e/document-workspace.spec.ts -g "上传中切换文档并刷新" --project=mobile --project=chromium --repeat-each=10` | 20 passed（mobile 10、chromium 10） | 0 |
| 排期规格（窄屏 + 桌面既有用例） | `npx playwright test e2e/schedule.spec.ts`（chromium 与 mobile 两个 project） | 24 passed / 2 skipped（跳过为 mobile 项目内既有的两条拖拽用例），新回归 `提示条显示时排期页头与菜单仍可点，撤销仍可用` 在 chromium `3.4s`、mobile `3.5s` 通过 | 0 |
| 构建 | `npm run build`（release:preflight + server tsc + client `tsc -b && vite build`） | 通过，client `✓ built in 9.74s`；仅有既有的 chunk 体积告警 | 0 |
| 空白检查 | `git diff --check` | 无输出 | 0 |
| 公共控件 | `npm run controls:check` | `Shared control boundary passed` | 0 |
| 国际化 | `npm run i18n:check` | `16 namespace(s) … 488 source files clean, 1463 server message(s) translated` | 0 |

未跑 1 小时以上的正式全量、原生探针或演示，按要求只做定向 + 构建，并单进程顺序执行 e2e（避免共用 `test-results/`）。

## 5. 提示条与底部区域的实测复核

在 `412×839`（Pixel 7 描述，dpr 2.625）下用临时探针（`/tmp` 脚本，未入库）读 `getBoundingClientRect` 与 `document.elementFromPoint`，任务与提示条都通过真实界面动作产生。

| 观察点 | rect（x, y, w, h） | 中心命中 |
| --- | --- | --- |
| 两条横幅（已在底部） | `16, 715, 380, 48` / `25.5, 702.2, 361, 45.6` | — |
| toaster `data-y-position` | `bottom` | — |
| 底部暂存栏 dock | `0, 654, 412, 109`（底边 763 = 839 − 76） | 被横幅盖住 |
| 暂存栏最后一行（可拖动） | `18, 709, 376, 44` | **TOAST** |
| 暂存栏「隐藏底部暂存栏」 | `17, 661, 44, 44` | 按钮本身（未被盖） |
| 暂存栏「展开暂存区」 | `329, 661, 66, 44` | 按钮本身（未被盖） |
| 待安排抽屉里「移出暂存」 | `339, 187.5, 44, 44` | 按钮本身（未被盖；暂存区固定在抽屉顶部） |
| 助手抽屉输入框「向 AI 提问」 | `23, 686, 327, 88` | **TOAST** |
| 助手抽屉「展开输入框」 | `350, 686, 44, 44` | **TOAST** |
| 助手抽屉底部「发送」 | `350, 778, 44, 44` | 位于横幅下沿之外 |
| 任务详情抽屉内一条整行控件（滚到该位置时） | `25, 704.3, 362, 34` | **TOAST** |

结论：页头、菜单、横幅「撤销」、暂存栏栏头按钮都可用（与来源报告一致）；被盖住的是**暂存栏最后一行**（只有拖动、没有按钮，因此不会误触成别的动作，但在横幅存活期内无法从该行长按拖动）和**助手/详情抽屉的输入区上半部**（点上去命中横幅，最多约 8 秒不能点输入框）。桌面排期不受影响。

## 6. 明确的风险与未覆盖项

1. **手机排期页底部横幅盖住暂存栏最后一行**（实测）。该行无按钮，不会误触，但 8 秒内不能从该行长按拖入时间格；栏头隐藏/展开仍可点。若要消除，需要按暂存栏高度动态抬高偏移（`--plan-dock-clearance` 已存在），属于后续增强，本次未改。
2. **手机排期页底部横幅盖住助手抽屉输入框上半部**（实测）。用户刚完成/创建任务就打开助手时，8 秒内点输入区会命中横幅；触屏没有 hover，不会像桌面那样延长，但点按不会穿透。修复方向：检测到 `.dovun-mobile-sheet` 打开时把偏移抬到抽屉顶边之上，或在抽屉打开时暂不弹排期横幅；需要主控定范围。
3. **任务详情抽屉**同样是共享的 `.dovun-mobile-sheet`，实测滚到该位置时整行控件被命中为横幅；与 2 同源。
4. **只有 Chromium（桌面 + Pixel 7 仿真）**：未跑 WebKit/iOS、未跑真机，未测横屏/平板中间宽度（来源报告只测了 375/412/600/601/620/768）。
5. **上传竞态是概率性的**：定向 20/20 通过不等于证明竞态必现；确定性证据来自新增单测（在回执写入期间编辑正文），该单测在旧写法下会失败。
6. **没有跑全量 `npm test` / `test:all`**，也没有跑服务端其余单测、客户端其余单测；只覆盖受影响文件、构建和仓库既有必要检查。
7. 其余页面的手机横幅仍在顶部（来源报告 §8 已声明），本次未改。

## 7. 实际写入文件

- `docs/reports/2026-12-12-item47-integrated-acceptance.md`（本报告，提交在 `integrate/dovun-item47-20261212`）。
- 合入的 4 个提交带来的 9 个文件（与 §1.1 一致），无来源外改动。
- 测试产物（均被忽略，未入库）：`e2e/.data/agent-studio-item47-20261212.db`、`agent-studio-item47-doc.db` 及其 `-blobs`；探针库 `agent-studio-item47-probe.db*` 用后已删除；`/tmp/item47-*.mjs`、`/tmp/item47-*-api.log` 等为仓外临时文件。
- 过程中为隔离库临时写入又删除的 `e2e/zz-item47-*.tmp.ts`（会话/清理脚本），已全部删除，`git status` 干净。

## 8. 复核命令

```sh
git log --oneline -6                       # 4 个挑取提交 + cf8c2b1 + d5fe5c1
git diff --stat cf8c2b1 HEAD               # 9 files, +527 / -3
git diff --stat 5facb44 HEAD -- client/src/lib/documents/session.ts \
  client/src/components/documents/DocumentWorkspace.tsx \
  client/src/lib/documents/session.test.ts                       # 空
git diff --stat 9affd38 HEAD -- client/src/components/ui/sonner.tsx \
  client/src/main.tsx e2e/schedule.spec.ts server/src/agent/app-knowledge.ts   # 空
grep -n "toHaveCount(0, { timeout: 15_000 })" e2e/schedule.spec.ts             # 无命中

cd client && npx vitest run src/lib/documents/session.test.ts
cd .. && E2E_API_PORT=3815 E2E_UI_PORT=5915 E2E_MOCK_PORT=4710 \
  E2E_DATABASE_FILE=agent-studio-item47-20261212.db \
  DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
  npx playwright test e2e/schedule.spec.ts
E2E_API_PORT=3815 E2E_UI_PORT=5915 E2E_MOCK_PORT=4710 \
  E2E_DATABASE_FILE=agent-studio-item47-doc.db \
  DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
  npx playwright test e2e/document-workspace.spec.ts -g "上传中切换文档并刷新" \
  --project=mobile --project=chromium --repeat-each=10
npm run build && git diff --check && npm run controls:check && npm run i18n:check
```
