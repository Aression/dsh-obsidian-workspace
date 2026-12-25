---
# v0.3 阶段归档 v2 参考模板。归档说明实际由 dsh-workspace-keeper 的
# 作者 → 独立 verifier → 落盘流水线按候选与冻结 evidence 生成；
# curator 不得创建或修改 归档/**。本文件只说明字段与正文结构。
type: archive
scope: session
project: <projectKey>
session: "<sessionId>"            # 仅 scope: session；project 归档删去此行
status: archived
archived_at: <ISO 时间或 YYYY-MM-DD>
summary: "<一句话摘要>"
source:                           # 至少 1 条有效 S* 来源对应的 wikilink
  - "[[记录/日志/<projectKey>/<YYYY-MM-DD>#HH:MM · turn <N> · sess-<8位>]]"
original_path: "记录/日志/<projectKey>/<YYYY-MM-DD>.md#HH:MM · turn <N> · sess-<8位>"
trigger: conversation             # conversation | sidebar | stale-auto
reason: "<归档理由>"
# outcome: completed              # 仅 scope: project（completed | abandoned | superseded）
verified_run: run-<YYYYMMDDHHMMSS>-<hex>
---

# 归档：<项目名> · 会话 <sessionTag>（project 归档：<项目名>）

<!-- 正文建议六节；## 结果 与 ## 依据 是硬性必需。非空白字符 ≤ 3000（软限 1800）；
     禁止 fenced code block、diff、命令日志与 frontmatter；不写逐文件清单。 -->

## 阶段与目标

<这一阶段要解决的问题 / 目标。>

## 结果

<阶段结果、结论与状态；未完成时如实写。每条结论应能对应到候选 claims。>

## 关键决定

- <YYYY-MM-DD 的决定与原因。>

## 交付物与入口

- [[项目/<projectKey>/README|项目 README]] — <为什么是入口 / 当前状态>
- <真实存在的交付物 wikilink>

## 未闭环与下一步

- <未解决的问题 / 后续 session 是否推翻或取代本阶段结论>

## 依据

- [[记录/日志/<projectKey>/<YYYY-MM-DD>#HH:MM · turn <N> · sess-<8位>]]

<!-- 取消归档（人工、用户明确指示时）：
     在本文件追加 "## 取消归档"（日期、原因、去向），status 改为 restored，
     恢复原位置，并在 归档/索引.md 把该行原位置状态改为 已恢复。原因必填。 -->
