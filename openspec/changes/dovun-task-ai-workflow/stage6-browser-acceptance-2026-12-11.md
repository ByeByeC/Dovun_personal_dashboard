# 阶段 6 真实浏览器验收记录（2026-12-11）

本记录只覆盖浏览器宿主与原有 Harness 浏览器用例的本地验收，不代表 6.2–6.8 供应商真实端已通过。所有命令都在独立本地分支执行，未推送、未合入、未发布。

## 分支与证据边界

| 项目 | 值 |
| --- | --- |
| 验收分支 | `ByeByeC/dovun-stage6-browser-acceptance`（本地新建） |
| 基线 | `ByeByeC/dovun-harness-process-isolation@208557d`，带入影子分支提交 `063ed30` |
| 原影子分支 | `ByeByeC/dovun-shadow-baseline-fix` 未改动，证据留在原提交 |
| 旧前置证据 | `e6efa0c` 与 `e2e/run-harness-chromium-preflight.mjs` 原样保留，仅作历史证据，不再作为唯一入口 |

## 环境

macOS 26.4（25E246）arm64；Node 22.17.1；npm 10.9.2；tsx 4.23.13；Playwright 1.63.0；Dovun 源码 0.6.21。NodeAgent 由用例从本轮工作树启动，源码版本同为 0.6.21：桌面/手机会话用例用 `node --import tsx server/src/node-agent/index.ts --data <夹具>/desktop/node` 并读取本轮 config.json，手机图片用例用 `--server http://127.0.0.1:3115 --roots <夹具> --data <夹具>/node`；节点 token 由本轮 API 临时创建，Codex/Claude CLI 为本仓库桩。Chromium 153.0.8010.12（Playwright `chromium-1243`）；WebKit 26.6（`webkit-2359`）。验收前共享 APFS 实测可用约 71–78 GiB（`df` 73 GiB、前置 `statfs` 78 GiB），未删除任何旧目录或依赖。

## Chromium 旧前置的真实失败原因

复跑旧前置仍得到 `signal=SIGABRT`、首个请求前退出：

```sh
node --test e2e/run-harness-chromium-preflight.mjs
# Chromium preflight stopped before Dovun startup (code=none, signal=SIGABRT)
```

本机崩溃报告给出同一栈（`~/Library/Logs/DiagnosticReports/Google Chrome for Testing-2026-12-11-021325.ips`，`termination=SIGNAL/6, Abort trap: 6`）：

```text
__pthread_kill -> pthread_kill -> abort
-> ___RegisterApplication_block_invoke -> _dispatch_client_callout
-> _RegisterApplication -> TransformProcessType -> ChromeMain -> main
```

即 Chromium 在 `(deny default)` 外层沙箱里无法完成 LaunchServices 注册，`TransformProcessType` 直接 abort。对照实验单独放行 `mach-lookup` 后该 abort 消失，进程继续前进到 crashpad 子进程与该轮之外的 Chromium SingletonSocket 临时目录被拒绝，说明旧模板挡住的是浏览器启动必需的系统注册和自有临时目录；Chromium 自身沙箱并非冲突源。把该模板继续当作唯一入口会要求放宽 Mach 边界，不能保留有意义的隔离。

## 采用的验收办法

- 用真实 Chromium/WebKit 作为独立宿主，Playwright 显式 `chromiumSandbox: true`；Playwright 1.63.0 在该项不为 true 时会自动追加 `--no-sandbox`。
- 每轮全新 `0700` 临时 profile、HOME、TMPDIR，不复用用户浏览器会话；结束后核对临时目录与后代进程清空。
- 允许路径只在本轮 `127.0.0.1` 回环；其他目的走本轮 deny-only 代理并记录拒绝；关闭 QUIC，禁用非代理 UDP，并用 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` 去掉本机 DNS 出口。
- Dovun、SQLite、工作区、node 配置全在本轮合成目录；沿用 e2e 合成 owner 会话、桩 CLI、mock 模型服务。未接正式 Dovun/Hub、既有设备绑定、真实项目或供应商账户。
- 未启停任何 VM/容器（Docker daemon 未运行，未启动 Colima），未修改宿主安全配置，未使用外层 Seatbelt 模板。

本轮 Chromium 由 Playwright 启动，`chromiumSandbox: true`，平台默认 headless 参数之外显式追加：`--disable-background-networking --disable-component-update --disable-sync --disable-default-apps --no-first-run --no-default-browser-check --disable-quic --force-webrtc-ip-handling-policy=disable_non_proxied_udp --host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`。代理 `http://127.0.0.1:4210`，bypass `127.0.0.1,localhost`。WebKit 使用同一代理与 bypass。浏览器 HOME、TMPDIR、XDG 均为本轮目录。

## 正反向接线（两个独立引擎各自成立）

```sh
node --test e2e/run-real-browser-preflight.mjs
```

| 引擎 | 正向 | 反向 | 进程/沙箱观察 |
| --- | --- | --- | --- |
| Chromium 153.0.8010.12 | 允许的 `/preflight` 页面渲染标记，`/events` SSE 收到 `dovun-real-browser-sse` | `blocked.invalid` 直连与允许地址 307 重定向都只到 deny 代理，分别收到一次 403；页内无直连成功 | 7 个本轮进程，6 个 helper 带 `--seatbelt-client`，无 `--no-sandbox` |
| WebKit 26.6 | 同上 | 同上 | 无 `--no-sandbox`；托管进程不带本轮路径参数，故不把此行的进程数当作沙箱实证 |

前置自检同时确认：临时 profile 起始为空、运行后写入条目（Chromium 16、WebKit 7）、关闭后无带本轮路径的残留进程、夹具根目录已删除。

原始日志：`test-results/stage6-evidence/preflight.log`。

## 原有阶段 6 用例结果

`playwright.stage6-browser.config.ts` 复用 `e2e/harness-sessions.spec.ts`，固定本轮端口（API 3115、UI 5275、mock 4110、deny 代理 4210）、独立 SQLite 与回合内环境变量；Chromium 项目显式启用原生沙箱，Chromium 与 WebKit 项目都走同一条 deny-only 代理。

```sh
npx playwright test -c playwright.stage6-browser.config.ts --project=chromium \
  -g "desktop and phone open and control the same Harness session|compresses a long phone screenshot"
npx playwright test -c playwright.stage6-browser.config.ts --project=webkit-chat \
  -g "desktop and phone open and control the same Harness session|compresses a long phone screenshot"
```

| 项目 | 用例（原行号） | 结果 | 本轮证据 |
| --- | --- | --- | --- |
| chromium | `desktop and phone open and control the same Harness session`（811） | 通过，含原 location verification 轮询在 15 s 内到 `verified` | `test-results/stage6-evidence/chromium-final.log`；`test-results/stage6-agent-studio-e2e-stage6-chromium.db/harness-sessions-desktop-a-e193f-ol-the-same-Harness-session-chromium/` 的手机与桌面截图 |
| chromium | `compresses a long phone screenshot with readable text and restores image drafts`（1397） | 通过，压缩后 JPEG ≤ 2 MiB、三行文字保留率 > 0.97、刷新后两张图草稿与原生历史图片元组一致 | `test-results/stage6-agent-studio-e2e-stage6-chromium.db/harness-sessions-compresse-ab6be-t-and-restores-image-drafts-chromium/long-screenshot-compressed.jpg` |
| webkit-chat | 同上两项 | 两项均通过 | `test-results/stage6-evidence/webkit-final.log`；`test-results/stage6-agent-studio-e2e-stage6-webkit.db/harness-sessions-desktop-a-e193f-ol-the-same-Harness-session-webkit-chat/` 截图；压缩产物在 `.../harness-sessions-compresse-ab6be-t-and-restores-image-drafts-webkit-chat/long-screenshot-compressed.jpg` |

两次合并运行耗时分别为 chromium 31.5 s、webkit-chat 24.5 s，退出码均为 0。用例沿用原断言与时限，未跳过、未放宽。

运行前 `globalSetup` 先用同一 e2e 合成 owner 会话读本轮 `/api/v1/sync/status`，只有 `bound:false` 才继续；日志行如下。浏览器进程的 HOME、TMPDIR、XDG 指向 `test-results/stage6-browser-home-<db>` 下的独立目录，结束后由下一轮清空。

```json
{"event":"stage6-sync-status","mode":"local","bound":false,"api":"http://127.0.0.1:3115"}
```

## 未完成

- 6.2–6.8 供应商真实端矩阵、6.9 完整任务流与 6.10 整体验收仍未执行，本页不能替代。
- WebKit 未取得同等级的沙箱进程实证；如需要，应另选能观察托管进程参数的启动方式。
- 旧 Seatbelt 前置继续保留为红证据；若未来必须保留外层内核边界，应改用隔离 VM/网络命名空间方案再复验。
