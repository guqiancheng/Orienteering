# 架构优化集成回归与差异记录

- 任务：ARCH-REGRESSION / R1；产品候选 `94ce73a6416fa5bd5d0aeb4bc1296d299845aa17`，开发文档提交不作为产品输入。首个合入前主线 `7d7dc88dd70f54ca9d3e7343993e52adbb73339f`。候选从干净工作树导出，六个合入均为其祖先。
- **结论：阻断收口**。全量前端有失败、全仓 ruff 有错误，且本次缺少下列对照与回退后的行为验证。不得调整判据；`formal_signoff=false`，不替代任何正式 Gate。
- 执行日期：2026-12-25。Windows 11 10.0.26300、Ryzen 7 7800X3D、内存约 31.1 GiB；CPython 3.12.16、SQLite 3.53.1、Node 24.9.0、pnpm 12.28.0。`uv sync --locked`、`pnpm install --frozen-lockfile`；锁文件 SHA-256 分别为 `449296eaacfe4d2c9c00b0802101ff66d8dfc623abc39810dc6b0ee3d6d53065`、`e5650d2c03ddde8a01d94f691745090173870cf72a98ff2a88fcb7466eafbd88`。浏览器未参与本次测量。
- 仓库外隔离根目录 `C:/Users/Administrator/.codex/tmp/arch-regression-r1/`：`git archive` 导出候选，依赖、临时库、缓存、测试基目录和输出均在该目录；未使用真实数据和凭据。运行日志保留于该目录的 `backend.log`、`frontend.log`、`target.log`、`pages.log`、`ruff.log`、`typecheck.log`、`lint.log`、`scripts.log`、`heavy.log`、`build-*.log`、`g28-*.log`；原始数据不入库。日志和隔离目录属于本机临时证据，可能被清理，不能视作正式证据库。

## 合入范围与采纳记录

采纳报告名称及结论来自 master 任务表，文件在对应任务 worktree 的 `docs/reviews/inbox/`；其结论为各自独立检验的历史证据，不冒充本次同提交重跑。

| 任务 / 合入提交 | 产品及测试范围；关键差异 | 采纳报告 |
| --- | --- | --- |
| ARCH-SERVICE-IMPORT `1fbb15d` | 新增 `server/app/errors.py`，原 API 错误模块兼容导出，四个服务改导入；新增服务导入测试。异常定义与引用作为整体 | `ARCH-SERVICE-IMPORT-R1-Helium-025946.md` PASS |
| ARCH-HISTORY-REUSE `56a135c` | `event_admin.py` 历史详情在同一请求中共享排名和分段结果，配套历史测试；历史报告计数排名 3→1、分段 4→2，并非耗时测量 | `ARCH-HISTORY-REUSE-R1-Neon-124710.md` PASS |
| ARCH-TEST-BE-GAPS `76e857e` | 历史、生命周期、0009 迁移测试；R2 实际增加 `admin_events.py` 恢复提交后的 `db.refresh(event)`，使成功恢复的响应读取刷新状态，属批准的可观察修复 | `ARCH-TEST-BE-GAPS-R2-Codex-134315.md` PASS |
| ARCH-WEB-HISTORY-CALC `cc4eb7b` | 从 `HistoryPage.tsx` 提取 `historySplits.ts` 并保留兼容导出，增加计算测试 | `ARCH-WEB-HISTORY-CALC-R1-Helium-143509.md` PASS，2 条 T 级建议 |
| ARCH-TRACK-DELETE-TEST `cd4c41e` | 仅轨迹删除测试，覆盖二次校验及隔离、幂等负例，不改删除实现 | `ARCH-TRACK-DELETE-TEST-R1-Codex-144114.md` PASS |
| ARCH-WEB-GPX-PARSE `f3e85df` | 从 `paperEngine.ts` 提取 `parseGpx.ts`，增加解析测试；场景操作未纳入 | `ARCH-WEB-GPX-PARSE-R1-Codex-144426.md` PASS |

## 本次执行与结果

命令以隔离副本对应目录为工作目录，退出码按原日志记录。

| 命令 / 证据 | 结果与限制 |
| --- | --- |
| `server/.venv/Scripts/python -m pytest -m "not heavy" --basetemp ../pytest-temp` | 592 passed、16 deselected、0 skipped，退出 0；含相关后端、OpenAPI 契约和轨迹删除测试。1 条依赖弃用警告。 |
| `server/.venv/Scripts/ruff check .` | **退出 1，13 项**：`admin_events.py` 5 项 E501、`poster.py` 5 项 E501 和 B905/SIM108、`test_v2_coach_analysis_backend.py` 1 项 I001。前者 5 项在补测任务 R2 提交记录中已说明为前序存在；未做完整同环境基线重跑，不推断其他项引入时间。 |
| `pnpm test` | **退出 1：979 passed、1 failed**。`webUiPrimitives.test.tsx` 的小卡片 hover 样式正则期望 `translateY(-2px)` 未匹配；其测试及 Web 样式不在本批六项写集内，但未重跑基线，不断言根因。 |
| `pnpm exec vitest run tests/unit/web-history tests/unit/map-studio/parseGpx.test.ts` | 31 passed，含 historySplits、historyRequestGate、GPX。另跑 `tests/unit/web-upgrade-w3/analysisAthlete.test.tsx` 与 `tests/unit/web-polish-round2/polishRound2.test.tsx`，12 passed。 |
| `pnpm typecheck`、`pnpm lint` | 均退出 0；分别为 `tsc --noEmit` 和 oxlint。 |
| `app.openapi()` 原序 JSON → `pnpm exec openapi-typescript` 7.13.0 → 临时声明，仅统一换行比较 | 与候选 `schema.d.ts` 相等，退出 0；不是基准与候选 OpenAPI 语义比较。 |
| `pytest tests/heavy/test_e2e_flow.py tests/heavy/test_concurrency.py` | 8 passed；隔离临时目录，退出 0。 |
| `pytest` 指定 `scripts/sim-device/test_track_coverage.py`、`scripts/sim-gate/test_release_audit.py`、`test_report.py`、`test_staged_acceptance.py` 和 `scripts/tests/test_simulate_runners.py` | 103 passed，退出 0；仅工具自身测试。 |
| `pnpm build:web`、`pnpm build:mobile` | 均退出 0，构建有体积提示。Android `assembleDebug` 未执行；G29 全项未通过或未完成。 |

## 边界、比较与性能

- 对六项合入前主线至候选的路径差异核查：`models.py`、`schemas.py`、`domain/`、迁移与 `schema.d.ts` 均未改；历史详情和恢复接口差异中未见权限依赖、事务开启/提交/回滚的改动，恢复在既有 `commit` 后新增刷新。服务错误类迁移保留原路径导出。以上是静态范围证据，加上现有测试，**不等于完成权限矩阵、所有事务交错或新旧 HTTP 全响应对照**。
- 本批未改管理员/选手指南及截图；没有授权在此修改。未重新开展真实浏览器 GPX 成功/失败保留场景、旧客户端、持久状态回读、完整 JSON/CSV/PNG 与并发快照的基准对照；历史采纳报告不能补成本次证据。时间、随机、ZIP 时间戳、XML 结构、PNG 不变量的归一化比较未执行，阻断综合等价结论。
- `pytest tests/heavy/test_g28_analysis_perf.py` 连续三次：每次 90,000 点、3 owner；样本毫秒 `[1380.01,1392.50,1297.26]`、`[1313.81,1297.15,1152.89]`、`[1234.23,1104.03,1064.54]`；各次 p95 分别 1392.50、1313.81、1234.23 ms，SQLite 原生峰值均 8.55 MiB，原阈值分别 <1500 ms、<64 MiB。三次测试退出 0；与其他测试/构建并行，负载未控制，只是观察，非正式 G28 签收，也不是前后性能比较。
- 典型及近 50 人历史详情冷/热、SQL 次数、响应字节及基线交替测量未做；Web 登录后首屏实际请求压缩字节及可交互时间未测。故无提速或回归幅度结论。

## 隔离回退演练

对每个合入分别从同一候选重新 `git archive` 到仓库外独立目录，使用 `git diff --binary <merge>^1 <merge> | git apply --reverse -`，不是改写主线。`1fbb15d`、`76e857e`、`cc4eb7b`、`cd4c41e`、`f3e85df` 补丁均成功应用；仅证明文本可逆，**未运行回退后测试，也未证明运行时独立性**。其中 1B 是 2A 的计划前置，撤回应先评估下游。

`56a135c` 首个偏差：`server/tests/unit/test_web_upgrade_w3_backend.py` 第 7 行附近补丁上下文不匹配；后续 `76e857e` 同时修改该文件。在另一个同候选副本先逆向 `76e857e`、再逆向 `56a135c` 均成功，说明存在文本顺序依赖；这会同时撤销补测及恢复修复，不能当成单任务独立回退。还需单独解决补测与历史实现依赖并重跑受影响测试；任何正式撤回由主控台按批准范围另行处理。

## 未完成与阻断

全量前端失败、ruff 13 项未解决；缺少上述归一化前后对照、权限及事务完整比较、真实浏览器和旧状态证据、回退后验证、历史详情与 Web 首屏性能对照，以及 Android 构建。不得以本记录、历史报告或本机采样替代正式 Gate；后续须在固定提交和隔离环境补证并独立检验。

## R2 补充核验（2026-12-25）

固定候选仍为 `94ce73a6416fa5bd5d0aeb4bc1296d299845aa17`，基线 `7d7dc88dd70f54ca9d3e7343993e52adbb73339f`；隔离根目录 `C:/Users/Administrator/.codex/tmp/arch-regression-r2/`，运行日志留于该目录，回退副本在 R1 隔离目录的 `rollback/`。两版锁文件哈希一致，使用 R1 记录的工具链。以下结果不改变阻断及 `formal_signoff=false`。

- 基线 `pnpm install --frozen-lockfile` 后 `pnpm test`：967 passed、1 failed，退出 1，失败为与候选相同的 `webUiPrimitives.test.tsx` 卡片悬停断言。两版测试与 CSS 文件未在本批变更：断言要求 `translateY(-2px)`，样式实际为 `-1px`；不能据此调整产品或测试。基线与候选的 `ruff check --no-cache --output-format json .` 均 13 项，按相对路径、规则及消息比较完全相同；`admin_events.py` 诊断行号因本批增加一行而后移。原始基线及候选 JSON 在隔离目录。
- Android `gradlew.bat assembleDebug --no-daemon`：首次无 JAVA_HOME 且 PATH 无 Java，退出 9009；指定本机 Android Studio JBR 25.0.4.1 和 Android SDK 后，Gradle 8.7 报 `Unsupported class file major version 69`、退出 1。未找到可用的兼容 JDK，未产出已验证 APK；G29 仍阻断。
- 两版在同解释器、依赖下分别导出 `app.openapi()`；仅按 JSON 对象键排序并保留数组次序，解析后 80 个路径的完整 JSON 相等。生成过程采用各自隔离数据目录。此对照仅覆盖公开 OpenAPI，并不覆盖时间、随机值、ZIP 时间戳、XML、PNG 或业务响应。
- 回退验证：在 R1 已单独逆向各合入的六个仓库外副本运行选测。`1fbb15d` 回退后训练和队员测试 17 passed；`76e857e` 回退后历史两文件 13 passed（被回退的新增生命周期文件和补测并未运行，恢复修复亦被撤掉）；`cc4eb7b` 回退后历史请求门控及关联页面 17 passed；`f3e85df` 回退后导出测试 9 passed，未覆盖原解析专项；`cd4c41e` 回退后队员测试 9 passed、1 failed：旧删除正例预期 200，实际 403，因其未提供二次校验。测试通过不证明完整回退安全。
- 对 `56a135c`，在隔离副本恢复候选的历史测试和恢复接口，再仅逆向 `event_admin.py` 的该任务补丁，保留后续历史补测和 `db.refresh(event)`；运行 `test_web_upgrade_w3_backend.py`、`test_v2_history_backend.py`、`test_v21_events_lifecycle.py`：23 passed、1 failed。失败为保留的复用测试要求排名函数调用 1 次，旧实现实际调用 3 次；保留的并发快照和恢复测试位于通过项。因原任务自身测试同时断言其优化行为，完整单项回退必须处理测试依赖；本次未改断言、未联动撤回，不能宣称独立回退通过。R1 记录的先逆向后续补测再逆向历史任务仍只是文本演练，不能代替该结果。
- 空闲于本任务其他测试后再次顺序运行 `pytest tests/heavy/test_g28_analysis_perf.py` 三次：p95 分别 1172.02、1173.65、1169.88 ms，SQLite 原生峰值均 8.55 MiB，三次退出 0；原始样本见 `g28-1 .log` 至 `g28-3 .log`。未控制机器上其他进程，此为候选观察，不是前后对照或正式 Gate。
- **仍未完成**：时间/随机、ZIP、XML、PNG 归一化产品输出对照，完整权限矩阵和前后并发快照对照、浏览器场景、旧状态回读、典型及近 50 人历史详情冷/热对照、首屏网络/交互采样、兼容 JDK 下 Android 构建，以及各回退的完整行为验证。当前 56a135c 保留测试后的依赖失败和删除旧测试失败需在正式回退决策中处理；不可借本报告修改断言或联动撤回。上述缺口及全量测试、ruff 失败继续阻断收口。
