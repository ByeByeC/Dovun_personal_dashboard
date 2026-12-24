# Tasks

## 1. 权威规则与 Hub 交办

- [x] 1.1 把 `assertLocalAuthority` 和 `assertLocalWorkspace` 改为只拒绝已绑定桌面的 `assertWorkAuthority` 和 `assertWorkWorkspace`，替换全部调用点；用 `work-activity-*.test.ts` 和 `workspace-grant.test.ts` 在服务器模式下仍通过来验证
- [x] 1.2 个人交办确认与回复两条写路由对 Hub 直登 owner 开放，清单活动写路由保持仅未绑定桌面；用路由测试验证 Hub 可确认、清单活动写入仍被拒
- [x] 1.3 个人交办在 Hub 上写入待租约派发并记录授权来源与桌面信任事实；用 `assistant-deliveries.test.ts` 新增用例验证确认后停在待租约、激活后进入执行、复核不通过则失败
- [x] 1.4 交付链在 Hub 上包含已租约派发；用同一测试文件验证交付状态、收件箱、回答和追问可用

## 2. 已绑定桌面的转发

- [x] 2.1 把交办预览、交付状态、收件箱移到可转发读取；用 `work-record-relay.test.ts` 验证已绑定桌面读到 Hub 记录、旧历史仍被拒
- [x] 2.2 新增专用入口：桌面侧校验本机 owner 会话并签名转发确认与跟进，Hub 侧核对签名、新鲜度和桌面信任；用 `work-record-relay.test.ts` 验证无证明被拒、有证明且信任有效才通过、本机不产生工作记录
- [x] 2.3 扩展 `e2e/personal-runtime-api.test.mjs`：已绑定桌面的写入只落在 Hub（原有断言保留），本机与 Hub 的电脑状态相反时模型只看到 Hub；授权与交办经专用入口转发后本机不产生工作记录，由 `work-record-relay.test.ts` 覆盖

## 3. 工作区状态资料块

- [x] 3.1 实现状态读取，覆盖电脑、授权、能否交办和最近操作；用真实库测试验证在线、离线、已撤销电脑和授权的投影
- [x] 3.2 前台与后台装入不可引用的状态资料块并预留预算；用 `context.test.ts` 验证前后台都有、不可引用、上限与截断、小窗口下先裁它、当前问题仍在最后
- [x] 3.3 授权标识在模型调用前和提交前各比对一次，心跳不触发；用测试验证生成期间授权变化会重做、心跳变化不重做

## 4. 指令、手册与界面

- [x] 4.1 更新上下文固定指令、个人助手手册条目和隐藏指令；用 `work-request.test.ts` 的手册断言验证，并重新采集记忆基准、记录原因
- [x] 4.2 客户端：输入工具与交付面板只按拒绝状态判断可用，补失败原因与信任提示文案；用客户端组件测试（`personal-contract.test.tsx` 的失败原因渲染）和 `npm run i18n:check` 验证
- [x] 4.3 交付提醒不再因已绑定或服务器模式被抑制；未绑定路径由 `e2e/assistant-deliveries.spec.ts` 的「查看交付」提醒覆盖，已绑定与服务器路径没有可驱动事件的客户端测试环境，留到发布后真实环境验收

## 5. 集成验收

- [x] 5.1 Playwright：用捕获机制断言「电脑连上吗」那一轮出站消息含在线电脑和观察时间，「读取失败是为啥」那一轮含失败原因，两轮都没有新建执行任务
- [x] 5.2 全量 `npm test`、类型检查、`npm run controls:check`、`npm run i18n:check` 和 `openspec validate --all` 通过
- [x] 5.4 Playwright `e2e/bound-desktop.spec.ts`（`playwright.bound-desktop.config.ts`，两个真实服务）：已绑定桌面首次确认被拒、Hub 拥有者批准后原卡重试成功、交办只落在 Hub 并带本桌面的信任事实
- [x] 5.3 修订 `dovun-task-ai-workflow` 中「配对查询入口拒绝写入」的场景，并在该变更下补一份说明

## Workflow follow-up

- 验收通过后归档本变更，把差异写回现行规格。
- 本机覆盖安装与线上增量发布按各自技能执行，发布后做真实环境验收并写发布记录。
