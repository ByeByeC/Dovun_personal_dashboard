# Design

## Context

见 `proposal.md` 的 Why。当前读取目录来自 `readCatalog`，按 `personalRead` V2 过滤，并混合项目位置、Harness 目录和个人登记目录。`HarnessDirectory` 只按电脑和路径保存，不能证明某个 Harness 这次上报了该路径。`matchDispatchTargets` 会先按原话缩范围，再把一台电脑支持的全部 Harness 套到每个目录上。`PersonalDeviceRead` 绑定单次读取、有效期和运行任务。个人交办只在未绑定本机通过 `personalDelegation` 发生。

## Goals / Non-Goals

**Goals:**

- 一条个人时间线保存一份可替换、可撤销的当前工作区授权。
- 授权和交办都使用这次完整刷新里、按 Harness 记录的原生路径。
- 交办确认绑定授权记录和版本。同一路径重新授权后，旧确认失效；已成功的确认重放仍返回原交付。
- 新的个人读取不再入队。已入队的旧任务继续收尾。

**Non-Goals:**

- 不删除节点上的读取执行器，不改历史回执展示。
- 不改变工作助手和学习助手的派发。
- 不在授权记录里写死 Harness。
- 不改变电脑配对和 Harness 自身的审批。

## Decisions

1. 当前授权使用新的记录，归属现有 `PersonalTimeline`。不复用 `PersonalProjectDirectory` 或 `PersonalDeviceRead`。一条时间线同时只有一份 `active` 记录；新批准在同一事务里把旧记录标成 `replaced`。撤销标成 `revoked`。字段包含电脑、位置、路径、项目名、批准时的 `pairingRevision` 和单调递增的授权版本。
2. 原生上报单独按电脑、Harness 和路径保存。一次该 Harness 的索引没有后续分页且没有失败时，替换该电脑该 Harness 的上报。分页未完成或刷新失败时，该来源标为不完整，不拿旧目录冒充本次结果。
3. 个人交办不调用全局 `matchDispatchTargets` 后再过滤。它先取当前授权，刷新上报，再只保留该电脑、该路径、本次仍上报的 Harness。原话里的 Harness 名称只在这组里选择。点名范围外目标时返回明确的停住原因。`planHash` 纳入授权编号和版本。确认事务内再次核对；已有工作请求按原回执重放。
4. 新读取在服务端入队前停止。`POST /reads`、发送时的设备意图、聊天分支升级和定时检查都不再创建读取任务。尚未产生 `NodeJob` 的旧批准在推进时终止。已有 `NodeJob` 的回执、撤销和核实保持原路径。
5. 面板继续使用项目选择器，但列表来自本次完整上报，并带上每条路径的 Harness。不能交办的个人时间线不提供授权入口。

备选是给 `HarnessDirectory` 增加 Harness 列。它现在以电脑加路径唯一，两个 Harness 上报同一路径时会互相覆盖，所以不采用。

## Risks / Trade-offs

- [索引分页只在第一页含有项目] → 有后续分页就视为该 Harness 不完整，不授权、不交办。
- [旧客户端继续调用读取接口] → 服务端拒绝新入队，而不是只改页面。
- [已排队但尚未租约的旧任务] → 只允许已经创建 `NodeJob` 的任务继续；其余终止。

## Migration Plan

先写入规格差异，再加授权和上报记录。上线后新的读取入口立即关闭。已入队的旧任务按原规则结束。回滚时停止使用新授权入口；已保存的授权记录可以留下，不参与旧的全库匹配。
