---
# 由插件在首次顶层回合为每个 DSH Workspace 惰性创建（项目/<projectKey>/README.md）；这里是字段与结构约定，不是让你手填新项目。
type: project
# project：projectKey（由 workspace id / path 派生，如 myapp-3f2a）。不要改。
project: <projectKey>
title: <项目名>
# status：active 进行中 | paused 暂停 | done 已完成（待归档）。不要擅自把 active 改 done。
status: active
created: <YYYY-MM-DD>
updated: <YYYY-MM-DD>
# next：一句话下一步，永远要写；没定就写“待确认”。与正文「## 下一步」一致。
next: ""
# workspaces：该项目的 DSH Workspace 路径列表（插件维护，不要改）
workspaces:
  - <DSH Workspace 的绝对路径>
---

# <项目名>

## 目标

<为什么做、做到什么算完成；没有就写（待补充）>

## 当前状态

<现在到哪一步，简短；细节放 进展.md>

## 下一步

<与 frontmatter next 一致；没有就写“待确认”>

## 任务

跨会话任务文件在 `任务/` 目录（`T-YYYYMMDD-<4位hex>.md`）。用 `workspace_task_list` / `workspace_task_get` / `workspace_task_bind` 操作；这里只保留简短索引，例如：

- [[项目/<projectKey>/任务/<taskId>|<taskId>]] · <标题> — <status>；next: <一句话>

## 关键决策

- <YYYY-MM-DD> <决定>。原因：<…>。详见 [[项目/<projectKey>/决策]]

## 交付物

- [[项目/<projectKey>/交付物/<文件>|<文件>]] — <是什么>

## 来源

- [[记录/日志/<projectKey>/<YYYY-MM-DD>#HH:MM · turn <N> · sess-<8位>]]

<!-- 配套：进展.md（按日期追加）、决策.md（决定 / 原因 / 来源 / 日期）、任务/T-*.md（跨会话任务）、交付物/（空目录放 .gitkeep）。README 是本项目当前状态的唯一入口。 -->
