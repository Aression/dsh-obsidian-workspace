# 项目

每个进行中、暂停或收尾中的项目一个目录。**项目目录里的 `README.md` 是当前状态的唯一入口**；进展、决策、交付物是它的展开。

> 边界：项目是“有目标、有下一步”的事情。没有下一步的个人知识放 `记录/主题/`；需要别人回应的承诺放 [协作/](../协作/README.md)。

## 项目索引

新增或归档项目时更新下表。状态：`active` 进行中｜`paused` 暂停｜`done` 已完成。

| 项目 | 状态 | 下一步 | 更新 |
| --- | --- | --- | --- |

<!-- 新增项目后在此加一行，例如：| [项目名](<slug>/README.md) | active | 一句话下一步 | 2026-12-20 | -->

## 目录约定

`项目/<slug>/` 建议结构（与模板 [project.md](../.dsh-workspace/templates/project.md) 一致）：

```text
项目/<slug>/
├── README.md      # 当前状态唯一入口（必须）：目标 / 状态 / 下一步 / 关键决策 / 交付物 / 来源
├── 进展.md        # 时间线：什么时候发生了什么（按日期追加）
├── 决策.md        # 决定 + 原因 + 日期
└── 交付物/        # 最终产物或链接；空目录放 .gitkeep
```

- `<slug>`：短横线连接的稳定名字，例如 `dsh-workspace-keeper`。中文可以，但定下后别频繁改。
- `README.md` 的 frontmatter：`type: project`、`status: active|paused|done`、`updated: YYYY-MM-DD`、`next: 一句话`。`next` 永远要有；没有就写“待确认”。
- 每次动项目都更新 `updated`；状态 / 下一步 / 关键决策 / 交付物 / 来源变了，就同步改 README 对应小节。正文「下一步」与 frontmatter `next` 保持一致。
- 过程写 `进展.md`，决定写 `决策.md`（决定 / 原因 / 日期）。不要让 README 变成日志。
- 项目里的每条事实写 `source`（相对 wikilink，指向 `记录/日志/YYYY-MM-DD#HH:MM · turn N` 或记录 / 交付物）。
- 归档后不要在 `项目/` 里再留一份；归档流程见下。

## 新增项目（步骤）

1. 建目录 `项目/<slug>/`，复制 `.dsh-workspace/templates/project.md` 为 `项目/<slug>/README.md` 并填好（至少 `status`、`updated`、`next`）。
2. 建 `进展.md`、`决策.md`、`交付物/.gitkeep`（可留空）。
3. 在「项目索引」加一行：`| [<项目名>](<slug>/README.md) | active | <下一步> | <YYYY-MM-DD> |`。
4. 在 README 的「来源」写明最初依据（日志小节或用户指示）。

人工或 agent 都可以新建；keeper 不自动开新项目，除非 packet 或用户明确要求。

## 人工更新项目时

- 只改你读过的文件；先读再改。不要覆盖别人的段落；补充注明日期与来源。
- 一个项目有多次更新时，`进展.md` 按日期追加；`决策.md` 每条写「决定 / 原因 / 日期 / 来源」。

## 状态与健康信号

- `active` / `paused` 项目超过 `staleProjectDays`（默认 14 天）没更新 `updated` → `staleProjects` 警告（缺 `updated` 时用 README 的修改时间）。
- `done` 项目超过 `archiveMaxUnfiledDays`（默认 3 天）还在 `项目/` → `doneNotArchived` 警告（`README.md` 的 `status` 为 `done` 时）。
- 阈值在 `.dsh-workspace/config.json` 的 `health` 段可改。

## 完成与归档

1. 把项目 README 的 `status` 改为 `done`，`next` 写清剩余事项（或“无，已交付”），`updated` 当天。
2. keeper（或按用户指示的主会话）创建归档包 `归档/YYYY/<slug>/`：`归档说明.md`（含 `summary`、`source`、`archived_at`、`original_path`）+ `快照/`（完整复制项目目录：README、进展、决策、交付物）。并在 [归档/索引.md](../归档/索引.md) 登记。
3. **v0.1 keeper 不删除原目录**。归档包建好后，原 `项目/<slug>/` 仍留在原位等人工确认；`doneNotArchived` 会继续提醒。
4. 用户确认后移除原 `项目/<slug>/` 目录，并在索引里把该行「原位置状态」改为 `已移除`。（删除必须由用户确认；keeper 不做。）
5. 取消归档：在归档说明追加 `## 取消归档`（日期、原因、恢复去向），`status` 改为 `restored`，把快照恢复回 `项目/<slug>/`，并在索引更新。不要不留记录地搬回。
