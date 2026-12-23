## Why

收件回执超时会让 DSH 和 ZCode 的原轮失去空闲保护。部分 Harness 的原生错误在时间线投影时丢失，Kimi 和 Claude 的历史还会把失败轮标为完成。

## What Changes

- DSH 和 ZCode 回查原轮并保护执行中的进程。
- Kimi 和 Claude 恢复历史时保留失败终态。
- Codex、Kimi 和 ZCode 提供脱敏后的原生错误摘要。

## Capabilities

### Modified Capabilities

- `harness-conversation`：原轮收件核对、失败历史以及用户可见错误。
