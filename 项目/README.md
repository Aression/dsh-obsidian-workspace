# 项目

每个 DSH Workspace 对应一个 `projectKey`（v0.2 起由 `dsh-workspace-keeper` 自动映射），在 `项目/<projectKey>/` 有自己的目录。**目录里的 `README.md` 是当前状态的唯一入口**；`任务/` 保存跨会话任务，`进展.md`、`决策.md`、`交付物/` 展开过程与产出。

> 边界：项目是“有目标、有下一步”的事情。没有下一步的个人知识放 `记录/主题/`；需要别人回应的承诺放 [协作/](../协作/README.md)。

## 项目索引

这是人工维护的总览（可选），插件不会自动更新。新增或归档项目时可更新下表。状态：`active` 进行中｜`paused` 暂停｜`done` 已完成。

| 项目 | 状态 | 下一步 | 更新 |
| --- | --- | --- | --- |

<!-- 新增项目后在此加一行，例如：| [项目名](<projectKey>/README.md) | active | 一句话下一步 | 2026-12-20 | -->

## 自动建档与目录约定

v0.2 的插件是 profile 全局的：配置 `vaultRoot` 后，你在任意被跟踪的 DSH Workspace 里开普通会话，**首次顶层回合**结束时插件会：

- 为 workspace 生成稳定 `projectKey`（slug + 4 位 hex，例如 `myapp-3f2a`），登记在 `.dsh-workspace/registry.json`；
- 建 `项目/<projectKey>/{README.md,任务/,交付物/}` 与 `记录/日志/<projectKey>/`，写入初始 `README.md`（已存在则不覆盖）；
- `projectKey` 由 workspace id / 路径派生，**不要再改**；`README.md` frontmatter 的 `workspaces` 也由插件维护。

`项目/<projectKey>/` 约定（对齐模板 [project.md](../.dsh-workspace/templates/project.md)）：

```text
项目/<projectKey>/
├── README.md      # 当前状态唯一入口（自动建）：目标 / 当前状态 / 下一步 / 任务 / 关键决策 / 交付物 / 来源
├── 任务/          # 跨会话任务 T-YYYYMMDD-<4hex>.md（用 workspace_task_* 工具）
├── 进展.md        # 可选：时间线（按日期追加）
├── 决策.md        # 可选：决定 + 原因 + 日期
└── 交付物/        # 最终产物或链接；空目录放 .gitkeep
```

- `README.md` 的 frontmatter：`type: project`、`project: <projectKey>`、`title`、`status: active|paused|done`、`created`、`updated`、`next`、`workspaces`。`next` 永远要有；没有就写“待确认”。
- 每次动项目都更新 `updated`；状态 / 下一步 / 关键决策 / 交付物 / 来源变了，就同步改 README 对应小节。正文「下一步」与 frontmatter `next` 保持一致。
- 过程写 `进展.md`，决定写 `决策.md`（决定 / 原因 / 日期）。不要让 README 变成日志。
- 项目里的每条事实写 `source`（相对 wikilink，指向 `记录/日志/<projectKey>/YYYY-MM-DD#HH:MM · turn N · sess-xxxxxxxx` 或记录 / 交付物）。
- 归档后不要在 `项目/` 里再留一份；归档流程见下。

## 跨会话任务

- 任务文件：`项目/<projectKey>/任务/T-YYYYMMDD-<4hex>.md`，模板 [task.md](../.dsh-workspace/templates/task.md)。frontmatter：`type: task`、`id`、`project`、`title`、`status`（`active|waiting|blocked|paused|done|abandoned`）、`goal`、`next`、`created`、`updated`、`last_session`、`last_turn`、`session_refs`。
- 主会话用 `workspace_task_create` 新任务（建文件并绑定当前会话）；`workspace_task_list` / `workspace_task_get` 查看；换会话或续做旧任务用 `workspace_task_bind`。**新会话不继承上次任务**。
- 绑定是 `(sessionId, turn segment) → taskId`，账本在 `.dsh-workspace/bindings.jsonl`（插件维护，不要手改）。绑定后 DSH 每次模型请求前会收到该项目的短任务摘要（`workspace-keeper:task-digest`，runtime-context，不是用户发言）。
- 任务的 `next` 没定写“待确认”；`status: done` / `abandoned` 前先写清结果与来源。`updated` 超过 7 天未动或 `next` 为空的活跃任务会触发 `staleTasks` / `taskNoNext` 健康提示。
- README 的「任务」小节只保留简短索引，任务正文以任务文件为准。

## 手工新建（不属于任何 DSH Workspace 的项目）

插件会为 DSH Workspace 自动建档，通常不需要手工新建。若确实要记录一个不映射到 DSH Workspace 的项目：

1. 在 `项目/` 下建一个稳定 slug 的目录（例如 `项目/手工项目/`），复制 `.dsh-workspace/templates/project.md` 为 `README.md` 并填好（至少 `status`、`updated`、`next`）。
2. 建 `进展.md`、`决策.md`、`交付物/.gitkeep`（可留空）。
3. 可在「项目索引」加一行。
4. 在 README 的「来源」写明最初依据（日志小节或用户指示）。

注意：手工目录没有插件自动 capture 的日志与任务绑定，除非它也进入 registry（目前不自动）。需要被自动记录与整理的事情，直接在被跟踪的 DSH Workspace 里开正常会话即可。

## 人工更新项目时

- 只改你读过的文件；先读再改。不要覆盖别人的段落；补充注明日期与来源。
- 一个项目有多次更新时，`进展.md` 按日期追加；`决策.md` 每条写「决定 / 原因 / 日期 / 来源」。

## 状态与健康信号

- `active` / `paused` 项目超过 `staleProjectDays`（默认 14 天）没更新 `updated` → `staleProjects` 警告（缺 `updated` 时用 README 的修改时间）。
- `done` 项目超过 `archiveMaxUnfiledDays`（默认 3 天）还在 `项目/` → `doneNotArchived` 警告（`README.md` 的 `status` 为 `done` 时）。
- 活跃任务 `updated` 超过 `staleTaskDays`（默认 7 天）→ `staleTasks`；任务 `next` 为空 → `taskNoNext`；超过 `unboundTurnHours`（24 小时）的 pending 未绑任务 → `unboundTurns`。
- 阈值在 `.dsh-workspace/config.json` 的 `health` 段可改。全部健康信号见 `workspace_keeper_health` 与 [设计说明](../docs/设计说明.md)。

## 完成与归档

1. 把项目 README 的 `status` 改为 `done`，`next` 写清剩余事项（或“无，已交付”），`updated` 当天。
2. keeper（或按用户指示的主会话）创建归档包 `归档/YYYY/<slug>/`：`归档说明.md`（含 `summary`、`source`、`archived_at`、`original_path`）+ `快照/`（完整复制项目目录：README、任务、进展、决策、交付物）。并在 [归档/索引.md](../归档/索引.md) 登记。
3. **keeper 不删除原目录**。归档包建好后，原 `项目/<projectKey>/` 仍留在原位等人工确认；`doneNotArchived` 会继续提醒。
4. 用户确认后移除原 `项目/<projectKey>/` 目录，并在索引里把该行「原位置状态」改为 `已移除`。（删除必须由用户确认；keeper 不做。）
5. 取消归档：在归档说明追加 `## 取消归档`（日期、原因、恢复去向），`status` 改为 `restored`，把快照恢复回 `项目/<projectKey>/`，并在索引更新。不要不留记录地搬回。
