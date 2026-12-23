## ADDED Requirements

### Requirement: 收件回查与失败还原

DSH、ZCode、Kimi、Claude 和 Codex 的直接会话 MUST 保留已确认的原生结果，并向用户提供安全的失败信息。

#### Scenario: DSH 或 ZCode 收件超时
- **WHEN** 原生提交的回执超过等待阈值
- **THEN** 核对原会话中的同一轮或原命令，保留运行中或尚待核实的进程，且不重复提交

#### Scenario: 重新打开 Kimi 或 Claude 失败轮
- **WHEN** 重新打开已经失败但含有中间产物的轮次
- **THEN** 历史仍显示失败，保留既有中间产物

#### Scenario: Codex、Kimi 或 ZCode 返回原生错误
- **WHEN** 适配器收到可用于原轮的原生错误
- **THEN** 时间线显示脱敏后的可读摘要，不携带凭据、请求原文、调试堆栈或地址
