# Proposal

## Why

统一记忆图谱已经完成视角授权、个人入口和召回扩展，但默认关闭使普通安装看不到这些能力，用户必须了解并配置内部环境变量才能使用。默认开启可让现有功能开箱可用，同时保留显式关闭的运维手段。

## What Changes

- 未配置 `DOVUN_MEMORY_GRAPH` 时，统一记忆图谱默认开启。
- `DOVUN_MEMORY_GRAPH=0`、`off` 或 `false` 时显式关闭；`1`、`on` 或 `true` 时显式开启。
- 默认开启后，知识页关系图显示可用的视角切换，个人助手显示图谱入口；既有读取授权和同步副本的召回限制保持不变。
- 更新应用内功能手册及默认行为回归测试。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `assistant-memory`: 增加统一记忆图谱默认可用及显式关闭时的用户可见行为要求。

## Impact

- 图谱开关：`server/src/application/memory-graph/flag.ts`
- 开关、读取授权、召回和界面回归测试
- 应用内功能手册：`server/src/agent/app-knowledge.ts`
- 不新增依赖，不改变 API 路径、数据结构或同步协议。
