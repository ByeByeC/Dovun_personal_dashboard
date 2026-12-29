# Dovun

**简体中文** | [English](./README.en.md)

![CI](https://github.com/ByeByeC/Dovun_personal_dashboard/actions/workflows/ci.yml/badge.svg)
![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)

Dovun 是一款把任务、日程、资料和 AI 助手放在一起的个人工作台。安装后就能在 Mac 上记任务，不用注册。想在外面接着做？用手机扫一次码，以后直接打开 [wwa.cby.red](https://wwa.cby.red/)，就能用自己的 Mac 工作区。

[下载安装](#下载安装) · [记下第一件事](#quick-start) · [手机扫码](#phone) · [功能](#功能) · [进阶使用](#advanced)

## 下载安装

**[下载 Mac 版 v0.6.22（Apple 芯片）](https://github.com/ByeByeC/Dovun_personal_dashboard/releases/download/mac-v0.6.22/Dovun_0.6.22_aarch64.dmg)** · [在 GitHub 查看发布页](https://github.com/ByeByeC/Dovun_personal_dashboard/releases/tag/mac-v0.6.22)

先点左上角的苹果菜单 →「关于本机」。如果「芯片」写着 Apple M 系列，且系统是 macOS 12 或更新版本，就选上面的 DMG。v0.6.22 没有 Intel Mac 或 Windows 安装包，发布页的 ZIP 和 TAR.GZ 是源码。

1. 双击「下载」里的 `Dovun_0.6.22_aarch64.dmg`。
2. 把 **Dovun** 拖到「应用程序」，等复制完成，在访达里推出安装镜像。
3. 从「应用程序」打开 **Dovun**。如果系统只是询问是否打开从互联网下载的应用，确认来源后点「打开」。
4. 在「今天」[记下第一件事](#quick-start)。现在就可以离线使用。想用手机时再[扫码连接](#phone)。

**首次打开时提示无法验证开发者怎么办？** 这个开源包使用临时签名，macOS 可能无法验证开发者或检查应用是否包含恶意软件。只有确认文件来自上面的发布页、信任它并愿意承担风险时，才按 [Apple 的说明](https://support.apple.com/zh-cn/102445)单独允许 Dovun。

- 先尝试打开一次，关闭提示。进入「系统设置 → 隐私与安全性」，向下找到 **Dovun**，点「仍要打开」，按系统提示确认。[macOS 12](https://support.apple.com/zh-cn/guide/mac-help/mh40616/12.0/mac/12.0) 的入口在「系统偏好设置 → 安全性与隐私 → 通用」。
- **找不到「仍要打开」？** 这个按钮通常在[尝试打开后约一小时内](https://support.apple.com/zh-cn/guide/mac-help/mh40616/mac)可用。若已超时，先从「应用程序」再打开一次 Dovun，再回到设置里查看。
- 如果提示文件已损坏、会损害电脑、检测到恶意软件，或设备管理策略禁止打开，请停止安装。不要关闭系统保护。

<details>
<summary>可选 · 核对下载文件是否完整</summary>

文件保留原名且位于「下载」文件夹时，可在「终端」运行

```sh
shasum -a 256 "$HOME/Downloads/Dovun_0.6.22_aarch64.dmg"
```

将输出开头的 64 位摘要与同一发布页的 [SHA256SUMS](https://github.com/ByeByeC/Dovun_personal_dashboard/releases/download/mac-v0.6.22/SHA256SUMS) 对照。若不一致，请勿打开文件。

</details>

**升级已有版本**　升级前请先退出 Dovun、[备份数据](./docs/deployment.md#7-备份与恢复)，再替换「应用程序」里的旧版。仍在用 Work With Agent 的用户请先看[迁移说明](./docs/dovun-migration.md)。

<a id="quick-start"></a>

## 记下第一件事，再把它找回来

从「应用程序」启动 Dovun。第一次打开空工作区时，在「今天」点「记下第一件事」，输入“整理读书笔记”，点「添加任务」。它已排在今天，按下面第 2 步写备注，然后直接看第 4 步。

如果已跳过引导，从「收集箱」开始。

1. 进入「收集箱」，在「下一步要做什么？」里输入“整理读书笔记”，按回车。确认列表里出现了这条任务。
2. 点任务标题，在「任务详情」里找到「添加详情」，写下“摘录第三章的两个例子”，等文字自动保存。
3. 点「安排时间」，选择「全天」→「今天」→「保存安排」。关掉详情，打开侧栏的「今天」，点开这条任务核对笔记。
4. 按 **⌘Q** 退出，再从「应用程序」打开 Dovun。只点红色关闭按钮会隐藏窗口。回到「收集箱」找原任务，或在「搜索」里输入“读书笔记”。隔天也可以这样找，做完再勾选标题旁的圆圈。

本机登录由应用自动处理，无需申请授权码或配置模型。

<a id="phone"></a>

## 用手机打开 Mac 工作区

1. 在 Mac 上打开「设置 → 连接手机」，点「开启并显示二维码」。
2. 用手机系统相机扫码，在常用浏览器的普通标签页打开。
3. 核对两边的六位数字，在 Mac 点一次「确认连接」。不用输入数字，也不用配置服务器。只确认自己的手机。

**下次直接打开 [wwa.cby.red](https://wwa.cby.red/)**。用同一个浏览器，保留站点数据。电脑要保持唤醒、联网并运行 Dovun。可以先在手机上完成一条任务，看看 Mac 上是否也已勾选。

默认优先直连。受网络限制时，公共服务可转发加密数据。试用期间，所有使用公共中继的用户每天共享 10 MiB。预留达到 9 MiB 时暂停新建中继连接，每天北京时间 08:00 重置。本机使用不受影响。

如果手机提示升级连接，在 Mac 的「连接手机」里核对设备，点一次「开启完整工作区」即可。

如果电脑已经绑定[自托管服务器](#自托管与多端同步)，继续在手机浏览器里打开原来的私有网页，按原方式登录即可。无需扫码或解绑。

了解[配对、找回连接、撤销授权与隐私](./docs/goal-workspace/dovun-productization/mobile-access.md)。

## 功能

以下为 Mac 版使用示例任务的实际页面。

<img src="./docs/goal-workspace/dovun-productization/evidence/today-zh-CN.png" width="880" alt="空工作区的今天页面，可记下第一件事或跳过">

| 位置 | 能做什么 |
| --- | --- |
| 收集箱、今天、清单、搜索、标签 | 记下任务，补上说明、日期、优先级和子任务，拖动调整顺序 |
| AI 连接 | 为 Codex、Claude Code 或 Grok 发一张可撤销的凭据，并圈定它能看的清单 |
| 待确认 | 默认显示记忆提议。还有其他提议时，点「查看全部提议」审核任务等改动 |
| 工作上下文、资料库 | 保存材料、有来源的记忆，以及整理后的候选 |
| 技能 | 把常用做法写成技能，内置 AI 用到时才读取正文；可导入 SKILL.md，有版本历史，助手起草的技能要你确认后才保存 |
| AI 执行 | 把任务连同目标、约束和验收说明交接出去，再收回进展和结果 |
| 定期回顾 | 按日或按周生成一份报告和待确认建议；规则默认关闭 |
| 设置 → 语言 | 界面可在简体中文和 English 之间切换。默认跟随浏览器语言，选择后保存在本机 |

术语见 [CONTEXT.md](./CONTEXT.md)。接口与交接见 [接口与宿主接入](./docs/stages-2-5-api.md)。

按回车后，「收集箱」会显示刚才输入的任务。下面的三条示例需要自己录入，空工作区不会预填任务。

<img src="./docs/goal-workspace/dovun-productization/evidence/inbox-zh-CN.png" width="880" alt="收集箱中的快速输入框和已保存的整理读书笔记任务">

<a id="advanced"></a>

## 进阶使用

[开发环境](#从源码运行) · [构建桌面应用](#桌面应用) · [接入外部 AI](#接入-ai) · [自托管与多端同步](#自托管与多端同步)

下面的步骤适用于当前仓库。已安装桌面应用的用户可以跳过开发环境和构建部分。

## 从源码运行

准备 Node.js 22 和 Git。在新目录执行以下命令。已有开发环境请保留原来的 `server/.env`，先核对数据库路径。

```bash
git clone https://github.com/ByeByeC/Dovun_personal_dashboard.git work-with-agent
cd work-with-agent
npm ci
cp server/.env.example server/.env
npm run prisma:generate
npm run db:migrate
npm run dev
```

Windows PowerShell 可将复制文件的一行换成 `Copy-Item server/.env.example server/.env`。

在终端找到 `Development login file:` 后面的路径，打开该私有临时文件，再打开文件里的登录链接。链接在 10 分钟内仅可使用一次，请勿分享文件或链接。链接过期时，重启开发服务获取新文件。开发界面默认使用 <http://127.0.0.1:5176>，API 使用 <http://127.0.0.1:3016>。

## 桌面应用

窗口里仍是这个网页，数据和接口由打包进去的 Node.js 22.13.0 提供。组装只支持在 macOS Apple Silicon 或 Windows x64 上执行。开发时的 `npm run dev` 仍是 <http://127.0.0.1:5176> 和 <http://127.0.0.1:3016>。

macOS：

```bash
npm run desktop:build
```

产物在 `desktop/src-tauri/target/release/bundle/dmg/`。应用监听 `127.0.0.1:47317`，数据在 `~/Library/Application Support/dovun/`。导入开发数据前先停止开发服务、桌面应用和执行端。下面工具会备份并完整复制来源目录，保留原件，拒绝合并或覆盖冲突目录；不要只复制数据库：

```bash
node scripts/import-desktop-data.mjs
```

桌面应用开着，Codex、Claude Code 和 Grok 才能连上。在应用的「AI 连接」里重新复制配置。stdio 命令指向上面目录中的 `bin/dovun-mcp`，Grok 使用 `http://127.0.0.1:47317/mcp`。原来指向 3016 的配置仍然只连接开发服务。

Windows x64：

```powershell
npm run desktop:build:windows
```

产物在 `desktop/src-tauri/target/release/bundle/nsis/`。数据目录是 `%LOCALAPPDATA%\dovun\`。MCP stdio 配置会直接调用安装包内的 `node.exe` 和 `server/dist/mcp/index.js`。

## 接入 AI

桌面用户直接到「AI 连接」复制配置。以下命令示例供从源码运行的开发者使用。先构建 MCP 入口，并保持服务运行。

```bash
npm run build -w server
```

先在「AI 连接」查找对应的宿主。已有 Codex、Claude Code 或 Grok 连接时，更新原来的清单与权限。首次创建时至少勾选收集箱或一个清单，妥善保管仅在创建时显示的凭据。

宿主已有 `work_with_agent` 条目时，选择「更新原有条目」，保留原名，替换下面两处 `dovun`。旧配置需要迁移时先核对来源版本并备份。

Codex 的 `config.toml`：

```toml
[mcp_servers.dovun]
command = "node"
args = ["/absolute/path/to/work-with-agent/server/dist/mcp/index.js"]

[mcp_servers.dovun.env]
DOVUN_API_URL = "http://127.0.0.1:3016"
DOVUN_CONNECTION_TOKEN = "创建连接时显示的凭据"
```

Claude Code 和 Grok 的新增示例可能是含凭据的命令。请按宿主的私有配置格式填写必要字段，不要把整条命令贴进配置文件或终端。请勿将凭据写入日志、截图或仓库。

重新加载宿主的 MCP，让它调用 `list_tasks`。没有勾选「允许直接执行」的写入需你审核，数据暂时不变。到「待确认」点「查看全部提议」核对。`get_task` 会附带任务说明里引用的截图，材料原件用 `get_material_attachment` 读取。

## 自托管与多端同步

本机使用或[扫码连接 Mac](#用手机打开-mac-工作区)都可以跳过这一节。要在自己的服务器上运行独立工作区，请按[部署说明](./docs/deployment.md)配置常开的服务器和 HTTPS。

- 仓库的 Compose 配置要求提供 `DOVUN_PUBLIC_URL` 和至少 20 个字符的 `DOVUN_OWNER_KEY`。用浏览器打开这个网址，输入服务器访问密钥。
- 单独运行服务器且未设置访问密钥时，服务会从服务端数据目录的 `owner-key` 读取密钥，首次生成时仅写入该文件。当前源码版启动日志不显示密钥。
- 要同步桌面数据，先备份两端。在服务器网页的「设置 → 数据」生成同步凭据，再到本机同一位置选择「对齐到服务器」，核对地址并按提示操作。同步凭据和服务器访问密钥用途不同。已有文档或对话时，可能要先[合并并核对历史](./docs/goal-workspace/dovun-productization/rebind-check.md)。备份后又有改动，请保留原库并重新核对。

## 配置

下表只列 `server/.env.example` 和 `docker-compose.yml` 里的变量。本地开发复制 `.env.example` 即可；注释掉的项有默认行为。

| 变量 | 何处 | 作用 |
| --- | --- | --- |
| `DATABASE_URL` | `.env.example` | SQLite。示例 `file:../data/dovun.db`，相对 `server/prisma/schema.prisma`，即 `server/data/dovun.db` |
| `PORT` | `.env.example`（注释） | 默认 `3016` |
| `CLIENT_ORIGIN` | 两处 | 本地示例 `http://127.0.0.1:5176,http://localhost:5176`。compose 里设为 `DOVUN_PUBLIC_URL` |
| `KNOWLEDGE_STORAGE_ROOT` | `.env.example`（注释） | 可选，材料文件的绝对路径 |
| `DOVUN_RUNNER_DIR` | `.env.example`（注释） | 可选，执行器目录的绝对路径 |
| `DOVUN_CODEX_BIN` | `.env.example`（注释） | 可选，Codex 可执行文件的绝对路径 |
| `DOVUN_CLAUDE_BIN` | `.env.example`（注释） | 可选，Claude Code 可执行文件的绝对路径 |
| `DOVUN_CODEX_WINDOWS_SANDBOX` | `.env.example`（注释） | Windows 上 `unelevated`（默认）或 `elevated` |
| `BRAVE_IMAGE_SEARCH_KEY` | 两处 | 可选。图片搜索密钥只留在服务端 |
| `BRAVE_IMAGE_SEARCH_PROXY_URL` | `docker-compose.yml` | 可选。图片搜索出口代理 |
| `DOVUN_OWNER_KEY` | `docker-compose.yml`（必填） | 自托管登录密钥，至少 20 个字符 |
| `DOVUN_PUBLIC_URL` | `docker-compose.yml`（必填） | 浏览器使用的地址，例如 `https://wwa.example.com` |
| `DOVUN_PUBLIC_HTTPS` | `docker-compose.yml` | 固定为 `1` |
| `TZ` | `docker-compose.yml` | 默认 `Asia/Shanghai` |

## 项目结构

| 路径 | 内容 |
| --- | --- |
| `client/` | React 19、Vite、TypeScript、Tailwind。开发服务器 `127.0.0.1:5176`。语言包在 `client/src/i18n/locales/` |
| `server/` | Node.js、Express 5、Prisma、SQLite。入口 `server/src/index.ts`，MCP 在 `server/src/mcp/` |
| `desktop/` | Tauri 壳。配置在 `desktop/src-tauri/` |
| `e2e/` | Playwright |
| `scripts/` | 测试封装、备份、桌面组装与导入 |
| `docs/` | 产品说明与 [部署](./docs/deployment.md) |

根目录还有 `architecture.svg`、`docker-compose.yml` 和 `package.json`。

## 开发与测试

命令都来自根目录 `package.json`。

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 同时启动 server 与 client |
| `npm run build` | 先构建 server，再构建 client |
| `npm run prisma:generate` | 生成 Prisma Client |
| `npm run db:migrate` | 迁移数据库 |
| `npm test` | `scripts/test.mjs`：按需生成 Client、迁移，再跑 server 与 client 的 Vitest |
| `npm run i18n:check` | 检查中英文语言包的键一致，且 `client/src` 里没有遗留的中文字面量 |
| `npm run e2e` | Playwright |
| `npm run test:all` | `npm test` 然后 `npm run e2e` |
| `npm run e2e:real` | 真实模型冒烟。需要 `E2E_REAL_MODEL`、`E2E_MODEL_BASE_URL`、`E2E_MODEL_API_KEY`、`E2E_MODEL_NAME` |
| `npm run test:library:migration` | 资料库迁移排练 |
| `npm run test:library:performance` | 资料库性能脚本 |
| `npm run db:backup` | 把 SQLite、材料目录和 runner 目录备份到 `.backups/`。先停 API 和 runner |
| `npm run desktop:assemble` | 组装桌面运行时（要求 Node.js 22，且为 macOS Apple Silicon 或 Windows x64） |
| `npm run desktop:dev` | 组装后启动 Tauri |
| `npm run desktop:build` | 组装并按 `tauri.conf.json` 打 `app` 与 `dmg` |
| `npm run desktop:build:windows` | 组装并打 NSIS（`--bundles nsis`） |
| `npm run desktop:smoke` | 检查已组装的桌面运行时 |

CI（`.github/workflows/ci.yml`）在 Node.js 22 上执行 `npm ci`、`npm run prisma:generate`、`npm run release:preflight`、`npm test` 和 `npm run build`。

## 数据与安全

- 开发时 API 默认只监听 `127.0.0.1`。数据库是 SQLite。
- 模型 API Key 存在服务端。对外只返回掩码。`BRAVE_IMAGE_SEARCH_KEY` 不下发到客户端。
- 外部 AI 使用单独凭据。未列入直接执行的写入需要审核，可在「待确认」的「查看全部提议」中找到。
- 「变更历史」留下操作记录，一部分可以撤销。

细节见 [本机身份](./docs/stages-2-5-api.md#本机身份)。

## 许可与贡献

[Apache License 2.0](./LICENSE)。欢迎 Issue 和 Pull Request。提交前请运行 `npm run test:all`，并在 PR 里写明行为变化和测试覆盖。
