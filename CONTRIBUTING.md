# 贡献指南

感谢你愿意改进 DSH Obsidian Workspace。这个项目目前处于 v0.3.0（#1–#9 已完成；已发布 GitHub Release / tag `v0.3.0`），很需要真实的 DSH 使用反馈、边缘场景、文档修正和测试。

## 开始之前

- 先读 [README.md](README.md) 与 [docs/design/设计说明.md](docs/design/设计说明.md)，了解四区、keeper 的写入边界与“工作区是事实源”的原则。
- 在仓库里工作时应遵循 [AGENTS.md](AGENTS.md) 的约定。它是给 DSH 会话与 curator 的工作区宪法；改代码或文档时，不要让规则与实现互相矛盾。
- 这是一个公开模板仓库。**不要提交个人日志、附件、会话记录、真实 token 或私人路径**；`.dsh-workspace` 的运行时账本已由 `.gitignore` 忽略。
- 大型行为变更请先开 Issue 对齐目标，再写 PR。小的文档修正可以直接提交。

## 本地检查

需要 Node.js 20+。插件没有安装步骤或第三方 npm 依赖，测试使用 Node 内建 test runner（当前 25 个测试）：

```bash
cd plugin/dsh-workspace-keeper
npm run check   # node --check index.js + sessions/migrate/CLI
npm test        # node --test tests/*.test.mjs
```

当前 `npm run check` 会检查 `index.js`、`client/client.js`、`src/{sessions,archive,logs,migrate}.js` 与迁移 CLI；`npm test` 包含 v0.2 场景（已按 v0.3 显式路由语义更新）和 v0.3 归属/路由/迁移/归档测试。迁移相关行为可另用 `node plugin/dsh-workspace-keeper/scripts/migrate.mjs dry-run --root <vault>` 在临时 vault 上验证。

如果改动影响真实 DSH 的行为，请在 PR 里写明测试环境（DSH 版本、Windows/macOS/Linux、是否真实子代理）与结果。当前验证边界见 [验证状态与已知限制](docs/design/验证状态.md)。

## 提交 Issue 时

请包含：

- 期望行为与实际行为；
- 复现步骤、DSH 版本、操作系统和 Node 版本；
- 相关的健康信号 / 运行 `runId`（如果方便）；
- 已脱敏的日志或错误摘要。

不要贴出密钥、完整私人对话，或未经审查的日志。

## Pull Request 约定

- 每个 PR 聚焦一件事，附上改动理由与验证方式；
- 改规则时同步检查 [AGENTS.md](AGENTS.md)、[.dsh/skills/workspace-keeper/SKILL.md](.dsh/skills/workspace-keeper/SKILL.md)、模板与文档；
- 改配置字段时，记得同时更新 `src/defaults.js`、`.dsh-workspace/config.json` 的示例与相关文档；
- 改事务、路径校验或回执解析时，补测试。测试可以走 fake DSH services，也可以说明真实 DSH 的验证步骤；
- 改项目归属、session 路由或迁移时，同步检查 `docs/design/归属与路由.md`、`AGENTS.md`、模板、`src/sessions.js` / `src/migrate.js` 与临时 v0.2 fixture 的 dry-run/备份/回滚测试；
- 改归档、verifier、看板或 HTTP API 时，同步检查 `归档/README.md`、`src/archive.js`、`client/client.js`、`AGENTS.md`、`SKILL.md`（curator 仍不得写归档）与 `tests/archive.test.mjs`；归档规则以 `归档/README.md` 为准；
- 不引入不必要的依赖，不展开超出 PR 范围的重构。

## 交流方式

讨论对事不对人，尊重不同背景和不同工作方式。我们欢迎“我用它整理了什么”的实践帖，也欢迎指出设计里过于理想化、会在日常使用中失效的地方。
