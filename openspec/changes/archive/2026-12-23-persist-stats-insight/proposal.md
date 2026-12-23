# Proposal

## Why

统计页的 AI 分析横幅几乎每次进入都在重新分析。结论只保存在服务进程的内存里，一小时就过期，服务重启或发版即丢；7 天、30 天预置的区间每天换键，失败的生成也不进缓存。客户端又每 30 秒把所有查询标为过期，并在请求期间用「分析中」盖住已有结论。结果是同一段数据要反复等模型。

## What Changes

- 分析结论按区间保存到这份部署的数据目录，服务重启或发版后仍然保留。
- 结论的新鲜期从 1 小时改为 12 小时。
- 超过新鲜期时先返回原结论，同时在后台重新生成，生成完成后更新横幅；后台失败时保留原结论，隔一段时间再试。
- 横幅已有结论时不再显示「分析中」，请求出错也保留结论；定时和窗口聚焦触发的全局刷新不再重取这条查询。
- 「重新分析」保持立即重新生成，并入同一区间正在进行的生成。
- 模型调用有 60 秒上限，超时按失败处理，后台不会停在「更新中」。
- 替换导入快照时清空本部署保存的结论；浏览器离线缓存只保留已完成的结论。
- 同步内置助手手册的统计条目。

## Capabilities

### New Capabilities

- `stats-insight`：统计页 AI 分析结论的生成、保存、新鲜期和展示时机。

### Modified Capabilities

（无。现有规格里没有覆盖分析横幅的条目；`product-usage` 只约束页面打开不改变 AI 分析是否出现，本变更不触及。）

## Impact

- 服务端：`server/src/application/stats-insight.ts`，新增结论存储 `stats-insight-store.ts`；`snapshots.ts` 的替换导入多一步清理。不改数据库结构，没有迁移。
- 存储：数据目录下的 `stats-insights.json`（桌面是 `DOVUN_DATA_DIR` 或默认数据目录，容器是 `/data`）。它是可再生的派生数据：不参与任务同步，不进数据库备份和快照，任务同步协议版本不变。
- 接口：`GET /api/stats/insight` 响应新增可选字段 `refreshing`，其余字段和状态码不变。
- 客户端：`StatsInsight.tsx`、`useWorkspaceEvents.ts`、`offline-runtime.ts`、`api.ts` 的响应类型。没有新增界面文案。
- 手册：`server/src/agent/app-knowledge.ts` 的 `stats` 条目。
- 部署：没有 schema 变更，线上增量发布照常。已绑定线上工作区的 Mac 会把 `/api/stats/*` 转发到 Hub，结论保存在 Hub 的数据目录，需要线上发布后才生效。
