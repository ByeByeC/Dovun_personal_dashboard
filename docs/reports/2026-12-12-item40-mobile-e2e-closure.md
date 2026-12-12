# 工作项 40：Dovun 移动浏览器 13 项红灯收尾（2026-12-12）

- 工作区：`/Users/byc/orca/workspaces/work-with-agent/dovun-mobile-e2e`
- 本地分支：`dovun-mobile-e2e`
- 基线：`3d280753e8d7734b2907a38b711878047134c861`（已含首轮假「连接中断」修复）
- 修复提交：`dfec415c7e2d09ccb86027d4a95bfe520fea67a7`
- 范围：工作项 36 报告 B/C/D/E/G/H 组共 13 项；A（22 项）已在基线修复，F/I 不属于本项。
- 结论：13/13 转为通过，断言强度未降低；另暴露并修正了知识页同用例在窄屏下的 2 处页面状态漂移。未推送、未合并、未发布。

## 1. 逐项结果

| # | 项目 | 用例 | 现行合同 / 共因 | 处理 | 结果 |
| --- | --- | --- | --- | --- | --- |
| 17 | mobile | `document-editing:161` 只点新建不写内容 | 窄屏把「新建文档」收进「新建或导入」菜单 | 测试统一走 `openNewDocument()`，按列表实测宽度选择直点或菜单 | 通过 |
| 18 | mobile | `document-editing:191` 新建后输入标题 | 同上 | 同上 | 通过 |
| 19 | mobile | `document-large-upload:44` 无法转换状态本机恢复 | 同上 | 同上 | 通过 |
| 20 | mobile | `document-workspace:126` 新建富文档混合编辑 | 同上 | 同上 | 通过 |
| 21 | mobile | `document-workspace:229` 上传中切换文档 | 同上 | 同上 | 通过 |
| 22 | mobile | `document-workspace:305` 立即撤销重做 | 同上 | 同上 | 通过 |
| 27 | mobile | `library-composer:21` 链接单行与保存契约 | 窄屏「添加」同样收进「新建或导入」菜单 | 测试复用同一个入口助手，菜单项仍为「链接」 | 通过 |
| 9 | mobile | `app:216` 关闭聊天返回收集箱 | 手机侧栏收起按钮的现行文案是「关闭聊天」；`返回页面` 只属于导航抽屉关闭 | 断言改为 `关闭聊天`，并同步开聊前的否定断言 | 通过 |
| 26 | mobile | `learning-assistant:23` 学习助手独立会话 | 从收集箱拉起时是侧栏，收起为「关闭聊天」；在学习页全屏时为「返回学习」 | 两处分别按实际展示断言，保留原有会话隔离与批准链路 | 通过 |
| 23 | mobile | `glass-chrome:62` 抽屉磨砂玻璃 | `--glass-drawer-blur: 26px` + `saturate(1.6)` 为现行设计 token | 期望更新为 `blur(26px) saturate(1.6)`；逐层渐进模糊断言不变 | 通过 |
| 25 | mobile | `knowledge-memory:54` 记忆浏览/知识树/关系图 | 窄屏子视图返回控件是图标加 `aria-label="返回工作上下文"`；宽屏才显示文字「工作上下文」 | 返回按钮接受两种现行命名；窄屏记忆详情是独立页，查看空态前返回「长期记忆」列表 | 通过 |
| 24 | mobile | `global-assistant:323` 收件箱全页滑动 | 20 条任务时 x=64 落在完成复选框上；`contentOwnsPan` 继续保护输入控件 | 保留「从复选框起滑不开导航」断言；导航改由 x=120/180 非控件起点覆盖 | 通过 |
| 28 | mobile | `task-parent-navigation:234` 长标题几何 | 详情底部面板入场动画期间，两次独立的 `boundingBox()` 落在不同帧 | 等有限入场动画结束，并在同一帧读取父任务行与标题行几何；间距 4px、行高 32px 断言不变 | 通过 |

## 2. 额外暴露并修正的漂移

`knowledge-memory:54` 的原始红灯（工作上下文返回按钮）修好后，同用例继续暴露两处同一窄屏合同：

1. `设为历史` 后手机仍停留在记忆详情页，空态「当前没有活跃记忆。」位于列表；测试现在先点「长期记忆」返回列表再断言。
2. 用例末尾把视口缩到 390px 后，已打开的详情再次成为独立页；测试按当前页面状态返回列表后再验证历史筛选仍显示该记忆。

两处都只是按现行窄屏导航补步骤，原有「记忆进入历史 / 历史筛选仍可读」的断言未放宽。

## 3. 验收命令与退出码

所有命令均在上述基线仓库、独立 `e2e/.data/item40-*.db` 上执行；`webServer` 同时设置 `DOVUN_SYNC_URL=''`、`DOVUN_SYNC_TOKEN=''`、`DOVUN_SERVER_MODE='0'`。专用端口：API `3215`、UI `5375`、mock `4110`（占用前均已确认空闲）。

```sh
E2E_MOCK_PORT=4110 E2E_API_PORT=3215 E2E_UI_PORT=5375 \
E2E_DATABASE_FILE=item40-final2-<pid>.db \
npx playwright test \
  e2e/document-editing.spec.ts e2e/document-large-upload.spec.ts \
  e2e/document-workspace.spec.ts e2e/library-composer.spec.ts \
  e2e/app.spec.ts e2e/learning-assistant.spec.ts e2e/glass-chrome.spec.ts \
  e2e/knowledge-memory.spec.ts e2e/global-assistant.spec.ts e2e/task-parent-navigation.spec.ts \
  --project=mobile \
  --grep "只点新建文档不写内容|新建后直接输入标题|无法转换的最新富编辑器状态|新建富文档可混合编辑|上传中切换文档并刷新|输入后立即撤销并重做|link uses one line|移动端关闭聊天返回收集箱|study assistant keeps its own session|mobile navigation drawer is frosted glass|记忆可以按重要度和标签浏览|mobile full-page swipes open navigation without stealing scrolling or editing|长标题：尺寸固定" \
  --output=/tmp/item40-e2e-20261212/item40-final2 --reporter=line
# 14 passed (1.1m)，exit 0；日志 /tmp/item40-e2e-20261212/final2.log
```

重复稳定性（长标题 + 收件箱/聊天滑动，各 10 次）：

```sh
E2E_MOCK_PORT=4110 E2E_API_PORT=3215 E2E_UI_PORT=5375 \
E2E_DATABASE_FILE=item40-stress-<pid>.db \
npx playwright test e2e/task-parent-navigation.spec.ts e2e/global-assistant.spec.ts \
  --project=mobile \
  --grep "长标题：尺寸固定|mobile full-page swipes open navigation without stealing scrolling or editing" \
  --repeat-each=10 \
  --output=/tmp/item40-e2e-20261212/item40-stress --reporter=line
# 30 passed (3.1m)，exit 0；日志 /tmp/item40-e2e-20261212/stress.log
```

桌面回归（入口助手与知识页在宽屏必须仍走原按钮）：

```sh
E2E_MOCK_PORT=4110 E2E_API_PORT=3215 E2E_UI_PORT=5375 \
E2E_DATABASE_FILE=item40-final-desktop-<pid>.db \
npx playwright test \
  e2e/document-editing.spec.ts e2e/document-large-upload.spec.ts \
  e2e/document-workspace.spec.ts e2e/library-composer.spec.ts e2e/knowledge-memory.spec.ts \
  --project=chromium \
  --grep "只点新建文档不写内容|新建后直接输入标题|无法转换的最新富编辑器状态|新建富文档可混合编辑|上传中切换文档并刷新|输入后立即撤销并重做|link uses one line|记忆可以按重要度和标签浏览" \
  --output=/tmp/item40-e2e-20261212/item40-final-desktop --reporter=line
# 8 passed (33.8s)，exit 0；日志 /tmp/item40-e2e-20261212/final-desktop.log
```

其他证据：

| 批次 | 结果 | 证据 |
| --- | --- | --- |
| 基线复现（13 项、14 个实例） | 12 failed / 2 passed（长标题本次通过、收件箱滑动失败、聊天滑动通过） | `/tmp/item40-e2e-20261212/base13.log` |
| 首轮修复 | 13 passed / 1 failed（知识页继续暴露窄屏详情页漂移） | `/tmp/item40-e2e-20261212/fix1.log` |
| 修复后 13 项 | 14 passed | `/tmp/item40-e2e-20261212/fix2.log` |
| 知识页双端 | 2 passed（chromium + mobile） | `/tmp/item40-e2e-20261212/item40-kn3` |
| 收件箱/聊天滑动 8 次 | 16 passed | `/tmp/item40-e2e-20261212/g2.log` |

单次 `final-mobile` 运行中有 3 个用例在 beforeEach 的模型设置前置检查遇到 `connection_test` 的 `TypeError`（未进入用例断言），单独重跑立即通过；随后本项把学习助手的 mock 地址改为读取 `E2E_MOCK_PORT`，最终统一在专用 `4110` 重新验收通过。该现象与端口/进程竞争一致，不是业务断言失败。

## 4. 改动文件

- `e2e/library-entry.ts`（新增）：按列表实测宽度选择「新建文档 / 添加」直点或「新建或导入」菜单，供文档与链接用例共用。
- `e2e/document-editing.spec.ts`、`e2e/document-large-upload.spec.ts`、`e2e/document-workspace.spec.ts`、`e2e/library-composer.spec.ts`：改用上述入口。
- `e2e/app.spec.ts`、`e2e/learning-assistant.spec.ts`：按现行「关闭聊天 / 返回学习」文案断言。
- `e2e/glass-chrome.spec.ts`：26px + saturate(1.6) 设计 token。
- `e2e/knowledge-memory.spec.ts`：宽/窄屏返回控件命名，以及窄屏详情页返回列表。
- `e2e/global-assistant.spec.ts`：收件箱复选框保护 + 非控件起点导航；等待列表位置稳定后再起手。
- `e2e/task-parent-navigation.spec.ts`：等入场动画结束，同一帧测量几何。

未改产品代码。没有新增或修改运行时配置。

## 5. 数据与边界

- 所有测试库位于 `e2e/.data/item40-*.db`；运行数据目录由 Playwright 指向对应的 `*-runtime`、`*-blobs`，未写入真实数据目录。
- `e2e/.data` 下未出现 `sync-device.json`，运行环境 `DOVUN_SYNC_URL/TOKEN` 为空、`DOVUN_SERVER_MODE=0`，测试实例保持未绑定。对最终库回读 `activeSyncBinding()/readSyncBinding()` 均为 `null`：
  `{"active":null,"read":null}`。
- 真实 `~/Library/Application Support/dovun/dovun.db` 的 mtime 为 2026-12-11 11:20，`sync-device.json` 为 2026-10-26，均早于本轮 2026-12-12 13:xx 的运行，未被访问或改写；真实登录、全局配置与厂商配置未触碰。
- 产物目录：`/tmp/item40-e2e-20261212/`（日志、失败截图/trace）；测试库：仓库内 `e2e/.data/`。

## 6. 残留

- 无本项阻塞。13 项全部通过，长标题与滑动压力复跑 30/30。
- 全量浏览器套件未在本任务重跑，按约定留给后续独立任务在集成候选执行一次。
- 仓库里仍有其他 spec 在模型设置里硬编码 `4010`，因此全量跑不要把 `E2E_MOCK_PORT` 改成专用端口；本项只收口了范围内的学习助手用例。
