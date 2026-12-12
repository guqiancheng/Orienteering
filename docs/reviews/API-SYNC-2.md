# API-SYNC-2 独立检验报告

- 任务：API-SYNC-2 M4-1 统一契约同步（固定业务开发 `057585f` 及采纳报告 `78330ba`）
- 分支：`feat/api-sync-2`｜同步基准：`fea84e7`｜开发提交：`53ecf79`（R1，单提交）
- 检验轮次：R1（首个检验报告，前轮报告无）｜检验执行：Qoder（负责人直接指定的独立核验会话，与开发会话 Codex(Sol) 不同，满足单轮独立性；本会话即本轮采纳报告作者）
- 结论：**通过（PASS）**（0 严重 / 0 一般 / 2 建议）。严重与一般问题阻断合入，T 级建议不阻断。
- 合入前置条件：本任务**不得单独合入**。须负责人明确批准 M4-1 与 API-SYNC-2 两份对应报告后，按 TECH_PLAN §6.2.1 以业务在前、同步在后的顺序批次串行合入，由主控台用最终报告提交复核组合。

## 一、固定输入与卫生核对

1. 任务 worktree `C:\Users\Administrator\.codex\worktrees\api-sync-2\Orienteering`：HEAD 恰为 `53ecf79844c1305954798a181b64f7163b32acd5`，`git status --porcelain` 为空；`53ecf79` 唯一父提交即同步基准 `fea84e729146028c0dd75d88202eeeb00353fb54`，`fea84e7..53ecf79` 仅 1 个提交。
2. 固定业务输入核对：业务基准 `209073a` 是业务开发 `057585fa7684cdfc91656b7ab94efdf015af24be` 的唯一父提交；业务采纳报告 `78330baf33dd2775de8917755e80f80d763207c6` 父提交为 `057585f`，Review-Result: PASS（0 严重/0 一般/5 建议），其第五节已预告本批预期漂移（14 处 501 移除、2 处 429 新增、请求响应模型本体不变）。
3. 授权路径核对：`git diff --name-status fea84e7..53ecf79` 恰为任务表授权两文件 `server/tests/unit/test_openapi_contract.py`（+21/-1）与 `client/src/shared/api/schema.d.ts`（+4/-112），无夹带业务文件、任务表、锁文件或其他路径。
4. 历史隔离核对：`git merge-base --is-ancestor` 确认 `057585f` 不在同步分支历史中，`53ecf79` 与 `057585f` 均未合入 master；同步分支未引入业务历史。
5. `git diff --check fea84e7..53ecf79` 通过；提交信息符合中文三段式与 Trailer 规范（Task/Round/Agent/Role 齐全，固定输入与组合顺序已记录）。

## 二、差异逐项审查

1. **共享契约测试**（`server/tests/unit/test_openapi_contract.py:116-136`）：仅新增 `M4_1_IMPLEMENTED_OPERATIONS` 14 项并并入 `IMPLEMENTED_OPERATIONS`。14 个 (method, path) 与冻结路径表 `EXPECTED_V1_OPERATIONS`（`:45-83`）及 TECH_PLAN §5.1/§5.2/§5.3 逐一比对一致；三批集合 11+9+14=34 恰覆盖全部冻结操作，组合后剩余占位为 0。通用 501 检查分支（`:197-202`）原样保留，全部负例（422 校验、AttemptId 非法值、跨赛事 TakeoverCode、Alembic 脏数据守卫、存储并发等）未删除、未弱化。
2. **生成类型**（`client/src/shared/api/schema.d.ts`）：全部新增行仅 2 处 `429: {` 及其描述（`:3417` redeemTakeoverCode、`:3506` createEventAdminSession），其余 112 行删除均为 14 个操作的 `501` 占位响应块；无 paths、parameters、components/schemas 改动，自动生成头注释保留，候选文件 `501:` 计数为 0、`429:` 计数为 2。429 仅出现在 PIN 换票与匿名领用两个限流接口，与 TECH_PLAN §5“输错 5 次锁 5 分钟”“匿名领用须限流”及业务实现 `_RATE_LIMIT_RESPONSE`（`057585f:server/app/api/event_admin.py:89,432,479`）一致，无手改痕迹（再生成零漂移佐证，见第四节）。

## 三、隔离组合方法（TECH_PLAN §6.2.1 顺序）

- 独立副本根：`C:/Users/Administrator/.codex/tmp/api-sync-2-r1-verify-combined`（组合）、`api-sync-2-r1-verify-business`（业务）、`api-sync-2-r1-verify-runtime`（运行根，含各自独立 pytest basetemp 与 DATA_DIR）。
- 组合顺序：`git clone --shared --no-checkout` 主库 → `checkout --detach fea84e7` → `cherry-pick --no-commit 057585f`（无冲突）→ 以 `git show 53ecf79:<路径>` 覆写同步候选两文件。
- 一致性校验：组合副本中 `event_admin.py`、`test_event_admin.py` 的 `git hash-object` 与 `057585f` 对应 blob 逐字节相等；`test_openapi_contract.py`、`schema.d.ts` 与 `53ecf79` 对应 blob 逐字节相等（4/4 OK）。
- 依赖锁定：server `uv sync --locked`（uv 0.13.7）；client `pnpm install --frozen-lockfile`（pnpm 12.28.0，openapi-typescript 锁定 7.13.0）。业务副本经 `UV_PROJECT_ENVIRONMENT` 复用组合锁定 venv 并串行执行（两副本 uv.lock 相同）。TestClient 仅进程内运行，未启动监听服务，未占用共享端口/数据库。

## 四、验证结果（业务与组合分别报告）

- **业务验证（固定 `057585f` 业务副本）**：`uv run --locked pytest -q tests/unit/test_event_admin.py --basetemp=<运行根>/business-basetemp` → **7 passed**（3.81s，1 条既有 Starlette/httpx 弃用警告）。
- **组合验证（组合副本）**：
  - `uv run --locked pytest -q tests/unit/test_event_admin.py tests/unit/test_openapi_contract.py --basetemp=<运行根>/combined-basetemp` → **24 passed**（业务 7 + 契约 17，7.86s，同上 1 条既有警告）。
  - `pnpm run typecheck`（tsc --noEmit）→ 退出码 **0**。
  - OpenAPI 导出：`uv run --locked python -c` 调 `create_app(load_settings()).openapi()` 导出 `openapi-review.json`（独立 DATA_DIR/密钥环境变量）。
  - 再生成：`pnpm exec openapi-typescript ../openapi-review.json -o ../schema-review-regenerated.d.ts`（v7.13.0）；仅统一换行（CRLF→LF）后与候选 `schema.d.ts` 比对**相等（零漂移）**，双方 SHA256 均为 `8fd2a0703df27fb6fa52487ebf359019ed592f1d7e5c40682385e8147e717a68`，与开发提交声明一致。
- **独立 OpenAPI 边界核查**（对导出 JSON 另行脚本检查，不依赖共享测试）：34 个 /api/v1 操作 + /health，无重复挂载；operationId 全局唯一；全部操作含 2xx；已实现 34 操作均无 501，剩余占位 0；全部 /api/v1 操作声明 422 且 schema 均为 `ErrorResponse`；429 仅 `POST /events/{id}/admin-session` 与 `POST /takeover/redeem` 两处。

## 五、阻断问题

无（0 严重 / 0 一般）。

## 六、T 级建议（不阻断）

- **T1 429 为冻结占位之后的新增错误声明，建议文档巡检时补登记**
  - 证据：候选 `schema.d.ts:3417、3506`；TECH_PLAN §5 错误枚举（统一错误体段落）未显列出 429，但同节明文要求 PIN 锁定与匿名领用限流。
  - 说明：业务采纳报告 `78330ba` 已核验限流实现并预告该漂移，本批仅如实反映业务 OpenAPI，判定为合理细化。建议后续文档巡检把 429 写入 §5 错误口径，避免远端按字面枚举遗漏。
- **T2 开发临时副本未按提交说明清理，建议批次收口时一并处置**
  - 证据：`C:/Users/Administrator/.codex/tmp/` 下 `api-sync-2-r1`、`api-sync-2-r1-business`、`api-sync-2-r1-runtime` 仍存在（开发提交信息写“临时副本验证后清理”）。
  - 说明：不影响本轮结论；建议主控台批次收口时登记并清理，避免与后续批次临时目录混淆。本检验自建的 `api-sync-2-r1-verify-*` 副本已在报告提交后清理。

## 七、复核结论

- **PASS**（0 严重 / 0 一般 / 2 建议）。T1–T2 不阻断。
- 本分支单测结论不用于判定契约同步；组合验证已按 §6.2.1 在隔离副本以固定输入独立完成并通过。
- 合入须负责人明确批准 M4-1（报告 `78330ba`）与 API-SYNC-2（本报告）后，按业务在前、同步在后批次串行执行；主控台合入前用最终报告提交复核组合，并按 §6.3 集中执行重型回归。整批完成前不得宣称契约已同步或通过相关 Gate。
- 本轮未修改业务代码、共享契约与任务表，仅独立提交本报告。