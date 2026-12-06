# 发布流水线（目前仅 i18n）

`npm run release:preflight` 进入 `post_release` 流程。流程名字与调用时机分开：当前它是**打包前门禁**，仅有一个节点，通过现有 `scripts/i18n-check.mjs` 检查翻译。

- `scripts/workflow/runner.mjs`：通用依赖排序、执行、失败与阻断报告，不含 Dovun 或 i18n 的逻辑。
- `scripts/workflow/post-release.mjs`：唯一的实际流程，定义 i18n 节点。直接运行已有检查器，不另写规则。
- Web 小包的 Linux CI 调用根目录 npm run build，Mac 和 Windows 各自的正式构建也先调用该流程。失败非零退出，后面的构建不运行。CI verify 也用同一入口。开发启动命令不变。保留基础 Dockerfile 的字节不变；若改走手动全量 Docker 构建，先在目标提交显式执行 release:preflight。
- `npm run test:workflow`：验证内核依赖语义与 i18n 门禁。当前无 Agent、部署节点、额外检查节点或跨进程续跑；每次构建都重新检查，而不是复用旧结果。
