# 工作项 45：文档上传续传失败定位与修复

## 0. 范围与结论

- 工作项：45（Dovun 重构 #23 的全量剩余项之一）。本机独立工作区 `/Users/byc/orca/workspaces/work-with-agent/dovun-upload-resume-e2e`，分支 `dovun-upload-resume-e2e`。
- 起点提交 `cf8c2b1`（工作项 43 报告提交）；受测产品 `d5fe5c19af43b4383a305ed02e941a8b22b273f3` 的父链 `d5fe5c1 → 496c1fd`，产品代码与 `496c1fd` 相同（本项只改客户端与测试）。
- 结论：这是**产品续传缺陷，不是测试控制点问题**。失败发生在附件“服务器上传身份已取得、但本地回执落盘期间又序列化了更新的正文”的竞态：`flushLocal()` 因更新的正文尚未落盘而返回 `false`，上传检查点把它当成中断，把附件留在 `queued`；同一页面内切走再切回只复用原 `DocumentSession`，不会走恢复/重连，因此再也没有 `PUT .../uploads/*/content`。
- 修复两处，均为最小改动：
  1. 上传回执检查点只在**回执自身的记录版本未落盘**时判定中断；更新的正文继续走原有的本地节流写入，不再丢弃已持久化的上传身份。
  2. 文档视图重新挂载（切走再切回、重新打开标签）时恢复仍在等待的持久化附件；`runUpload` 自带“已完成/已移除/正在上传”跳过，重试不重复。
- 修后定向复验：mobile `20/20`、chromium `12/12` 通过；同文件定向回归 `40 passed / 2 skipped`；`session.test.ts` `54/54`；客户端 `tsc -b` 通过。基线（同工作区暂存修复后复跑）mobile `4/16` 失败，错误与全量一致。
- 未改动原断言、未加长断言超时、未跳过用例；未推送、未合并 PR、未发布、未关闭 #23；真实数据、登录和同步绑定未触碰。

## 1. 分支、提交与起点

| 项 | 值 |
| --- | --- |
| 工作区 | `/Users/byc/orca/workspaces/work-with-agent/dovun-upload-resume-e2e` |
| 分支 | `dovun-upload-resume-e2e` |
| 起点 | `cf8c2b1daabe812f3e92b53965fe4f948e46ef67`（`docs(work): record item 43 …`） |
| 受测产品 | `d5fe5c19af43b4383a305ed02e941a8b22b273f3`，父链 `d5fe5c1 → 496c1fd`；产品代码与 `496c1fd` 相同 |
| 产品修复提交 | `88e78a8 fix(documents): keep an attachment whose receipt races a newer edit` |

```text
git merge-base --is-ancestor 496c1fd HEAD   # 成立
git diff 496c1fd..HEAD --stat               # 本项之前仅工作项 43 的两个 e2e 文件与报告
```

## 2. 运行条件与隔离

| 项 | 值 |
| --- | --- |
| 端口 | API `3615`、UI `5775`、mock `4510`（启动前 `lsof` 确认空闲；`playwright.config.ts` 支持 `E2E_API_PORT` / `E2E_UI_PORT` / `E2E_MOCK_PORT`） |
| Node / npm | `v22.17.1` / `10.9.2` |
| Playwright / Vitest | `1.63.0` / `3.2.7` |
| 隔离库 | 每次运行独立 `E2E_DATABASE_FILE=agent-studio-item45-20261212-*.db`（仓库内 `e2e/.data/`） |
| 临时数据目录 | 配置固定为 `e2e/.data/<db>-runtime`（临时 `DOVUN_DATA_DIR`）、`-blobs`、`-runner` |
| 同步 | `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE=0` |
| 真实数据（运行前后一致） | `~/Library/Application Support/dovun/dovun.db` 352,083,968 B / mtime `2026-12-11T11:20` / md5 `6460f30684168a914a582eecd93991df`；`sync-device.json` 171 B / mtime `2026-10-26T02:03` |
| 同步回读 | `e2e/.data` 下无 `sync-device.json` |

全部命令均在上述工作区执行，未使用其他工作区的服务、数据库或 node_modules。

## 3. 原失败证据复核

来自 `/tmp/item43-20261212/full-run-test-results/` 的两份 `document-workspace.spec.ts:230` 失败 trace（chromium、mobile）：

| 观察点 | 事实 |
| --- | --- |
| 失败点 | `.document-resource-file` 15 s 内不出现；页面已恢复 `evidence.zip` 占位与“正文已存本机，等待附件上传” |
| 返回后网络 | 没有任何 `PUT /api/v1/library/uploads/*/content`，也没有 `GET /api/v1/library/uploads/:id` 或 `GET .../receipts/:id` |
| 失败前网络 | 只有 `POST /api/v1/library/uploads`；被测试 `page.route` 按住的是 PUT，从未真正发出 |
| 页面状态 | 上传条目停在 `queued`（无错误、无“重试上传”按钮），不是 `failed` |

补充事实：用例中的两次“切走/切回”都是**同页面 hash 导航**。返回原文档时 `DocumentPane` 直接从注册表拿到原 `DocumentSession`（`registry.get(localId)`），因此不会走 `restoreLocalDraft` / `resumeRecovered`，也不会触发 `reconnect()`。

## 4. 复现与根因

### 4.1 隔离复现

| 运行 | 结果 | 证据 |
| --- | --- | --- |
| 修复前 chromium `--repeat-each=6` | 6/6 通过 | `/tmp/item45-20261212/10-chromium-repro.log` |
| 修复前 mobile `--repeat-each=12` | 10 通过 / 2 失败（repeat1、repeat6），错误与原全量一致 | `/tmp/item45-20261212/11-mobile-repro.log` |
| 修复前 mobile（临时埋点）`--repeat-each=16` | 1 失败 / 15 通过 | `/tmp/item45-20261212/13-mobile-instrumented.log` |
| 修复前 mobile（增加检查点明细）`--repeat-each=16` | 5 失败 / 11 通过 | `/tmp/item45-20261212/14-mobile-flushdiag.log` |
| 基线（暂存修复后，HEAD 产品代码同 `496c1fd`）mobile `--repeat-each=16` | 4 失败 / 12 通过 | `/tmp/item45-20261212/22-baseline-mobile.log` |
| 基线 chromium `--repeat-each=8` + `24` | 0 失败 | `/tmp/item45-20261212/23-baseline-chromium.log`、`24-baseline-chromium-24.log` |

每次失败都落在同一行断言，`Timeout: 15000ms`，原断言未改。

### 4.2 页面级埋点（临时，已删除）

在 `session.ts` 的检查点、`reconnect`、`resumeUploads`、`runUpload` 与 `DocumentWorkspace.tsx` 的恢复路径加临时日志（未提交）。失败次数的检查点日志固定为：

```text
checkpoint-flush-false {"pendingEditors":[],"orphaned":[],"durable":8,"version":9,
  "storageError":null,"persisting":[],"uploads":[["uploading",true]],"active":true}
runUpload:error UPLOAD_INTERRUPTED Could not persist upload receipt
```

即：检查点先把上传身份写入并 `changed()`（版本 9），`flushLocal()` 的写入期间，编辑器卸载/切换又序列化了一次更新的正文，使记录版本继续前进；回执自身已落盘（`durable=8` ≥ 提交时的版本），但 `flushLocal()` 按“当前是否还有任何未落盘修改”返回 `false`。检查点把 `false` 一律当作中断：

```ts
upload.uploadId = uploadId; this.changed();
if (!await this.flushLocal()) throw Object.assign(new Error('Could not persist upload receipt'), { code: 'UPLOAD_INTERRUPTED' });
```

`runUpload` 的 catch 把 `UPLOAD_INTERRUPTED` 记为 `queued`（设计上等待恢复），但同一页面切回只复用原会话，没有 `reconnect()`/`resumeUploads()`，也没有任何自动重试；UI 对 `queued` 不显示“重试上传”。因此占位永远停在“等待附件上传”。

### 4.3 判定：产品问题

- 测试的 `page.route` 只是把 PUT 挂起，模拟慢速上传；失败原因不是测试没有放行（放行后仍无请求），也不是断言超时不足。
- `page.goto` 同页 hash 切换是本用例要覆盖的真实路径（设计文档要求“用户切换文档后仍更新原会话”）；同页切换后上传被永久搁置，属于产品续传缺口。
- 基线（`496c1fd` 产品代码）同样复现移动端 4/16；原全量 chromium 失败 trace 的签名（无 PUT、无恢复请求、占位/队列状态）与本复现完全一致。

## 5. 修复

### 5.1 检查点只以回执自身是否落盘为准（`client/src/lib/documents/session.ts`）

```ts
upload.uploadId = uploadId; this.changed();
// A newer body can be serialized while this receipt write is in flight. The receipt is
// durable once its own record version is on disk; the newer body keeps its scheduled
// local write, so it must not discard an upload whose server identity was persisted.
const receiptVersion = this.record.recordVersion;
const flushed = await this.flushLocal();
if (!flushed && this.durableVersion < receiptVersion) {
  throw Object.assign(new Error('Could not persist upload receipt'), { code: 'UPLOAD_INTERRUPTED' });
}
```

- 回执记录版本未落盘（存储失败）时仍然中断并保留可重试占位，不改变原有 durability 约束。
- 只是“更新正文尚未落盘”时继续上传；更新的正文由原有 250 ms 本地节流照常保存。

### 5.2 视图重新挂载时恢复等待中的附件（`client/src/components/documents/DocumentWorkspace.tsx`）

```ts
function SessionSurface(props: { … }) {
  const snapshot = useSyncExternalStore(…);
  // Switching away and back (or reopening a tab) must resume an attachment that is still
  // waiting locally; runUpload skips completed/removed uploads and one in-flight attempt.
  useEffect(() => { void props.session.resumeUploads(); }, [props.session]);
  return <DocumentSurface {...props} snapshot={snapshot} />;
}
```

- 覆盖同页切走再切回、重新打开标签；刷新仍走原有 `restoreLocalDraft → resumeRecovered → reconnect`。
- `resumeUploads` 只挑选 `durable && (queued|uploading)`；`runUpload` 以 `uploading` 集合防止并发重复，已 `ready`/`removed` 的跳过，服务器身份（`uploadId`/`requestId`）复用，提交使用同一 `requestId:commit` 幂等键。
- 附件结果只通过该文档自己的会话 `applyEdit` 写回原占位，不会写到其他已打开文档。

### 5.3 新增单测（`client/src/lib/documents/session.test.ts`）

1. `keeps an attachment when a newer body is serialized while its receipt is written`：在回执写入期间编辑正文，断言上传仍完成、占位被替换一次、更新正文保留。已验证：把检查点临时改回旧写法时该用例失败（`state` 为 `queued`），恢复修复后通过。
2. `resuming an attachment keeps one attempt and one inserted reference`：并发/重复调用 `resumeUploads()` 只发起一次上传，完成后只有一个 `kind: "file"` 块。

## 6. 修复后复验

| 检查 | 命令 | 结果 | 证据 |
| --- | --- | --- | --- |
| 单测 | `cd client && npx vitest run src/lib/documents/session.test.ts` | 54 passed（exit 0） | `/tmp/item45-20261212/31-unit-session.log` |
| 类型检查 | `cd client && npx tsc -b --pretty false` | exit 0 | `/tmp/item45-20261212/32-tsc.log` |
| mobile 原用例 ×20 | `npx playwright test e2e/document-workspace.spec.ts --project=mobile -g "上传中切换文档并刷新" --repeat-each=20` | 20 passed（exit 0） | `/tmp/item45-20261212/20-fixed-mobile.log` |
| chromium 原用例 ×12 | 同上 `--project=chromium --repeat-each=12` | 12 passed（exit 0） | `/tmp/item45-20261212/21-fixed-chromium.log` |
| 同文件定向回归 | `npx playwright test e2e/document-workspace.spec.ts e2e/document-large-upload.spec.ts --project=chromium --project=mobile` | 40 passed / 2 skipped（exit 0；skip 为用例内既有项目跳过） | `/tmp/item45-20261212/30-targeted-regression.log` |
| 修复前埋点复验 | 同上 mobile ×16（带检查点日志） | 16 passed | `/tmp/item45-20261212/15-mobile-fixed-instrumented.log` |
| 收尾确认（显式退出码） | mobile ×4、chromium ×4、单测、`tsc -b` | 均 exit 0 | `/tmp/item45-20261212/33-confirm-mobile.log`、`34-confirm-chromium.log`、`31-unit-session.log`、`32-tsc.log` |

原断言全部保留：返回后 `.document-resource-file` 含 `evidence.zip`（15 s 预算未改）、状态变“已保存到 Dovun”、对照文档仍为 `original`、刷新后正文与附件仍在。定向回归还覆盖同文件的“保存响应晚到”“并发冲突”“复制附件”等相邻用例和 `document-large-upload.spec.ts`（含 100 MiB 刷新恢复）。

## 7. 实际写入文件

- `client/src/lib/documents/session.ts`（检查点回执版本判定）
- `client/src/components/documents/DocumentWorkspace.tsx`（视图挂载时恢复等待附件）
- `client/src/lib/documents/session.test.ts`（2 个回归单测）
- `docs/reports/2026-12-12-item45-document-upload-resume.md`（本报告）

临时件（未提交）：`e2e/zz-item45-probe.spec.ts`、`session.ts`/`DocumentWorkspace.tsx` 的临时 `[i45]` 日志；均已删除/还原。

## 8. 未验与边界

- 本机 chromium 基线 `--repeat-each=32` 未再次触发（0 失败），mobile 稳定复现；原全量 chromium 失败 trace 与本复现同签名。chromium 的偶发率明显低于移动端，因此“基线 chromium 必现”未取得，但未发现与修复冲突的证据。
- 只有真正的本地存储失败（`storageError`/回执记录版本未落盘）仍会把附件留为 `queued`/`failed`；现在切回/重开/刷新会恢复 `queued`，用户也可对 `failed` 显式重试。没有新增自动退避轮询，避免在存储持续不可用时反复写盘。
- 未单独跑全量 `npm run test:all`（按要求避免与另一路重复）；只跑受影响的文档工作区/大附件规格与客户端单测、类型检查。
- 未验证 iOS/WebKit 的上传恢复；本次失败与修复均在 Chromium 桌面/移动仿真上复现与验证。
- 未推送、未合并 PR、未发布、未关闭 #23。

## 9. 复核命令

```sh
git log --oneline -3                         # docs(work) / 88e78a8 / cf8c2b1
git diff cf8c2b1..HEAD --stat                # 修复、单测与本报告
cd client && npx vitest run src/lib/documents/session.test.ts
cd client && npx tsc -b --pretty false
npx playwright test e2e/document-workspace.spec.ts --project=mobile -g "上传中切换文档并刷新" --repeat-each=20
npx playwright test e2e/document-workspace.spec.ts --project=chromium -g "上传中切换文档并刷新" --repeat-each=12
```
