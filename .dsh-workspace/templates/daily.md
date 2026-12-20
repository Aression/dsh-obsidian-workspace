# 日志格式（只读说明，v0.2）

这不是给人套用的模板。`记录/日志/<projectKey>/YYYY-MM-DD.md` 由 `dsh-workspace-keeper` 在每个顶层 DSH 回合结束时自动创建 / 追加，**不要手改，也不要让 keeper 重写或删除**。每个 DSH Workspace 对应一个 projectKey，日志按项目 + 本地日期分文件。

每个回合一节，节标题形如：

```markdown
### HH:MM · turn N · sess-1a2b3c4d
**用户** …该回合用户文本的脱敏摘录…
**助手** …该回合助手文本的脱敏摘录…
**工具** Read, Grep
```

- `HH:MM` 与日期用本机本地时间；`turn N` 是该会话里的回合序号；`sess-xxxxxxxx` 是 sessionId 的前 8 位字母数字短标签。
- pending item 的 `link` 字段就是指向这一节的 wikilink，例如 `[[记录/日志/<projectKey>/YYYY-MM-DD#HH:MM · turn N · sess-xxxxxxxx]]`；粘贴到笔记的 `source` 时加 YAML 引号。
- 摘录默认每条最多 1200 字（`capture.maxMessageChars`），超出截断并标 `…[截断]`；单回合有 `capture.maxTurnChars` 总上限。
- `**工具**` 行只列工具名称；不含参数、输出、推理。可由 `capture.includeToolNames` 关闭。
- 写盘前做保守的密钥掩码（`[REDACTED]`）；仍可能漏，别主动把密钥写进对话。
- 仅顶层回合被记录；vault 自身 cwd 的会话、subagent / side（`delegationDepth>0`）不记录；`capture.excludeSessions` 可排除特定 session。
- 新的一天开新文件；已有日志只追加。日志小节不可变，跨日不会改写前一天的标题；旧的 `记录/日志/YYYY-MM-DD.md`（v0.1 结构）不会被迁移。
