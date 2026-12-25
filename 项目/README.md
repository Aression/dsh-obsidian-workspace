# 项目

**项目是逻辑实体，不等于 DSH Workspace**（v0.3 起）：一个 workspace 可以是多个项目，一个项目也可以有多个 session。每个项目有稳定 `projectKey` 与 `项目/<projectKey>/` 目录；归属由 `workspace_session_route` 明确创建/绑定，workspace/path 只作来源提示。**目录里的 `README.md` 是当前状态的唯一入口**；`任务/` 保存跨会话任务，`进展.md`、`决策.md`、`交付物/` 展开过程与产出。

> 边界：项目是“有目标、有下一步”的事情。没有下一步的个人知识放 `记录/主题/`；需要别人回应的承诺放 [协作/](../协作/README.md)。

## 项目索引

这是人工维护的总览（可选），插件不会自动更新。新增或归档项目时可更新下表。状态：`active` 进行中｜`paused` 暂停｜`done` 已完成。

| 项目 | 状态 | 下一步 | 更新 |
| --- | --- | --- | --- |

<!-- 新增项目后在此加一行，例如：| [项目名](<projectKey>/README.md) | active | 一句话下一步 | 2026-12-20 | -->

## 路由建档与目录约定

v0.3 的插件是 profile 全局的：配置 `vaultRoot` 后，新 session 的 runtime-context 会给出最多 5 个候选项目并提醒先路由。在明确延续旧项目或新建项目后，主会话调用 `workspace_session_route`：

- `action: "attach"` 绑定已有 `projectKey`；`action: "create"` 由插件生成新的稳定 `projectKey`（slug + 4 位 hex，例如 `myapp-3f2a`）并登记到 `.dsh-workspace/registry.json`（schema v3）；
- 创建时建 `项目/<projectKey>/{README.md,任务/,交付物/}` 与 `记录/日志/<projectKey>/`，写入初始 `README.md`（已存在则不覆盖），`next` 默认“待确认”；
- `projectKey` 稳定，**不要再改**；`README.md` frontmatter 的 `workspaces` 是历史来源提示，不代表归属。归属只记在 `.dsh-workspace/sessions.json` 与追加型 `routing.jsonl`；
- 未归属回合先写 session 级 staging；路由成功后按原始日期/时间/turn 补写日志与 pending，不丢也不伪造归属。

`项目/<projectKey>/` 约定（对齐模板 [project.md](../.dsh-workspace/templates/project.md)）：

```text
项目/<projectKey>/
├── README.md      # 当前状态唯一入口（自动建）：目标 / 当前状态 / 下一步 / 任务 / 关键决策 / 交付物 / 来源
├── 任务/          # 跨会话任务 T-YYYYMMDD-<4hex>.md（用 workspace_task_* 工具）
├── 进展.md        # 可选：时间线（按日期追加）
├── 决策.md        # 可选：决定 + 原因 + 日期
└── 交付物/        # 最终产物或链接；空目录放 .gitkeep
```

- `README.md` 的 frontmatter：`type: project`、`project: <projectKey>`、`title`、`status: active|paused|done`、`created`、`updated`、`goal`、`next`、`workspaces`。`next` 永远要有；没有就写“待确认”。
- 每次动项目都更新 `updated`；状态 / 下一步 / 关键决策 / 交付物 / 来源变了，就同步改 README 对应小节。正文「下一步」与 frontmatter `next` 保持一致。
- 过程写 `进展.md`，决定写 `决策.md`（决定 / 原因 / 日期）。不要让 README 变成日志。
- 项目里的每条事实写 `source`（相对 wikilink，指向 `记录/日志/<projectKey>/YYYY-MM-DD#HH:MM · turn N · sess-xxxxxxxx` 或记录 / 交付物）。
- 归档流程见下；v0.3 起是**阶段归档 v2**：由独立作者 + 独立只读 verifier 流水线写入 `归档/<YYYY>/<projectKey>/归档说明.md`，原项目目录保留待人工确认；见 [归档说明](../归档/README.md)。

## 跨会话任务

- 任务文件：`项目/<projectKey>/任务/T-YYYYMMDD-<4hex>.md`，模板 [task.md](../.dsh-workspace/templates/task.md)。frontmatter：`type: task`、`id`、`project`、`title`、`status`（`active|waiting|blocked|paused|done|abandoned`）、`goal`、`next`、`created`、`updated`、`last_session`、`last_turn`、`session_refs`。
- 主会话用 `workspace_task_create` 新任务（建文件并绑定当前会话）；`workspace_task_list` / `workspace_task_get` 查看；换会话或续做旧任务用 `workspace_task_bind`。**新会话不继承上次任务**；新 session 先确认归属项目（`workspace_session_route`），未归属时任务工具会被拒绝。
- 绑定是 `(sessionId, turn segment) → taskId`，账本在 `.dsh-workspace/bindings.jsonl`（插件维护，不要手改）。绑定后 DSH 每次模型请求前会收到该项目的短任务摘要（`workspace-keeper:task-digest`，runtime-context，不是用户发言）。
- 任务的 `next` 没定写“待确认”；`status: done` / `abandoned` 前先写清结果与来源。`updated` 超过 7 天未动或 `next` 为空的活跃任务会触发 `staleTasks` / `taskNoNext` 健康提示。
- README 的「任务」小节只保留简短索引，任务正文以任务文件为准。

## 独立项目 / 手工目录

项目可以独立于任何 DSH Workspace 存在：用 `workspace_session_route({action:"create", title, goal?, reason, evidence})` 在当前会话创建并绑定，之后 capture、任务与整理都归这个项目（即使会话 cwd 不在项目目录里）。若手工在 `项目/` 下建目录，它不会自动获得会话归属；下次迁移/登记前属于未登记目录。**不要为了换课题而手工改 registry / sessions / routing 账本。**

## 人工更新项目时

- 只改你读过的文件；先读再改。不要覆盖别人的段落；补充注明日期与来源。
- 一个项目有多次更新时，`进展.md` 按日期追加；`决策.md` 每条写「决定 / 原因 / 日期 / 来源」。

## 状态与健康信号

- `active` / `paused` 项目超过 `staleProjectDays`（默认 14 天）没更新 `updated` → `staleProjects` 警告（缺 `updated` 时用 README 的修改时间）。
- `done` 项目超过 `archiveMaxUnfiledDays`（默认 3 天）还在 `项目/` → `doneNotArchived` 警告（`README.md` 的 `status` 为 `done` 时）。
- 活跃任务 `updated` 超过 `staleTaskDays`（默认 7 天）→ `staleTasks`；任务 `next` 为空 → `taskNoNext`；超过 `unboundTurnHours`（24 小时）的 pending 未绑任务 → `unboundTurns`。
- 阈值在 `.dsh-workspace/config.json` 的 `health` 段可改。全部健康信号见 `workspace_keeper_health` 与 [设计说明](../docs/design/设计说明.md)。

## 完成与归档

> v0.3 阶段归档 v2：归档只由独立流水线写入（作者 → 只读 verifier → 代码合同校验 → 落盘）；curator 不写归档。旧的 v0.2 归档包（含 `快照/`）保持可读。完整规则见 [归档/README.md](../归档/README.md)。

1. 收尾前把项目 README 的 `status` 改为 `done`，`next` 写清剩余事项（或“无，已交付”），`updated` 当天。人工正文不要被覆盖。
2. 用户明确说“项目结束 / 收尾归档”时，主会话调用 `workspace_project_close({ reason, outcome? })`（`outcome: completed|abandoned|superseded`，默认 `completed`）；或在侧边栏「项目」看板点「收尾归档」并填写理由。插件会冻结 evidence、让独立作者撰写 `归档/<YYYY>/<projectKey>/归档说明.md` 候选、再由全新只读 verifier 一次性核查；**pass + 合同校验通过才落盘**并追加 [归档/索引.md](../归档/索引.md)。
3. 成功后：registry 标 `status: done` / `archivedAt` / `archivePath` / `archive.state: archived`；README frontmatter 同步 `status: done`、`updated`、`archived_at`、`archive: "[[...|归档说明]]"`（正文不动）。失败、超时、verifier 不通过或格式违规 → fail closed：不落盘、不改项目状态，看板/状态显示失败原因，可重新发起。
4. **流水线不删除原目录**：归档落盘后原 `项目/<projectKey>/` 仍在，索引「原位置状态」= `待确认移除`；用户确认后自行移除并改索引为 `已移除`。`doneNotArchived` 在人确认移除前会继续提醒，这是预期。
5. 取消归档（用户确认后人工执行）：在归档说明追加 `## 取消归档`（日期、原因、恢复去向），`status` 改为 `restored`，恢复原位置（如已移除），索引该行改 `已恢复`。不要不留记录地搬回。
6. 会话阶段归档见 `workspace_session_close`：写入 `归档/<YYYY>/<projectKey>--session-<tag>/归档说明.md`，只把该 session 标 `archived`；不改项目状态、README 或日志，索引原位置状态为 `原位保留`。
