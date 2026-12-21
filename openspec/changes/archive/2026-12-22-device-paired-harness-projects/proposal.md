# Proposal

## Why

当前电脑配对仍要求配置 `--roots`、选择共享目录，并把 Harness 原生项目限制在这些根目录内；这使已经信任并配对的电脑仍不能直接使用 Harness 自己已有的项目，也把设备连接误变成了逐目录授权。用户需要的是一次设备配对后即可使用各 Harness 的原生项目，且不需要对齐或切换 Dovun 工作区。

## What Changes

- 电脑配对只需要服务器地址和执行端令牌；新连接命令不再包含 `--roots`，桌面端配对不再弹出目录选择。
- 配对后的执行器发现各 Harness 原生项目并自动提供给 Dovun；项目选择不再要求浏览目录、确认添加或预先同步工作区。
- Harness 原生项目不再受 `roots / allowedRoots / sharedRoots` 限制；原生线程仍须属于所选项目，项目内文件仍不得逃逸项目根目录。
- **BREAKING**：设备配对取代目录共享成为 Harness 项目的访问边界；旧配置中的 `roots` 仅作兼容读取，不再缩小已配对电脑的 Harness 项目范围。
- Harness 项目选择器移除手动目录浏览和「信任并添加」步骤，改为展示自动发现的原生项目及加载状态。
- 个人助手可从同一批原生项目发起受限读取，保留逐次操作确认、文件类型和字节范围限制，不再要求单独维护共享目录。
- 个人助手接到明确交办时主动刷新已配对电脑报告的 Harness 及原生项目；未指定或匹配不唯一时展示电脑、Harness、项目和完整路径供本人选择，确认完整交代后才派发。
- 各 Harness 的模型、沙箱、写入、命令审批和高级权限继续由原生会话设置控制；设备配对不改变这些权限。
- 更新应用内手册、设置文案和验收用例，使实际入口与说明一致。

## Capabilities

### New Capabilities

- `device-pairing`: 电脑配对、原生项目自动发现、跨工作区连接前置条件，以及设备配对与 Harness 执行权限的边界。

### Modified Capabilities

- `harness-conversation`: 原生会话恢复和介入的设备信任前提改为已配对电脑及原生项目绑定，不再依赖共享根目录。
- `assistant-deliveries`: 个人交办主动发现 Harness 及原生项目，由本人选择歧义目标并二次确认。

## Impact

- 执行器启动、配置与能力协商：`server/src/node-agent/index.ts`、`agent.ts`、`protocol.ts`、`harness-protocol.ts`。
- 原生项目和会话读取：`server/src/node-agent/harness-*.ts`、`harness-controller.ts`、`directories.ts`、`git.ts`。
- 服务端项目保存、索引和会话绑定：`server/src/application/harness-sessions.ts`、`harness-library.ts`、`orchestration/nodes.ts`。
- 个人助手原生项目目录与授权复核：`server/src/personal/authorization/**`，保留单次读取审批。
- 桌面配对与共享目录界面：`desktop/src-tauri/src/lib.rs`、`client/src/components/settings/runner/**`、`client/src/lib/desktop-node.ts`。
- 项目选择和会话入口：`client/src/components/workspace/HarnessProjectPicker.tsx`、`HarnessSessions.tsx`、`client/src/components/personal/PersonalTools.tsx`。
- 中英文文案、应用手册、服务端测试、桌面 Rust 测试和 Playwright 端到端测试。
