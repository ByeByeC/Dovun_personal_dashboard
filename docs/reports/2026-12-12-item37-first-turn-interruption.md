# 工作项 37：新会话首轮误报「连接中断」修复与 A 组 22 项复跑

## 0. 范围与起点

- 工作项：37（老板授权先修工作项 36 报告的 A 组）。
- 工作区：`/Users/byc/orca/workspaces/work-with-agent/dovun-item23-integrated-acceptance`。
- 已知起点：冻结候选 `6437391`，原验收证据提交 `3fdff48`；本次开工核对 `git rev-parse HEAD = 3fdff48`，`git status --porcelain` 为空。
- 原验收分支与提交保留不动。本次在**同一工作区**基于 `3fdff48` 新建本地修复分支 `fix/dovun-item37-first-turn-interruption`，未推送、未合并、未发布。
- 只处理 A 组：不修其余 18 项，不处理工作项 23 的原生验收缺项；工作项 23 保持开放。

## 1. 根因

`client/src/hooks/useChat.ts` 的待恢复请求 effect（原 1229–1237 行）只判断「存在 pending 请求」，没有排除**正在发送**的这一轮。

新会话首轮的时间线：

1. `send()` 同步写入 pending（新会话临时槽），置 `busyRef=true` 并开始流式请求。
2. 服务端首个事件带 `conversationId`，`assignConversation()` 调用 `setConversationId(id)`，pending 被提升到真实会话槽。
3. `conversationId` 变化触发待恢复 effect。此时 `pendingRequest.current` 仍是在途请求，effect 无 `busy` 保护地 `setInterrupted(true)`，随后调用 `retry()`；`retry()` 因 busy 立即返回，但 `interrupted` 不会回退。
4. 回复正常 `done`，pending 被清空，`interrupted` 仍为 true → 顶栏「连接中断」、横幅「聊天连接中断，可重试恢复本次请求。」和「重试」按钮保留，刷新后 pending 已空才恢复「可用」。

工作项 36 的 `logs/diag4.log` 直接记录到横幅在「正在处理…」期间出现（`pending=draft` → `pending=conversation 槽 / banner=true` → `pending 清空` → `连接中断`），`logs/diag2.log` 确认只有 1 次 `POST /api/chat`、无失败请求。因此不是网络失败或 HTML 块特有，而是客户端状态误判。

## 2. 修复

在待恢复 effect 中，识别到在途请求时不再进入恢复分支：

```ts
if (!current() || !pendingRequest.current || restoreAttempt.current === visit) return;
// A new conversation's id arrives while its first send is still streaming. That pending
// request is the active turn, not a leftover: restoring it here flips the header and banner
// to "connection dropped" even though the reply finishes normally. A real failure is
// reported by send()/trackRun() itself. Record the visit as handled so a later dependency
// change cannot replay this turn behind the user's back.
if (busyRef.current || mutatingRef.current) { restoreAttempt.current = visit; return; }
setInterrupted(true);
```

保留的行为：

- 真正的传输/轮询失败仍由 `send()` / `trackRun()` 置 `interrupted`，横幅与重试入口不变。
- 刷新后带 pending 的恢复、首帧丢失找回、`retry()` 幂等重放、取消与切换会话逻辑均未改动；在途期间仍记录 `restoreAttempt`，避免后续依赖变化自动重放同一轮。
- 未改任何原有断言，未屏蔽提示。

## 3. 聚焦回归

新增 `e2e/assistant-errors.spec.ts`：`a new conversation’s first successful reply never reports a dropped connection`。

- 首轮发送时给 `/api/chat` 1.2s 的正常响应时长，让 pending 在流式过程中切换到已创建会话；
- 断言回复完成、状态为「可用」、无中断横幅、无「重试」按钮；
- 统计 `/api/chat` POST 次数为 1，确认同一轮只发送一次。

修复前（`3fdff48` + 仅新增测试）实际失败：

```text
1 failed
[chromium] › e2e/assistant-errors.spec.ts:152:5 › a new conversation’s first successful reply never reports a dropped connection
Expected: "可用"
Received: "连接中断"   (14 × <span role="status" class="sr-only">连接中断</span>)
exit 1
```

修复后同一测试通过；另与原有真实中断用例成对复跑：

```sh
npx playwright test e2e/assistant-errors.spec.ts --project=chromium --project=mobile \
  --grep "first successful reply|transport failure with no recovery"
# 4 passed (chromium/mobile × 首轮成功 + 真正中断)，exit 0
```

## 4. A 组 22 项逐项复跑

环境：`E2E_API_PORT=3115 E2E_UI_PORT=5275 E2E_MOCK_PORT=4010`，每个批次独立 `E2E_DATABASE_FILE`，未设置 CI（`retries=0`），Playwright 项目即下表的 `chromium` / `mobile` / `webkit-html`。所有测试均为首次执行通过，无 skipped、无 retry、无 flaky。

| 工作项 36 # | 项目 | 用例 | 结果 |
| --- | --- | --- | --- |
| 1 | chromium | assistant-html-blocks:434 懒加载：只预加载附近的块 | passed 5.2s |
| 2 | chromium | assistant-html-blocks:442 懒加载：换位置和收起面板后照常加载 | passed 5.7s |
| 3 | chromium | assistant-html-blocks:495 贴底：内容变高时停在底部 | passed 3.9s |
| 4 | chromium | assistant-html-blocks:507 贴底：内容增高与用户上滚同时发生时不抢 | passed 3.0s |
| 5 | chromium | assistant-html-blocks:529 贴底：上滚后立即回到底部会恢复跟随 | passed 2.7s |
| 6 | chromium | assistant-html-blocks:545 贴底：只有操作意图而未实际上滚时继续跟随 | passed 3.5s |
| 7 | chromium | assistant-html-blocks:545 贴底：只有操作意图而未实际上滚时继续跟随（改变方向） | passed 2.7s |
| 8 | chromium | assistant-process:67 a failed query stays only in expanded history without alerts or retry | passed 6.5s |
| 10 | mobile | assistant-html-blocks:434 懒加载：只预加载附近的块 | passed 4.5s |
| 11 | mobile | assistant-html-blocks:495 贴底：内容变高时停在底部 | passed 4.4s |
| 12 | mobile | assistant-html-blocks:507 贴底：内容增高与用户上滚同时发生时不抢 | passed 3.8s |
| 13 | mobile | assistant-html-blocks:529 贴底：上滚后立即回到底部会恢复跟随 | passed 2.8s |
| 14 | mobile | assistant-html-blocks:545 贴底：只有操作意图而未实际上滚时继续跟随 | passed 3.7s |
| 15 | mobile | assistant-html-blocks:545 贴底：只有操作意图而未实际上滚时继续跟随（改变方向） | passed 3.1s |
| 16 | mobile | assistant-process:67 a failed query stays only in expanded history without alerts or retry | passed 5.2s |
| 29 | webkit-html | assistant-html-blocks:434 懒加载：只预加载附近的块 | passed 4.2s |
| 30 | webkit-html | assistant-html-blocks:442 懒加载：换位置和收起面板后照常加载 | passed 5.5s |
| 31 | webkit-html | assistant-html-blocks:495 贴底：内容变高时停在底部 | passed 3.8s |
| 32 | webkit-html | assistant-html-blocks:507 贴底：内容增高与用户上滚同时发生时不抢 | passed 3.0s |
| 33 | webkit-html | assistant-html-blocks:529 贴底：上滚后立即回到底部会恢复跟随 | passed 2.8s |
| 34 | webkit-html | assistant-html-blocks:545 贴底：只有操作意图而未实际上滚时继续跟随 | passed 3.5s |
| 35 | webkit-html | assistant-html-blocks:545 贴底：只有操作意图而未实际上滚时继续跟随（改变方向） | passed 3.0s |

批次汇总：`chromium 7/7`、`mobile 6/6`、`webkit-html 7/7`、`assistant-process 2/2`，共 **22/22 passed，exit 0**。

复跑命令：

```sh
E2E_DATABASE_FILE=item37-fix-22-chromium-r2.db E2E_API_PORT=3115 E2E_UI_PORT=5275 E2E_MOCK_PORT=4010 \
  npx playwright test e2e/assistant-html-blocks.spec.ts --project=chromium --grep "懒加载：只预加载附近的块|懒加载：换位置和收起面板后照常加载|贴底：内容变高时停在底部|贴底：内容增高与用户上滚同时发生时不抢|贴底：上滚后立即回到底部会恢复跟随|贴底：只有操作意图"
# 7 passed (29.7s) exit 0

E2E_DATABASE_FILE=item37-fix-22-mobile.db E2E_API_PORT=3115 E2E_UI_PORT=5275 E2E_MOCK_PORT=4010 \
  npx playwright test e2e/assistant-html-blocks.spec.ts --project=mobile --grep "懒加载：只预加载附近的块|贴底：内容变高时停在底部|贴底：内容增高与用户上滚同时发生时不抢|贴底：上滚后立即回到底部会恢复跟随|贴底：只有操作意图"
# 6 passed (25.1s) exit 0

E2E_DATABASE_FILE=item37-fix-22-webkit-html.db E2E_API_PORT=3115 E2E_UI_PORT=5275 E2E_MOCK_PORT=4010 \
  npx playwright test e2e/assistant-html-blocks.spec.ts --project=webkit-html --grep "懒加载：只预加载附近的块|懒加载：换位置和收起面板后照常加载|贴底：内容变高时停在底部|贴底：内容增高与用户上滚同时发生时不抢|贴底：上滚后立即回到底部会恢复跟随|贴底：只有操作意图"
# 7 passed (28.9s) exit 0

E2E_DATABASE_FILE=item37-fix-22-process.db E2E_API_PORT=3115 E2E_UI_PORT=5275 E2E_MOCK_PORT=4010 \
  npx playwright test e2e/assistant-process.spec.ts --project=chromium --project=mobile --grep "a failed query stays only in expanded history"
# 2 passed (14.9s) exit 0
```

说明：首次批次误用 `E2E_MOCK_PORT=4110`，而 `assistant-html-blocks.spec.ts` 中的 mock 地址硬编码为 `4010`，导致 7 项在 `SETTINGS_CONNECTION_FAILED` 前置失败（非产品结果）；改为 `E2E_MOCK_PORT=4010` 后按上表重跑。此前失败产物保留在证据目录 `results/22-chromium/`（未计入结果）。

## 5. 直接相关的会话恢复回归与类型检查

```sh
# 在途刷新、首帧丢失、发送前断网、未确认离线请求不误重发
npx playwright test e2e/assistant-rich-media.spec.ts --project=chromium \
  --grep "刷新进行中的流|新会话首帧丢失|首条请求在到达服务器前断网|未确认的离线请求阻止切换"
# 4 passed (31.0s) exit 0

# 思考流、停止保留、完成折叠、刷新恢复、中断状态展示
npx playwright test e2e/chat-conversation.spec.ts --project=chromium
# 6 passed (20.1s) exit 0

cd client && npx tsc -b --force
# exit 0
```

无新增红色项。

## 6. 隔离与清理

- 每个批次使用独立 SQLite：`e2e/.data/item37-fix-*.db`；Playwright 的 `DOVUN_DATA_DIR`、`KNOWLEDGE_STORAGE_ROOT`、`DOVUN_RUNNER_DIR` 均指向 `e2e/.data/<db>-*`；`DOVUN_SYNC_URL` / `DOVUN_SYNC_TOKEN` 为空调，`DOVUN_SERVER_MODE=0`。
- 所有任务测试数据目录中不存在 `sync-device.json`（无绑定文件）。
- 真实数据目录 `~/Library/Application Support/dovun` 前后一致：`dovun.db` 352083968 bytes / mtime 1796959232 / SHA-256 `30c6e407e0504ddc16f67fe648fec1fd181ab4566be20bf497263ac0bdf052c4`，`sync-device.json` 171 bytes / mtime 1792951403，未被读取用于测试或修改。
- 真实登录、全局设置、厂商配置、同步绑定未触碰；未运行真实厂商探针。
- 测试产物与日志写在 `/tmp/item37-first-turn-fix-20261212-114353/`（`logs/`、`results/`），不计入仓库。

## 7. 未做

- 其余 18 项（B–I 组）未修。
- 工作项 23 的原生验收缺项未处理；工作项 23 保持开放。
- 未推送、未合并、未发布。
