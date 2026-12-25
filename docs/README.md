# 文档地图

本目录放项目级文档；vault 内的领域规则（如 [归档/README.md](../归档/README.md)）和给 DSH / curator 的规则（[AGENTS.md](../AGENTS.md)、[SKILL.md](../.dsh/skills/workspace-keeper/SKILL.md)）留在原位置。

## 使用指南 · `guide/`

面向使用者和日常操作。

| 文档 | 内容 |
| --- | --- |
| [快速上手](guide/快速上手.md) | 第一次配置、一天的使用节奏、session 归属、触发与排障、配置示例、常见问题 |
| [工具参考](guide/工具参考.md) | 11 个 `workspace_*` 工具的完整参数、读写边界、常见错误 |
| [安全与隐私](guide/安全与隐私.md) | profile 全局跟踪的范围、摘录限制、脱敏、分享前审查 |

## 设计与契约 · `design/`

面向想理解原理、排查异常或修改规则的人。

| 文档 | 内容 |
| --- | --- |
| [设计说明](design/设计说明.md) | 分工、数据流、四区权威源、自动摘录、健康信号、账本与失败恢复、信任边界 |
| [归属与路由](design/归属与路由.md) | v0.3 项目归属模型、session/routing 账本、staging、项目级守卫、v0.2 迁移与回滚 |
| [验证状态](design/验证状态.md) | 单测与真实环境验证矩阵、未验证边界、已知限制 |
| [归档/README.md](../归档/README.md) | vault 内阶段归档 v2 的权威规则：目标路径、frontmatter、独立 verifier、索引与原位置状态 |

## 计划 · `plans/`

| 文档 | 内容 |
| --- | --- |
| [v0.3 计划](plans/v0.3-plan.md) | v0.3 的原始目标、不变量、数据契约、验收剧本结果与风险 |

历史发布记录见 [CHANGELOG.md](../CHANGELOG.md)。

## 规则与实现

| 文档 | 内容 |
| --- | --- |
| [README.md](../README.md) | 项目介绍、快速开始与文档入口 |
| [AGENTS.md](../AGENTS.md) | 给 DSH 主会话的 vault 规则（不是 hook） |
| [SKILL.md](../.dsh/skills/workspace-keeper/SKILL.md) | 静默 curator 的整理手册 |
| [插件 README](../plugin/dsh-workspace-keeper/README.md) | 插件接口、实现细节、配置、测试与迁移 CLI |
| [归档规则](../归档/README.md) | 阶段归档 v2 契约 |
| [CONTRIBUTING.md](../CONTRIBUTING.md) | 贡献流程与仓库协作约定 |
