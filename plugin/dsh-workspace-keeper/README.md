# dsh-workspace-keeper

`dsh-workspace-keeper` 是 [DSH Obsidian Workspace](../../README.md) 的薄 DSH 宿主插件（v0.2）。它是 **DSH profile 全局插件**：把每个普通 DSH 工作区映射为 Obsidian vault 里的一个项目，自动留下顶层回合的可追溯摘录，维护跨会话任务与 runtime-context 摘要，并在合适的时机启动一个静默 curator 子代理整理这个项目。**内容判断不在插件里，而在 `.dsh/skills/workspace-keeper/SKILL.md` 与 curator 会话里。**

第一次使用先读仓库根 [README.md](../../README.md) 和 [docs/快速上手.md](../../docs/快速上手.md)。安装、配置、验证一条龙以这两份和本页为准。

## v0.2 变化速览

- **profile 全局，vaultRoot 独立配置**：不再要求会话 cwd 落在 vault 里。配置一次 `vaultRoot` 后，所有普通 DSH 工作区会话都会被跟踪。**1 个 DSH Workspace = 1 个项目**（`项目/<projectKey>/`），首次顶层回合惰性建档。
- **跨会话任务**：新增 `workspace_task_list` / `get` / `bind` / `create`，任务文件 `项目/<projectKey>/任务/T-YYYYMMDD-<hex>.md`，绑定账本 `.dsh-workspace/bindings.jsonl`。
- **任务摘要**：每次模型请求前经 `ctx.systemPrompt.context(...)` 提供 `workspace-keeper:task-digest`（runtime-context，不是用户发言，不计摘录）；首个模型 step 即可见，最多 5 条任务。
- **health v2**：11 项指标（新增 `staleTasks`、`taskNoNext`、`unboundTurns`），按项目计算并聚合；`scope: "global" | "project"`。
- **写入边界**：一轮只整理一个项目，可更新本项目 README 与任务文件；仍然不删原件、不改日志 / 根规则 / 账本。

## 与 dsh-mnemon 的联动（可选记忆层）

- **工作区 Markdown + `.dsh-workspace/` 账本才是事实源**；`dsh-mnemon` 不是依赖，也不存整理结果。未安装 mnemon 照样能运行。
- 插件在 `workspace_keeper_status`、`workspace_keeper_health` 与 curator packet 中**只读探测**已安装的 `dsh-mnemon/package.json` 版本（并显示 profile / 可用性）；它不 import、不调用 mnemon 的存储或私有 API。本机为 `dsh-mnemon@0.5.72`。
- 整理员（curator）若能看到 mnemon 的只读工具，可最多 1–2 次通过 `mnemon_recall` / `mnemon_document_search` 查重，避免重复主题。检索结果是**线索，不是证据或 source**；事实仍须回到 `记录/日志/` 与工作区文件核实。
- **v0.2 curator 不写 mnemon**（不调用 `mnemon_remember` / `document_manage`）；不会把工作区内容自动灌进 mnemon Documents，也不会把 mnemon 文档写回工作区。
- **没有双向同步**。mnemon 的自动摘要不取代 `AGENTS.md`、`SKILL.md` 或 keeper。

相关配置（`.dsh-workspace/config.json`）：

```json
"mnemon": { "enabled": true, "mode": "optional", "packageName": "dsh-mnemon" }
```

## 安装与启用

开发验证环境是 DSH 0.3.0-rc.4（Desktop bundle）。从仓库根安装：

1. 在 DSH 插件管理中选择本地 bundle，目录指向本仓库的 `plugin/dsh-workspace-keeper`；或让 DSH 调 `plugin_manager`：`action: "install_bundle"`，`target` 为该目录的绝对路径。没有 npm 发布包，也不需要 `npm install`。
2. 在 DSH profile 的 `cordis.patch.yml` 末尾加（`<profile>` 通常是 `desktop`）：

   ```yaml
   - id: workspace-keeper
     config:
       vaultRoot: 'D:/devspace/dsh-obsidian-workspace'
   ```

   或设置环境变量 `DSH_WORKSPACE_VAULT=<vault 绝对路径>`。**改完重启 DSH。** `vaultRoot` 是 profile 级插件配置；`.dsh-workspace/config.json` 是 vault 自己的行为配置。
3. 重启后开一个**新会话**。用 `workspace_keeper_status` 确认 `root`、`plugin.version: 0.2.0`、`projects[]`、`mnemon` 与 `auto`；看不到工具时先确认 bundle 已启用、`vaultRoot` 已配。

未配置 `vaultRoot` 时 `workspace_keeper_status` 返回 `not-configured` 并给出提示；插件不会把当前会话目录猜成 vault。

## 它做什么

```text
DSH 顶层会话 (session/event)
  ├─ user/message · assistant/message · tool/call ──► 内存回合缓冲
  └─ turn/end ──► 记录/日志/<projectKey>/YYYY-MM-DD.md（只追加的脱敏摘录）
                  + .dsh-workspace/projects/<projectKey>/pending.jsonl（一条待整理项）
                         │
            触发器（项目阈值 / 空闲 / 手动）
                         ▼
             静默 curator 子代理（delivery: caller，单项目 packet）
               读 SKILL.md + packet → 小步改文件 → 中文简报 + keeper-result JSON
                         ▼
        快照校验 / 回滚 → 成功才消费 pending → journal + health

另一个独立通道：workspace_task_* 建任务 / 绑定会话
  → bindings.jsonl → 每次模型请求前的 runtime-context task-digest
```

- **跟踪与建档**：profile 全局看普通 DSH 会话的 cwd 与 DSH Workspace 列表；`projectKey` 由 workspace id（或路径）哈希派生，形如 `myapp-3f2a`。首次有顶层回合时惰性创建 `项目/<projectKey>/README.md`、`任务/`、`交付物/`、`记录/日志/<projectKey>/` 等。**不记录** vault 自身 cwd、`origin: subagent / side`、`delegationDepth > 0`、`capture.excludeSessions`；`tracking.excludeWorkspaceIds` / `excludePaths` 可排除工作区。
- **自动摘录**：每个顶层回合结束时，追加一个 `### HH:MM · turn N · sess-xxxxxxxx` 小节到当天的 `记录/日志/<projectKey>/YYYY-MM-DD.md`，并把同一回合的摘录（含当前会话绑定的 `taskId`）排进该项目的 `pending.jsonl`。只记用户 / 助手文本（每条默认 1200 字、单回合总计 4000 字；工具只记名称），**不记工具输出、推理内容**，不调用 LLM。常见密钥会掩码为 `[REDACTED]`（不是万能保险）。
- **跨会话任务**：`workspace_task_*` 工具、任务文件与绑定；新会话不继承旧绑定。每次模型请求前，若有未关闭任务或当前会话绑定，`runtime-context` 提供最多 5 条任务摘要（`source.kind: "runtime-context"`，不是用户发言，不计入摘录）。
- **健康信号**：实时计算 11 项指标——收件箱文件数与最老年龄、失修项目、断链、逾期协作、完成未归档、归档缺摘要、pending 数、失修任务、任务无下一步、过期未归任务的回合；返回 `band: steady | watch | strained`（0 / 1 / ≥2 项违例）。这是运营代理指标，不是物理“熵”。
- **自动整理**：满足条件且项目有活着的顶层会话时，调起 `curator`（`delivery: caller` 静默子代理，不向父对话发消息，但仍是可在子代理目录看到的受管会话）。默认：pending 达 4 条后考虑、项目空闲 20 分钟且 pending ≥ 1、pending ≥ 20 不等空闲考虑；冷却 20 分钟；**全局**每天最多 6 次；扫描节流 60 秒（内部 15 秒一拍）。`triggers.auto: false` 只关自动整理，不影响手动。
- **手动整理**：主会话说“整理 / 归档 / 总结”时调用 `workspace_keeper_run`。默认 `wait: true` 等待并返回结果；`wait: false` 立即返回 `started`。手动不受 auto / 冷却 / 每日次数限制；同一时刻仍只有一轮（全局锁），冲突返回 `locked` / `busy`。

## 七个工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `workspace_keeper_status` | 无（可选兼容 `root?`） | 只读。vaultRoot、插件版本、配置、各项目映射 / pending / 上次运行 / 错误、auto 诊断、锁、mnemon 探测。schema `dsh-workspace/status/v2`。 |
| `workspace_keeper_health` | `scope?`, `project?` | 只读。`scope: "global"`（默认）聚合全部项目并给 backlog / needsReview；`scope: "project"` + `project` 看单项目。schema `dsh-workspace/health/v2`。 |
| `workspace_keeper_run` | `project?`, `reason?`, `wait?`（兼容 `root?`） | 手动启动一轮 curator（仅顶层会话；curator 内调用返回 `forbidden`）。`project` 可为 key / 路径 / workspace id / 标题；省略=当前会话项目。`reason` ≤500 字，写进 packet。 |
| `workspace_task_list` | `project?`, `status?` | 只读。列项目任务与当前会话绑定；`status` 为 `open` 或六种状态之一。 |
| `workspace_task_get` | `taskId`, `project?` | 只读。返回任务摘要、完整正文、当前绑定。 |
| `workspace_task_bind` | `taskId`, `project?`, `note?` | 把**当前会话**绑到已有任务（从本轮起摘录带 `taskId`）；不改任务文件，也不改旧会话的绑定；仅顶层会话。 |
| `workspace_task_create` | `title`, `goal?`, `next?`, `status?`, `project?` | 建新任务并绑定当前会话；`status` 默认 `active`；不能建到别的项目；仅顶层会话。 |

工具都返回 JSON；**没有工具会写 `记录/日志/`**（日志只由捕获事件追加）。curator 不调用任何 `workspace_*` 工具。

## 自动触发与单飞

| 设置 | 默认 | 行为 |
| --- | --- | --- |
| `triggers.auto` | `true` | 是否自动调起 curator；改 `false` 只关自动。 |
| `triggers.afterTurns` | `4` | 该项目 pending 达到 4 条就“考虑”一次（不是每 4 回合必跑）。 |
| `triggers.idleMinutes` / `minPendingForIdle` | `20` / `1` | 项目距上次活动多久算空闲，以及空闲触发至少要有的 pending 数。 |
| `triggers.maxPending` | `20` | 项目 pending 达到该值就触发（不等空闲）。 |
| `triggers.cooldownMinutes` | `20` | 两次自动运行的最小间隔。 |
| `triggers.maxAutoRunsPerDay` | `6` | **全局**每日自动预算（`.dsh-workspace/runtime.json`），不是每项目 6 次。 |
| `triggers.sweepIntervalSeconds` | `60` | 每项目评估的节流间隔（下限 15 秒；内部定时器每 15 秒扫一次）。 |
| `triggers.subagentTimeoutMinutes` | `8` | 单轮 curator 超时（1–60 分钟）；超时整轮回滚。 |

只扫描**此刻有活着顶层会话的项目**，按最老 pending 轮转；全局单飞（`.dsh-workspace/lock.json`）。被冷却、锁、每日预算挡住的跳过不算失败。自动触发依赖 DSH 进程活着；没有后台守护进程。**headless one-shot 在 turn/end 后立即退出，等不到定时器 / 扫描；自动触发在 Desktop 长会话的真实 E2E 仍待验证（目前只有 fake-ctx 单测）。** 2026-12-20 已在 Desktop profile 验证 v0.2 装载、`workspace_keeper_status` v2 与 `workspace_keeper_health` v2；未跑 v0.2 的 Desktop curator。

## 一轮整理的提交 / 回滚保证

1. **全局互斥锁**：`.dsh-workspace/lock.json`（`wx` 独占）；过期锁移入 quarantine。
2. **前后快照**：运行前对工作区四区、`AGENTS.md`、docs、配置等做内容快照并备份到 `.dsh-workspace/backups/<runId>/`。运行中 curator 若改了运行时账本（`state.json` / `pending.jsonl` / `runtime.json` / `bindings.jsonl` / `journal.jsonl` 等），会被恢复并判整轮失败。
3. **只允许有边界的写入**：`记录/收件箱/**`、`记录/主题/**`、`项目/<当前projectKey>/**`（含**本项目 README** 与 `任务/`）、`协作/**` 的非隐藏 `.md`；允许从收件箱到主题的单文件升格（保留原文与来源）；归档只能新建最多 1 个 `归档/<YYYY>/<slug>/` 包（含 `快照/` + `归档说明.md`）并更新 `归档/索引.md`；**原位置不动**。`记录/日志/`、其他项目、根 / 分区 README、`AGENTS.md`、docs、`.dsh/`、`.dsh-workspace/`、plugin、`.obsidian/` 均不可改。
4. **机器回执**：curator 的最终回复必须包含 `keeper-result` fenced JSON（`schema: dsh-workspace/result/v1`、本次 `runId`、`summary`、`pendingProcessed`、`files`、`moves`、`archives`、`taskAssignments`、`needsReview`、`unresolved`）。描述来自 SKILL §10.1 与 packet 提示。
5. **以磁盘为准校验**：实际改动由前后快照比对得出，不靠模型自报。违规、缺回执、`runId` 不一致、`taskAssignments` 不合法、账本被改、超时 → 回滚（新文件移到 `.dsh-workspace/quarantine/<runId>/`，不直接删），**pending 不消费**，记入 journal 与 `lastError`。
6. **成功才消费**：`pendingProcessed` 与本轮 packet 求交集后才从该项目 `pending.jsonl` 移除；合法的 `taskAssignments` 写入 `.dsh-workspace/bindings.jsonl`（`via: curator`）。随后更新 state、health 与 journal；详细产物在 `.dsh-workspace/runs/<runId>/`（`packet.json`、`prompt.md`、`receipt.json`、`validation.json`、`outcome.json`、`curator.md` 等）。

## 配置

行为配置在**每个 vault** 的 `.dsh-workspace/config.json`（不是 profile 配置）；字段默认值与夹取见 [`src/defaults.js`](src/defaults.js)。`vaultRoot` 则只在 profile 配置 / `DSH_WORKSPACE_VAULT`。常用：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 整个插件行为是否启用。 |
| `capture.enabled` | `true` | 是否自动追加日志 / pending。 |
| `capture.maxMessageChars` / `maxTurnChars` | `1200` / `4000` | 单条 / 单回合摘录上限。 |
| `capture.excludeSessions` | `[]` | 排除的会话 id。 |
| `triggers.auto` | `true` | 是否自动调起 curator；手动不受影响。 |
| `triggers.*` | 见上 | 自动触发阈值、冷却、预算与超时。 |
| `tracking.excludePaths` / `excludeWorkspaceIds` | `[]` | 排除的工作区目录（含子目录）或 DSH workspace id。 |
| `health.*` | 见配置 | 11 项健康指标的阈值（20 / 7 / 14 / 2 / 3 / 7 / 24）。 |
| `curator.maxPendingInPacket` | `12` | 每轮最多带多少条 pending 给 curator。 |
| `curator.agentPreset` | 未设置 | 可选；指定 curator 的 agent preset，默认继承当前会话的 preset。 |
| `mnemon.enabled` | `true` | 是否探测可选 mnemon 层并在 packet 中提示；缺包不会阻止运行。 |

修改行为配置后不需要重启：每次事件 / 扫描会重新读配置文件。`vaultRoot` 改动才需要重启。

## 数据结构

```text
index.js                    DSH 插件入口：事件订阅、15 秒调度、7 个工具、runtime-context 摘要
src/capture.js              回合缓冲 → 追加日志 + pending
src/projects.js             项目登记 / 惰性建档、任务文件、绑定、runtime.json、摘要、taskAssignments
src/trigger.js              自动触发判定
src/health.js               11 项健康指标 + 聚合
src/keeper.js               锁、快照、备份、curator 调用、回执校验、回滚
src/validate.js             只允许的改动边界 / 升格 / 归档校验
src/result.js               keeper-result 解析与归一化
src/snapshot.js             快照、回滚、quarantine
src/workspace.js            路径、配置、state、pending、journal
src/mnemon.js               只读探测 dsh-mnemon（可选）
src/defaults.js             默认配置与夹取
tests/                      node --test 单元测试（临时 vault + 假 DSH services）
cordis.patch.yml            DSH bundle 的 profile 插入声明
locale/                     插件管理显示的 zh / en 标题与描述
```

运行时账本在 `.dsh-workspace/`（默认被仓库 `.gitignore` 忽略）：`registry.json`、`runtime.json`、`bindings.jsonl`、`journal.jsonl`、`lock.json`、`runs/`、`backups/`、`quarantine/`、`projects/<projectKey>/{pending.jsonl,state.json,health.json}`。**不要手改这些文件**；看状态用 `workspace_keeper_status`，整理失败看 `journal.jsonl` 与 runs。

## 开发与测试

```powershell
cd plugin/dsh-workspace-keeper
node --check index.js
npm test   # 等价于 node --test tests/*.test.mjs
```

2026-12-20 本机：`node --check index.js` 通过，`npm test` **9/9** 通过。测试用临时 vault 与 fake DSH services，覆盖：多工作区映射与内部会话跳过、任务工具 / 绑定 / runtime-context 摘要、`taskAssignments` 提交与非法回滚、策略违规回滚、缺回执回滚、turn/end 后 1.5 秒自动触发、全局预算与冷却、未配置 vaultRoot、项目 README 写入边界。

**真实 DSH 验收**：Windows DSH 0.3.0-rc.4 临时隔离副本的 headless 会话验证了捕获、惰性建项目、任务摘要（首个模型 step 可见，`e631a93c-…`）。Desktop profile 加 `vaultRoot` 后热载，`workspace_keeper_status` v2 与 `workspace_keeper_health` v2 在真实 Desktop 会话返回 ok（`devspace-4035`，真实 workspace id，`steady`）；未跑 v0.2 的 Desktop curator。Desktop 长会话自动触发、第二工作区 beta、真实 curator 多文件成功提交 / 自动归档 / 跨日日志翻转、mnemon 工具调用尚未端到端验证；详见仓库根 README 的「验证状态」与 `docs/设计说明.md` §10。

## 已知限制

- 没有自己的 GUI：界面是 Obsidian / DSH。
- 自动触发依赖活着的 DSH 顶层会话；DSH 关闭后没有独立守护进程。可用 DSH Automation 定时执行 `workspace_keeper_run` 作为可选补充（同时建议把 `triggers.auto` 设为 `false` 避免重复）。
- 默认不删文件；归档只建包，原活跃目录要人工确认后移除。
- 摘录是截断文本 + 工具名，不是完整聊天记录；脱敏是保守的常见模式匹配，不是数据防泄漏系统。不要在工作区里放密钥。
- 快照 ≠ 文件系统事务：如果在 curator 运行时有人同时编辑同一批文件，可能被当作本轮改动而回滚；整理期间尽量避免并发人工编辑。
- 与 `dsh-mnemon` 是可选、只读优先的联动，不是同步或依赖。mnemon 工具是否出现在 curator 会话取决于 profile 与 preset 配置。
