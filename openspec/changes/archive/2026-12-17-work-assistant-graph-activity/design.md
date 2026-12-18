# 设计

## 主动读取

`graph_read` 只接受有界 `q`、`range` 和 `limit`。执行端从冻结 run context 和会话归属双重确认 work 身份，从服务端 scope 决定收集箱或当前清单；参数不能提供身份、受众、视角、清单或焦点。统一图谱开关关闭或存在绑定副本时 fail closed。读取固定为 `readUnifiedGraph` 的 work/fast/current 路径，再把已授权投影裁剪为少量记忆/实体摘要及边计数。来源仍由 `sourcesFromTool` 和既有 citation parts 生成。

## 自动贡献归因

召回排序同时计算无图反事实的最终选择与渲染。只有图边关联、在无图结果中未注入正文、且在实际最终 `recallText` 中装下的条目才计为贡献；候选、索引读取、实体命中、Top K 之前条目和被预算裁掉条目均不算。系统事件只说明内容进入模型请求，不推断模型接受或采用。

## 证据与界面

`graph_activity` 使用现有 `AgentRunEvent`，以 runId、attemptId、messageId 关联。run 创建时记录 `not_used/not_called`；每个 attempt 在出站前记录自动状态；主动工具结算后记录 active 状态。快照读取同一事件流并投影到该 run 的执行过程，实时事件按 message/run 合并。事件只含状态与计数，不含问题、正文、内部 ID、名称或别名。缺事件即 `unrecorded`，不猜测。

## 故障与续跑

自动图扩展异常时回退无图排序并记 failure，不阻断普通记忆读取；主动查询异常返回失败，不回落旧图或其他视角。attemptId 冻结进 run cursor，工具失败、续跑及 retry 都归到原模型 attempt。运行级初始证据确保尚未创建助手消息或早期失败也不会被误报为已使用。
