# Tasks

## 1. 分页项目累积

- [x] 1.1 修改原生索引路径写入，首页重置、续页 upsert 累积，并区分首页失败与续页失败；在 `workspace-grant.test.ts` 覆盖部分首页保留、续页合并、跨页去重、最后页完整及续页失败保留，运行该文件通过
- [x] 1.2 让项目列表在 `discoveryPartial` 时仍返回已读项目，并让授权只校验目标当前上报；补部分首页可授权、未上报路径仍拒绝的回归，运行 `workspace-grant.test.ts` 通过

## 2. 交办、状态与手册

- [x] 2.1 移除部分发现对已有授权候选的全局阻断，保留授权、配对、路径和 Harness 越界校验；更新 `assistant-deliveries.test.ts`，验证部分分页下候选与确认可用、无授权及路径撤报仍停住
- [x] 2.2 更新工作区状态预期和 `appKnowledge` 的个人助手条文及隐藏指令，验证部分分页且授权路径仍上报时 `canDelegate` 为真，并运行工作区状态、应用手册与上下文相关测试

## 3. 最近项目界面与加载更多

- [x] 3.1 在 `PersonalTools` 串行读取首页、保存各来源游标并逐页加载更多，失败时保留已读列表；复用 `HarnessProjectPicker` 的 `hasMore` / `onLoadMore`，解除部分发现对选择和批准的禁用
- [x] 3.2 更新中英文「最近用过的项目 / 部分发现」说明，运行 `npm run i18n:check`、`npx tsc --noEmit -p client` 和 `npm run controls:check`
- [x] 3.3 在个人助手 Playwright 增加两个来源、后续页和读取忙反例：验证首次请求不并发、最近项目可批准、加载更多合并项目且已有选择不丢失；先证明新增断言在旧实现上失败，再在 chromium、mobile 和适用 WebKit 项目通过，并重跑现有个人助手授权交办用例

## 4. 整体验收

- [x] 4.1 运行受影响的全部服务端测试和根目录 `npm test`（Node 22），确认无新增失败；运行 `git diff --check` 与 `openspec validate --all --strict`
- [x] 4.2 对照规格复核代码差异和界面浅色、深色、390px 窄屏，确认应用内手册与实际行为一致、没有数据库迁移或节点协议变化，并更新任务完成状态

## Workflow follow-up

- 验收和代码复核通过后归档 `personal-recent-projects`，核对现行规格只合入本次差异。
- 本次实现不自动授权本机安装或线上发布；发布需另行确认。
