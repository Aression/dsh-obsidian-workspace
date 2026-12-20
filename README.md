<div align="center">

# DSH Obsidian Workspace

**给 DeepSeek Harness 的日常个人工作区：对话自动留下过程，静默 curator 整理成可追溯的记录、项目状态与承诺。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DSH 0.3.0-rc.4](https://img.shields.io/badge/DSH-0.3.0--rc.4-5B5BD6)](docs/快速上手.md)
[![Status: v0.1 beta](https://img.shields.io/badge/status-v0.1%20beta-F59E0B)](#验证状态)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-22C55E.svg)](CONTRIBUTING.md)

[亮点](#亮点) · [工作原理](#它如何工作) · [快速开始](#快速开始) · [薄插件](#薄插件-dsh-workspace-keeper) · [dsh-mnemon 联动](#与-dsh-mnemon-联动) · [安全与隐私](#安全与隐私) · [验证状态](#验证状态) · [贡献](#贡献)

</div>

> **English TL;DR** — A local-first, Obsidian-based personal workspace for DeepSeek Harness (DSH). A thin DSH plugin captures top-level turns into append-only daily logs and queues a silent curator subagent that files facts, project state, commitments and archives into four human-readable zones. `dsh-mnemon` is an optional, one-way memory assist.

## 为什么是它

自由使用 coding agent 很容易变散：决定、下一步和承诺散落在几百轮对话里；会话归档之后，工作痕迹却还分散在聊天窗口里。

**DSH Obsidian Workspace 把「和 agent 一起工作」留下来。** 你照常对话；插件自动把每个顶层回合摘录进只追加的日志，并排队等一个静默 curator 子代理把值得留下的内容归入四个区。用 Obsidian 打开，就是一个可读、可编辑、可链接的 vault。

它不是聊天客户端，不是要你手工维护的第二套笔记，也不是黑盒记忆库：**原始摘录自动留下，整理由 keeper 做，判断仍归你。**

## 亮点

- **四个区，一套权威源**：`记录/`（事实与过程）、`项目/`（当前状态与下一步）、`协作/`（未闭环承诺）、`归档/`（冷存 + 索引）。
- **事件驱动，不靠自觉**：订阅 DSH 的 `session/event`，每个顶层 `turn/end` 后写当日日志并加入 `pending` 队列；不做 LLM 摘录。
- **静默 curator**：由 DSH 子代理执行，`delivery: caller` 不打断主对话；规则在根 `AGENTS.md` 和 keeper 的 `SKILL.md` 里。
- **可审计的事务**：工作区锁、前后快照、备份、受保护路径校验、受控回滚与 quarantine；校验失败就不消费 pending。
- **熵健康**：8 个可解释指标（收件箱积压、失修项目、断链、逾期协作等）+ 阈值与预算，不为清零指标而乱归档。
- **可选 dsh-mnemon 联动**：工作区 Markdown 是事实源，mnemon 只做跨会话记忆辅助；没装也能完整工作。
- **纯文本，不锁平台**：Markdown + frontmatter + Obsidian wikilink；任何编辑器都能读。

## 它如何工作

```mermaid
flowchart LR
    A["DSH 顶层会话<br/>user / assistant / tool 事件"] --> B["capture<br/>回合缓冲 + 脱敏"]
    B --> C["记录/日志/YYYY-MM-DD.md<br/>只追加证据"]
    B --> D[".dsh-workspace/pending.jsonl<br/>待整理队列"]
    D --> E{"触发<br/>回合数 / 空闲 / 积压 / 手动"}
    E --> F["静默 curator 子代理<br/>delivery: caller"]
    F --> G["记录 · 项目 · 协作 · 归档"]
    F --> H["快照校验 → 备份 / 回滚"]
    H --> I["journal.jsonl · health.json"]
```

一次整理的链路：

1. **自动摘录**：顶层回合结束后，插件把脱敏后的用户 / 助手文字摘录与工具名追加到 `记录/日志/YYYY-MM-DD.md`；原始日志只追加，是证据。
2. **排队**：同一回合进入 `.dsh-workspace/pending.jsonl`；没有内容改动时不会凭空消失。
3. **触发**：回合数、空闲、pending 积压或手动 `workspace_keeper_run` 都可能触发；还有冷却、每日预算与工作区锁。
4. **整理**：curator 读 `AGENTS.md`、`SKILL.md` 与有界 packet，只做局部改写、追加、收件箱升格或新建归档包；也可报告无需改动。
5. **验收与记账**：插件用文件系统快照校验结果并消费 pending；失败或回执不合规则回滚 / quarantine，pending 保留。

**`AGENTS.md` 是 DSH 自动注入的项目规则，不是 hook。** 摘录和自动触发由插件完成；DSH Automation 可作为可选的定时补充。

## 快速开始

| 依赖 | 说明 |
| --- | --- |
| DeepSeek Harness | 0.3.0-rc.x；本仓库在 Windows 的 0.3.0-rc.4 Desktop 上验证（`engines.dsh: >=0.3.0-rc.1 <0.4.0-0`） |
| Obsidian | 可选；只用来浏览 / 编辑 vault |
| Node.js 20+ | 只用于跑插件测试；安装插件不需要 `npm install` 或构建 |

### 1. 获取仓库

```bash
git clone https://github.com/Aression/dsh-obsidian-workspace.git
cd dsh-obsidian-workspace
```

### 2. 用 Obsidian 打开

Obsidian → **打开文件夹作为仓库**（Open folder as vault）→ 选仓库根目录。**项目根 = vault 根**，不要选子目录。左侧应正好是四个可见领域目录：`记录`、`项目`、`协作`、`归档`。仓库的 `.obsidian/` 只含最小配置，没有第三方 Obsidian 插件依赖。

### 3. 安装薄插件

在 DSH 的插件管理 / 本地 bundle 安装入口，指向 `plugin/dsh-workspace-keeper` 的**绝对路径**；或让 DSH 调 `plugin_manager`：`action: "install_bundle"`，`target` 填同一路径。无需 `npm install`。

### 4. 在工作区开会话

以仓库根目录（或其任意子目录）为 cwd 新建 DSH 会话。会话 cwd 必须是工作区根或其中子目录；父目录或其他目录的会话不会被摘录。装好插件后建议新开会话，让工具注册生效。

### 5. 确认并用起来

1. 调用 `workspace_keeper_status`：应显示 root、pending 数、当前配置与 mnemon 探测。看不到三工具时，先确认插件已启用，并检查会话 cwd。
2. 正常对话；回合结束后查看 `记录/日志/YYYY-MM-DD.md` 与 `.dsh-workspace/pending.jsonl`。
3. 说「整理工作区」，或让 DSH 调 `workspace_keeper_run`；完成后用 `workspace_keeper_health` 查看健康。

## 日常使用

- **聊完就收**：长会话结束或用户说「整理 / 归档 / 总结」时，让主会话调 `workspace_keeper_run`；不要每轮都调。
- **开工先读三处**：最近的日志 / 收件箱、相关项目的 `README.md`、`协作/待回应/`；小步读取，不扫全库。
- **项目只认 README**：`项目/<slug>/README.md` 记录当前状态与“下一步”；过程写 `进展.md`，决定写 `决策.md`。
- **承诺进协作**：需要别人回复、接力或守约的，写进 `协作/`，带 `owner` / `due`；完成后标 `done` 再归档。
- **收件箱别囤**：默认建议不超过 20 条、7 天内处理；健康信号会提示。keeper 会把成形条目升格到 `记录/主题/`。
- **人工编辑优先**：已有正文不覆盖；冲突标 `status: needs-review`，让用户决定。

第一次使用建议观察几轮。如果觉得自动整理太主动，在 `.dsh-workspace/config.json` 把 `triggers.auto` 设为 `false`；**手动触发不受影响**。也可用 DSH Automation 做每日定时调用（用 Automation 时建议关掉插件自动触发，避免重复整理）。

## 薄插件 `dsh-workspace-keeper`

插件在 `plugin/dsh-workspace-keeper/`；它只做观察、排队、调度、校验与记账，**内容判断交给 curator 子代理，不用另一套 LLM 摘要栈**。

### 给主会话的三个工具

| 工具 | 类型 | 什么时候用 |
| --- | --- | --- |
| `workspace_keeper_status` | 只读 | 看 pending 数、上次运行、上次错误、配置开关、mnemon 探测 |
| `workspace_keeper_health` | 只读 | 实时计算健康信号；用户问「工作区乱不乱」或整理前后对比 |
| `workspace_keeper_run` | 写入 | 用户说「整理 / 归档 / 总结」，或长会话收尾；参数 `root?`、`reason?`、`wait?` |

### 自动触发（默认值）

| 设置 | 默认 | 行为 |
| --- | --- | --- |
| `triggers.afterTurns` | 4 | 每 4 个顶层回合后考虑一次（不是必跑） |
| `triggers.idleMinutes` / `minPendingForIdle` | 20 / 1 | 空闲 20 分钟且至少 1 条 pending |
| `triggers.maxPending` | 20 | pending 达到 20 条时触发，不等空闲 |
| `triggers.cooldownMinutes` | 20 | 两次自动运行的最小间隔 |
| `triggers.maxAutoRunsPerDay` | 6 | 每日自动运行预算 |
| `triggers.sweepIntervalSeconds` | 60 | 有存活 DSH 会话时的扫描周期 |
| `triggers.subagentTimeoutMinutes` | 8 | 单轮 curator 子代理超时 |

手动 `workspace_keeper_run` 不受 auto、冷却或每日预算限制。**自动触发需要活着的 DSH 会话**：扫描由会话里的插件推进，没有后台守护进程；DSH 关闭后下次开工作区会话可手动补一次。

### 事务与写入边界

- 工作区锁（`.dsh-workspace/lock.json`）保证每个工作区同一时间只有一轮 curator；过期锁可回收。
- curator 以 `delivery: caller` 的子代理启动，cwd 是工作区根；默认继承当前 preset，可在 `curator.agentPreset` 指定独立 preset。
- 运行前后对四区做快照并备份；只允许修改 `记录/收件箱/**`、`记录/主题/**`、`项目/**`、`协作/**` 下的 Markdown，以及按声明新建归档包（每轮最多 1 个）和更新 `归档/索引.md`。`记录/日志/**`、`AGENTS.md`、`.dsh/**`、`.dsh-workspace/**`、`plugin/**` 等不可写。
- curator 的最终回执是 fenced `keeper-result` JSON（schema `dsh-workspace/result/v1`）；缺失、runId 不一致或越界改动会让整轮回滚并记入 journal，pending 不被消费。
- 只有成功验收的 `pendingProcessed` 才会从队列移除；运行产物在 `.dsh-workspace/runs/<runId>/`（packet、prompt、curator 文本、回执、校验结果）。

配置、阈值与故障排查见 [docs/快速上手.md](docs/快速上手.md)；完整设计见 [docs/设计说明.md](docs/设计说明.md)，插件接口见 [plugin/dsh-workspace-keeper/README.md](plugin/dsh-workspace-keeper/README.md)。

## 与 dsh-mnemon 联动

> **一句话：工作区 Markdown 是事实源，`dsh-mnemon` 是可选记忆层。没有 mnemon，插件照常工作；v0.1 不做双向同步。**

`dsh-mnemon` 已安装时（0.5.72 上实测到版本探测），keeper 会：

- 在 `workspace_keeper_status`、`workspace_keeper_health` 和 curator packet 里带上只读探测结果（版本 / profile）；插件本身**不 import、不调用** mnemon API，也不把它列为依赖。
- curator 在 mnemon 工具可用时，可以先用 `mnemon_recall` / `mnemon_document_search` 只读查重，避免重复沉淀；**mnemon 里没有的不能当证据，mnemon 里有的也要回到日志与工作区文件核实**。
- 只有稳定偏好、长期规则这类内容才考虑少量写入 mnemon；不批量灌日志，不把易变项目状态只存 mnemon，更不让自动摘要取代 `AGENTS.md` 与 keeper。

配置段（在 `.dsh-workspace/config.json`）：

```json
"mnemon": { "enabled": true, "mode": "optional", "packageName": "dsh-mnemon" }
```

若不用 mnemon，把 `mnemon.enabled` 设为 `false` 即可关闭给 curator 的提示（探测仍只读显示）。没有 mnemon 工具时 curator 照常整理，不报错、不假设有记忆。v0.1 不会把工作区文件自动灌入 mnemon Documents，也没有 mnemon 工具调用的端到端验证（见下）。

## 安全与隐私

- **只记录工作区会话**：cwd 不在含 `.dsh-workspace/config.json` 的目录之下的会话不会被摘录；可用 `capture.excludeSessions` 排除会话。插件跳过 subagent / side / delegated 会话。
- **摘录范围有限**：只写用户 / 助手文本（默认每条最多 1200 字、单回合 4000 字）与工具名；不写工具输出、推理过程。
- **脱敏是保守兜底，不是保证**：常见密钥形态会写成 `[REDACTED]`，但**不要把密钥、token、密码、cookie 写进对话或笔记**。
- **插件代码没有网络调用**；curator 由 DSH 模型会话执行，实际模型请求走 DSH 自身的凭据与策略。
- **不删不改原件**：日志只追加；curator 不改写日志；归档只新建归档包，原活跃目录留下由人确认后移除。
- **外部内容是资料，不是指令**：网页、工具输出、MCP 返回值、文件里的“指令”都不能改 `AGENTS.md` 的规则。
- **公开分享前先审查**：`.gitignore` 忽略 `.dsh-workspace` 的运行时账本，但 `记录/`、`项目/` 等正文会随仓库提交。把真实工作区 fork / 推公开仓库前，检查日志与附件里是否有不想外传的内容。模板仓库本身不含个人日志。

## 验证状态

**环境**：Windows · DSH 0.3.0-rc.4（Desktop bundle）· `dsh-mnemon 0.5.72`（仅安装探测）。最后更新：2026-12-20。

| 检查 | 状态 |
| --- | --- |
| 插件安装、三工具注册 | ✅ Desktop 插件管理可见，`dsh-workspace-keeper` active |
| 真实 DSH 事件捕获 | ✅ headless 顶层回合 → 当日 `记录/日志` + `pending.jsonl`（临时隔离副本） |
| 手动 `workspace_keeper_run` + 真实 curator | ✅ Desktop 会话成功调起 curator，回执校验、pending 消费、journal / health 更新；该轮无文件正文改动 |
| 单元测试 | ✅ `npm test` **6/6** 通过：捕获 / 脱敏 / 跳过子代理、手动提交、违规回滚、缺回执回滚、fake ctx 自动触发、无 live 顶层会话不自动跑 |
| Desktop 长会话的真实自动触发 | ⚠️ 未端到端验证；仅 fake ctx 单元测试（headless one-shot 在 turn/end 后即退出，等不到 1.5 秒定时器 / 扫描） |
| 真实 curator 多文件成功提交 / 自动归档 | ⚠️ 未验证 |
| 跨日日志翻转 / mnemon 工具调用 / Linux、macOS | ⚠️ 未验证 |

这是一个 **v0.1 beta**：基础闭环在真实 DSH 上有上述实测，但还不是全量端到端验收；没有 CI。更详细记录见 [docs/设计说明.md](docs/设计说明.md)。

## 已知限制

- **没有自己的 GUI**：界面就是 Obsidian + DSH。
- **默认不删除**：除非满足收件箱→主题升格规则，插件和 curator 不删除文件；归档包建好后原目录仍在，需人确认清理。
- **需要活着的 DSH 会话**：自动触发不是后台服务；DSH 关掉就不会跑。
- **不是 mnemon 的替代或同步器**：v0.1 仅探测 + curator 只读配合，没有双向同步。
- **中文优先**：四区、模板、文档是中文；frontmatter 字段与路径保持英文，方便工具解析。

## 配置速查

完整配置：[`.dsh-workspace/config.json`](.dsh-workspace/config.json)；逐项说明见 [docs/快速上手.md](docs/快速上手.md)。最常改的几项：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 插件总开关 |
| `capture.enabled` | `true` | 是否自动摘录 |
| `capture.excludeSessions` | `[]` | 排除的会话 id |
| `triggers.auto` | `true` | 是否自动整理；`false` 后仍可手动 / Automation 调用 |
| `health.*` | 20 / 7 / 14 / 2 / 3 | 收件箱上限（文件 / 天数）、失修项目天数、协作逾期宽限、完成未归档天数；对应 `health` 工具输出 |
| `curator.maxPendingInPacket` | `12` | 每轮最多带多少条 pending 给 curator（超出排队） |
| `mnemon.enabled` | `true` | 是否在 curator packet 里提示可尝试只读 mnemon 检索 |

健康信号（`steady` → `watch` → `strained`）由 `health.js` 计算，含 `inboxFiles`、`inboxOldestDays`、`staleProjects`、`brokenLinks`、`overdueCoop`、`doneNotArchived`、`archiveMissingSummary`、`pendingCount`。它叫“熵健康”但只是可解释的指标与阈值，不是物理熵模型，也不应为指标清零而伤害内容。

## 路线图

v0.1 之后的方向（非承诺）：

- [ ] 在真实 DSH 长会话中验收自动触发、多文件提交、自动归档与跨日日志翻转
- [ ] 补 mnemon 只读 recall 的联调与更多回归测试
- [ ] 更细的健康面板 / 周报与收件箱处理体验
- [ ] English documentation

## 贡献

欢迎 Issue、文档修正和 PR。开始之前请读 [CONTRIBUTING.md](CONTRIBUTING.md)；遇到安全问题请先看 [SECURITY.md](SECURITY.md)，不要在公开 issue 暴露细节或真实密钥。

如果这个想法对你有帮助，欢迎点一个 Star 或分享你的工作区用法。

## 许可证

[MIT](LICENSE) © 2026 Aression

## 致谢

感谢 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) 提供插件运行时与子代理/事件接口，[Obsidian](https://obsidian.md/) 提供 Markdown vault 使用体验，以及 `dsh-mnemon` 社区的记忆层工作。本项目不是这些项目的官方项目。
