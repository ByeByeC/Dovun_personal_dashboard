## Why

Grok 的等待上限会提前结束 Dovun 轮次并使运行中的子进程进入回收流程。OpenCode 的事件流恢复缺少对本轮原生终态的核对，界面也丢失了原生错误原因。

## What Changes

- 到达 Grok 等待阈值时核对原轮的原生终态，继续跟踪尚未确认结束的进程。
- OpenCode 在实时和历史轮次显示脱敏后的原生错误，并在实时连接恢复时核对原轮进度和终态。

## Capabilities

### Modified Capabilities

- `harness-conversation` 支持按原生轮次核对执行结果与断线恢复。

## Impact

执行器的 Grok 和 OpenCode 适配器、轮次历史投影与应用内手册。
