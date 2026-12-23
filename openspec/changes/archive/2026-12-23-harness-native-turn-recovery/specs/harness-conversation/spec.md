## ADDED Requirements

### Requirement: 原生轮次状态与执行恢复

Grok 和 OpenCode 会话 MUST 以原生轮次状态核对执行结果，并以原生会话 ID 保持恢复前后的身份一致。

#### Scenario: Grok 到达等待阈值
- **WHEN** Grok 单轮到达等待阈值
- **THEN** 只读核对原生轮次的终态，未确认结束时继续跟踪并保留执行中的进程

#### Scenario: OpenCode 原生失败
- **WHEN** OpenCode 实时事件或原生历史记录表明本轮失败
- **THEN** 本轮显示脱敏后的原生错误类型与可读原因

#### Scenario: OpenCode 实时连接中断
- **WHEN** OpenCode 实时事件流断开后恢复
- **THEN** 按原会话和原轮次补读执行状态，仍运行时继续跟踪，已有原生终态时补齐结果，不重复发送消息
