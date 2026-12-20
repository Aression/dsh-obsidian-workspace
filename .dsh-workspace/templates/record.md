---
# type 固定为 record（收件箱条目与主题笔记共用本模板）
type: record
# status：inbox 待整理（收件箱）| active 已沉淀为主题 | needs-review 有歧义，待人工确认
status: inbox
created: <YYYY-MM-DD>
updated: <YYYY-MM-DD>
# summary：一句话说明这条记录是什么，不要留空
summary: <一句话说明这条记录是什么>
# source：必填，相对 wikilink 指到证据；多个来源写成 YAML 列表（每行  - "[[...]]"）
# 日志在 记录/日志/<projectKey>/YYYY-MM-DD.md；小节标题以 pending.link 为准（含 sess- 短标签）
source: "[[记录/日志/<projectKey>/<YYYY-MM-DD>#HH:MM · turn <N> · sess-<8位>]]"
---

# <标题>

<两三句话写清事实或问题。只写来源里有的；不确定就直说。>

## 要点

- <要点>

## 来源

- <与 frontmatter 中的 source 一致的 wikilink；指向日志时写到小节标题>

## 更新记录

- <YYYY-MM-DD>：<新建，或追加了什么。追加时不要改上面的原文；收件箱条目可删掉本节>
