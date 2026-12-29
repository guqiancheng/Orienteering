# Orienteering 工程协作规则

> 本文件仅保留所有窗口必须常驻遵守的核心红线与高频约定；详细模板、状态机、接力流程、主控台收口与验收脚本参数采用按需加载：
> - 多模型交接模板、状态流转表与分工细则：[docs/PLAYBOOK.md](docs/PLAYBOOK.md)
> - 模板接力流水线与在途状态：[docs/RELAY_PIPELINE.md](docs/RELAY_PIPELINE.md) / [docs/relay/STATE.md](docs/relay/STATE.md)
> - 主控台持有人与活跃现场：[docs/MASTER_CONSOLE_STATE.md](docs/MASTER_CONSOLE_STATE.md) / [.agents/skills/orienteering-master-console/SKILL.md](.agents/skills/orienteering-master-console/SKILL.md)
> - 无人值守验收与真机 Gate 口径：[docs/testing/v2-acceptance-guide.md](docs/testing/v2-acceptance-guide.md)

## 核心执行口径

- **主目录与规则源**：`D:\Learning _projects\Orienteering` 常驻 `master`，活跃开发 worktree 上限 **10 个**。所有窗口先从主目录读取最新已提交的 `AGENTS.md`、`docs/TASKS.csv` 和 `docs/PLAYBOOK.md`（或 `git show master:路径`），覆盖旧 worktree 相反说明，无需为此合并 `master`。
- **唯一主控台**：全项目同一时刻仅认 `docs/MASTER_CONSOLE_STATE.md` 登记的 1 名持有人负责调度、状态维护与合入；负责人明确说“由你接管 Orienteering 流水线”或“你现在是主控台”才触发接管（接管不等于批准新任务、修复扩权或合入，流程见 `orienteering-master-console` skill）。开发与检验窗口严禁自行派发、转交、合入或改动任务表。
- **路由变更契约自闭环**：新增或改动 `/api/v1/...` 路由或公开 OpenAPI 契约的后端任务，若无同批并行后端任务写冲突，默认一并授权 `server/app/api/__init__.py`（如需挂载）、`server/tests/unit/test_openapi_contract.py`（仅本任务路由清单与断言）及隔离环境用锁定 `openapi-typescript` 自动生成的 `client/src/shared/api/schema.d.ts`（严禁手改）；仅并行写冲突时单列 `API-SYNC`（跨任务同步见 `docs/TECH_PLAN.md` §6.2.1）。
- **敏感信息防入库**：密钥、令牌、真实 PIN、签名口令仅记配置位置，严禁写入代码、文档或 `docs/MASTER_CONSOLE_STATE.md`。

## Git、发布与自动化验收

- **提交与推送**：每次改动完成后必须创建对应 Git commit；推送 GitHub 须推送完整提交历史（禁用孤立分支或压为单提交），仅明确推送目标分支（禁 `git push --all`），推送前核对 `user.name`/`user.email`。
- **发版与 APK**：内部真机仿真调试构建不对外发 Release；每次发布或更新正式 APK（含 GitHub Release 与本地包）须同步更新 `client/android/app/build.gradle`（`versionCode`/`versionName`）与 `CHANGELOG.md`，并附与实际内容一致的完整更新说明（版本号、主要更新/修复、安装或兼容说明、SHA-256）。
- **全无人值守验收**：永久取消人工功能点测与户外人工跑测（人工仅按需审查 UI 视觉风格）。功能与真机验收统一走自动化 Gate，禁止伪造状态或响应；双真机零插拔编排、D04 120s 阈值、跨提交复用与恢复口径见 [v2-acceptance-guide.md](docs/testing/v2-acceptance-guide.md)。

## Git Commit 日志规范

所有新 commit 须用**中文结构化三段式 + 标准化 Trailer**（核心功能/重要修复必写 `背景` 与关键取舍；多行提交用多段 `-m` 或 `-F`；不改写旧历史）：

```text
<type>(<任务ID或master>): <中文核心摘要> [<轮次，可选>]

背景：<常规文档/小改动可省；核心功能或重要修复必写根因与取舍>
变更：
- <模块/文件：改动内容与目的>
影响：<无共享契约变更 / 涉及 models.py 与迁移 / 更新 schema.d.ts 等>
验证：<实际执行的轻量命令与结果；纯文档改动写“git diff --check 通过”>

Task: <任务ID，如 M1-1 / master>
Round: <Rn / ->
Agent: <平台或模型简名，如 Neon / Codex / Claude / DeepSeek / OpenCode>
Role: <Dev / Merge / Docs>
Target-Commit: <仅 Rn 修复（n≥2）填写前序开发 commit，可选>
Adopted-Report: <仅 Rn 修复（n≥2）填写本轮采纳收件箱报告文件名，可选>
```

`<type>` 约定：`feat`（开发）、`fix`（修复）、`merge`（合入）、`docs`（文档/任务表）、`chore`（工程配置）。

## 工程纪律、测试与文档

- **最小必要改动**：编码前明确假设与可验证目标；只改本任务必需路径，不引入未要求的抽象，不顺手格式化或重构无关代码。重构/体检/清理任务按需手动调用 `.agents/skills/` 下的 `architecture-audit`、`code-simplifier` 或 `dead-code-cleanup`。
- **分级验证**：开发/修复收尾与独立检验各跑一次直接相关的轻量验证（界面改动只截当前界面），聚焦复杂计算、基本可用性与易错场景，避免纯文案/样式/属性赋值测试；全量、端到端与正式打包集中错峰执行（命令见 `docs/TECH_PLAN.md` §6.3）。
- **文档同步**：涉及管理员流程/界面/功能变更，同步核查 `docs/user-guides/admin.md` 及受影响截图；修改收录资料、移动文件或清理 worktree 时同步更新外部阅读入口 `D:/Learning _projects/定向越野文档/我的定向越野资料导航.md`（无权限时在交接中登记由主控台同步）。

## 多模型协同与分支检验铁律

1. **任务隔离与授权**：主控台统一建独立分支与 worktree，隔离 `DATABASE_URL`、`DATA_DIR`、端口、代理与运行状态。仅改任务表或负责人明确授权路径；共享契约（`models.py`、`schemas.py`、`schema.d.ts`、`domain/` 等）须专项授权；功能分支严禁改 `docs/TASKS.csv` 和 `docs/TASKS.xlsx`。派发或批准修复即授予本轮写入许可，同任务同轮仅 1 名写入者。
2. **独立检验红线**：固定交付 commit、核对 clean，在隔离目录/副本跑一次轻量验证。严禁修改受跟踪文件、`git add/commit` 或残留 `.app_secret_key`/临时 DB/截图；将完整报告按 PLAYBOOK 模板写入 `<任务worktree>/docs/reviews/inbox/<任务ID>-<轮次>-<执行者简名>-<HHMMSS>.md`（禁覆盖，勿写主目录）并在最终回复正文完整输出。定级校准：安全/权限/物理隔离/数据并发一致性/契约错误码硬红线按实定级；其余项定“严重/一般”须同时满足①真实可达、②实质影响，否则定 T 级建议（不阻断）。无环境阻塞时全量核查并仅输出 `PASS` 或 `NEEDS_FIX`。
3. **修复审批与 R3 熔断**：先提方案（模板 3A），负责人批准（模板 3B）后进入 Rn 修复（n≥2）。同任务到 R3 仍未 PASS，或连续两轮同类机制反复暴露新变体，触发 **R3 架构熔断**：暂停局部修复，先按 `architecture-audit` 盘点根因，由负责人裁决走 `code-simplifier` 重构或收口。
4. **批准合入与任务表单写**：仅当前用户消息明确批准的任务可串行合入（默认快速合入，延后清理记入 `docs/MASTER_CONSOLE_STATE.md`；要求「标准收口」时当次清理），夹带任务表、越权或冲突即停。`docs/TASKS.csv` 仅主控台在 `master` 核实证据后单写并运行 `python scripts/sync_tasks_xlsx.py`（派生 xlsx 不入库）。
5. **交接必附模板**：正常完成开发/修复（附模板 2）、检验 `NEEDS_FIX`（附 3A）、方案（附 3B）、检验 `PASS`（附模板 4）必须在回复末尾用 text 代码块完整输出下一阶段模板，模板正文禁写模型名（推荐仅注于上方）；仅阻塞停机、R3 熔断或待裁决时豁免。详细状态流转、多核验采纳、会话标题与交接例外见 [docs/PLAYBOOK.md](docs/PLAYBOOK.md)。
