# 设计

- UI 从同 run 的全部消息构造活动，attemptId 是去重键；重复快照取累计计数最大值，不同 attempt 才相加。实时序列仍由现有 run seq 去重。
- 每个 attempt 增加成功、未命中、失败调用次数和总结果数；UI 并列展示非零结果，不再让 failure 覆盖成功。
- 快照消息和 message_start 带会话既有 identityId。只有 work assistant turn 创建图谱执行区；未知身份保守不显示，work 缺证据显示 unrecorded。
- cursor 仅存 graphOwnerProof=true。它只能来自 startChat 的 actor.kind=user 且 identity=work，graph_read 执行时同时校验证明、冻结 context 和会话身份。scope=all 与自动记忆一致映射到 inbox，cleared 仍拒绝。
- projectSnapshotMessage 对 graph_read 的 assistant toolCalls 清空参数，对 role=tool 内容仅保留配对字段、状态和 matched/truncated；modelMessagesJson 不经过该投影。
