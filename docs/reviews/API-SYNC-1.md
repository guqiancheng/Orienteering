# API-SYNC-1 独立检验报告（R1）

- 任务：API-SYNC-1（M2 核心模块，统一契约同步首批）
- 分支：`feat/api-sync-1`
- 固定基准：master `8621b9293f718e9ad21f58ab22a794f220726132`
- 固定开发提交：`893fd8512ce547538476b049fb035adf9bed2a2e`
- 固定业务输入：M2-2 `03da76d`、M3-1A `5dad861`
- 前轮报告：无（前次占位已作废，见 master `3a0c26e`）
- 本轮角色：正式独立检验（采纳报告作者）
- 结论：**PASS**（0 严重 / 0 一般 / 4 项 T 级建议）

## 1. 环境与提交核对

- 工作树 `C:\Users\Administrator\.codex\worktrees\api-sync-1\Orienteering`，`git status --short` 为空（clean），`HEAD` = `893fd85`，与派发指定的开发提交一致；检验前后各核对一次，均 clean。
- `git rev-parse 893fd85^` = `8621b92`，即同步分支直接落在记录的 master 基准上，**未引入任何业务分支历史**，符合 TECH_PLAN §6.2.1 第 1 条。
- 基准之上仅 1 个提交。`git show --name-only --format="" 893fd85` 仅两个文件：
  - `server/tests/unit/test_openapi_contract.py`
  - `client/src/shared/api/schema.d.ts`
- 两者均在任务表授权路径内（前者限"剩余已落地接口的占位断言"，后者限"自动再生成"）。未改 `models.py`、`schemas.py`、`domain/`、业务文件、`docs/TASKS.csv` 或前端业务代码。
- 提交信息符合 AGENTS.md 中文三段式 + Trailer 规范（`Task/Round/Agent/Role` 齐备，含背景与关键取舍）。
- 开发方声明的临时组合副本 `D:/tmp/api-sync-1-combo` 已清理：`git worktree list` 无该条目，目录不存在。开发 worktree 计数未超负责人裁定的 3 个上限。

## 2. 授权范围与"不弱化校验"核查

`git show 893fd85 -- server/tests/unit/test_openapi_contract.py` 全量为 **5 行新增、0 行删除**：

- [test_openapi_contract.py:95](../../server/tests/unit/test_openapi_contract.py#L95) 一行说明注释；
- [:96-99](../../server/tests/unit/test_openapi_contract.py#L96) 在 `M2_1_IMPLEMENTED_OPERATIONS` 字面量内追加 M2-2 的 4 个操作（render / publish / unpublish / artifacts 下载）。

据此逐条确认：

- **未删除负例**：`EXPECTED_V1_OPERATIONS`（[:44-79](../../server/tests/unit/test_openapi_contract.py#L44)）34 项完整保留；占位接口仍断言 501 的 `else` 分支未改。
- **未弱化校验**：判断行 [:156](../../server/tests/unit/test_openapi_contract.py#L156) 未改（仍为基准原行），422 边界、`ATTEMPT_ID_PATTERN`、路径唯一挂载、类型可生成等断言全部原样保留。
- **未代改他人用例**：M3-1A 的 9 个操作断言由 M3-1A 自行接管（`git diff 8621b92 5dad861` 可见其新增 `M3_1A_IMPLEMENTED_OPERATIONS` 与 `IMPLEMENTED_OPERATIONS` 并集），本任务未触碰；M2-2 未触碰共享测试与生成类型（`git diff --stat 8621b92 03da76d -- <两文件>` 为空），符合"M3-1A 保留顺序接管权、其他业务任务不得代改"。
- **增量制作方式合规**：共享测试与 M3-1A 同文件，本任务从同步分支基准单独制作增量（父提交即基准），未把业务内容夹带进同步分支，符合 §6.2.1 第 2 条。

`schema.d.ts` 差异为 **2 行新增、173 行删除**，删除项按内容归类全部是 501 占位块（20 处 `501: {` 与 20 处 `Endpoint placeholder not yet implemented` 描述及其块体），新增项仅 [schema.d.ts:2313-2314](../../client/src/shared/api/schema.d.ts#L2313) 的 render 503 描述与 `503: {`。无任何手改痕迹（另见 §3 零漂移证明）。

## 3. 隔离组合验证（检验者自建副本，独立复现）

登记用途：API-SYNC-1/R1 采纳检验的固定组合复核。临时 worktree `D:/tmp/rev-apisync1-combo`（detached），隔离数据目录 `D:/tmp/rev-apisync1-data`、独立 `DATABASE_URL`，不启动对外服务、不占用前后端端口；检验结束后已清理（见 §6）。

组合顺序按拟合入顺序：`8621b92` → merge `03da76d`（M2-2）→ merge `5dad861`（M3-1A），**两次均无冲突**。

| 步骤 | 命令 | 结果 |
| --- | --- | --- |
| 同步前基线 | `python -m pytest tests/unit/test_openapi_contract.py -q`（cwd=副本 server） | **1 failed, 16 passed**；失败点 `POST /admin/events/{id}/publish missing 501 ErrorResponse documentation` |
| 应用同步增量 | `git cherry-pick 893fd85` | `Auto-merging server/tests/unit/test_openapi_contract.py`，**无冲突**，2 files changed / 7 insertions / 173 deletions |
| 同步后契约测试 | 同上 | **17 passed** |
| 导出 OpenAPI | `app.main.create_app().openapi()` → JSON | 32 个 path；`app.main.__file__` 打印为 `D:\tmp\rev-apisync1-combo\server\app\main.py`，确认加载副本业务代码而非开发工作树 |
| 再生成类型 | `pnpm exec openapi-typescript <JSON> -o <临时类型>` | `openapi-typescript 7.13.0`（与 `client/pnpm-lock.yaml` 锁定版本一致） |
| 零漂移比对 | 仅统一换行后全文比对再生成结果与候选 `schema.d.ts` | **ZERO DRIFT**：两侧均 144326 字符，逐字符相等 |
| 前端类型检查 | `pnpm exec tsc --noEmit`（组合副本） | 退出码 **0** |

副本 `client/pnpm-lock.yaml`、`package.json`、`tsconfig.json` 与开发工作树逐字节相同，故工具链一致；`node_modules` 以目录联接复用同一锁定依赖树，未改动任何受版本控制文件。

**业务分支单测与组合验证分别报告**：本报告只覆盖 §6.2.1 规定的组合契约测试与前端类型检查；M2-2、M3-1A 的业务单测结论仍以其各自采纳报告（`854887b`、`a3b14aa`）为准，本任务不以计划同步代替其通过。

### 3.1 契约完整性逐操作核对

在副本对 `app.openapi()` 输出与测试集合做程序化交叉核对：

- `EXPECTED_V1_OPERATIONS` 34 项、`IMPLEMENTED_OPERATIONS` 20 项（M2-1 7 + M2-2 4 + M3-1A 9）、剩余 14 项。
- 遍历全部 path × method：**violations = []**，即 20 个已落地操作无一仍声明 501，14 个占位操作无一丢失 501。
- 剩余 501 的 14 项与"未实现集合"精确一致：`admin/events/{id}/history`、`events/{id}/admin-session`、`events/{id}/monitor`、`events/{id}/appeals`、`runs/{id}/review`、`runs/{id}/appeal/resolve`、`runs/{id}/attempts/{attempt_id}/run-ocr`、`events/{id}/clock-reviews`、`runs/{id}/clock-review`、`events/{id}/runs/{run_id}/takeover-code`、`events/{id}/end-preview`、`events/{id}/end`、`events/{id}/leaderboard`、`takeover/redeem`。
- **422 边界保留**：34 个操作全部仍声明 422。
- **503 归属正确**：`POST /admin/events/{id}/render` 响应码为 `200/401/403/404/409/410/422/503`，503 描述 `AMap static-map service unavailable; nothing was registered`，schema 为 `ErrorResponse`；全文件 503 仅 1 处、501 仅 14 处。
- 完整路径与无重复挂载由 `test_all_v1_routes_registered_once_with_typed_openapi` 覆盖，17 passed 含该用例。

### 3.2 串行合入预检（业务在前、同步在后）

以 `git merge-tree --write-tree` + `commit-tree` 对**当前 master `75c2b52`** 逐步链式预检（仅生成对象，未改动任何工作树或引用）：

| 步骤 | 输入 | 退出码 |
| --- | --- | --- |
| 1 | master `75c2b52` + M2-2 `03da76d` | **0** |
| 2 | 上一步结果 + M3-1A `5dad861` | **0** |
| 3 | 上一步结果 + API-SYNC-1 `893fd85` | **0** |

最终树 `e22c4a2` 中 `server/`、`client/` 与本报告 §3 已验证的组合树 `0f79aec` **逐文件相同**（`git diff --stat` 为空），且全树无 `<<<<<<<` / `>>>>>>>` 冲突标记。即：按拟定顺序可无冲突串行合入，且合入后所得代码与本轮实际验证过的组合完全一致。

补充：master `75c2b52` 相对基准 `8621b92` 仅改 `AGENTS.md`、`docs/PLAYBOOK.md`、`docs/TASKS.csv`、`.trae/skills/...`，两个授权文件与全部代码路径逐字节相同，故基准选择不影响结论。

### 3.3 关键取舍复核（M2-2 操作并入 M2-1 集合）

开发方把 M2-2 的 4 个操作并入 `M2_1_IMPLEMENTED_OPERATIONS` 而非另起集合，理由为避免与 M3-1A 修改同一判断行冲突。独立复核认定该取舍**正确且必要**：

- M3-1A 把判断行改为 `IMPLEMENTED_OPERATIONS = M2_1_IMPLEMENTED_OPERATIONS | M3_1A_IMPLEMENTED_OPERATIONS`。若本任务另起 `M2_2` 集合并改判断行，会与 M3-1A 在同一行冲突，违反"业务在前、同步在后"的无冲突串行要求。
- 现方案下增量落在集合字面量内部（基准第 94 行后），M3-1A 的增量落在闭合花括号之后，两者被 3 行未改上下文隔开，`cherry-pick` 与 `merge-tree` 均实测无冲突。
- 合并后语义正确：并集同时覆盖 M2-1 7 项、M2-2 4 项、M3-1A 9 项，§3.1 的 violations = [] 即为实证。

## 4. 问题清单

**严重：0 项。一般：0 项。**

### T 级建议（不阻断合入）

**T1 — 同步分支单独存在时契约测试为红灯，须防误判与误单独合入**

- 位置：[test_openapi_contract.py:96-99](../../server/tests/unit/test_openapi_contract.py#L96) 与 [:156](../../server/tests/unit/test_openapi_contract.py#L156)
- 复现：在 `893fd85` 单独检出（不含业务提交）执行 `python -m pytest tests/unit/test_openapi_contract.py -q` → **1 failed, 16 passed**，失败信息 `POST /api/v1/admin/events/{id}/unpublish still documents the M1-1 501 placeholder after M2-1`。
- 判定：这是 §6.2.1"业务在前、同步在后"的**设计必然结果**，非缺陷——同步分支单独存在时其服务端仍是 501 占位，而断言已按目标契约要求移除 501。本轮组合验证 17 passed 才是有效结论。
- 建议：主控台在任务表备注与合入清单中显式标注"本分支禁止单独合入；不得以分支单测结论判定本任务"，避免分支级 CI 或后续会话误读红灯。另已实测该单独状态下 `pnpm exec tsc --noEmit` 退出码 0，且 `client/src` 除生成文件自身外无任何 501 引用，故前端无破坏。

**T2 — 集合名与内容不再对应，建议后续批次正名**

- 位置：[test_openapi_contract.py:87](../../server/tests/unit/test_openapi_contract.py#L87)、[:95](../../server/tests/unit/test_openapi_contract.py#L95)
- 现状：`M2_1_IMPLEMENTED_OPERATIONS` 现含 M2-2 的 4 项，名称与语义不再一致；已有一行注释说明取舍，可读性可接受。
- 建议：待 M3-1A 合入、判断行稳定后，在后续批次（如 API-SYNC-2）改名为批次中立名称或拆出 `M2_2_IMPLEMENTED_OPERATIONS`。**本轮不建议改动**，否则重新引入与 M3-1A 的行冲突。

**T3 — TECH_PLAN §5 接口表未列 render 的 503（文档巡检项，非本任务授权）**

- 位置：`docs/TECH_PLAN.md` §5 接口表 render 行（仅列 `409`）；实现见 M2-2 `03da76d:server/app/api/admin_artifacts.py:303`。
- 核查：`docs/TECH_PLAN.md` 与 `docs/PRD.md` 全文无 `503` / `BASEMAP_UNAVAILABLE`。但 M2-2 采纳报告 `854887b` 已专项审查并接受该 503 映射（其第 6 项结论：高德故障统一 503 + `ErrorResponse` + `details.reason`，失败前无任何登记），且明确要求由 API-SYNC-1 再生成类型补入。故 503 属**已裁定的业务契约**，本任务忠实同步正确，不构成契约漂移。
- 建议：主控台在阶段收尾文档巡检时把 503 补入 §5 表。`docs/` 不在本任务授权内，本轮未改。

**T4 — M2-2 采纳报告的验证限制已由本轮闭环（补记，无需修复）**

- M2-2 报告 `854887b` 记载其沙箱无法安装 FastAPI，`app.openapi()` 未实际执行，503 进入 OpenAPI 仅按框架源码静态核对，列为验证限制。
- 本轮在组合副本**实际执行** `create_app().openapi()`，确认 render 的 503 确实进入 spec 并进入生成类型（§3.1），该限制已闭环。建议主控台在批次收口时引用本报告作为该项的组合验证证据。

## 5. 结论

**PASS。** 开发提交 `893fd85` 严格落在固定基准 `8621b92` 上，仅改两个授权文件，未夹带业务内容或业务分支历史，未删除负例、未弱化校验、未手改生成类型。检验者自建隔离副本独立复现：同步前 1 failed / 16 passed → 同步后 **17 passed**；`openapi-typescript 7.13.0` 再生成与候选 `schema.d.ts` **零漂移**；`tsc --noEmit` 退出码 **0**；34 个操作逐条核对 **0 违规**（20 已落地无 501、14 占位保留 501、422 全保留、render 503 唯一且归属正确）。对当前 master 的三步串行合入预检全部 exit 0、无冲突标记，最终代码树与已验证组合逐文件相同。

未发现严重或一般问题，4 项 T 级建议不阻断合入。

合入仍须满足 §6.2.1 第 5 条与协同铁律第 4 条：当前消息明确批准该批**每个**任务（M2-2、M3-1A、API-SYNC-1）及对应报告，按业务在前、同步在后串行合入；整批完成前不得宣称契约已同步或通过相关 Gate。本报告仅覆盖 API-SYNC-1，不替代 M2-2、M3-1A 的各自采纳报告，也不构成合入批准。

## 6. 验证限制与临时环境清理

- 本轮按 §6.2.1 第 3 条与 §6.3 执行**轻量**验证（契约测试 + 前端类型检查 + 零漂移比对），未跑重型全量、真实高德出图、端到端与正式打包；这些按规范留待合入前集中执行、错峰。
- 未启动前后端 dev server，未做界面快照（本任务无界面改动）。OpenAPI 由 `app.openapi()` 直接导出，不经网络端口。
- 复用开发工作树的 `.venv` 解释器与 `client/node_modules`（均已核对无 editable 安装、锁定依赖文件逐字节相同），并在运行时打印 `app.main.__file__` 确认业务模块来自检验副本，排除串工作树污染。`pnpm exec` 触发的依赖解析提示为 `Lockfile is up to date, resolution step is skipped`，未改动受版本控制文件；检验后开发工作树 `git status --short` 仍为空。
- 临时环境清理：检验副本 worktree `D:/tmp/rev-apisync1-combo`（含 `node_modules` 目录联接，先 `rmdir` 联接再移除 worktree，未触及被联接的真实目录）、隔离数据目录 `D:/tmp/rev-apisync1-data`、临时文件 `D:/tmp/rev-apisync1-openapi.json` 与 `D:/tmp/rev-apisync1-regen.d.ts` 均在报告提交前删除；`git worktree list` 复核仅剩常驻 master 与在途任务工作树。预检产生的 `commit-tree` 对象为游离对象，不属任何引用，可由 git gc 回收。
- 本报告为本轮唯一采纳报告，仅新增 `docs/reviews/API-SYNC-1.md`，未修改业务代码、共享契约或任务表。