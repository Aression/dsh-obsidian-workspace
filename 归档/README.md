# 归档

冷存区，**默认只读**。v0.3 起是**阶段归档 v2**：保存阶段说明与可追溯依据，不是逐文件技术快照。

## 谁能写归档

- 归档只由 dsh-workspace-keeper 的**独立流水线**写入：**归档作者（独立上下文）→ 独立只读 verifier（全新上下文、一次性）→ 代码校验 → 原子落盘**。
- 触发入口：`workspace_session_close`（阶段归档一个会话）、`workspace_project_close`（项目收尾归档）、侧边栏看板（`POST /api/dsh-workspace-keeper/archive`，必须填写理由）、或过期 session 自动归档（`stale-auto`）。
- **curator 不再有归档写权限**：`归档/**` 与 `归档/索引.md` 对静默整理员只读；发现可归档线索只写进 `needsReview` / `unresolved`。
- 作者或 verifier 任何一步失败、超时、格式不合法、合同校验不过 → **fail closed**：不落盘、索引不动、不改项目/session 状态；失败请求保留在 `.dsh-workspace/archive-requests.json` 供审计，可重新发起新请求。

## 两种归档目标

| 范围 | 触发 | 归档包位置 | 原位置状态 | 成功后状态 |
| --- | --- | --- | --- | --- |
| `session`（会话阶段） | `workspace_session_close`、看板「归档会话」、过期自动归档 | `归档/<YYYY>/<projectKey>--session-<sessionTag>/归档说明.md` | `原位保留` | 仅该 session `status: archived`、`archive.state: archived`、路径/run 指针；**不改项目状态、README、日志** |
| `project`（项目收尾） | `workspace_project_close`、看板「收尾归档」 | `归档/<YYYY>/<projectKey>/归档说明.md` | `待确认移除` | registry `status: done`、`archivedAt` / `archivePath` / `archive.state: archived`；项目 README frontmatter 写 `status: done`、`updated`、`archived_at`、`archive: "[[...|归档说明]]"`，**人工正文逐字节不变** |

`<YYYY>` 是归档当年的本地年份；同名目录已存在时加 `-2`、`-3` 后缀。`<sessionTag>` 由 sessionId 派生（形如 `sess-4bedef9b`）。`outcome` 仅项目归档使用：`completed | abandoned | superseded`（默认 `completed`）。

## 归档说明格式（v2）

frontmatter 由代码按候选与证据生成：

```yaml
type: archive
scope: session | project
project: <projectKey>
session: "<sessionId>"          # 仅 scope: session
status: archived
archived_at: 2026-12-25T06:22:35.125Z
summary: "一句话摘要"
source:                          # 至少 1 条有效 S* 来源对应的 wikilink
  - "[[记录/日志/<projectKey>/2026-12-25#14:40 · turn 1 · sess-4bedef9b]]"
original_path: "记录/日志/<projectKey>/2026-12-25.md#14:40 · turn 1 · sess-4bedef9b"
trigger: conversation | sidebar | stale-auto
reason: "归档理由"
outcome: completed               # 仅 scope: project
verified_run: run-YYYYMMDDHHMMSS-<hex>
```

正文是阶段说明，建议六节，其中 `## 结果` 与 `## 依据` 为硬性必需：

1. `## 阶段与目标` — 这个阶段要做什么；
2. `## 结果` — 有来源的结果 / 结论（即使未完成也要如实写）；
3. `## 关键决定` — 说出口的决定与原因；
4. `## 交付物与入口` — 真实存在的交付物与入口链接；
5. `## 未闭环与下一步` — 未解决问题、后续 session 的取代/推翻关系；
6. `## 依据` — 引用的来源（来自冻结 evidence 的 `S*`）。

硬性契约（代码在落盘前校验）：

- 至少 1 条 claim，且每条 claim 引用真实存在的 `S*` 来源；`L*`（laterContext，后续 session 摘录）**只能**用于判断早期结论是否被取代，不能作为早期成果的证据。
- 正文非空白字符 ≤ `archive.summaryHardLimit`（默认 3000）；超过 `archive.summarySoftLimit`（默认 1800）只记提示。
- 禁止 fenced code block、diff、命令日志、frontmatter。
- 正文与 summary 不得含疑似密钥（写入前脱敏检查）。
- verifier 必须给出 `verdict: pass`、`blocking: []`，且每条候选 claim 都被判为 `supported`。

**不是逐文件快照**：v0.3 新归档包没有 `快照/` 目录，也不复制原项目 / 日志；原件按权威源留在原位置。旧 v0.2 归档包（含 `快照/`、旧 frontmatter）保持可读，不改写、不迁移。

## 流水线与状态

请求与状态持久化在 `.dsh-workspace/archive-requests.json`：

`queued`（排队，等待活的 DSH 会话 / 锁）→ `running`（作者撰写）→ `verifying`（独立 verifier 核查）→ `archived`（verifier pass + 合同通过 + 落盘成功）；失败为 `failed`，作者判断证据不足以成文为 `skipped`。失败与跳过会写明原因；只有真正落盘后才显示 `archived`。

- 同一目标已有 `queued | running | verifying` 请求时，重复提交是幂等的（返回已有请求，不重复启动）。
- 请求、进度与诊断在侧边栏看板（DSH main 面板「工作区看板」）与 `GET /api/dsh-workspace-keeper/archive-status`、`GET /api/dsh-workspace-keeper/board` 可见。
- 每次运行的冻结输入、作者/verifier prompt、候选、草稿、verdict、合同校验与 outcome 留在 `.dsh-workspace/runs/<runId>/`：`archive-evidence.json`、`archive-candidate.json`、`archive-verdict.json`、`archive-verdict-record`（同文件）、`archive-contract.json`、`archive-note-draft.md`、`outcome.json`。
- 归档运行与 curator 共用全局单飞锁；`stale-auto` 使用独立的 `archive.maxAutoRunsPerDay` 每日预算（默认 6），在拿到全局锁后才扣费，排队重试不重复扣。诊断（`archive.budget` / `queue` / `skipReasons` / `lastScan` / `configWarnings`）在 `workspace_keeper_status`、`workspace_keeper_health` 与 `/archive-status` 可见。

## 过期自动归档（session）

- **过期是派生状态**：未归档且 `now - lastActivityAt >= archive.sessionStaleDays`（默认 7 天）；逾期显示「已过期 N 天」，不等于判定完成。
- 自动归档还需同时满足：`archive.autoSessionArchive: true`、未 `crossProject`、会话 `turnCount ≥ 1`、有日志锚点、所属项目未归档、**同项目存在后续 session**（`laterSessionsFor`，最多取 `archive.laterSessionsMax` 个；`laterAnchorsPerSession` 个锚点作为 `L*` laterContext）、没有进行中的请求、`autoAttempts` 未达 `archive.autoAttemptsPerSession`（默认 1）。每个 session 的自动尝试次数独立记录；不满足的会话跳过并计入 `skipReasons`。
- 自动请求由活着的已归属顶层会话处理；没有可用会话时保持 `queued`（看板显示等待），不会假报 `archived`。
- 自动归档触发理由由插件生成（`自动归档：会话已超过 N 天无活动，且同项目存在后续会话…`）。

## 原位置、索引与取消归档

- **永不删除原始材料**：归档只新增归档说明并追加索引；原项目、日志、附件保持原样。
- session 归档行原位置状态为 `原位保留`；project 归档为 `待确认移除`。用户确认后由人移除原目录并改索引；再归档同一项目需先处理（或新建项目）。
- 原位置移除、重命名、取消归档仍是人工 / 用户明确指示的动作；`归档说明.md` 由流水线生成后可读，但不要移走或改路径——索引 wikilink 指向它。
- **取消归档**：在归档说明追加 `## 取消归档`（日期、原因、去向），把 `status: archived` 改为 `status: restored`，恢复原位置（如已移除），把索引该行状态改为 `已恢复`；保留归档记录，不删历史。原因必填。
- 每次归档在 [索引.md](索引.md) 表尾追加一行（6 列）：`| 归档日期 | 归档包 wikilink | 类型（会话/项目） | 原位置 | 原位置状态 | 说明 |`。索引旧行不重写。

## 目录

- `2026/` — 本年度归档包的父目录（`.gitkeep` 占位）；新年度时建 `归档/<下一年>/`。
- 归档相关配置在 `.dsh-workspace/config.json` 的 `archive.*`（见 [快速上手](../docs/guide/快速上手.md#配置-dsh-workspaceconfigjson)）。
