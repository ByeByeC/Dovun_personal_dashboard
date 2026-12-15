# product-usage Specification

## Purpose

让所有者在现有统计页里分开查看业务活跃日和界面活跃日。界面活跃只记录开始使用和进入固定页面，并且只留在这一份部署里。

## Requirements

### Requirement: 业务活跃与界面活跃分开
统计总览 SHALL 在现有区间内分别给出业务活跃日和界面活跃日。业务活跃日 SHALL 只在本地日历日存在未删除任务的创建、未删除且已完成任务的完成、专注开始或助手执行时计 1，同一天 SHALL 最多计 1。界面活跃日 SHALL 只在该日存在 `session_started` 时计 1。页面打开 SHALL NOT 改变业务活跃日、有记录天数或 AI 分析是否出现。响应 SHALL NOT 包含任务标题、对话正文、设备标识或会话标识。

#### Scenario: 只有页面打开
- **WHEN** 所选区间只有 `session_started` 和 `view_opened`
- **THEN** 界面活跃日和对应次数增加，业务活跃日仍为 0

#### Scenario: 同一天有多项业务活动
- **WHEN** 同一个本地日既新建了未删除任务，也开始了专注
- **THEN** 该日的业务活跃日只计 1

### Requirement: 只接受两类最小事件
`POST /api/usage/events` SHALL 只接受 `session_started` 和 `view_opened`。`view_opened` 的页面 SHALL 属于固定枚举。未知字段、未知页面或超出 20 条的请求 SHALL 返回校验错误并且不写入。同一个 `eventId`、同一次会话开始，或同一会话的同一页面 SHALL 只保留第一笔，再次提交返回成功且标记重复，不增加次数。早于原始保留窗口或超前服务器时间 10 分钟以上的事件 SHALL 被接受为重复且不写入。

#### Scenario: 重放同一事件
- **WHEN** 客户端用同一个 `eventId` 再次提交已经保存的 `session_started`
- **THEN** 响应成功并标记重复，库中的次数不变

#### Scenario: 未知页面
- **WHEN** 事件的页面不在固定枚举中，或带有标题、路径等额外字段
- **THEN** 请求被拒绝，使用事件表没有新增行

### Requirement: 记录留在所有者自己的部署
未绑定的 Mac SHALL 把事件写入本机库。已绑定的 Mac SHALL 把新事件转发到当前 Hub，并且 SHALL NOT 等待或写入任务同步出站队列。转发失败 SHALL NOT 把事件写入本机使用表。网页或服务器模式 SHALL 直接写入当前库。Hub 接受已绑定 Mac 的转发时 SHALL 用配对设备标识覆盖客户端设备标识。缺少所有者会话 SHALL 返回未登录，连接凭据 SHALL 被拒绝。`DOVUN_USAGE_COLLECTION=0` SHALL 在校验后不写入，并且这次请求 SHALL NOT 清理已有行。到期清理 SHALL 只发生在保存这些行的部署上，SHALL NOT 把记录发到其他部署。

#### Scenario: 已绑定的 Mac 转发
- **WHEN** 本机已绑定且所有者提交使用事件
- **THEN** 请求被转发到自己的 Hub，本机使用表和任务出站队列都不变

#### Scenario: 换绑不补传
- **WHEN** 客户端的待发送队列里有另一个工作区范围的事件
- **THEN** 这些事件被丢弃并且不会发送到新的 Hub

#### Scenario: 关闭采集的请求不清理
- **WHEN** 采集已关闭，库里已有超过保留期的使用记录，所有者再提交事件
- **THEN** 响应标明未采集，不新增事件，已有行保持不动

### Requirement: 保留期可调整
原始事件 SHALL 默认保留 90 天，日汇总 SHALL 默认保留 400 天。日汇总 SHALL NOT 短于原始窗口。无效的天数配置 SHALL 回到默认值。超过原始窗口的原始行 SHALL 先按写入时的本地日、事件名和端累加到日汇总，再删除。日汇总超过保留期 SHALL 删除。保存这些行的部署 SHALL 在每个 UTC 日清理一次到期行，同一日的后续维护 SHALL NOT 再次全表扫描；一次成功写入 MAY 立即滚动到期行。采集关闭时每日维护仍然执行。拒绝写入的请求 SHALL NOT 为此扫描全表。统计页 SHALL 在原始行仍在时给出页面明细；明细已经汇总后 SHALL 只保留次数并说明。

#### Scenario: 原始行超过保留期
- **WHEN** 原始事件早于原始保留窗口且发生一次新的有效写入
- **THEN** 该原始行被汇总进对应日期并删除，统计仍能计到这次次数

#### Scenario: 关闭采集后的维护清理
- **WHEN** 采集已关闭，原始行早于原始窗口，日汇总早于日保留窗口，并且该部署执行一次维护
- **THEN** 原始行汇总后删除，过期日汇总删除，没有新事件写入

### Requirement: 旧总览缺少使用情况时保留其他统计
统计页 SHALL 在总览没有 `usage`、`usage` 暂时不可用，或 `usage` 不是完整分区时继续显示其他统计。使用情况 SHALL 显示为未加载。缺省的使用数字 SHALL NOT 显示为 0。一份完整且数值为 0 的使用情况分区 SHALL 仍显示 0。

#### Scenario: 旧服务端没有 usage
- **WHEN** 总览响应没有 usage 字段，其他分区仍有数据
- **THEN** 其他分区照常显示，使用情况分区是未加载而不是 0
