---
# 由插件在 workspace_session_route create 时创建（项目/<projectKey>/README.md）；项目独立于 DSH Workspace。这里是字段与结构约定，不是让你手填新项目。
type: project
# project：稳定 projectKey（slug + 4 位十六进制，如 myapp-3f2a；由路由工具生成）。不要改。
project: <projectKey>
title: <项目名>
# status：active 进行中 | paused 暂停 | done 已完成（待归档）。不要擅自把 active 改 done。
status: active
created: <YYYY-MM-DD>
updated: <YYYY-MM-DD>
# goal：一句话目标；没有就留空，对应正文「## 目标」。
goal: ""
# next：一句话下一步，永远要写；没定就写“待确认”。与正文「## 下一步」一致。
next: "待确认"
# workspaces：历史来源工作区路径提示（不是项目身份/归属约束；插件维护，不要改）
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

跨会话任务文件在 `任务/` 目录（`T-YYYYMMDD-<4位hex>.md`）。用 `workspace_task_list` / `workspace_task_get` / `workspace_task_bind` / `workspace_task_create` 操作（只操作当前会话归属项目）；这里只保留简短索引，例如：

- [[项目/<projectKey>/任务/<taskId>|<taskId>]] · <标题> — <status>；next: <一句话>

## 关键决策

- <YYYY-MM-DD> <决定>。原因：<…>。详见 [[项目/<projectKey>/决策]]

## 交付物

- [[项目/<projectKey>/交付物/<文件>|<文件>]] — <是什么>

## 来源

- [[记录/日志/<projectKey>/<YYYY-MM-DD>#HH:MM · turn <N> · sess-<8位>]]

<!-- 配套：进展.md（按日期追加）、决策.md（决定 / 原因 / 来源 / 日期）、任务/T-*.md（跨会话任务）、交付物/（空目录放 .gitkeep）。README 是本项目当前状态的唯一入口。项目归属由 .dsh-workspace/sessions.json + routing.jsonl 记录，不要手改。 -->
