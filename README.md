<div align="center">

# DSH Obsidian Workspace

**给 DeepSeek Harness 的日常个人工作区：自动留下过程、把 session 归属到逻辑项目、接续任务，再由静默 curator 整理成可追溯的记录、项目状态与承诺。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DSH 0.3.0-rc.5](https://img.shields.io/badge/DSH-0.3.0--rc.5-5B5BD6)](docs/guide/快速上手.md)
[![Status: v0.3.0](https://img.shields.io/badge/status-v0.3.0-22C55E)](docs/design/验证状态.md)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-22C55E.svg)](CONTRIBUTING.md)

[亮点](#核心特性) · [快速开始](#快速开始) · [日常使用](#日常使用) · [工具](#工具速览) · [文档](#文档) · [验证状态](#验证状态)

</div>

> **English TL;DR** — A local-first, Obsidian-based personal workspace for DeepSeek Harness (DSH). A profile-global plugin captures top-level turns into append-only logs, routes each session to a logical project, keeps cross-session tasks in runtime-context, and runs a silent curator to file records, project state and commitments. Stage archives go through an independent author → read-only verifier pipeline; unrouted turns are staged, never silently attributed.

## 为什么是它

和 agent 一起工作时，决定、下一步和承诺很容易散落在几百轮对话里。**DSH Obsidian Workspace 把「和 agent 一起工作」留下来。**

你在任意普通 DSH 工作区照常对话；插件自动摘录每个顶层回合，由 agent 按你的意图把 session 归属到一个逻辑项目，并让候选项目与跨会话任务在每次模型请求前被看见。需要沉淀时，静默 curator 把值得留下的内容归入四个区。用 Obsidian 打开，就是一个可读、可编辑、可链接的 vault。

它不是聊天客户端，不要求你手工维护第二套笔记，也不是黑盒记忆库：**原始摘录自动留下，整理由 keeper 做，判断仍归你。**

## 核心特性

- **四个区，一套权威源**：`记录/`（证据与知识）、`项目/`（当前状态、任务与下一步）、`协作/`（未闭环承诺）、`归档/`（冷存 + 索引）。
- **项目是逻辑实体**：一个 workspace 可以开多个项目，一个项目可以有多个 session；归属通过 `workspace_session_route` 显式 attach/create，未归属回合进入 staging，路由后按原始时间补写。
- **归属可解释**：workspace/path 只作来源提示；每次 attach/create/switch/migrate 都有 reason 与追加型 routing 记录。
- **跨会话任务不丢线**：任务文件 + 会话绑定 + runtime-context 摘要，新会话说“继续 T-…”就能接上。
- **静默 curator**：由 DSH 子代理执行，不打断主对话；只改允许的 Markdown，失败整轮回滚并保留 pending。
- **可信的阶段归档**：失败/超时/违规 fail closed；过期自动归档默认 7 天，后续摘录只作 `laterContext`。
- **DSH Desktop 侧边栏看板**：查看项目、session 与归档状态，并可带理由发起会话归档或项目收尾归档。
- **可选 dsh-mnemon 联动**：工作区 Markdown 与账本才是事实源；没装 mnemon 也能完整工作。

## 快速开始

| 依赖 | 说明 |
| --- | --- |
| DeepSeek Harness | 0.3.0-rc.x；在 Windows 的 0.3.0-rc.5 Desktop 上验证（`engines.dsh: >=0.3.0-rc.1 <0.4.0-0`） |
| Obsidian | 可选；用来浏览 / 编辑 vault |
| Node.js 20+ | 只用于跑插件测试；安装插件不需要 `npm install` 或构建 |

### 1. 获取仓库并用 Obsidian 打开

```bash
git clone https://github.com/Aression/dsh-obsidian-workspace.git
cd dsh-obsidian-workspace
```

Obsidian → **打开文件夹作为仓库** → 选仓库根目录。左侧应正好是四个可见领域目录：`记录`、`项目`、`协作`、`归档`。`.obsidian/` 只含最小配置，没有第三方 Obsidian 插件依赖。

### 2. 安装 profile 级插件

在 DSH 的插件管理 / 本地 bundle 安装入口，指向 `plugin/dsh-workspace-keeper` 的**绝对路径**；或让 DSH 调 `plugin_manager`：`action: "install_bundle"`，`target` 填同一路径。无需 `npm install`。

### 3. 设置 vaultRoot（一次）

在 DSH profile 的 `cordis.patch.yml` 末尾加一条（Windows 通常在 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`）：

```yaml
- id: workspace-keeper
  config:
    vaultRoot: 'D:\devspace\dsh-obsidian-workspace'
```

或设置环境变量 `DSH_WORKSPACE_VAULT=<vault 绝对路径>`。**改完需重启 DSH。** `vaultRoot` 是插件配置；`.dsh-workspace/config.json` 是 vault 自己的行为配置，两者不要混。没有配置时 `workspace_keeper_status` 会返回 `not-configured`。

### 4. 确认并用起来

打开任意一个普通 DSH 工作区（不是 vault 目录），开一个新会话：

1. 调用 `workspace_keeper_status`：应显示 `root`、`plugin.version: 0.3.0`、`projects[]`、`sessions`、`staging`、`migration`、`mnemon` 与 `auto`。DSH Desktop 左侧栏还会出现「项目」入口（工作区看板）。
2. 新会话先看 runtime-context 的「项目路由」候选。明确延续旧项目就说「继续 alpha 的收尾」，agent 会调 `workspace_session_route({action:"attach", projectKey, reason, evidence})`；明确开始新主题就说「新建项目：旅行计划」，agent 会调 `action:"create"`。**未明确前不会仅凭 cwd 自动建档。**
3. 说「整理工作区」→ `workspace_keeper_run`（只整理，不归档）；说「这个会话结束，归档吧」→ `workspace_session_close`；说「项目结束」→ `workspace_project_close`。也可以直接用侧边栏「项目」看板。

> 插件是 profile 全局的：配置 `vaultRoot` 后，**所有普通 DSH 工作区会话**默认都会被跟踪（未归属回合先 staging；内部/vault cwd/排除项除外）。不想跟踪的工作区用 `tracking.excludeWorkspaceIds` / `excludePaths` 排除，或临时关 `capture.enabled`；详见 [安全与隐私](docs/guide/安全与隐私.md)。

已有 v0.2 vault 会在首次载入自动备份并迁移；建议先看 [迁移与回滚](docs/design/归属与路由.md#4-v02--v03-迁移)，或在副本上跑 `node plugin/dsh-workspace-keeper/scripts/migrate.mjs dry-run --root <vault>`。首次配置、配置项与排障见 [快速上手](docs/guide/快速上手.md)。

## 日常使用

- **先归属再干活**：新会话先看「项目路由」。明确延续 → attach 已有项目；确为全新主题 → create。**有歧义先问用户并保持未归属**；不要因为 cwd 相同默认旧项目，也不要在一个 session 混多个项目（推荐新开会话）。
- **照常工作**：已归属 session 的回合会自动摘录到 `记录/日志/<projectKey>/<日期>.md` 与 pending；日志按逻辑项目分目录，不按 DSH Workspace 分目录。
- **任务接上**：说「继续 T-20261219-a1b2」→ 先确认归属，再 `workspace_task_get` → `workspace_task_bind`；新工作说「这是个新任务，叫 …」→ `workspace_task_create`（建任务并绑定当前会话）。新会话不会自动继承旧任务。
- **收尾整理**：说「整理 / 总结 / 收尾」→ `workspace_keeper_run`；只整理当前归属项目，不归档；不要每轮都调。自动触发默认开，不想自动整理可把 `.dsh-workspace/config.json` 的 `triggers.auto` 设为 `false`。
- **会话 / 项目归档**：明确说「这个会话结束，归档吧」→ `workspace_session_close({reason})`；「项目结束 / 收尾归档」→ `workspace_project_close({reason, outcome?})`；或在侧边栏「项目」看板操作（必须填理由）。归档只新增阶段说明与索引，不删原件；原目录移除需你确认。
- **项目只认 README**：`项目/<projectKey>/README.md` 记当前状态与下一步；过程写 `进展.md`，决定写 `决策.md`，承诺进 `协作/`。
- **人工编辑优先**：已有正文不覆盖；冲突标 `status: needs-review`，让用户决定。
- **开工先读小部分**：runtime-context 当前项目提示、最近日志 / 收件箱、归属项目 `README.md`、未关闭任务、`协作/待回应/`；不要通读全库。

## 工具速览

共 11 个 `workspace_*` 工具：路由与状态工具用于确认归属，项目级工具只操作当前会话归属的项目；完整参数、边界与错误见 [工具参考](docs/guide/工具参考.md)。

| 分组 | 工具 | 用途 |
| --- | --- | --- |
| 路由与状态 | `workspace_project_list` · `workspace_session_route` · `workspace_keeper_status` · `workspace_keeper_health` · `workspace_keeper_run` | 看候选项目、显式归属、查看状态与健康、手动整理 |
| 跨会话任务 | `workspace_task_list` · `workspace_task_get` · `workspace_task_bind` · `workspace_task_create` | 列任务、读任务、绑定当前会话、新建任务 |
| 归档 | `workspace_session_close` · `workspace_project_close` | 会话阶段归档、项目收尾归档（只读 verifier 通过才落盘） |

**一轮 curator 里不调用任何 `workspace_*` 工具。** 项目级工具在未归属时返回 `not-routed`，target 不一致返回 `project-mismatch`；显式切换项目仅限用户明确说「切换到项目 B」并留下原话，更推荐新开会话。

## 工作区长什么样

| 目录 | 放什么 | 权威源 |
| --- | --- | --- |
| `记录/` | 自动日志（只读证据）、收件箱、主题知识、附件 | 日志是当时说过什么；主题与收件箱是有来源的事实 |
| `项目/<projectKey>/` | `README.md`、任务、进展、决策、交付物 | `README.md` 是当前状态唯一入口；任务正文在任务文件 |
| `协作/` | `待回应/`、`交接/`、`约定/`，每事项一个文件 | 该事项文件（可带 `owner` / `due`） |
| `归档/` | 阶段归档 v2 说明与 [索引](归档/索引.md) | [归档说明](归档/README.md) |
| `.dsh-workspace/` | 插件配置、模板、运行时账本（默认不入 git） | 模板与配置 |

权威顺序：用户当下明确指示 > 人类在文件里的编辑 > 项目 `README.md` > 主题笔记 > 自动日志。冲突时不要自行裁决，标 `status: needs-review` 并告诉用户。

## 文档

- **使用**：[快速上手](docs/guide/快速上手.md) · [工具参考](docs/guide/工具参考.md) · [安全与隐私](docs/guide/安全与隐私.md)
- **设计**：[设计说明](docs/design/设计说明.md) · [归属与路由](docs/design/归属与路由.md) · [验证状态](docs/design/验证状态.md) · [阶段归档 v2 规则](归档/README.md)
- **计划**：[v0.3 计划](docs/plans/v0.3-plan.md) · [CHANGELOG](CHANGELOG.md)
- **规则与实现**：[AGENTS.md](AGENTS.md) · [curator SKILL](.dsh/skills/workspace-keeper/SKILL.md) · [插件 README](plugin/dsh-workspace-keeper/README.md)
- **完整索引**：[docs/README.md](docs/README.md)

## 验证状态

- 单元测试 **25/25** 通过（`cd plugin/dsh-workspace-keeper && npm run check && npm test`）。
- 真实 DSH 0.3.0-rc.5 Desktop E2E 已通过：看板 API、同源校验、真实会话归档与项目收尾归档、侧边栏看板与归档弹窗校验/取消；真实 vault 切换正常。
- 尚未在真实 Desktop 长会话验证自动 curator/自动触发与真实 7 天过期自动归档；路由首模型 step、mnemon recall 与 Linux/macOS/CI 仍待验证。
- 当前为 **v0.3.0 仓库版本**，尚未创建 Git tag / GitHub Release。

完整矩阵、未验证边界与已知限制见 [验证状态与已知限制](docs/design/验证状态.md)。

## 安全与隐私

- **profile 全局意味着默认记录所有普通 DSH 工作区**：只让想记录的工作区进入，用 `tracking.excludeWorkspaceIds` / `excludePaths`、`capture.excludeSessions` 或 `capture.enabled: false`。
- **摘录范围有限**：只写用户 / 助手文本（默认每条最多 1200 字、单回合 4000 字）与工具名；不写工具输出或推理过程。
- **脱敏是保守兜底，不是保证**：不要把密钥、token、密码、cookie 写进对话或笔记；发现疑似密钥请用 `[REDACTED]`。
- **不删不改原件**：日志只追加；归档只新增说明与索引；看板 API 只在本机同源可用，跨站请求返回 403；公开分享前先审查工作区内容。

完整说明见 [安全与隐私](docs/guide/安全与隐私.md)。

## 路线图

当前版本 v0.3.0 已实现项目归属与路由、阶段归档 v2 与独立 verifier、过期与项目收尾归档、侧边栏看板与看板归档（#1–#8）。下一步是补齐真实桌面长会话自动 curator/自动触发、mnemon recall、Linux/macOS/CI，并确认是否发布 tag / GitHub Release。详见 [v0.3 计划与验收记录](docs/plans/v0.3-plan.md)。

## 贡献

欢迎 Issue、文档修正和 PR。开始之前请读 [CONTRIBUTING.md](CONTRIBUTING.md)；遇到安全问题请先看 [SECURITY.md](SECURITY.md)，不要在公开 issue 暴露细节或真实密钥。

## 许可证

[MIT](LICENSE) © 2026 Aression

## 致谢

感谢 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) 提供插件运行时与子代理/事件接口，[Obsidian](https://obsidian.md/) 提供 Markdown vault 使用体验，以及 `dsh-mnemon` 社区的记忆层工作。本项目不是这些项目的官方项目。
