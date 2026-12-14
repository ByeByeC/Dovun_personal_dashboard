## ADDED Requirements

### Requirement: Markdown 原文和正文阅读
任务正文、知识笔记和资料 Markdown SHALL 直接保存源字符串。阅读 SHALL 把段内软换行显示为换行。无法安全编辑的行尾组合 SHALL 允许原文下载。

#### Scenario: 保存连续空行和围栏末尾换行
- **WHEN** 用户在 Markdown 原文中增加空行或围栏内换行并保存
- **THEN** 草稿、请求、数据库和重开显示的源码 MUST 保留完整原文

#### Scenario: 阅读旧的结构化 Markdown
- **WHEN** 用户编辑图片、表格、任务项或资料引用标记，再切换阅读
- **THEN** 阅读 SHALL 渲染支持的结构，其他正文字符 MUST 保持完整

### Requirement: 手动保存知识笔记
知识笔记 SHALL 保持显式保存和 20,000 UTF-16 单元限制。持久草稿 SHALL 单独保留，已发操作以相同请求编号恢复。

#### Scenario: 响应丢失后重开
- **WHEN** 笔记的保存响应丢失并关闭编辑器
- **THEN** 重开后 MUST 恢复草稿以及原请求编号和命令

### Requirement: Mac 有序退出
Mac Cmd+Q 与退出菜单 SHALL 等当前编辑器确认本地落盘。红色关闭按钮 SHALL 隐藏应用窗口。

#### Scenario: 落盘失败
- **WHEN** WebView 无法确认最后一次更改落盘
- **THEN** 原生窗口 MUST 保持可恢复，用户能重试退出
