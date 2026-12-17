# 工作助手图谱读取与当轮活动验收

## 范围与实现

基线为 canonical `main` / `origin/main` 的 `2d6d68e79c40331c8abd1b62c1c2558277191c76`。本次只使用源码树和合成临时数据，没有真实用户数据、真实模型、外部服务、生产操作或发布。

- `graph_read` 复用 memory 工具组与统一图谱 work 投影，固定收集箱加当前清单，最多 200 字查询、2 跳、12 项和 24 条展示边。身份与会话双重校验；关闭开关、绑定副本、清除参考、all scope 或视角/清单参数均失败关闭。
- 统一图谱现有证据授权、拒绝记录、逐跳展开与来源 citation 管线保持不变；没有第二次模型调用、图副本或原图转储。
- `graph_activity` 事件以 run/attempt/message 关联，只保存状态和计数。自动召回以无图反事实经过相同分数下限、Top K、渲染及预算后，计算新增进入出站正文的图关联记忆；不把开关、索引读取、候选或裁剪算作贡献。
- 既有执行过程显示主动成功有结果/未命中/失败、自动未使用/无贡献/有贡献/失败；新 run 有未使用初始证据，旧记录未记录。实时、快照、历史分页、失败和重试共用同一投影。

## 实际验证

- `src/agent/graph-read.test.ts` + `src/domain/graph-activity.test.ts`：2 文件、12 用例通过。覆盖真实工具派发、成功/未命中/失败、权限与隐藏证据、共享范围、拒绝版本、开关/绑定、参数边界、无第二次模型调用、最小遥测、贡献/无贡献/裁剪和图失败回退。
- `memory-recall`、`memory-access/trace`、`context-stats`：3 文件、48 用例通过。
- 客户端全量：155 文件、977 用例通过，包含事件合并、旧记录与逐 attempt 展示。
- 真实 headless Chromium：`assistant-graph-activity.spec.ts` 1 场景通过，使用独立数据库和 loopback `39811`（模型 fixture）、`39812`（API）、`39813`（UI）；覆盖实际工具调用、引用、成功/未命中、切换、刷新重开、失败后的重试新 run、旧记录、英文、深色和 390px 窄屏。
- `tsc`（server/client）、server/client build、`i18n:check`、`controls:check`、`git diff --check` 通过。
- `openspec validate work-assistant-graph-activity --strict` 通过；直接读取内置手册确认 `graph_read`、范围限制及“系统证据不代表模型采纳”均已进入 work 手册。

## 限制

部分既有服务端 HTTP 套件在此隔离沙箱中因随机 `listen(0)` / `0.0.0.0` 返回 `EPERM`，且未预设数据库时不能作为有效回归结果；没有把这类环境失败计入通过数。上述专项、真实工具派发、固定端口浏览器和客户端全量均为实际通过结果。未做真实模型是否采纳信息的效果判断，界面和规格也明确不作此声称。
