# dsh-workspace-keeper

`dsh-workspace-keeper` 是 `dsh-obsidian-workspace` 的薄 DSH 宿主插件：它负责观察顶层会话、留下可追溯的回合摘录、计算工作区健康信号，并在合适的时候启动一个静默 curator 子代理整理工作区。**内容判断不在插件里，而在 `.dsh/skills/workspace-keeper/SKILL.md` 与 DSH 的整理员会话里。**

它是整个仓库的「第二部分」。工作区地图、四区约定、安装步骤和使用说明先看仓库根的 [README.md](../../README.md)；再看 [docs/快速上手.md](../../docs/快速上手.md)。

## 与 dsh-mnemon 的联动（可选记忆层）

- **工作区里的 Markdown + `.dsh-workspace/` 账本才是事实源**；`dsh-mnemon` 不是依赖，也不存整理结果。未安装 mnemon 照样能运行。
- 本机已装 `dsh-mnemon@0.5.72`。插件在 `workspace_keeper_status`、`workspace_keeper_health` 与 curator packet 中**只读探测** `dsh-mnemon/package.json` 的版本、profile 和 `mode: "optional"`；不 import、不调用其存储或私有 API。
- 整理员如果可用，可最多 1–2 次通过 `mnemon_recall` / `mnemon_document_search` 做**只读**线索检索（避免重复主题）；检索到的内容不能当证据或 `source`，事实仍须回到 `记录/日志/` 与工作区文件。默认不写 mnemon，只有稳定偏好 / 长期规则才考虑少量 `mnemon_remember`。
- **v0.1 没有双向同步**：不会自动把工作区别名、主题、日志灌进 mnemon，也不会把 mnemon 文档写回工作区。mnemon 的自动摘要不取代 `AGENTS.md` 或 keeper。

相关配置（`.dsh-workspace/config.json`）：

```json
"mnemon": { "enabled": true, "mode": "optional", "packageName": "dsh-mnemon" }
```

## 安装

开发验证环境是 DSH 0.3.0-rc.4（Desktop bundle）。从仓库根安装：

- 在 DSH 插件管理中选择本地 bundle，目录指向本仓库的 `plugin/dsh-workspace-keeper`；或
- 让 DSH 调 `plugin_manager`：`action: "install_bundle"`，`target` 为该目录的绝对路径。

没有 npm 发布包，也不需要 `npm install`。安装后开一个**新会话**验证三个工具：`workspace_keeper_status`、`workspace_keeper_health`、`workspace_keeper_run`。插件只对 cwd 位于含 `.dsh-workspace/config.json` 的目录之下的顶层会话生效；会话要写进工作区，请以本仓库为 cwd 开 DSH 会话。

## 它做什么

数据流：

```text
DSH 顶层会话 (session/event)
  ├─ user/message · assistant/message · tool/call ──► 内存回合缓冲
  └─ turn/end ──► 记录/日志/YYYY-MM-DD.md（只追加的脱敏摘录）
                  + .dsh-workspace/pending.jsonl（一条待整理项）
                         │
            触发器（阈值 / 空闲 / 手动）
                         ▼
             静默 curator 子代理（caller 交付，不进主对话）
              读 SKILL.md + packet → 小步改文件 → 中文简报 + keeper-result JSON
                         ▼
       快照校验 / 回滚 → 成功才消费 pending → journal + health
```

- **自动摘录**：每个顶层回合结束时，追加一个 `### HH:MM · turn N` 小节到当天的 `记录/日志/YYYY-MM-DD.md`，并把同一回合的摘录排在 `.dsh-workspace/pending.jsonl`。只记用户 / 助手文本（每条截断，默认 1200 字；单回合有总上限）与工具名，**不记工具输出、推理内容**，不调用 LLM。常见密钥会掩码为 `[REDACTED]`（不是万能保险）。
- **不记录内部会话**：`origin: subagent / side`、`delegationDepth > 0` 的子代理或侧会话，以及 `capture.excludeSessions` 中的会话会被忽略，所以 curator 不会递归记录自己。
- **健康信号**：实时计算 8 项指标——收件箱文件数与最老年龄、失修项目、断链、逾期协作、已完成未归档、归档缺摘要、pending 数；返回 `band: steady | watch | strained`。这是运营代理指标，不是“熵”的物理量。
- **自动整理**：满足条件且工作区有活着的顶层会话时，调起 `curator`（`delivery: caller` 的静默子代理，不向父对话发消息，但仍是受管会话，可在子代理目录看到）。默认：每 4 个回合后考虑、空闲 20 分钟且 pending ≥ 1、pending ≥ 20 立刻考虑；冷却 20 分钟；每天最多 6 次；每 60 秒扫一次。`triggers.auto: false` 只关闭自动整理，不影响手动。
- **手动整理**：主会话说“整理 / 归档 / 总结”时调用 `workspace_keeper_run`。默认 `wait: true` 等整理结束并返回结果；`wait: false` 立即返回 `started`。手动不受 auto / 冷却 / 每日次数限制，但同一工作区已有锁时会返回 `locked`。

## 三个工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `workspace_keeper_status` | `root?` | 只读。当前配置、pending 摘要、上次运行/错误、自动触发诊断、锁状态、健康摘要、mnemon 探测。 |
| `workspace_keeper_health` | `root?` | 只读。实时返回 8 项 health metrics / limits / violations / band 与明细，另附 mnemon 探测。 |
| `workspace_keeper_run` | `root?`, `reason?`, `wait?` | 手动启动一轮 curator（仅主会话；子代理调用会被拒绝）。默认 `wait: true`，也可 `false`。 |

`root` 可以是工作区根或其中任意子路径，默认取当前会话 cwd。三者都返回 JSON；**没有工具会写 `记录/日志/`**（日志只由捕获事件追加）。

## 一轮整理的提交 / 回滚保证

1. **互斥锁**：`.dsh-workspace/lock.json`（`wx` 独占）；过期锁移入 quarantine。
2. **前后快照**：运行前对工作区四区、`AGENTS.md`、docs、配置等做内容快照并备份到 `.dsh-workspace/backups/<runId>/`；运行中若 curator 改了运行时账本（state/pending/health/journal），会被恢复并判整轮失败。
3. **只允许有边界的写入**：`记录/收件箱/`、`记录/主题/`、`项目/`、`协作/` 的非隐藏 `.md`；允许从收件箱到主题的单文件升格；归档只能新建 1 个 `归档/<YYYY>/<slug>/` 包（含 `快照/` + `归档说明.md`）并追加索引；**原位置不动**。日志、README、`AGENTS.md`、docs、`.dsh/`、`.dsh-workspace/`、plugin、`.obsidian/` 均不可改。
4. **机器回执**：curator 的最终回复必须包含 `keeper-result` fenced JSON（`schema: dsh-workspace/result/v1`、本次 `runId`、`summary`、`pendingProcessed`、`files`、`moves`、`archives`、`needsReview`、`unresolved`）。描述来自 SKILL §10.1 与 packet 提示。
5. **以磁盘为准校验**：实际改动由前后快照比对得出，不靠模型自报。违规、缺回执、超时、异常 → 回滚（新文件移到 `.dsh-workspace/quarantine/<runId>/`，不直接删），**pending 不消费**，记入 journal 与 `lastError`。
6. **成功才消费**：`pendingProcessed` 与本轮 packet 求交集后，才从 pending 队列移除；随后更新 state、health 与 journal；详细产物在 `.dsh-workspace/runs/<runId>/`（`packet.json`、`prompt.md`、`receipt.json`、`validation.json`、`outcome.json`、`curator.md`）。

## 配置

配置在**每个工作区自己的** `.dsh-workspace/config.json`（不是 profile 插件配置）。字段默认值与范围见 [`src/defaults.js`](src/defaults.js)。常用：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 整个插件对该工作区是否启用。 |
| `capture.enabled` | `true` | 是否自动追加日志 / pending。 |
| `capture.maxMessageChars` / `maxTurnChars` | `1200` / `4000` | 单条 / 单回合摘录上限。 |
| `triggers.auto` | `true` | 是否自动调起 curator。手动不受影响。 |
| `triggers.afterTurns` | `4` | pending 达到多少条后考虑整理。 |
| `triggers.idleMinutes` / `minPendingForIdle` | `20` / `1` | 空闲多久且有至少几条 pending 才考虑。 |
| `triggers.maxPending` | `20` | pending 堆积阈值（不等空闲）。 |
| `triggers.cooldownMinutes` / `maxAutoRunsPerDay` | `20` / `6` | 自动运行冷却与每日上限。 |
| `triggers.sweepIntervalSeconds` | `60` | 定时扫描间隔（实现下限 15 秒）。 |
| `triggers.subagentTimeoutMinutes` | `8` | curator 子代理超时（1–60 分钟）。超时整轮回滚。 |
| `curator.maxPendingInPacket` | `12` | 每轮最多带多少条 pending 给 curator。 |
| `health.*` | 见配置文件 | 收件箱数量/年龄、项目失修、协作宽限、归档迟滞的阈值。 |
| `mnemon.enabled` | `true` | 是否探测可选 mnemon 层；缺包不会阻止运行。 |

修改配置后不需要重启；每次事件/扫描都会重新读配置文件。`capture.excludeSessions` 可排除会话 id。

## 数据与目录

```text
index.js                    DSH 插件入口：事件订阅、自动扫描、三个工具
src/capture.js              回合缓冲 → 日志 + pending
src/trigger.js              自动触发判定
src/health.js               8 项健康指标
src/keeper.js               锁、快照、备份、curator 调用、回执校验、回滚
src/validate.js             只允许的改动边界 / 升格 / 归档校验
src/result.js               keeper-result 解析与归一化
src/snapshot.js             快照、回滚、quarantine
src/workspace.js            路径、配置、state、pending、journal
src/mnemon.js               只读探测 dsh-mnemon（可选）
src/defaults.js             默认配置与夹取
tests/                      node --test 单元测试（临时 vault + 假 DSH 服务，无真实 DSH）
cordis.patch.yml            DSH bundle 的 profile 插入声明
locale/                     插件管理显示的 zh / en 标题与描述
```

运行时文件都在 `.dsh-workspace/`（已由仓库 `.gitignore` 忽略）：`state.json`、`pending.jsonl`、`health.json`、`journal.jsonl`、`lock.json`、`runs/`、`backups/`、`quarantine/`。请不要手改这些文件；看状态用 `workspace_keeper_status`。

## 开发与测试

```powershell
cd plugin/dsh-workspace-keeper
node --check index.js
npm test   # 等价于 node --test tests/*.test.mjs
```

测试使用临时 vault 与 fake DSH services，覆盖：事件捕获 / 脱敏 / 跳过子代理、手动运行提交、策略违规回滚、缺回执回滚、turn/end 后 1.5 秒自动触发、无 live 顶层会话不自动运行。2026-12-20 本机 6/6 通过。真实 DSH 验收覆盖到「headless 事件捕获 + Desktop 手动 curator 空改动轮」；自动触发与写多文件提交的真实环境验收仍未完成，详见仓库根 README 的「已知限制」与 `docs/设计说明.md` §10。

## 已知限制

- 没有自己的 GUI：界面是 Obsidian / DSH。
- 自动触发依赖活着的 DSH 会话；DSH 关闭时没有独立守护进程。可用 DSH Automation 定时执行 `workspace_keeper_run` 作为可选补充。
- v0.1 不删文件；归档只建包，原活跃目录要人工确认后移除。
- 摘录是截断文本 + 工具名，不是完整聊天记录；脱敏是保守的常见模式匹配，不是数据防泄漏系统。不要在工作区里放密钥。
- 快照 ≠ 文件系统事务：如果在 curator 运行时有人同时编辑同一批文件，可能被当作本轮改动而回滚；整理期间尽量避免并发人工编辑（尤其归档 / 大量更新时）。
- 与 `dsh-mnemon` 是可选、只读优先的联动，不是同步或依赖。mnemon 工具是否出现在 curator 会话取决于 profile 与 preset 配置。
