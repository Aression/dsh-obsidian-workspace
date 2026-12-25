# 记录

事实与过程：发生过什么、说过什么、最后沉淀出什么。**这里不是待办区，也不是项目区**——未闭环承诺去 [协作](../协作/README.md)，项目当前状态去 [项目](../项目/README.md)。

## 目录

| 目录 | 放什么 | 规则 |
| --- | --- | --- |
| `日志/` | 按项目分目录的自动摘录：`记录/日志/<projectKey>/YYYY-MM-DD.md` | **插件写，只读**。每个顶层 DSH 回合追加一节 `### HH:MM · turn N · sess-xxxxxxxx`，其下 `**用户**` / `**助手**` / `**工具**`。不要手改，不要重写；它是证据。 |
| `收件箱/` | 待整理素材：新发生的事实、对话摘录、还没成形的想法 | 人工或 agent 新写条目。**最多 20 个 `.md`**（递归计数，不含 README / 索引），尽量 **7 天内**处理完；超过时 `workspace_keeper_health` 报警（`inboxFiles > 20`、`inboxOldestDays > 7`） |
| `主题/` | 沉淀后的可复用知识 | 一个主题一篇；先更新已有，再新建；新增内容追加到 `## 更新记录` |
| `附件/` | 图片、PDF、大文件等二进制 / 大材料 | 从笔记用相对链接引用；文件名稳定、尽量不含空格 |

> 哪些 `.md` 算“内容文件”：不含 `README.md`、`索引.md`、`index.md`，也不含 `_` 或 `.` 开头的文件（与插件 `isContentMarkdown` 一致）。`收件箱/` 的计数只算内容文件；最老条目天数优先取 frontmatter `created`，没有才用文件修改时间。

## 自动日志

`记录/日志/<projectKey>/YYYY-MM-DD.md` 由 `dsh-workspace-keeper` 在每个顶层 DSH 回合结束时追加（按**逻辑项目**分目录，按本机本地日期分文件）。`<projectKey>` 是当前 session 通过 `workspace_session_route` 归属的项目 key（如 `myapp-3f2a`，见 [项目/README.md](../项目/README.md)），不是由 cwd/workspace 直接决定。未归属回合先写入 `.dsh-workspace/staging/`，路由成功后按原始日期/时间补写到这里；不会丢，也不会被硬塞进某个项目。

```markdown
### 21:30 · turn 3 · sess-a1b2c3d4
**用户** …该回合用户文本的摘录…
**助手** …该回合助手文本的摘录…
**工具** Read, Grep
```

- 标题里的 `sess-xxxxxxxx` 是 sessionId 的前 8 位；引用日志小节时以 `.dsh-workspace/projects/<projectKey>/pending.jsonl` 的 `link` / `anchor` 为准（pending 由插件每回合写入）。未归属 session 的 staging 条目在回放后同样保持原始 anchor，因此「今天才路由」不会把旧回合改写成今天的日志。
- 文本每条默认最多 1200 字（`capture.maxMessageChars`），超出会截断并带 `…[截断]`；工具有名称列表开关（`capture.includeToolNames`），**不记录工具参数、输出或推理**。
- 写盘前做保守的密钥掩码（如 `sk-…`、`Authorization:`、`Bearer …` → `[REDACTED]`）；掩码不是万能的，仍不要主动贴密钥。
- 日志是原始证据：**keeper 不改写、不删除、不“纠错”**。要总结，就写新的记录，并在 `source` 里指向日志的小节。

## 收件箱条目：最小 frontmatter 与命名

命名：`记录/收件箱/YYYY-MM-DD-<简短主题>.md`（中文可用；文件名避免 `\ / : * ? " < > |`）。模板：[record.md](../.dsh-workspace/templates/record.md)。

```yaml
---
type: record
status: inbox
created: 2026-12-20
updated: 2026-12-20
summary: 一句话说明这条记录是什么
source: "[[记录/日志/<projectKey>/2026-12-20#21:30 · turn 3 · sess-a1b2c3d4]]"
---
```

- `status`：`inbox`（待整理）｜`needs-review`（有歧义，待人工确认）｜`active`（已沉淀为主题）。不要发明别的值。
- `source`：必填。一个来源写单个 wikilink 字符串；多个来源写 YAML 列表（每行 `  - "[[...]]"`）。日志小节要写到标题：`日志文件#HH:MM · turn N · sess-xxxxxxxx`；拿不准就只链到日志文件或直接复制 pending 的 `link`。
- 整理后可移到 `主题/`（保留 slug），或合并进已有主题；不要直接删。需要人决定时保持 `needs-review` 并在正文写明问题。

## 主题笔记：命名与结构

命名：`记录/主题/<主题>.md`（不带日期前缀，按主题而不是按会议命名）。同模板，`type: record`、`status: active`（未核实的内容用 `needs-review`）：

```yaml
---
type: record
status: active
created: 2026-12-20
updated: 2026-12-20
summary: 这段知识讲什么、什么时候用得上
source:
  - "[[记录/日志/<projectKey>/2026-12-20#21:30 · turn 3 · sess-a1b2c3d4]]"
  - "[[项目/<projectKey>/README|项目]]"
---
```

建议正文结构（标题、要点、来源、更新记录）：

```markdown
# <主题>

<两三句话的结论 / 适用范围。>

## 要点
- …

## 来源
- <指向日志小节或项目文件的 wikilink>

## 更新记录
- 2026-12-20：从收件箱某条沉淀；补了来源。
```

合并规则：同主题优先更新已有笔记，**只追加**，写进 `## 更新记录`；不覆盖人工正文；有歧义就不要合并，留收件箱并标 `needs-review`。

## 归属速查

- 新事实 / 对话摘录 / 待核实 → `收件箱/`
- 可复用结论、方法、偏好（带来源） → `主题/`
- 当前项目状态 → `项目/<projectKey>/README.md`
- 跨会话任务 → 当前会话归属项目的 `任务/T-YYYYMMDD-<4hex>.md`；用 `workspace_task_list` / `workspace_task_get` / `workspace_task_bind` / `workspace_task_create` 操作（未归属先用 `workspace_session_route`；不能跨项目操作）
- 需别人回复 / 接力的承诺 → `协作/`
- 已完成、过期、冷存 → 走 keeper 归档流程（见 [归档/README.md](../归档/README.md)）
