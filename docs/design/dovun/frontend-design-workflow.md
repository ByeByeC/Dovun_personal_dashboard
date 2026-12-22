# 前端方案设计工作流

工作流只交付设计，不启动施工、不改产品、不合并或发布。ODW 自己推进；主控在同一个 run 上读待确认材料，转给需求方对齐，拿到明确决定后才写入对应关口。没有回执就停，不默认通过。

1. 需求对齐：列目标、非目标、可观察行为、所有已确认入口。拒绝时连同反馈退回需求对齐。
2. Demo：生成离线单文件 HTML 内容与交互说明，等确认。拒绝只重出 Demo；未确认不能出施工方案。HTML 是模型产物，请在隔离预览中打开，禁止注入应用页面或执行其中脚本来做审批。
3. 施工方案：按组件职责启用行为，不按页面路由白名单。必须给共用组件、每个入口的复用/绕过状态、路由特判及风险，附源码相对路径和行号、测试文件和可验证断言。已有测试与拟新增测试分开，不把测试存在说成已跑通过。
4. 两视角交火：组件架构与交互验收分别独立审查，再各看对方意见做反驳。任一份缺失或方案少一个确认过的入口，程序拒绝推进。
5. 主控对齐：两份交火结论均无阻塞且主控确认才结束；否则回到方案阶段，不重做已批准 Demo。每个阶段最多三轮，超上限失败，不自动放行。

```sh
export DOVUN_ODW_REVIEW_MODEL='<已配置 Codex 模型>'
node scripts/workflow/odw.mjs start frontend_design request-id '用业务语言描述需求'
node scripts/workflow/odw.mjs pending <run-id>
node scripts/workflow/odw.mjs approve <run-id> <checkpoint-id>
node scripts/workflow/odw.mjs reject <run-id> <checkpoint-id> '具体返工意见'
node scripts/workflow/odw.mjs result <run-id>
```

审批绑定精确 run ID 与当前 checkpoint ID；失效的编号拒收。可用 `stop` 停止等待。没有接入 Dovun 聊天通知，本机仍以 ODW 事件为准。最终结果包含已确认需求、Demo 内容、施工方案、两轮评审和“不施工”标志。模型报告和 HTML 不会自动写进业务目录。
