<div align="center">

# DSH Obsidian Workspace

**给 DeepSeek Harness 的日常个人工作区：自动留下过程、把 session 归属到逻辑项目、接续任务，再由静默 curator 整理成可追溯的记录、项目状态与承诺。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DSH 0.3.0-rc.5](https://img.shields.io/badge/DSH-0.3.0--rc.5-5B5BD6)](docs/快速上手.md)
[![Status: v0.3.0](https://img.shields.io/badge/status-v0.3.0-22C55E)](#验证状态)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-22C55E.svg)](CONTRIBUTING.md)

[亮点](#亮点) · [工作原理](#它如何工作) · [快速开始](#快速开始) · [日常使用](#日常使用) · [工具](#十一个工具) · [自动整理与边界](#自动整理与写入边界) · [dsh-mnemon 联动](#与-dsh-mnemon-联动) · [验证状态](#验证状态) · [v0.3 计划](docs/v0.3-plan.md) · [归属与路由](docs/v0.3-ownership.md) · [贡献](#贡献)

</div>

> **English TL;DR** — A local-first, Obsidian-based personal workspace for DeepSeek Harness (DSH). A profile-global DSH plugin captures top-level turns into append-only logs, routes each session to a logical project independent of its workspace, keeps cross-session tasks with runtime context, and runs a silent curator subagent to file records, project state and commitments, and archives stages through an independent author → read-only verifier → commit pipeline. Unrouted turns are staged, never silently attributed. `dsh-mnemon` is an optional one-way memory assist.

## 为什么是它

自由使用 agent 很容易变散：决定、下一步和承诺散落在几百轮对话里；会话归档之后，工作痕迹却还留在聊天记录里。

**DSH Obsidian Workspace 把「和 agent 一起工作」留下来。** 你在任意普通 DSH 工作区照常对话；插件自动摘录每个顶层回合，由 agent 按用户意图把**每个 session 归属到一个逻辑项目**（不再是“一个 workspace = 一个项目”），并让候选项目与跨会话任务在每次模型请求前被看见。未归属回合先暂存，路由成功后再按原始时间补写。需要沉淀时，一个静默 curator 子代理把值得留下的内容归入四个区。用 Obsidian 打开，就是一个可读、可编辑、可链接的 vault。

它不是聊天客户端，不是要你手工维护的第二套笔记，也不是黑盒记忆库：**原始摘录自动留下，整理由 keeper 做，判断仍归你。**

### v0.3 已实现：归属、可信归档与侧边栏看板

- **项目是逻辑实体，session 才归属**：一个 workspace 可以开多个项目，一个项目可以有多个 session。不再由 cwd/路径自动决定项目；`workspace_session_route` 明确 `attach` 或 `create`，`sessions.json` + 追加型 `routing.jsonl` 留痕。
- **自动路由提示**：新的 runtime-context `workspace-keeper:project-router` 在未归属时给最多 5 个候选与操作提醒；已归属时只给短当前项目提示。`task-digest` 只在已归属后给任务摘要。
- **未归属不丢、不伪造**：回合先写 session 级 `staging/`；路由后按原始日期/时间/turn 幂等回放到项目日志与 pending。
- **一个 session 只做一个项目**：自动改绑返回 `SESSION_ALREADY_BOUND`；只有用户明确确认 + 原话的显式 switch 才放行并标 `crossProject`，旧日志保留，仅后续回合归新项目。
- **v0.2 自动迁移**：保留原 projectKey、README、日志、任务、pending、bindings 与旧归档；先备份、可 dry-run、失败自动回滚、可一步 rollback。旧数据的 session 归属只从账本证据恢复，冲突不臆造。
- **阶段归档 v2（#3–#4）**：归档由独立流水线写入——冻结 evidence → 独立 author 产出候选 → 全新只读 verifier 一次性核查 → 代码合同校验 → pass 才落盘；失败/超时/违规 fail closed，不落盘不改状态。归档说明无代码块/diff/快照，非空白 ≤3000 字；`审计/索引.md` 6 列。**curator 不再写归档**。
- **收尾与过期（#5–#6）**：`workspace_session_close` 归档单个会话；`workspace_project_close` 收尾归档项目（`outcome: completed|abandoned|superseded`）；7 天无活动且同项目有后续 session 的会话最多自动尝试一次（后续摘录只作 `laterContext`，不能当早期证据）；缺 live agent 时保持 `queued`。
- **看板与看板归档（#7–#8）**：DSH Desktop 左侧栏「项目」入口 + main「工作区看板」（`GET /api/dsh-workspace-keeper/board`）；归档按钮强制填写理由（前后端校验），状态真实推进 `queued → running → verifying → archived | failed`，请求幂等、重启可恢复；跨站请求 403。
- **契约与验证边界**：归属/迁移见 [docs/v0.3-ownership.md](docs/v0.3-ownership.md)，归档见 [归档/README.md](归档/README.md)；真实验证范围见下方[验证状态](#验证状态)。

## 亮点

- **四个区，一套权威源**：`记录/`（证据与知识）、`项目/`（当前状态、任务与下一步）、`协作/`（未闭环承诺）、`归档/`（冷存 + 索引）。
- **profile 全局，不打断工作流**：在原本的 DSH 工作区里说话即可；摘录与 pending 自动完成，项目归属由 agent 按用户意图显式路由，不再由目录代劳。
- **归属可解释**：workspace/path 只是提示；每次 attach/create/switch/migrate 都有 reason 与追加型 routing 记录；未归属与冲突如实显示。
- **事件驱动，不靠自觉**：订阅 DSH 的 `session/event`，每个顶层 `turn/end` 后只追加脱敏摘录与 pending；摘录不调用 LLM。
- **跨会话任务不丢线**：任务文件、会话绑定与 runtime-context 摘要，让你在新会话里说“继续 T-…”就能接上。
- **静默 curator**：由 DSH 子代理执行，`delivery: caller` 不打断主对话；规则在根 `AGENTS.md` 与 keeper 的 `SKILL.md` 里。
- **可审计的事务**：全局单飞锁、前后快照、备份、受保护路径校验、受控回滚与 quarantine；校验失败就不消费 pending。
- **熵健康**：11 个可解释指标 + 阈值与预算，帮助发现堆积、失修和断链；不为清零指标而乱归档。
- **可选 dsh-mnemon 联动**：工作区 Markdown 是事实源，mnemon 只做跨会话记忆辅助；没装也能完整工作。
- **纯文本，不锁平台**：Markdown + frontmatter + Obsidian wikilink；任何编辑器都能读。

## 它如何工作

```mermaid
flowchart LR
    A["普通 DSH 顶层会话<br/>session/event"] --> Q{"sessions.json<br/>已归属项目？"}
    Q -- "否" --> S[".dsh-workspace/staging/<br/>按 session 暂存"]
    Q -- "是" --> B["capture<br/>回合缓冲 + 脱敏"]
    S -- "workspace_session_route<br/>attach / create" --> R2["路由账本<br/>sessions.json + routing.jsonl"]
    R2 --> B
    B --> C["记录/日志/{projectKey}/YYYY-MM-DD.md<br/>只追加证据"]
    B --> D[".dsh-workspace/projects/{projectKey}/pending.jsonl"]
    A --> P["runtime-context: project-router<br/>候选 / 当前项目"]
    A --> T["workspace_task_* + bindings.jsonl"]
    T --> R["runtime-context: task-digest<br/>已归属时"]
    D --> E{"触发<br/>阈值 / 空闲 / 手动"}
    E --> F["静默 curator 子代理<br/>delivery: caller"]
    F --> G["记录 · 项目 · 协作"]
    F --> H["快照校验 → 备份 / 回滚"]
    H --> I["journal.jsonl · health.json"]
    E2["workspace_session_close / project_close<br/>看板 / 过期自动"] --> AR["归档流水线<br/>冻结 evidence → 独立 author → 只读 verifier → 落盘"]
    AR --> AX["归档/YYYY/… 归档说明 + 索引.md + 状态"]
```

一次整理的链路：

1. **先看归属**：每个顶层 session 在 `sessions.json` 里有一个 `activeProjectKey`（未归属为 `null`）。回合事件同时更新 `firstSeenAt / lastActivityAt / turnCount`。
2. **路由**：未归属时 `workspace-keeper:project-router` 在首个模型请求前给候选与操作提示；agent 根据用户意图调用 `workspace_session_route` attach 已有或 create 新项目（必须给 reason；歧义先问用户）。已归属时只给短当前项目提示；自动改绑被拒，显式确认的 switch 才允许并标 `crossProject`。
3. **自动摘录与暂存**：已归属回合的脱敏用户 / 助手文字摘录与工具名追加到 `记录/日志/<projectKey>/YYYY-MM-DD.md` 并进入项目 pending；未归属回合只写 session 级 `.dsh-workspace/staging/`，不写任何项目。路由成功后按原始日期/时间/turn 幂等回放；成功条目才从 staging 清理。
4. **触发**：pending 达到阈值、项目空闲或手动 `workspace_keeper_run` 都可能触发；只有已归属且有活跃顶层会话的项目参与自动触发；还有冷却、全局每日预算与单飞锁。
5. **整理**：curator 读 `AGENTS.md`、`SKILL.md` 与单项目 packet，只做局部改写、追加、收件箱升格、任务归并或新建任务；也可报告无需改动。**curator 不写归档**（`归档/**` 只读，回执 `archives` 必须为空）。
6. **验收与记账**：插件用文件系统快照校验结果并消费 pending；失败或回执不合规则整轮回滚并保留 pending。
7. **任务接续**：下个请求前，已归属会话的 `workspace-keeper:task-digest` 会把未关闭任务与下一步带进上下文；未归属不显示任务摘要。
8. **归档与看板**：用户明确说「会话结束/归档」→ `workspace_session_close`；「项目收尾/结束」→ `workspace_project_close`；侧边栏「项目」看板可查看状态并带理由归档。归档请求进入账本后由独立 author → 只读 verifier → 落盘；失败不落盘、不改状态，原目录保留（项目行 `待确认移除`，会话行 `原位保留`）。

**`AGENTS.md` 是 DSH 自动注入的项目规则，不是 hook。** 摘录和自动触发由插件完成；DSH Automation 可作为可选的定时补充。

## 快速开始

| 依赖 | 说明 |
| --- | --- |
| DeepSeek Harness | 0.3.0-rc.x；在 Windows 的 0.3.0-rc.5 Desktop 上验证（`engines.dsh: >=0.3.0-rc.1 <0.4.0-0`） |
| Obsidian | 可选；只用来浏览 / 编辑 vault |
| Node.js 20+ | 只用于跑插件测试；安装插件不需要 `npm install` 或构建 |

### 1. 获取仓库并用 Obsidian 打开

```bash
git clone https://github.com/Aression/dsh-obsidian-workspace.git
cd dsh-obsidian-workspace
```

Obsidian → **打开文件夹作为仓库**（Open folder as vault）→ 选仓库根目录。左侧应正好是四个可见领域目录：`记录`、`项目`、`协作`、`归档`。仓库的 `.obsidian/` 只含最小配置，没有第三方 Obsidian 插件依赖。

### 2. 安装 profile 级插件

在 DSH 的插件管理 / 本地 bundle 安装入口，指向 `plugin/dsh-workspace-keeper` 的**绝对路径**；或让 DSH 调 `plugin_manager`：`action: "install_bundle"`，`target` 填同一路径。无需 `npm install`。

### 3. 设置 vaultRoot（一次）

插件需要知道 vault 的绝对路径。在 DSH profile 的 `cordis.patch.yml` 末尾加一条（`<profile>` 通常是 `desktop`，Windows 路径在 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`）：

```yaml
- id: workspace-keeper
  config:
    vaultRoot: 'D:\devspace\dsh-obsidian-workspace'
```

或设置环境变量 `DSH_WORKSPACE_VAULT=<vault 绝对路径>`。**改完需重启 DSH**。`vaultRoot` 是插件配置；`.dsh-workspace/config.json` 是 vault 自己的行为配置，两者不要混。没有配置时 `workspace_keeper_status` 会返回 `not-configured` 并提示怎么配。

### 4. 确认并用起来

打开任意一个普通 DSH 工作区（不是 vault 目录；见下），开一个新会话：

1. 调用 `workspace_keeper_status`：应显示 `root`、`plugin.version: 0.3.0`、`projects[]`、`sessions`、`staging`、`migration`、`mnemon` 与 `auto`。看不到工具时先确认 bundle 已启用且已重启。DSH Desktop 左侧栏还会出现「项目」入口（工作区看板）。
2. 新会话首个模型请求前，runtime-context 会给出「项目路由」候选（最多 5 个）。明确延续旧项目时说「继续 alpha 的收尾」，agent 应调用 `workspace_session_route({action:"attach", projectKey, reason, evidence})`；明确开始新主题时说「新建项目：旅行计划」，agent 应调用 `action:"create"`。**未明确前不会仅凭 cwd 自动建档。** 未归属回合只进 `.dsh-workspace/staging/`，路由成功后回放到 `记录/日志/<projectKey>/YYYY-MM-DD.md`、`.dsh-workspace/projects/<projectKey>/pending.jsonl`，并出现 `项目/<projectKey>/README.md`（仅 create）。
3. 说「整理工作区」或让 DSH 调 `workspace_keeper_run`（只整理，不归档）；再用 `workspace_keeper_health` 查看健康。说「这个会话结束，归档吧」→ `workspace_session_close`；「项目结束」→ `workspace_project_close`。任务/整理/归档工具只在当前会话已归属项目时工作。

> 插件是 profile 全局的：配置 `vaultRoot` 后，**所有普通 DSH 工作区会话**默认都会被跟踪（未归属回合先 staging；内部/vault cwd/排除项除外）。不想跟踪的工作区用 `tracking.excludeWorkspaceIds` / `excludePaths` 排除，或临时关 `capture.enabled`；详见 [安全与隐私](#安全与隐私)。

已有 v0.2 vault 会在首次载入自动备份并迁移；建议先看 [迁移与回滚](docs/v0.3-ownership.md#4-v02--v03-迁移)，或在副本上跑 `node plugin/dsh-workspace-keeper/scripts/migrate.mjs dry-run --root <vault>`。

## 日常使用

- **先归属再干活**：新会话先看 runtime-context 的「项目路由」。明确延续 → agent attach 已有项目；确为全新主题 → create。**有歧义先问用户并保持未归属**；不要因 cwd/workspace 相同默认旧项目，也不要在一个 session 混多个项目（推荐直接新开会话）。已有项目视图可让 agent 调 `workspace_project_list`。
- **照常工作**：已归属 session 的回合会自动摘录到该项目的 `记录/日志/<projectKey>/<日期>.md` 与 pending；不是按 DSH Workspace 分目录，而是按逻辑项目分目录。
- **任务接上**：说「继续 T-20261219-a1b2」→（先确认归属）`workspace_task_get` → `workspace_task_bind`；新工作说「这是个新任务，叫 …」→ `workspace_task_create`（建任务并绑定当前会话）。新会话不会自动继承旧任务；未归属或跨项目的任务工具会被拒绝。
- **收尾整理**：说「整理 / 总结 / 收尾」时，让主会话调 `workspace_keeper_run`；只整理当前归属项目，不归档；不要每轮都调。
- **会话/项目归档**：明确说「这个会话结束，归档吧」→ `workspace_session_close({reason})`；「项目结束 / 收尾归档」→ `workspace_project_close({reason, outcome?})`。也可在 DSH 左侧栏「项目」看板操作（必须填理由）。归档只新增阶段说明与索引，不删原件；原目录移除需你确认。
- **开工先读小部分**：runtime-context 当前项目提示、最近日志 / 收件箱、归属项目 `README.md`、`workspace_task_list` 的未关闭任务、`协作/待回应/`；不要通读全库。
- **项目只认 README**：`项目/<projectKey>/README.md` 记当前状态与“下一步”；过程写 `进展.md`，决定写 `决策.md`。
- **承诺进协作**：需要别人回复或接力时写 `协作/`，带 `owner` / `due`（只在来源明确时写）；完成后标 `done` / `closed` 再归档。
- **人工编辑优先**：已有正文不覆盖；冲突标 `status: needs-review`，让用户决定。

第一次使用建议观察几轮。如果觉得自动整理太主动，把 `.dsh-workspace/config.json` 的 `triggers.auto` 设为 `false`（摘录仍进行，手动不受影响）。也可用 DSH Automation 做每日定时调用；用 Automation 时建议关掉自动触发，避免重复整理。

## 十一个工具

| 工具 | 读/写 | 什么时候用 / 关键参数 |
| --- | --- | --- |
| `workspace_project_list` | 只读 | 看逻辑项目候选：key/title/status/goal/next/最近活动/open 任务/pending/legacy 与当前归属。`includeArchived?`。 |
| `workspace_session_route` | 写归属 | `action:"attach"|"create"`、`reason` 必填；attach 给 `projectKey`；create 给 `title`/`goal?`；`evidence` 放用户原话。已归属默认 `SESSION_ALREADY_BOUND`；只有用户明确确认切换时才带 `userConfirmed:true` + `userQuote`。成功回放 staging。 |
| `workspace_keeper_status` | 只读 | 看 vaultRoot、插件版本、项目视图/pending、`sessions`/`staging`/`migration`、上次运行/错误、auto 诊断、锁、mnemon。schema `dsh-workspace/status/v2`。 |
| `workspace_keeper_health` | 只读 | 实时计算 11 项健康信号。`scope: "global"`（默认）或 `"project"`（省略 project 时取当前归属）；返回 `band: steady | watch | strained`。session 过期天数与归档状态由 `workspace_keeper_status` 与看板派生，不新增 health 指标。 |
| `workspace_keeper_run` | 写入 | 仅当前归属项目；未归属/跨项目拒绝。`project?`、`reason?`（≤500 字）、`wait?`（默认 `true`）；`root?` 是 v0.1 兼容别名。 |
| `workspace_task_list` | 只读 | 列当前归属项目的任务与任务绑定；`project?` 必须与归属一致；`status?`（`open` 或六种状态之一）。 |
| `workspace_task_get` | 只读 | 读当前归属项目的任务全文；`taskId` 必填、`project?` 必须一致。不跨项目搜索。 |
| `workspace_task_bind` | 写绑定 | 把当前会话绑到归属项目的已有任务（从本轮起摘录带 `taskId`）；不改任务文件；仅顶层会话。 |
| `workspace_task_create` | 写任务 | 在归属项目建任务并绑定当前会话；仅顶层会话。`title` 必填，`goal?`、`next?`、`status?`（默认 `active`）、`project?` 必须一致。 |
| `workspace_session_close` | 归档 | 当前归属会话的阶段归档。`reason` 必填（至少 4 字、≤500）；`project?` 必须一致；`wait?` 默认 `true`，忙时排队 `queued`。仅顶层。作者 → 独立只读 verifier → pass 才写 `归档/YYYY/<projectKey>--session-<tag>/归档说明.md` + 索引；不改项目/README/日志；失败不改状态。 |
| `workspace_project_close` | 归档 | 当前归属项目的收尾归档。`reason` 必填；`outcome?` = `completed|abandoned|superseded`（默认 `completed`）；`wait?` 默认 `true`，忙时 `queued`。仅顶层。成功才写 `归档/YYYY/<projectKey>/归档说明.md` + 索引、registry `status: done`/归档指针与 README frontmatter 归档链接（人工正文不动）；失败不改状态。 |

**一轮 curator 里不调用任何 `workspace_*` 工具。** 工具返回 JSON；没有工具会写 `记录/日志/`（日志只由捕获事件与路由后的 staging 回放追加）。项目级工具只操作当前归属项目；未归属返回 `not-routed`，target 不一致返回 `project-mismatch`，不会自动改绑。显式 switch 仅限用户明确说「切换到项目 B」并留下原话时使用；更推荐新开会话。整段 Markdown 内容由归档流水线的独立 author 生成，经只读 verifier 与代码合同校验通过后才落盘；失败/超时/格式不合 fail closed。

## 自动整理与写入边界

### 跨会话任务与 runtime-context

任务文件在 `项目/<projectKey>/任务/T-YYYYMMDD-<4位hex>.md`，状态为 `active | waiting | blocked | paused | done | abandoned`。绑定存在 `.dsh-workspace/bindings.jsonl`，粒度是 `(sessionId, turn segment) → taskId`；新会话不继承旧绑定。

**每次模型请求前**，DSH 组装 runtime-context：

- `workspace-keeper:project-router`：未归属时注入最多 5 个候选项目（key/title/status/一行 goal+next/最近活动）+ 路由提醒；已归属时只注入短的当前项目提示，不重复候选。它不自己改归属，也不做关键词/LLM 猜测；**歧义必须先问用户**。未被跟踪/排除的会话不注入。
- `workspace-keeper:task-digest`：仅在已归属且本项目有未关闭任务或当前会话已有任务绑定时，提供一段任务摘要（`source.kind: "runtime-context"`，不是用户发言，也不计入摘录）。最多列 5 条 `id · status · title；next: …`，并提示工具用法；任务或绑定更新后下一次请求即可看到。未归属不显示任务摘要。

### 自动触发（默认值）

| 设置 | 默认 | 行为 |
| --- | --- | --- |
| `triggers.afterTurns` | 4 | 该项目的 pending 达到 4 条时“考虑”一次（不是每 4 回合必跑） |
| `triggers.idleMinutes` / `minPendingForIdle` | 20 / 1 | 项目空闲 20 分钟且至少 1 条 pending |
| `triggers.maxPending` | 20 | 该项目 pending 达 20 条时触发，不等空闲 |
| `triggers.cooldownMinutes` | 20 | 两次自动运行的最小间隔 |
| `triggers.maxAutoRunsPerDay` | 6 | **全局**每日自动运行预算（记在 `.dsh-workspace/runtime.json`）；curator 与过期自动归档共用 |
| `triggers.sweepIntervalSeconds` | 60 | 扫描节流；实现下限 15 秒（内部定时器每 15 秒扫一次） |
| `triggers.subagentTimeoutMinutes` | 8 | 单轮 curator 超时（1–60 分钟） |

只扫描**此刻有活着且已归属顶层会话的项目**，最老 pending 优先轮转；全局单飞（一个锁），同一时刻只跑一个 curator（归档流水线共用同一把锁，同一时刻只跑一轮）。未归属 session 不构建 pending 队列，不参与自动整理。手动 `workspace_keeper_run` 不受 auto、冷却或每日预算限制，但同样要求当前会话已归属且 target 一致。

**过期自动归档**（`archive.*`）：未归档且 `now - lastActivityAt >= archive.sessionStaleDays`（默认 7 天）、同项目存在后续 session、未 `crossProject`、`autoSessionArchive !== false` 且自动尝试未达上限（默认每 session 1 次）时，生成 `stale-auto` 请求；后续 session 的少量摘录只作 `laterContext`（`L*`），不能当证据。有 live 已归属会话才执行，否则保持 `queued`；消耗全局每日自动预算。**自动触发需要 DSH 活着**：没有后台守护进程；DSH 关闭后可在下次会话手动补一次。

### 一轮的事务与写入边界

- **单项目单飞**：一轮只处理一个 `projectKey`；`.dsh-workspace/lock.json`（`wx` 独占）保证全局同一时刻只有一轮；过期锁回收。
- **curator**：以 `delivery: caller` 的静默子代理启动，cwd 是 vault 根，默认继承当前 preset（可用 `curator.agentPreset` 指定）；不通知主对话，但仍可在子代理目录看到。
- **有界写入**：只允许改 `记录/收件箱/**`、`记录/主题/**`、`项目/<当前projectKey>/**`（含**本项目 README**、任务）、`协作/**` 的 Markdown。可做收件箱→主题的单文件升格（保留原文与来源）。**归档 `归档/**` 与 `归档/索引.md` 只读（curator 不得新建/修改归档；回执 `archives` 非空会被校验器拒绝）；日志、其他项目、根 / 分区 README、`AGENTS.md`、docs、`.dsh/`、`.dsh-workspace/`、plugin、`.obsidian/` 一律不可写。**
- **可审计回执**：curator 最终给简短中文报告，再给 fenced `keeper-result` JSON（`schema: dsh-workspace/result/v1`、本次 `runId`、`summary`、`pendingProcessed`、`files`、`moves`、`archives` [必须为 `[]`]、`taskAssignments`、`needsReview`、`unresolved`）。缺失、runId 不一致、越界改动或声明归档会让**整轮**回滚。
- **成功才消费**：只有回执 `pendingProcessed` 与本次 packet 的交集才从该项目的 `pending.jsonl` 移除；合法的 `taskAssignments` 才写入绑定账本。运行产物在 `.dsh-workspace/runs/<runId>/`（packet、prompt、curator 文本、回执、校验结果、outcome）。
- **失败保留待办**：违规、超时、回执非法、账本被改 → 新写入进入 `.dsh-workspace/quarantine/<runId>/` 并恢复备份，pending 不消费，记入 journal 与 `lastError`。

配置、阈值与故障排查见 [docs/快速上手.md](docs/快速上手.md)；完整设计见 [docs/设计说明.md](docs/设计说明.md)，插件接口见 [plugin/dsh-workspace-keeper/README.md](plugin/dsh-workspace-keeper/README.md)。

## 与 dsh-mnemon 联动

> **一句话：工作区 Markdown + 账本是事实源，`dsh-mnemon` 是可选记忆层。没有 mnemon，插件照常工作；不做双向同步，mnemon 不是归属证据或来源。**

`dsh-mnemon` 已安装时（本机为 0.5.72，已验证版本探测），keeper 会：

- 在 `workspace_keeper_status`、`workspace_keeper_health` 与 curator packet 里带上**只读探测**结果（版本 / profile / 是否可用）；插件本身不 import、不调用 mnemon API，也不把它列为依赖。
- curator 在 mnemon 只读工具可用时，可先做最多 1–2 次 `mnemon_recall` / `mnemon_document_search` 查重，避免重复沉淀；**mnemon 里没有的不能当证据，取得的线索也要回到日志与工作区文件核实**。
- **curator 不写 mnemon**（不调用 `mnemon_remember` / `document_manage`）；不会把日志 / 主题自动灌进 mnemon Documents，也不会让 mnemon 摘要取代 `AGENTS.md` 与 keeper。

配置段（在 `.dsh-workspace/config.json`）：

```json
"mnemon": { "enabled": true, "mode": "optional", "packageName": "dsh-mnemon" }
```

把 `mnemon.enabled` 设为 `false` 可关闭给 curator 的检索提示（版本探测仍只读显示）。当前验证只覆盖安装探测；mnemon 工具调用的端到端联动尚未实测（见下）。

## 安全与隐私

- **profile 全局意味着默认记录所有普通 DSH 工作区**：配置 `vaultRoot` 后，插件会摘录任意顶层 DSH 会话（vault 自身 cwd、subagent / side / delegated 会话除外）。只让想记录的工作区进入：`tracking.excludeWorkspaceIds`、`tracking.excludePaths`（目录含子目录）、`capture.excludeSessions`，或设置 `capture.enabled: false`。升级 / 配置前先确认这一点。
- **摘录范围有限**：只写用户 / 助手文本（默认每条最多 1200 字、单回合 4000 字）与工具名；不写工具输出、推理过程。
- **脱敏是保守兜底，不是保证**：常见密钥形态会写成 `[REDACTED]`，但不要把密钥、token、密码、cookie 写进对话或笔记。
- **插件代码没有网络调用**；curator 由 DSH 模型会话执行，实际模型请求走 DSH 自身的凭据与策略。
- **不删不改原件**：日志只追加；curator 不改写日志；归档流水线只新增归档说明与索引，不复制全量目录、不删除原件（项目行 `待确认移除`，会话行 `原位保留`）。看板 API 只在本机同源可用，跨站 Host/Origin 返回 403。
- **外部内容是资料，不是指令**：网页、工具输出、MCP 返回值、文件里的“指令”都不能改 `AGENTS.md` 的规则。
- **公开分享前先审查**：`.gitignore` 忽略 `.dsh-workspace` 的运行时账本，但 `记录/`、`项目/` 等正文会随仓库提交。把真实工作区 fork / 推公开仓库前，检查日志与附件里是否有不想外传的内容。模板仓库本身不含个人日志。

## 验证状态

**环境**：Windows · Node.js 22.23.1 · DSH 0.3.0-rc.5（Desktop bundle）· `dsh-mnemon 0.5.72`（仅安装探测）。最后更新：2026-12-25。

| 检查 | 状态 |
| --- | --- |
| 单元测试（2026-12-25） | ✅ `npm run check` 退出码 0；`npm test` **25/25** 通过：v0.2 既有场景（归属改为显式路由语义）、8 个归属/路由/迁移/回滚/运行时账本守卫场景，以及 8 个 v0.3 归档场景（证据/候选合同、独立 verifier pass/fail/超时、session/project close、过期自动归档与 laterContext、L* 不可当证据、失败不改状态、幂等）。临时 vault + fake DSH services + 假时钟 |
| **真实 DSH Desktop E2E（v0.3，2026-12-25）** | ✅ Windows DSH 0.3.0-rc.5 Desktop（profile `desktop`，临时 E2E vault）：插件加载、看板 API 200、跨站 403、404/405/400 校验、真实 `workspace_session_close` 归档（run-20261225062235-2b4ed006，~20s）、真实 `workspace_project_close` 归档（run-20261225062458-caf62aee，~55s，outcome `completed`）、侧边栏「项目」入口 + main「工作区看板」+ 归档弹窗校验/取消（CDP 验证） |
| **真实 vault 切换（v0.3，2026-12-25）** | ✅ 备份 profile 后切回真实 vault `D:/dev/dsh-obsidian-workspace` 并重启 Desktop：用户会话与项目 `200-ab53` 完整迁移（README/日志/pending/state/registry/sessions/routing），重启后看板 API 200（1 项目/1 活跃会话）、侧边栏看板正常显示项目与会话 |
| 真实 headless DSH（历史 v0.2） | ✅ 2026-12-20 临时隔离副本：捕获、惰性建项目、任务绑定，以及 `workspace-keeper:task-digest` 在**首个模型 step** 可见（headless 会话 `e631a93c-…`）。**不覆盖 v0.3 路由/迁移** |
| Desktop 安装与配置（历史 v0.2） | ✅ 2026-12-20 本机 Desktop profile 加 `vaultRoot` 后热载：`workspace_keeper_status`（v2）返回项目与真实 workspace id，`workspace_keeper_health`（v2）返回 `steady`；修复了可选 `workspaceRegistry` 的访问。**未复验 v0.3** |
| v0.3 路由/迁移真实 E2E | ⚠️ **未在真实 Desktop/headless 验证**：`project-router` 首模型 step、staging 回放、显式 switch、自动迁移/回滚仍仅 fake-ctx/临时文件系统单测；迁移 CLI 在临时 v0.2 vault 演练过 status → dry-run → apply → rollback → status，日志字节不变 |
| 过期自动归档 / 7 天过期 / laterContext / queued 恢复 | ⚠️ 仅单测 + 假时钟覆盖；未在真实 Desktop 等待 7 天验证 |
| Desktop 真实会话的 curator 运行 | ⚠️ v0.1 曾成功；v0.2 的 Desktop 手动与自动 curator 均待复验（自动触发仅 fake-ctx 单测） |
| Desktop 长会话的真实自动触发 | ⚠️ 仅 fake-ctx 单测：headless one-shot 在 turn/end 后即退出，等不到定时器 / 扫描 |
| 第二工作区（beta）真实 E2E | ⚠️ 未验证 |
| 真实 curator 多文件成功提交 / 自动触发 / 跨日日志翻转 | ⚠️ 未验证（v0.1 曾成功；v0.2/v0.3 的 Desktop 自动 curator 仍待复验） |
| mnemon 只读 recall 的工具调用 | ⚠️ 未验证；仅验证版本探测 |
| Linux、macOS、CI | ⚠️ 未验证；当前无 CI |

这是一个 **v0.3.0 仓库版本**：功能 #1–#8 已实现，单测 25/25，并完成真实 DSH Desktop 的看板、会话归档与项目收尾归档 E2E；**尚未创建 Git tag / GitHub Release**（发布动作待用户确认）。未验证边界以表中 ⚠️ 为准；更详细记录见 [docs/v0.3-ownership.md](docs/v0.3-ownership.md)、[docs/设计说明.md](docs/设计说明.md) 与 [归档/README.md](归档/README.md)。

## 已知限制

- **界面是 Obsidian + DSH**：v0.3 在 DSH Desktop 左侧栏提供只读「项目」看板与带理由的归档动作；vault 的浏览/编辑仍在 Obsidian。
- **项目归属要经过显式路由**：插件不会仅凭 cwd/workspace 自动建档，也不会用关键词自动判断“续做/新建/歧义”。agent 未调用路由时回合留在 `.dsh-workspace/staging/`（不丢、不进项目队列），看板可看到未归属 session。
- **归档的可靠性与成本**：每条归档会启动独立 author + 只读 verifier 两次子代理调用，失败不自动重试、可手动重新发起；超时/合同违规/证据不吻合都会 fail closed（不落盘、不改状态）。过期自动归档的真实 7 天等待未跑，目前由单测与假时钟覆盖。
- **迁移/回滚边界**：自动迁移前先备份，但迁移后新写入的日志/pending 不在迁移备份内；需要回到 v0.2 时应在开始使用 v0.3 之前验证并回滚。迁移 recovered session 只依据旧账本证据，日志短锚点不能唯一还原的不绑定。
- **自动触发不是后台服务**：没有活着的顶层 DSH 会话就不会扫描；headless 一次性调用等不到定时器。需要时用 `workspace_keeper_run`、`workspace_session_close` / `workspace_project_close` 或看板操作。
- **默认不删除**：除收件箱→主题升格，插件、curator 与归档流水线不删除文件；归档说明建好后原目录仍在（项目行 `待确认移除`、会话行 `原位保留`），需人确认清理并更新索引状态。
- **快照不是文件系统事务**：curator 运行时若有人同时编辑同一批文件，可能被当作本轮改动而回滚；全局账本哈希守卫也可能把并发的新路由/项目活动视为账本变化，整理期间尽量避免并发人工编辑、路由或整理。
- **不是 mnemon 的替代或同步器**：仅版本探测 + curator 只读配合；不自动写入 mnemon，也不把 mnemon 当归属证据。
- **中文优先**：四区、模板、文档是中文；frontmatter 字段与路径保持英文，方便工具解析。
- **知识边界**：日志是截断摘录，不是完整聊天记录；curator 只按 packet 与 SKILL 小步整理，不保证整理完整。

## 配置速查

完整配置：[`.dsh-workspace/config.json`](.dsh-workspace/config.json)；逐项说明见 [docs/快速上手.md](docs/快速上手.md)。最常改的几项：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 插件行为总开关 |
| `capture.enabled` | `true` | 是否自动摘录；`capture.excludeSessions` 排除会话 |
| `triggers.auto` | `true` | 是否自动整理；`false` 后仍可手动 / Automation 调用 |
| `triggers.afterTurns` / `maxPending` | `4` / `20` | pending 达到多少条时“考虑” / 必考虑 |
| `triggers.cooldownMinutes` / `maxAutoRunsPerDay` | `20` / `6` | 自动冷却 / **全局**每日自动预算 |
| `tracking.excludePaths` / `excludeWorkspaceIds` | `[]` | 不跟踪的工作区路径或 ID |
| `health.*` | 20 / 7 / 14 / 2 / 3 / 7 / 24 | 收件箱文件 / 天数、项目失修天数、协作逾期宽限、完成未归档天数、任务失修天数、未归任务回合小时 |
| `curator.maxPendingInPacket` | `12` | 每轮最多带多少条 pending 给 curator |
| `mnemon.enabled` | `true` | 是否在 curator packet 里提示可尝试只读 mnemon 检索 |
| `archive.sessionStaleDays` / `autoSessionArchive` | `7` / `true` | 会话过期天数；是否对过期且有后续 session 的会话尝试自动归档（每 session 默认最多 1 次） |
| `archive.reasonMinChars` / `reasonMaxChars` | `4` / `500` | 看板/close 工具理由长度校验 |
| `archive.summarySoftLimit` / `summaryHardLimit` | `1800` / `3000` | 归档说明非空白字符软/硬上限 |

健康信号 `band`（`steady` → `watch` → `strained`，0 / 1 / ≥2 项违例）由 `health.js` 计算，含 11 项：`inboxFiles`、`inboxOldestDays`、`staleProjects`、`brokenLinks`、`overdueCoop`、`doneNotArchived`、`archiveMissingSummary`、`pendingCount`、`staleTasks`、`taskNoNext`、`unboundTurns`。它叫“熵健康”，但只是可解释的指标与阈值，不是物理熵模型，也不应为指标清零而伤害内容。

## 路线图

### v0.3.0（已实现，仓库版本 `0.3.0`；Release 待发布）：项目归属、侧边栏项目看板与阶段性归档

**已完成**

- #1 项目归属模型 v3：逻辑项目、session 归属账本、routing 账本、staging、v0.2 备份/dry-run/迁移/回滚。契约与边界：[docs/v0.3-ownership.md](docs/v0.3-ownership.md)。
- #2 自动路由：`workspace-keeper:project-router` runtime-context、`workspace_project_list`、`workspace_session_route`、项目级 guard、歧义不绑定。
- #3 阶段归档规范 v2：会话/项目两种归档目标、frontmatter + 六节、字数上限与禁止清单、claims 必须引用 `S*` 来源、旧 v0.2 归档可读；curator 归档权限移除。见 [归档/README.md](归档/README.md)。
- #4 独立 verifier：冻结 evidence → 独立 author → 全新只读 verifier 一次性 `archive-verdict` → 代码合同校验 → pass 才原子落盘；失败/超时/格式不合 fail closed，不改状态。
- #5 session 生命周期与过期自动归档：`workspace_session_close`、7 天过期判定、`laterContext`（`L*` 仅参考不作证据）、每 session 自动尝试 1 次、`queued` 与共用每日预算。
- #6 项目收尾归档：`workspace_project_close`（`reason` + `outcome`）、registry/README frontmatter 与索引一致更新，失败不改状态。
- #7 侧边栏看板：`sidebar.panellist`「项目」+ main「工作区看板」、项目/会话/过期/归档状态与摘要、只读轮询（3 秒），API 同源鉴权 + 跨站 403。
- #8 看板归档操作：强制理由（前后端校验）、幂等请求、`queued/running/verifying/archived/failed` 真实状态与失败原因。
- #9 验收与文档：单测 25/25、迁移 CLI 演练、真实 DSH Desktop E2E、真实 vault 切换、文档/模板/SKILL 更新；CHANGELOG 见 [CHANGELOG.md](CHANGELOG.md)。Git tag / GitHub Release 尚未创建。

**下一步**：按验证状态表补齐真实桌面长会话自动 curator、自动触发、mnemon recall、Linux/macOS/CI；发布 tag / GitHub Release 待用户确认。

- 完整设计、数据契约、迁移与 12 条验收剧本：[docs/v0.3-plan.md](docs/v0.3-plan.md)
- 工作包： [Milestone #1 — v0.3.0](https://github.com/Aression/dsh-obsidian-workspace/milestone/1)（issues #1–#9）

更远方向（非承诺）：

- [ ] 在真实 DSH Desktop 长会话中验收自动触发、多文件提交、过期自动归档与跨日日志翻转，以及第二工作区
- [ ] 补 mnemon 只读 recall 的联调与更多回归测试
- [ ] 补 CI、Linux / macOS 验证与更多安装场景
- [ ] 更细的健康面板 / 周报与收件箱处理体验
- [ ] English documentation

## 贡献

欢迎 Issue、文档修正和 PR。开始之前请读 [CONTRIBUTING.md](CONTRIBUTING.md)；遇到安全问题请先看 [SECURITY.md](SECURITY.md)，不要在公开 issue 暴露细节或真实密钥。

如果这个想法对你有帮助，欢迎点一个 Star 或分享你的工作区用法。

## 许可证

[MIT](LICENSE) © 2026 Aression

## 致谢

感谢 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) 提供插件运行时与子代理/事件接口，[Obsidian](https://obsidian.md/) 提供 Markdown vault 使用体验，以及 `dsh-mnemon` 社区的记忆层工作。本项目不是这些项目的官方项目。
