# Tasks

## 1. 存储

- [x] 1.1 新增 `server/src/application/stats-insight-store.ts`：数据目录 `stats-insights.json`，读、写、清理，按修改时间重读，临时文件加改名写入并带重试；单测 `stats-insight-store.test.ts` 覆盖新实例读回已保存的结论、外部改动后被重读、文件缺失或损坏当作空、写满 30 天的结论读时视为没有并在下次写入时删除、写入失败不抛出。

## 2. 服务端

- [x] 2.1 `stats-insight.ts` 新鲜期改为 12 小时，命中顺序为热副本、文件、生成；单测：注入 11 小时 59 分前保存的结论，请求不调用模型并原样返回；满 12 小时按过期处理。
- [x] 2.2 过期结论立即返回并带 `refreshing: true`，后台重新生成与同步生成共用同一张进行中表，成功后保存；单测：并发请求只调用一次模型，完成后返回新结论。
- [x] 2.3 失败退避：模型失败 10 分钟，没有配置模型 1 分钟；没有保存结论时 10 分钟内不重复调用模型，手动重试不受限；单测覆盖。
- [x] 2.4 「重新分析」并入进行中的生成、不受新鲜期和退避限制，失败时已保存的结论不变；模型调用 60 秒上限，超时按失败结算；单测覆盖。
- [x] 2.5 `snapshots.ts` 的替换导入清空结论文件；`snapshots.test.ts` 补用例。
- [x] 2.6 在 `server` 目录运行 `npx vitest run src/application/stats-insight.test.ts src/application/stats-insight-store.test.ts src/snapshots.test.ts`，全部通过。

## 3. 客户端

- [x] 3.1 `api.ts` 响应类型加可选 `refreshing`；`StatsInsight.tsx` 只在「请求进行中且没有结论」时显示分析中，`refreshing` 时每 4 秒重取、出错即停，重新分析按钮在请求期间不可点；组件单测覆盖有结论时请求中不出现分析中、重取出错保留结论、重新分析失败显示错误。
- [x] 3.2 `useWorkspaceEvents.ts` 的定时、聚焦和全量失效排除统计洞察查询，收到绑定变化事件时移除该查询；单测覆盖。
- [x] 3.3 `offline-runtime.ts` 不缓存带 `refreshing: true` 的响应和 `refresh=1` 的请求；单测覆盖。
- [x] 3.4 更新 `e2e/stats-insight.spec.ts`：「重新分析」用例断言结论始终可见；新增接口用例，向 e2e 数据目录预置一份 13 小时前的结论文件，请求立即返回原结论且带 `refreshing`，随后一次请求返回新的生成时间；在 `chromium` 和 `mobile` 项目通过。
- [x] 3.5 `npm run build -w client` 和 `npm run i18n:check` 通过，`i18n:check` 保持基线。

## 4. 手册

- [x] 4.1 更新 `app-knowledge.ts` 的 `stats` 条目三处表述（服务端缓存一小时、切换区间后重新生成、无模型一律隐藏）；`server/src/assistant-context.test.ts`、`server/src/assistant-identity-context.test.ts`、`server/src/learning-prompt-snapshot.test.ts` 通过。

## 5. 集成核对

- [x] 5.1 在 `server` 目录运行全量 `npx vitest run`，与基线对照没有新增失败。
- [x] 5.2 用 Node 22 运行 `npm test`，服务端与客户端单测通过。

## Workflow follow-up

- 实现并验收后归档变更：`openspec archive persist-stats-insight`。
- 本机安装验收：生成结论后退出重开应用，分析时间不变；线上发布后确认 Hub 数据目录里的结论文件在重启后仍在。
- 发布后在本机包和服务器镜像里核对手册新增短语。
