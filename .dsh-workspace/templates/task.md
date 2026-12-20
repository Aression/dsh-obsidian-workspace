---
# 跨会话任务：项目/<projectKey>/任务/T-YYYYMMDD-<4位小写十六进制>.md；文件名就是 id。
# 通常由主会话 workspace_task_create 创建并绑定；curator 仅在明确开启新任务时可新建（每轮 ≤2）。
type: task
# id：T-YYYYMMDD-<4hex>，必须与文件名（去掉 .md）一致。
id: T-<YYYYMMDD>-<4hex>
project: <projectKey>
title: <一句话标题>
# status：active 进行中 | waiting 等外部 | blocked 被阻塞 | paused 暂停 | done 完成 | abandoned 放弃
status: active
goal: <一句话目标>
# next：一句话下一步；没定就写“待确认”
next: <一句话下一步>
created: <YYYY-MM-DD>
updated: <YYYY-MM-DD>
# 绑定：哪个 session 的最后哪个 turn 在推进这个任务；新会话要先 workspace_task_bind 才会带上 taskId。
last_session: <sessionId>
# last_turn：turn 数字（未绑定时留空 ""）
last_turn: ""
# session_refs：曾推进过这个任务的 sessionId 列表（YAML 列表）
session_refs:
  - <sessionId>
---

# <id> · <标题>

## 目标

<这个任务要达到什么；没有就写“待确认”>

## 下一步

<与 frontmatter next 一致>

## 进展轨迹

- <YYYY-MM-DD> · 创建任务（<workspace_task_create | curator>）；依据：[[<来源>]]

## 关键决定

- <YYYY-MM-DD> <决定>。来源：[[<来源>]]

## 未解决问题

- <问题；没有可留空>

## 交付物

- <真实存在的文件 / 链接；没有可留空>

## 来源

- [[记录/日志/<projectKey>/<YYYY-MM-DD>#HH:MM · turn <N> · sess-<8位>]]

<!-- 只追加进展轨迹，不删改旧行与人工正文；没有依据不改 status。任务属于 project 指定的项目。 -->
