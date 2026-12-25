# dsh-workspace-keeper

`dsh-workspace-keeper` 是 [DSH Obsidian Workspace](../../README.md) 的薄 DSH 宿主插件。它是 **DSH profile 全局插件**：跟踪普通 DSH 顶层会话，把每个回合摘录到 vault 的 `记录/日志/<projectKey>/`，维护逻辑项目、会话归属与跨会话任务，经 runtime-context 提供路由候选与任务摘要，并在合适时机调起静默 curator 子代理。**内容判断不在插件里，而在 `.dsh/skills/workspace-keeper/SKILL.md` 与 curator 会话里。**

> 当前版本 **0.3.0**（已发布 GitHub Release / tag `v0.3.0`）：已实现 v0.3 #1–#8——[归属与路由](../../docs/design/归属与路由.md)、[阶段归档 v2 与独立 verifier](../../归档/README.md)、过期自动归档、项目收尾归档、侧边栏看板与看板归档；文档与验收见 [CHANGELOG.md](../../CHANGELOG.md)。

## v0.3 变化速览

- **项目独立于 DSH Workspace**：一个 workspace 可以有多个项目，一个项目可以有多个 session。`projectKey` 不再由 cwd/路径派生；新建用 `workspace_session_route({action:"create", ...})`，`workspace/path` 只作来源提示与跟踪排除依据。
- **session 归属账本**：`.dsh-workspace/sessions.json` 记录每个顶层 session 的 `activeProjectKey / firstSeenAt / lastActivityAt / turnCount / status / routing / crossProject / archive 占位`；每次归属决定追加到 `.dsh-workspace/routing.jsonl`。与 v0.2 的任务绑定 `bindings.jsonl` 分离。
- **一个 session 同一时刻只归属一个项目**：已归属再绑别的项目默认 `SESSION_ALREADY_BOUND`（`status: "session-already-bound"`）。只有 `userConfirmed:true` + 非空 `userQuote` 才记录显式 switch；session 标 `crossProject`，旧项目日志保留，新回合归新项目。
- **未归属回合不丢**：未路由时 turn/end 只写 `.dsh-workspace/staging/`（session 级）；路由成功后按原始 `localDay / localTime / turn` 幂等回放到项目日志与 pending，保留原锚点，成功后才清理 staging。
- **自动路由提示**：新增 runtime-context `workspace-keeper:project-router`（order 290）。未归属时给最多 5 个候选（key/title/status/一行 goal+next/最近活动）与 attach/create 提示；已归属时只给短当前项目提示，不重复候选。`workspace-keeper:task-digest` 仅在已归属时给任务摘要。
- **工具共 11 个**：新增 `workspace_project_list`、`workspace_session_route`、`workspace_session_close`、`workspace_project_close`。任务/整理/归档工具以 session 归属为准；未归属 `not-routed`，target 不一致 `project-mismatch`，不跨项目读写。
- **v0.2 自动迁移**：首次载入检测 v2 registry/旧项目目录，先备份 `.dsh-workspace`（及 `归档/索引.md`）到 `.dsh-workspace/backups/migration-<UTC>/`，再升 registry v3、恢复可确定的 session 归属。原 README/日志/任务/pending/bindings/旧归档不改写；支持 dry-run 与一步 rollback。
- **阶段归档 v2 + 独立 verifier**：`workspace_session_close` / `workspace_project_close` / 侧边栏看板 / 过期自动归档创建请求；冻结 evidence（`S*` 来源 + `L*` laterContext）→ 独立 author 上下文产出 `archive-candidate` → 全新只读 verifier 一次性产出 `archive-verdict` → 代码合同校验（必需章节、无代码块/diff/frontmatter、非空白 ≤3000、claims 需有效 `S*` 来源、无密钥泄漏）→ pass 才原子落盘；失败/超时/违规 fail closed。curator 不再写归档（`归档/**` 只读，回执 `archives` 必须为空）。
- **归档请求与看板**：`.dsh-workspace/archive-requests.json` 记账（`queued|running|verifying|archived|failed|skipped`），`runs/<runId>/` 留证；HTTP API `GET /api/dsh-workspace-keeper/board`、`GET .../archive-status`、`POST .../archive`（同源校验，跨站 403，理由必填且 4–500 字，幂等）；客户端 `client/client.js` 注册 `sidebar.panellist`「项目」与 main「工作区看板」。

## 与 dsh-mnemon 的联动（可选记忆层）

- **工作区 Markdown + `.dsh-workspace/` 账本才是事实源**；`dsh-mnemon` 不是依赖，也不存整理结果。未安装 mnemon 照样运行。
- 插件在 `workspace_keeper_status`、`workspace_keeper_health` 与 curator packet 中**只读探测**已安装的 `dsh-mnemon/package.json` 版本；不 import、不调用其存储/私有 API。mnemon 不是归属证据或来源。
- 整理员（curator）若能看到 mnemon 只读工具，最多 1–2 次 `mnemon_recall` / `mnemon_document_search` 查重；检索结果是**线索，不是证据或 source**。
- curator 不写 mnemon（不调用 `mnemon_remember` / `document_manage`）；没有双向同步。
- 配置：`"mnemon": { "enabled": true, "mode": "optional", "packageName": "dsh-mnemon" }`。

## 安装与启用

开发验证环境是 DSH 0.3.0-rc.4（Desktop bundle）。从仓库根安装：

1. 在 DSH 插件管理中选择本地 bundle，目录指向本仓库的 `plugin/dsh-workspace-keeper`；或让 DSH 调 `plugin_manager`：`action:"install_bundle"`，`target` 为该目录的绝对路径。没有 npm 发布包，也不需要 `npm install`。
2. 在 DSH profile 的 `cordis.patch.yml` 末尾加（`<profile>` 通常是 `desktop`）：

   ```yaml
   - id: workspace-keeper
     config:
       vaultRoot: 'D:/dev/dsh-obsidian-workspace'
   ```

   或设置环境变量 `DSH_WORKSPACE_VAULT=<vault 绝对路径>`。**改完重启 DSH。** `vaultRoot` 是 profile 级插件配置；`.dsh-workspace/config.json` 是 vault 自己的行为配置。
3. 重启后开一个**新会话**。用 `workspace_keeper_status` 确认 `root`、`plugin.version: 0.3.0`、`projects[]`、`sessions`、`migration`、`staging` 与 `auto`；看不到工具时先确认 bundle 已启用、`vaultRoot` 已配。DSH Desktop 左侧栏应出现「项目」入口。
4. 若 vault 是 v0.2 数据，首次载入会自动备份并迁移。想先预演或手动回滚，用 [迁移 CLI](#v02--v03-迁移)。

未配置 `vaultRoot` 时 `workspace_keeper_status` 返回 `not-configured`；插件不会把当前会话目录猜成 vault。

## 它做什么

```text
DSH 顶层会话（turn/start → 消息/工具 → turn/end）
  ├─ 是否被跟踪？（非内部/非 vault cwd/未被 exclude；workspace 只作提示）
  ├─ 更新 sessions.json 的 firstSeen/lastActivity/turnCount
  ├─ turn/end：查 sessions.json 的 activeProjectKey
  │     ├─ 已归属 → 追加 记录/日志/<projectKey>/YYYY-MM-DD.md + 项目 pending
  │     └─ 未归属 → 追加 .dsh-workspace/staging/（不伪造归属）
  ├─ 路由：workspace_project_list / workspace_session_route
  │     attach/create（或显式确认 switch）→ sessions.json + routing.jsonl
  │     → 创建 README（仅 create）→ 回放 staging → 之后回合进项目
  └─ 归档：workspace_session_close / workspace_project_close / 看板 / stale-auto
        → archive-requests.json → 冻结 evidence → 独立 author → 只读 verifier
        → 合同校验 → pass 才写 归档/** + 索引 + 状态
```

- **跟踪对象**：顶层普通 DSH 会话。跳过 subagent / side / `delegationDepth > 0`、cwd 在 vault 内、`capture.excludeSessions`、`tracking.excludeWorkspaceIds`、`tracking.excludePaths`。workspaceRegistry 只用来取来源提示，不再决定项目。
- **自动摘录**：每个顶层 turn/end 追加 `### HH:MM · turn N · sess-xxxxxxxx` 到 `记录/日志/<projectKey>/YYYY-MM-DD.md`，同一摘录排进项目 pending。只记用户/助手文本（默认每条 1200 字、单回合 4000 字）+ 工具名称；不记工具输出/推理，不调用 LLM。常见密钥掩码为 `[REDACTED]`（不是万能保险）。
- **未归属 staging**：只有未路由回合进 staging，按 session 哈希分文件；不自动过期丢弃。消费规则见 [docs/design/归属与路由.md](../../docs/design/归属与路由.md) §2.4。
- **runtime-context**：`project-router` 在未归属时给候选与操作提示，在已归属时给当前项目提示；`task-digest` 只在已归属时给任务摘要。两者都不是用户发言，不计入摘录。
- **跨会话任务**：`workspace_task_*` 工具、任务文件与绑定；新 session 不继承旧任务。所有任务工具必须先确认归属；`workspace_task_get` 只查归属项目，不跨项目搜 taskId。
- **健康信号**：仍为 11 项 v2 指标 + `band: steady | watch | strained`；session 过期天数、归档状态与请求由 `workspace_keeper_status` 与看板（`board/v1`）派生，不新增 health 指标。
- **自动整理**：与前版相同阈值/冷却/全局每日预算；只对有活着的**已归属**顶层会话的项目触发。未归属会话不启动 curator。
- **手动整理**：`workspace_keeper_run` 只操作当前会话归属项目；未路由或 target 不一致会被拒绝；**只整理、不归档**。
- **归档流水线**：与 curator 共用单飞锁；`archive.*` 配置控制过期天数、laterContext、字数限制、理由长度、作者/verifier 超时与独立的每日归档预算 `maxAutoRunsPerDay`。过期自动归档需“7 天无活动 + 同项目有后续 session + 未 crossProject + `turnCount ≥ 1` + 有日志锚点 + 项目未归档 + 自动尝试未达上限”，缺 live 已归属会话或预算用尽时保持 `queued`；预算在拿到锁后扣费，排队重试不重复扣。
- **看板**：`client/client.js` 通过 `sidebar.panellist` 与 `main` 注册「项目」/「工作区看板」，3 秒轮询 `board`；归档弹窗强制理由，提交 `POST /archive`，展示真实状态与失败原因。

## 十一个工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `workspace_project_list` | `includeArchived?` | 只读。列出项目视图（key/title/status/goal/next/最近活动/open 任务/pending/legacy）与当前会话归属；路由候选与 `workspace_session_route` 的候选来源。 |
| `workspace_session_route` | `action`（`attach`/`create`），`reason`，`projectKey?` / `title?` / `goal?` / `evidence?` / `userConfirmed?` / `userQuote?` | 把当前顶层会话归属到项目。`reason` 必填；`create` 的 `title` 必填且拒绝近似重名；已归属默认 `SESSION_ALREADY_BOUND`，显式确认并给 `userQuote` 才可 switch。成功后回放 staging。 |
| `workspace_keeper_status` | 无 | 只读。vaultRoot、插件版本、配置、项目视图 / pending / health、sessions / staging / migration、auto 诊断、锁、mnemon 探测。schema `dsh-workspace/status/v2`（新增 sessions/staging/migration 字段）。 |
| `workspace_keeper_health` | `scope?`, `project?` | 只读。11 项健康指标；`scope:"global"` 默认聚合全部项目并给 backlog / needsReview；`scope:"project"` 省略 `project` 时取当前归属项目。 |
| `workspace_keeper_run` | `project?`, `reason?`, `wait?`（兼容 `root?`） | 对当前归属项目手动启动一轮 curator；未路由/跨项目拒绝。仅顶层，不递归。默认等结果。 |
| `workspace_task_list` | `project?`, `status?` | 只读。列当前归属项目的任务与当前任务绑定；`status: open` 或六种状态之一。`project` 若给出必须等于归属项目。 |
| `workspace_task_get` | `taskId`, `project?` | 只读。只在当前归属项目查任务摘要与完整正文；未归属/跨项目拒绝。 |
| `workspace_task_bind` | `taskId`, `project?`, `note?` | 把当前会话绑到归属项目中的已有任务（从本轮起摘录带 `taskId`）；仅顶层。 |
| `workspace_task_create` | `title`, `goal?`, `next?`, `status?`, `project?` | 在归属项目新建任务并绑定当前会话；`status` 默认 `active`；仅顶层。 |
| `workspace_session_close` | `reason`, `project?`, `wait?` | 当前归属会话的阶段归档；`reason` 必填（4–500 字）；默认等结果，忙时 `queued`；仅顶层。作者 + 只读 verifier pass 才落盘 `归档/YYYY/<projectKey>--session-<tag>/`；失败不改状态。 |
| `workspace_project_close` | `reason`, `outcome?`, `project?`, `wait?` | 当前归属项目的收尾归档；`outcome` = `completed|abandoned|superseded`（默认 `completed`）；成功才写归档说明、索引、registry `status: done`/指针与 README frontmatter；失败不改状态；仅顶层。 |

工具都返回 JSON；**没有工具会写 `记录/日志/`**（日志只由捕获/路由回放追加）。curator 不调用任何 `workspace_*` 工具，也不能写归档。

## 自动触发与单飞

| 设置 | 默认 | 行为 |
| --- | --- | --- |
| `triggers.auto` | `true` | 是否自动调起 curator；`false` 只关自动。 |
| `triggers.afterTurns` | `4` | 项目 pending 达到 4 条就“考虑”一次（不是每 4 回合必跑）。 |
| `triggers.idleMinutes` / `minPendingForIdle` | `20` / `1` | 项目距上次活动多久算空闲，以及空闲触发至少要有的 pending 数。 |
| `triggers.maxPending` | `20` | 项目 pending 达到该值就触发（不等空闲）。 |
| `triggers.cooldownMinutes` | `20` | 两次自动运行的最小间隔。 |
| `triggers.maxAutoRunsPerDay` | `6` | **全局** curator 每日自动预算（`.dsh-workspace/runtime.json`）；与归档预算独立。 |
| `archive.maxAutoRunsPerDay` | `6` | **全局**过期自动归档每日预算；在拿到单飞锁后才扣费，排队重试不重复扣。 |
| `triggers.sweepIntervalSeconds` | `60` | 每项目评估节流（下限 15 秒；内部定时器每 15 秒扫一次）。 |
| `triggers.subagentTimeoutMinutes` | `8` | 单轮 curator 超时（1–60 分钟）；超时整轮回滚。 |

只扫描**此刻有活着已归属顶层会话的项目**，按最老 pending 轮转；全局单飞（`.dsh-workspace/lock.json`），归档流水线与 curator 共用。没有后台守护进程；headless one-shot 在 turn/end 后立即退出，等不到定时器/扫描。自动触发在 Desktop 长会话的真实 E2E 仍待验证（目前只有 fake-ctx 单测）；真实 Desktop 已 E2E 验证看板、session close 与 project close 归档。

## 一轮整理的提交 / 回滚保证

全局互斥锁 → 运行前内容快照/备份 → curator 只写 `记录/收件箱/**`、`记录/主题/**`、`项目/<当前key>/**`（含本项目 README 与任务）、`协作/**` → 机器回执 `keeper-result`（`dsh-workspace/result/v1`，`archives` 必须为 `[]`）→ 磁盘 diff 校验 → 成功才消费 pending/写 task bindings；违规/缺回执/账本改动/越界写归档/超时回滚，新文件移入 `.dsh-workspace/quarantine/<runId>/`，不直接删除。`sessions.json` / `routing.jsonl` / `staging/` 与其他运行时账本一样被排除在内容快照外，curator 不得改 `.dsh-workspace/**`。

**归档流水线**：`createArchiveRequest` → `runArchive`：`running` 冻结 evidence（`S*` 来源 + `L*` laterContext）→ 独立 author 子代理输出 `archive-candidate` → `verifying` 全新只读 verifier 一次性输出 `archive-verdict` → 代码合同校验 → `pass` 才 `commitArchive`（归档说明 + 索引行 + 状态/README frontmatter 原子落盘）；任何失败/超时/违规调用 `fail()`：不落盘、不改状态、写 `failed` 与错误。`skipped` 仅用于重置未完成请求。旧 v0.2 归档（含 `快照/`）保持可读。过期自动归档候选还会跳过 `turnCount < 1`、无日志锚点、项目已归档的会话；`archive.maxAutoRunsPerDay` 在拿到全局锁后才扣费，排队重试不重复扣。`workspace_keeper_status` / `workspace_keeper_health` 与 `/archive-status` 暴露 `auto.budget`、`archive.budget`、`queue`、`skipReasons`、`lastScan` 与 `configWarnings`。

## 配置

行为配置在每个 vault 的 `.dsh-workspace/config.json`；字段默认值与夹取见 [`src/defaults.js`](src/defaults.js)。`vaultRoot` 只在 profile 配置 / `DSH_WORKSPACE_VAULT`。路由候选上限固定 5，staging 不过期丢弃，迁移自动执行。v0.3 新增 `archive.*` 默认值：`sessionStaleDays:7`、`laterSessionsMax:3`、`laterAnchorsPerSession:2`、`autoSessionArchive:true`、`autoAttemptsPerSession:1`、`maxAutoRunsPerDay:6`、`summarySoftLimit:1800`、`summaryHardLimit:3000`、`reasonMinChars:4`、`reasonMaxChars:500`、`authorTimeoutMinutes:6`、`verifierTimeoutMinutes:4`。

常用：`enabled`、`capture.*`（开关/截断/排除）、`triggers.*`（见上）、`tracking.excludePaths` / `excludeWorkspaceIds`（仍用于排除跟踪；不是归属依据）、`health.*`、`curator.maxPendingInPacket` / `agentPreset`、`mnemon.*`。修改行为配置后每次事件/扫描会重读；`vaultRoot` 改动需重启。

## 数据结构

```text
index.js                    DSH 插件入口：事件、15 秒调度、11 个工具、2 个 runtime-context、staging 接线、归档调度与 HTTP API
src/capture.js              回合缓冲 → 追加日志 + pending（支持幂等回放）
src/projects.js             逻辑项目 registry v3、README 视图/建档、任务文件与任务绑定、runtime 计数
src/sessions.js             sessions 索引、routing.jsonl、路由/显式 switch、staging 回放、会话活动、过期与自动归档资格
src/archive.js              阶段归档 v2：证据冻结、author/verifier 调用、合同校验、落盘、失败/跳过
src/logs.js                 读取日志锚点/摘录，构造 S* 与 L* 证据
client/client.js            侧边栏「项目」入口 + main 工作区看板 + 归档弹窗（无构建）
src/migrate.js              v0.2→v0.3 检测、dry-run、备份、恢复 session、自动回滚、一步 rollback
src/trigger.js               curator 自动触发判定
src/health.js               11 项健康指标 + 聚合
src/keeper.js               锁、快照、备份、curator 调用、回执校验、回滚
src/validate.js             只允许的改动边界 / 升格校验；拒绝 curator 写归档与声明 archives
src/result.js               keeper-result 解析与归一化
src/snapshot.js             快照、回滚、quarantine（排除 sessions/routing/staging）
src/workspace.js            路径、配置、state、pending、journal
src/mnemon.js               只读探测 dsh-mnemon（可选）
src/defaults.js             默认配置与夹取
scripts/migrate.mjs         status / dry-run / apply / rollback CLI
tests/                      node --test 单元测试（临时 vault + 假 DSH services）
```

运行时账本在 `.dsh-workspace/`（默认被仓库 `.gitignore` 忽略）：`registry.json`（v3）、`sessions.json`、`routing.jsonl`、`staging/`、`runtime.json`、`bindings.jsonl`、`journal.jsonl`、`lock.json`、`archive-requests.json`、`runs/`（归档含 `archive-evidence.json`、candidate/verdict/contract/outcome）、`backups/`、`quarantine/`、`projects/<projectKey>/{pending.jsonl,state.json,health.json}`。**不要手改这些文件**；看状态用 `workspace_keeper_status` 或看板。

## v0.2 → v0.3 迁移

插件首次载入会自动迁移 v2 数据；建议先在副本上预演或显式执行：

```powershell
cd plugin/dsh-workspace-keeper
node scripts/migrate.mjs status   --root D:\path\to\vault
node scripts/migrate.mjs dry-run  --root D:\path\to\vault   # 只读，零写入
node scripts/migrate.mjs apply    --root D:\path\to\vault
node scripts/migrate.mjs rollback --root D:\path\to\vault   # 默认取最近一份迁移备份
```

- 自动备份位于 `.dsh-workspace/backups/migration-<UTC 时间戳>/`，含 `manifest.json`、原 registry/state/pending/bindings/runtime 与 `归档/索引.md`。
- 每个 v0.2 项目保留原 key/目录/README/任务/pending/日志/归档；只改 registry/新增 sessions/routing。`muted → paused`，旧项目 `legacy:true`。
- session 归属只从 `pending / state / 任务 last_session+session_refs / bindings` 恢复；同一 session 有多个项目的冲突证据时不绑定，记入迁移报告 `sessions.conflicts`，不臆造归属。
- 写入失败自动回滚并保留备份。回滚恢复 v2 文件并移除新建的 sessions/routing（以及原本不存在的 registry）；回滚不会删除迁移后新写的日志/pending，建议在开始使用 v0.3 前完成验证。
- 旧 v0.2 归档包（含 `快照/`）保持可读，不改写；新归档走阶段归档 v2（无 `快照/`），索引 6 列兼容旧 2 列行。

完整契约与边界见 [docs/design/归属与路由.md](../../docs/design/归属与路由.md)。

## 开发与测试

```powershell
cd plugin/dsh-workspace-keeper
npm run check   # node --check index.js + client + sessions/archive/logs/migrate + CLI
npm test        # node --test tests/*.test.mjs（27 个测试）
```

2026-12-25 本机（Windows，Node 22.23.1）：`npm run check` 退出码 0；`npm test` **27/27** 通过。覆盖：既有 v0.2 场景（多工作区、任务/绑定/digest、curator 提交与回滚、自动触发、预算、缺配置、写范围；归属改为显式路由）、8 个归属/路由/迁移/回滚/运行时账本守卫场景，以及 10 个归档场景（证据与候选合同、verifier pass/fail/超时、session/project close、过期自动归档与 laterContext、`L*` 不可当证据、失败不改状态、幂等、锁后扣费与重试幂等、零回合/无日志/已归档项目过滤与配置告警）。

**真实 DSH 验收（v0.3，2026-12-25）**：DSH 0.3.0-rc.5 Desktop（Windows，临时 E2E vault）已验证插件加载、看板 API 200、跨站 403、404/405/400 校验、真实 `workspace_session_close`（~20s）与 `workspace_project_close`（~55s）归档、侧边栏「项目」+ main「工作区看板」+ 归档弹窗校验/取消；随后切回真实 vault 并重启，用户项目 `200-ab53` 与看板正常。**未验证**：真实 Desktop 长会话自动 curator/自动触发、真实 7 天过期自动归档（仅单测 + 假时钟）、真实路由首模型 step 与 mnemon recall 工具调用、Linux/macOS/CI。

## 已知限制

- 界面是 Obsidian + DSH；v0.3 在 DSH Desktop 侧边栏提供「项目」看板与带理由的归档动作。
- 自动触发与过期自动归档依赖活着的已归属顶层会话；DSH 关闭后无守护进程，归档请求保持 `queued`。
- 路由判断由主会话 agent 依据用户意图与 runtime-context 完成；插件不做关键词/LLM 自动判定，不自动 switch。agent 不调用路由时回合留在 staging（不丢、不进整理队列）。
- 默认不删文件；归档只写归档说明与索引，原目录留待人工确认（项目行 `待确认移除`，会话行 `原位保留`）。
- 摘录是截断文本 + 工具名，不是完整聊天记录；脱敏是保守模式匹配，不是数据防泄漏系统。
- 快照 ≠ 文件系统事务：curator 运行时的人工并发编辑可能被当作本轮改动回滚；全局账本守卫也可能把并发路由/项目写入视为篡改；整理期间避免并发编辑、路由或整理。
- `sessions.json` / `routing.jsonl` / `registry.json` 已纳入 curator 运行的全局运行时账本哈希守卫（被改则恢复并整轮失败）；`staging/`、`archive-requests.json` 等仍只靠规则禁止 curator 触碰、未逐文件哈希，curator 规则禁止写 `.dsh-workspace/**`。
