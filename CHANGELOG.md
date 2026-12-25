# Changelog

本项目遵循语义化版本；日期为本地验证日期（Asia/Shanghai）。

## [Unreleased]

### Changed

- **自动预算与冷却拆分**：`triggers.maxAutoRunsPerDay` 只用于 curator，新增 `archive.maxAutoRunsPerDay`（默认 6）专用于过期自动归档；`runtime.json` 分别记录 `curatorRunsToday` / `archiveRunsToday` 与各自时间戳，旧账本 `autoRunsToday` 兼容为 curator 计数。
- **归档预算锁后扣费**：过期自动归档在拿到全局单飞锁后才检查并扣减每日预算，锁忙或预算用尽退回 `queued` 不扣费；请求记录 `autoBudgetCounted` 防止排队重试重复扣减。
- **自动候选过滤**：过期自动归档跳过 `turnCount < 1`、无日志锚点、所属项目已归档的会话；手动归档不受影响。
- **诊断与告警**：`workspace_keeper_status`、`workspace_keeper_health` 与 `/archive-status` 暴露 `auto.budget`、`archive.budget` / `queue` / `skipReasons` / `lastScan`、`configWarnings`；预算或阈值被设为 0 等无效配置会给出告警。
- **会话 tag 解析修复**：`sessionTagFromSessionId` 与捕获侧一致（先剥离 `session[-_]`，过滤非字母数字后取前 8 位），避免日志锚点匹配失败。
- 单测更新为 **27/27**，新增锁后扣费/重试幂等与候选过滤/配置告警场景。

## [0.3.0] — 2026-12-25

v0.3 把「1 个 DSH Workspace = 1 个项目」推进为「项目是逻辑实体，每个 session 归属于一个项目」，并把归档改为「阶段摘要 → 独立只读 verifier → 代码合同校验 → 可追溯落盘」。#1–#8 已实现，#9 的验收、文档与真实 Desktop 测试已完成；已发布 GitHub Release 与 tag `v0.3.0`。详细设计见 [docs/plans/v0.3-plan.md](docs/plans/v0.3-plan.md)、归属契约见 [docs/design/归属与路由.md](docs/design/归属与路由.md)、归档规则见 [归档/README.md](归档/README.md)。

### Added

- **#1 项目归属模型 v3**：逻辑项目独立于 DSH Workspace；`registry.json` v3、`sessions.json`（`activeProjectKey / firstSeenAt / lastActivityAt / turnCount / status / archive / crossProject`）、追加型 `routing.jsonl`、session 级 `staging/`；未归属回合只暂存，路由后按原始日期/时间/turn 幂等回放。单 session 同一时刻只归属一个项目；已归属改绑返回 `SESSION_ALREADY_BOUND`，仅 `userConfirmed + userQuote` 的显式 switch 放行并标 `crossProject`。
- **#2 自动路由**：`workspace-keeper:project-router` runtime-context（未归属给最多 5 个候选与操作提醒；已归属只给短当前项目提示）；`workspace_project_list`、`workspace_session_route`；项目级工具守卫（`not-routed` / `project-mismatch`），歧义不绑定。
- **#3 阶段归档 v2**：会话 `归档/<YYYY>/<projectKey>--session-<tag>/归档说明.md`、项目 `归档/<YYYY>/<projectKey>/归档说明.md`；frontmatter + 六节（阶段与目标 / 结果 / 关键决定 / 交付物与入口 / 未闭环与下一步 / 依据）；无 `快照/`、无代码块/diff/命令日志/frontmatter；非空白字符 ≤3000（软上限 1800）；claims 必须引用有效 `S*` 来源，`L*` laterContext 不能当证据；旧 v0.2 归档包保持可读，索引 6 列兼容旧 2 列行。
- **#4 独立 verifier**：归档流水线 `createArchiveRequest` → `runArchive`：冻结 evidence → 独立 author 产出 `archive-candidate` → 全新只读 verifier 一次性产出 `archive-verdict` → 代码合同校验（必需章节、格式、长度、来源、密钥泄漏）→ `verdictPasses` 才原子落盘；失败/超时/违规 fail closed，不落盘、不改状态，记 `failed` 与错误。
- **#5 session 生命周期与过期自动归档**：`workspace_session_close`（`reason` 必填）；`sessionLifecycle` 过期判定（默认 7 天无活动）；`autoArchiveEligibility` 需同项目后续 session（`laterSessionsMax=3`、`laterAnchorsPerSession=2` 的摘录作 `laterContext` `L*`）、未 `crossProject`、`autoSessionArchive !== false`、每 session 最多自动尝试 1 次；无 live 已归属会话时保持 `queued`；与 curator 共用单飞锁和全局每日预算（`triggers.maxAutoRunsPerDay`）。
- **#6 项目收尾归档**：`workspace_project_close`（`reason` 必填，`outcome: completed|abandoned|superseded`，默认 `completed`）；成功才写归档说明 + 索引行、registry `status: done`/归档指针、项目 README frontmatter（`status: done`、`updated`、`archived_at`、`archive`，人工正文逐字节不变）；原目录保留，索引状态 `待确认移除`。
- **#7 侧边栏看板**：`client/client.js` 无构建注册 `sidebar.panellist`「项目」（id `workspace-keeper`）与 `main`「工作区看板」；3 秒轮询 `GET /api/dsh-workspace-keeper/board`（`dsh-workspace/board/v1`）、`GET .../archive-status`；显示项目/会话/过期/归档状态与摘要。
- **#8 看板归档**：`POST /api/dsh-workspace-keeper/archive`（scope、projectKey、sessionId、reason 必填、outcome；幂等），强制理由前后端校验（4–500 字，短理由 400 `invalid-reason`）；状态真实推进 `queued → running → verifying → archived | failed`，失败显示原因；请求持久化重启可读；跨站 Host/Origin 返回 403，未知请求 404、非法作用域 400、方法不允许 405、忙/配置错误 409/503。
- **归档请求与证据**：`.dsh-workspace/archive-requests.json`；归档 run 在 `.dsh-workspace/runs/<runId>/` 保存 `archive-evidence.json`、candidate/verdict/contract/outcome。
- **v0.2 → v0.3 迁移**：首次载入自动备份并迁移；CLI `scripts/migrate.mjs` 支持 `status / dry-run / apply / rollback`；session 归属只从旧账本证据恢复，冲突写入迁移报告不臆造。
- **文档与模板**：`归档/README.md`、`.dsh-workspace/templates/archive.md`、`归档/索引.md`、`AGENTS.md`、`.dsh/skills/workspace-keeper/SKILL.md`、`项目/README.md`、`docs/guide/快速上手.md`、`docs/design/设计说明.md`、`docs/design/归属与路由.md`、`docs/plans/v0.3-plan.md`、`docs/design/验证状态.md` 与根 README 更新为 v0.3 规则。

### Changed

- **工具共 11 个**：原 9 个 + `workspace_session_close`、`workspace_project_close`。
- **curator 不再写归档**：`归档/**` 与 `归档/索引.md` 只读；`validate.js` 对写归档返回 `archive-write-forbidden`，回执 `archives` 非空返回 `archive-not-allowed`；SKILL 上限 `maxArchivePackages: 0`。
- **配置新增 `archive.*`**：`sessionStaleDays:7`、`laterSessionsMax:3`、`laterAnchorsPerSession:2`、`autoSessionArchive:true`、`autoAttemptsPerSession:1`、`summarySoftLimit:1800`、`summaryHardLimit:3000`、`reasonMinChars:4`、`reasonMaxChars:500`、`authorTimeoutMinutes:6`、`verifierTimeoutMinutes:4`。`health` 仍为 11 项 v2 指标，过期/归档信息由 status 与 board 派生。
- **项目归属不再由 cwd 派生**；v0.2 的 workspace 派生项目迁移后保留原 key、目录、README、日志、任务、pending 与旧归档。

### Verification（2026-12-25）

- `npm run check` 退出码 0；`npm test` **25/25** 通过（临时 vault + fake DSH services + 假时钟）。
- 迁移 CLI 在临时 v0.2 vault 演练 `status 2 → dry-run（零写入）→ apply（备份 + 迁移）→ status 3 → rollback → status 2`，原日志字节不变。
- 真实 DSH 0.3.0-rc.5 Desktop（Windows，临时 E2E vault）：插件加载、看板 API 200、跨站 403、404/405/400 校验、真实 `workspace_session_close`（约 20s）与 `workspace_project_close`（约 55s，`outcome: completed`）、侧边栏「项目」+ main「工作区看板」+ 归档弹窗校验/取消（CDP）。
- 真实 vault 切换：备份 profile 后切回 `D:/dev/dsh-obsidian-workspace` 并重启，用户会话与项目 `200-ab53` 完整迁移，看板 API 200 与侧边栏显示正常。

### Known boundaries / Not verified

- 未验证：真实 Desktop 长会话自动 curator/自动触发、真实 7 天过期自动归档与 queued 恢复（仅单测 + 假时钟）、真实 `project-router` 首模型 step、mnemon 只读 recall 工具调用、多 workspace 第二工作区、Linux/macOS 与 CI。
- 归档不删除、不移动原件：项目归档行 `待确认移除`，会话归档行 `原位保留`；取消归档需人写原因并改状态。
- `staging/`、`archive-requests.json` 等未纳入 curator 账本逐文件哈希（规则禁止 curator 触碰 `.dsh-workspace/**`）。

## [0.2.0] — 2026-12-20（92a903a）

- profile 全局 keeper、自动摘录、跨会话任务与任务摘要 runtime-context、静默 curator 事务（快照/备份/回执/回滚）、11 项健康信号、mnemon 只读探测。

## [0.1.0] — 初始公开版本

- Obsidian vault 四区结构与基础 DSH 插件原型。
