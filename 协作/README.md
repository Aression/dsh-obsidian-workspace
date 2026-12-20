# 协作

这里只放**未闭环的承诺**：需要别人回复、需要接力、需要按约定兑现的事。闭环后归档。纯个人知识、不需要别人动作的讨论不进这里（去 [记录/](../记录/README.md)）。

## 子目录

| 目录 | 用途 | 典型情况 |
| --- | --- | --- |
| `待回应/` | 已发出、正在等对方回复或决定的事 | 等同事确认时间；等对方给结论 |
| `交接/` | 要交给别人 / 另一个会话 / 另一个 agent 接着做的事 | 交接步骤、上下文、未完成清单 |
| `约定/` | 双方或多方约定、需要后续遵守或检查的事 | 每周同步一次；接口冻结时间 |

## frontmatter 约定

每个事项一个 `.md` 文件：`协作/<子目录>/<简短主题>.md`。模板：[cooperation.md](../.dsh-workspace/templates/cooperation.md)。

```yaml
---
type: cooperation
status: waiting
created: 2026-12-20
updated: 2026-12-20
summary: 一句话：需要谁回应 / 接力什么
source: "[[项目/<projectKey>/README]]"
due: 2026-12-27
owner: 张三
---
```

- `status`：`open` 待处理（我方要动）｜`waiting` 等对方回复 / 接力｜`done` 已完成（待归档）｜`closed` 已关闭、无需再跟。`done` / `closed` 不计入逾期。
- `due`：可选，`YYYY-MM-DD`。没有截止日就删掉这一行。`open` / `waiting` 且 `due + coopOverdueGraceDays`（默认 2 天）已过 → `overdueCoop` 警告。
- `owner`：可选，负责人 / 对方 / agent 名。没有就删掉这一行。
- `created`：必填，`YYYY-MM-DD`；`summary` 与 `source` 必填（来源用相对 wikilink，指向日志、项目或记录）。
- 正文写清：要什么、现状、下一步 / 等谁、闭环记录（按日期追加）。

扫描时只看内容 `.md`：`README.md`、`索引.md`、`index.md`、`_` 或 `.` 开头的文件不算。

## 与 记录 / 项目 的边界

- 纯个人知识 / 方法 / 偏好 → `记录/主题/`，**不是协作**。
- 项目当前状态、目标 → `项目/<projectKey>/README.md`。如果这个项目需要**别人回复**，在协作里另建条目并在正文链接项目——不要把“等对方回复”只写在项目 README 里。
- 已闭环（`done` / `closed`）→ 由 keeper 或用户确认后归档到 `归档/YYYY/<slug>/`；归档只建包，不删原文件，原文件移除要用户确认。
- 判断标准：**是否有人在等另一个人的动作**。不是，就别放协作。

## 闭环与归档

1. 把 `status` 改为 `done`（或 `closed`），在「闭环记录」写日期与结果，`updated` 当天。
2. keeper 建 `归档/YYYY/<slug>/`：`归档说明.md` + `快照/`（原文件副本），登记 [归档索引](../归档/索引.md)。
3. 原文件的移除要用户确认；keeper 不删文件。
