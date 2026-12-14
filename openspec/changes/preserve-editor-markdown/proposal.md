## Why

任务正文和知识笔记的富文本转换会在发保存请求前吞掉空行及围栏末尾换行。先在隔离分支打通原文编辑、草稿和退出恢复，为同面预览提供保真基础。

## What Changes

- 任务正文、知识笔记和资料 Markdown 直接编辑原文，提供阅读预览。
- 保留笔记手动保存与原长度限制，持久化草稿及在途请求。
- Mac 有序退出等待本地落盘回执，旧有损编辑路径退出任务和笔记。

## Capabilities

### New Capabilities
- editor-markdown-preservation：正文编辑和草稿恢复。

### Modified Capabilities

## Impact

任务和资料仍沿用现有同步契约，知识笔记继续用现有命令。保持 richdoc-v1 JSON。该阶段仅内部验证，正式交付留待后续同面预览验收。
