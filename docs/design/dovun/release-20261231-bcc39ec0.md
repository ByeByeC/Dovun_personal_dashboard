# Dovun 单侧栏正式发布 bcc39ec0（2026-12-31）

2026-12-31，北京时间。工作项 189：把已通过老板侧栏 9/9 验收的 Dovun 单侧栏实现提交、推送，并从当前发布基线（含上午已上线的 porcelain 工作区）整合后双端发布。

## 交付来源与提交

- 验收基线：`ad027b377529b63a991a76d30c69a5e9a3a1db2c`（origin/main，与工作树原基线一致）。
- 验收快照已在隔离工作树 `ByeByeC/dovun-sidebar-demo-183` 提交为 `b0dabfb2`，包含返修差异 `305cc196…330e66`、删除 3 个旧文件、OpenSpec、回归测试与标题菜单增量 `239e24bf…02015`；`prototypes/sidebar-183` 旧 Demo 与预览/原始证据未进入提交，仍保留在工作树未跟踪文件。
- 当前生产基线是当日上午上线的 porcelain 工作区：Mac `a49004a3c438bbcc48bf0bf876e2eb78ea4720eb`，私有 Web `340171a0ddd5d798605066cca599e54dc853289e`（其 `client/src` 与 `a49004a3` 相同）。为不回退当天功能，主线以 `ad027b37` 为基线 cherry-pick porcelain 为 `8a7788fe`，再整合单侧栏为 `8ebe00b4`，最后完成测试/样式适配与回归为 **`bcc39ec038b4041b11afd10fe0a71068d954bb6d`**（tree `f780c4cb3cf15895b628fb28ea07485305141c37`）。冲突处理保留 porcelain 的今日重点、日程、全局搜索、等我处理、规划列表/重叠与主题样式，同时以单侧栏替代 top mast / mobile dock；移动端仍为抽屉，旧 `#/more` 重定向到 `#/today`。
- 私有 Web 从 `340171a0` 生成同源分支提交 **`a61d64d39c6ba7e910ca17c633bf73a1e689cce9`**（tree `e4db2012d8bb74ec0a14a77ed1c398932ced847e`），`client/src` 与主线 `bcc39ec0` 逐字节一致；仅合并内部手册条目，保留私有 Web 后端、登录方式与既有数据库。
- 推送：远端 `origin`（GitHub `ByeByeC/Dovun_personal_dashboard`，原 `trillllllll/work-with-agent`，main 未受保护）从 `ad027b37` 常规快进到 `bcc39ec0`；验收分支 `ByeByeC/dovun-sidebar-demo-183` 推送为远端新分支（`b0dabfb2`）。私有 Web 分支仅保留本地，不向公开远端推送。main 工作树原有未提交资料、其它本地分支和历史未核准改动未动，无强推。
- 发布档案提交（本文件）为 main 上的 docs 提交；实际运行的 Mac 代码提交为 `bcc39ec0`，Web 运行提交为 `a61d64d3`。

## 验证（提交源码）

- Node 22.13.0，干净工作树 `npm ci` 后 `npm run build` exit 0；`npm run release:preflight`（i18n/翻译检查）通过；`npm run build -w server` 与 `npm run build -w client` 通过，无 svg-sanitize TS2353（该历史错误只在旧共享依赖链接下重现；干净 `npm ci` 后服务端/客户端构建均通过）。此前用同一条旧依赖链接对照基线 `ad027b37` 也复现同一 TS2353，属既有环境问题，不是本次代码失败。
- `npm test` exit 0：服务端分组 22 + 14 + 2065 通过、48 跳过；客户端 169 个文件 1065 通过。
- Chromium 受影响 e2e 通过：`single-sidebar` 14、`porcelain-workspace` 6、`workspace-discovery` 8、`harness-entry` 15（含真实 15s 标题菜单刷新失败与恢复）、`plan-mobile-staging` 9、`plan-porcelain` 6、`plan-porcelain-hit-target` 7、`plan-focus`、`plan-task-rail`、`plan-assistant-rail`、`compact-nav-arrows`、`compact-workspace`、`glass-chrome`、`global-assistant`、`mobile-task-sheet`、`more-page`、`sidebar-scroll`、`stats-overview`、`topic-color`、`topic-goal` 等通过。未执行全量 Playwright、WebKit 全量、真机触控/读屏与真实旧数据迁移测试。

## Web

- 基线从线上实际容器 `work-with-agent` 导出：`base_image_id=sha256:d4896ea464bcd2c1542616af62c71f6ec4524722c7408372cf9a9ff580055a23`（`dovun:0.6.22-340171a0ddd5-r1`）。通过 `scripts/dovun-web-release.py prepare` 生成后端增量：后端完整清单 651 个文件、仅 1 个变更文件（`server/dist/agent/app-knowledge.js`），补丁 SHA-256 `2d4d966503e136ebbdea7562146d9e2c1101917e5bcb2b6abd5828b43b4407ce`；静态文件 311 个，清单 SHA-256 `daa359214986b000e52bff4cfbb952c3a1637c7e30c3622898653f158965aa65`；上传前端包 SHA-256 `dd31974a8bca3873b930d73a55889f27d8ab418905e0c23c3570261760c7c074`。
- 在运行根 `/opt/dovun-release-20261026` 用标准 `publish` 完成隔离预检（断网空库与生产库副本，合成业务探针通过）、在线备份、切换、公共静态哈希与业务探针校验：
  - 新镜像 `dovun:0.6.22-a61d64d39c6b-r1`，镜像 ID `sha256:0017445e7c7c30f08ddc281bd4049f941065b06dc8bec3ef06545d1676ae8bcf`。容器 `work-with-agent` healthy、restarts=0、OOM=false，数据挂载仍为 `/opt/dovun-release-20261026/data:/data`；Prisma 100 个迁移全部已应用。
  - 备份 `/opt/backups/dovun/20261231-055020-0.6.22-a61d64d39c6b-r1`，`dovun.db.gz` SHA-256 `0cc24a7551026e4dc6f683209548f4f40983c9a946239aa82867dda4f859b5f7`（`quick_check=ok`）；切换前后八张主要表计数一致。
  - 回滚镜像 `dovun:rollback-20261231-055020-0.6.22-a61d64d39c6b-r1` → 旧镜像 `d4896ea4…`；旧覆盖 `compose-release-0.6.22-340171a0ddd5-r1.json`，新覆盖 `compose-release-0.6.22-a61d64d39c6b-r1.json`。
  - 线上 `current-release.json` 与 `releases/0.6.22-a61d64d39c6b-r1/receipt.json` SHA-256 均为 `75aaa3985109dcfa35c56d809214de762187367b325d02ee4d74f4033774acb8`，`status=verified`、`conclusion=pass`。
- 公网回读（绕代理）：`https://wwa.cby.red/api/v1/server/info` 返回 `mode=server / version=0.6.22 / revision=a61d64d39c6ba7e910ca17c633bf73a1e689cce9`；首页入口 `assets/index-CuVrnRi-.js` SHA-256 `096f272dc195ccc3f2026f78447ec06754178ac2375f023954d5b126f300aeba`、`assets/index-DYMxgEdo.css` SHA-256 `2346b2ff64c0ed4afb0c8562b5dc6b556200cbcf1a66919fe771548f9df8596f`，与构建前端一致。
- 公网核心导航实测（Chromium，临时会话仅用后已删除，阻断以外的导航均为只读；无 console/page error）：单一 `.app-sidebar`（sidebarButtons=47，含全局搜索），无 `.por-dock`、`.por-mast`、`.mobile-global-assistant`；初始「今天」高亮；点击侧栏「规划」到 `#/plan` 且 `main[data-page=plan]` 可见并高亮；返回「今天」到 `#/today`；点击「设置」打开 dialog，Esc 关闭并回 `#/today`；旧 `#/more` 重定向 `#/today`。页面仅自动产生两条非 GET 遥测/同步设备请求（`POST /api/v1/sync/devices`、`POST /api/usage/events`），未修改业务任务/资料数据。公网未登录首页仍正常显示「连接电脑 / 使用私有服务器登录」入口（无错误）。
- 发布临时目录 `/tmp/dovun-sidebar-189` 与临时认证会话已清理。

## Mac

- 从主线 `bcc39ec0` 干净工作树用 Node 22.13.0 执行 `npm run desktop:build`（日志 `/tmp/dovun-desktop-build-189.log`，`Finished 2 bundles`，`EXIT:0`）。临时签名，未公证。
- 候选验证：`node scripts/workflow/cli.mjs macos_release` 返回 `verified / pass`（包内原生登录、过期登录恢复、合成旧数据读取与重启通过）；`codesign --verify --deep --strict` 通过。产物：`Dovun.app` 17,839 个文件/链接，主程序 `Contents/MacOS/dovun` SHA-256 `dc26c1c416a8025c12a0dda335202875576c622d9cf16d7d77e5554fe0d2b283`；DMG 位于 `/Users/byc/WorkSpace/.backups/evidence/dovun-release-189-a61d64d39c6ba7e910ca17c633bf73a1e689cce9/Dovun_0.6.22_bcc39ec0_aarch64.dmg`（194,161,274 字节），SHA-256 `42588bf9e92d44e5f50c2fcffc567846d9bdbae6b21aae677740f374b9f0c032`。构建目录内重复 `.app` 已移除，保留 DMG。
- 安装前核对：原 `/Applications/Dovun.app` 标识 `app.dovun.desktop`、版本 0.6.22、主程序 SHA-256 `388c168b…f3af`；实际数据目录 `~/Library/Application Support/dovun`，数据库 `dovun.db`；已通过 `osascript` 正常退出（无 active task / queued/running agent run，仅有历史 paused/waiting_approval），端口 47317 释放。
- 备份 `/Users/byc/WorkSpace/.backups/dovun-local/20261231-135611-bcc39ec0`（数据 95,083 文件、104 链接、约 2.1 GB；旧应用 `Dovun-before.zip` SHA-256 `1e4f64664f1c786b7f075bc40d8542d7b2c8c9d01af2faeef93865e4393f8091`；数据库 `quick_check=ok`）。安装前 `backup:local --verify` 7 项一致。
- 整包替换 `/Applications/Dovun.app`：与候选逐项无差异，签名严检通过，`Info.plist` 标识/版本/主程序正确；`Resources/client` 311 个文件与 Web `client-dist` 逐字节一致，`Resources/server/dist` 与主线构建一致；包内手册包含「桌面左侧栏顶部有全局搜索」和「手机上没有底部导航栏」等本次条目。安装后、启动前 7 项备份核对一致。
- 安装启动核验：启动 `/Applications/Dovun.app`，实际进程路径 `/Applications/Dovun.app/Contents/MacOS/dovun`，子进程 `dovun-server` 工作目录 `/Applications/Dovun.app/Contents/Resources/server`，监听 127.0.0.1:47317，`/api/v1/server/info` 返回 `local / 0.6.22`（本机 revision 为空）；数据库仍为原 `~/Library/Application Support/dovun/dovun.db`。随后正常退出，47317 无监听。启动前后业务表计数一致（tasks 459、topics 32、Material 18、messages 2085、task_images 10、change_records 2278、agent_runs 233、Run 6），`quick_check=ok`；由于应用正常启动，数据库字节哈希、WebKit 状态和应用支持文件与备份时刻不同，属正常运行时变化。
- 备份清理：`backup:local --verify` 安装后启动前已核对；`backup:prune --apply` 仅保留最近 2 份本地备份，未删除其它数据。

## 风险与边界

- 公网验证使用容器内临时会话并在用后删除；未在真实用户手机或外部服务做写入验收，未触发真实模型调用。
- 本次没有更新 GitHub Mac Release/附件，也没有推送私有 Web 分支；Mac 从本地 `bcc39ec0` 构建，Web 私分支从本地 `a61d64d3` 构建。
- 未运行全量 Playwright / WebKit 全量；已知原有异步/环境跳过项保持。Mac 保持在关闭状态；本机 `work-with-agent` 主工作树和其它本地未提交资料保持原样。
- 本机与 Web 的发布证据在主证据目录 `/Users/byc/WorkSpace/.backups/evidence/dovun-release-189-a61d64d39c6ba7e910ca17c633bf73a1e689cce9/`（含 `baseline.json`、`prepare.json`、`backend.tar.gz`、`client-dist/`、`web-receipt.json`、`web-publish.stdout.json`、`web-running-info.json`、`web-public-ui.json`、`macos-release.json`、DMG 等）；本轮发布记录副本在 `/Users/byc/.orca/bots/main/notes/dovun-nav-183/工作项189-发布-20261231/`。
