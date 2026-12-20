# v2 自动化 Gate 清单（G01–G31）

> 来源：[history-and-member-mode.md](../design-proposals/history-and-member-mode.md) §7.2–§7.3（v2.3 定稿版）。`docs/TASKS.csv` 仅保留按里程碑聚合的门禁行，本文件保留 G01–G31 细则与里程碑归属，供派发、检验与门禁汇总引用。统一无人值守入口与报告契约见 [v2-simulation-acceptance.md](v2-simulation-acceptance.md)，分项验收改造见 [v2-staged-acceptance-plan.md](v2-staged-acceptance-plan.md) 与 [v2-staged-acceptance-probe.md](v2-staged-acceptance-probe.md)。更新日期：2026-12-20（同步分项验收实现；独立工作树待检验合入，未合入前不得以分项结果正式签收）。

## 里程碑聚合门禁映射

| 聚合门禁 | 里程碑 | 覆盖 Gate |
| --- | --- | --- |
| GATE-V2.0-AUTO | v2.0 | G01、G02、G19、G22、G25、G26、G29、G30 |
| GATE-V2.1-AUTO | v2.1 | G03–G11、G20、G21、G29 |
| GATE-V2.2-AUTO | v2.2 | G12–G18、G23、G24、G27、G28、G31（运行 `scripts/run_pre_device_gates.ps1` 退出码 0 且强制 `skipped == 0`） |

## G01–G31 细则

| Gate | 验证项 | 执行载体与确定性断言 | 归属门禁 |
| --- | --- | --- | --- |
| G01 | SQLite 0008 迁移 | pytest：存量库快照升级、回填校验、`PRAGMA foreign_key_check` 零异常 | GATE-V2.0-AUTO |
| G02 | 轨迹归属与索引 | pytest (`PRAGMA foreign_keys=ON`)：合法 `RACE`/`TRAINING` 通过，跨赛事/双无归属/重复段拒绝 | GATE-V2.0-AUTO |
| G03 | 双模式同榜混排 | pytest + Vitest：同榜排名、`entry_mode`/`group_name_snapshot` 与筛选样式正确 | GATE-V2.1-AUTO |
| G04 | 轻量模式隔离 | Vitest + pytest：零原生定位服务调用、零轨迹上传（409）、退出后无历史残留 | GATE-V2.1-AUTO |
| G05 | 账号与服务器隔离 | Vitest：多 `server_instance_id`、多账号切换、退出清凭证与保留隔离历史缓存 | GATE-V2.1-AUTO |
| G06 | 启动路由恢复 | Vitest：覆盖候赛/正式赛/训练赛/上传/结果/清理失败重试屏（fail-closed） | GATE-V2.1-AUTO |
| G07 | 退出与核验竞态 | pytest + Vitest：照片已齐 `VERIFYING` 时离开不发 `/exit`，不破坏待出分记录 | GATE-V2.1-AUTO |
| G08 | 单原子清理恢复（含 F01） | Vitest：在 `writePendingCleanup`、入队 `pending_exit_notifies`、停服务、清状态、删文件各步注入崩溃故障，重建 runtime 先补发通知再清理、不复活旧场次、不误删他数据 | GATE-V2.1-AUTO |
| G09 | 退出待发补发队列（含 F06） | Vitest：离线/超时/5xx 入队，200/401/404/410 出队，退避、50 条上限及 7 天过期淘汰 | GATE-V2.1-AUTO |
| G10 | 未关赛凭证规则 | Vitest：返主页保留确认/申诉；手动退出队员模式立即清空注销，重登不再保留 | GATE-V2.1-AUTO |
| G11 | 换机接管与分段（含 F04） | pytest + Vitest：接管继承 `entry_mode`、旧令牌 `401` 停传清理、段序分配、部分上传 `PARTIAL` 与全齐 `UPLOADED`、断档标记 | GATE-V2.1-AUTO |
| G12 | 72h 补传窗口 | pytest：模拟时钟 `72h` 内补传成功、逾期 `410 TRACK_WINDOW_CLOSED`，成绩与 `state_version` 不变 | GATE-V2.2-AUTO |
| G13 | 训练资格与固定窗（含 F02） | pytest：`prepare` 响应丢失幂等重放不延后 `expires_at`、异赛事 `409`、开关/停用后已开跑仍可提交、超期 `410 TRAINING_WINDOW_CLOSED` 收口 | GATE-V2.2-AUTO |
| G14 | 训练两步幂等 | pytest：重复 `finish` 200 幂等、异内容 `409 TRAINING_CONFLICT`、分段轨迹幂等与跨 boot `duration_ms=None` | GATE-V2.2-AUTO |
| G15 | 训练物理隔离 | pytest：对 `ENDED` 赛事跑 10 次训练并上传，原赛事榜单、人数与 `state_version` 前后全等 | GATE-V2.2-AUTO |
| G16 | 纸质图与零相机（含 F06） | Vitest + pytest：正式赛与赛后训练全流程零电子地图图片下载请求；训练零相机/OCR/原片写入 | GATE-V2.2-AUTO |
| G17 | 原生服务状态机（PC+设备分层） | PC 层 `client\android\gradlew.bat testDebugUnitTest` + Vitest：精细定位/通知前检、6h 自停、状态机；设备层由 SIM-DEVICE `D01`/`D06` 与 `D04` 锁屏 5 分钟（300s）驻留自动覆盖 `TrackRecorderService` 启停与权限撤回 | GATE-V2.2-AUTO |
| G18 | 原生分段与受控重启（含 F07） | PC 层 `gradlew.bat testDebugUnitTest` + Vitest：跨 `bootId` 新段、停服务→flush→关句柄后再删文件；设备层由 SIM-DEVICE `D05` 自动覆盖受控强杀/重启与最近任务重开后的新段追加与旧段完好 | GATE-V2.2-AUTO |
| G19 | 媒体清理与时间注入（含 F06） | pytest：构造 `PunchAttempt` + `BaseImage`，向 `verification.recover(min_age_seconds=0)` 注入零等待阈值执行清理与重启恢复，断言原片删除而 `BaseImage`/产物/轨迹完整 | GATE-V2.0-AUTO |
| G20 | 鉴权五类凭证隔离 | pytest：互换 Admin/EventAdmin/Athlete/TrainingUpload/Run 五类 Token 全部 401/403，跨赛事仲裁轨迹拒绝 | GATE-V2.1-AUTO |
| G21 | 登录双维度限流 | pytest：先限流后 scrypt，按 `member_code` 规范化与 IP 触发 `429`，4096 LRU 上限 | GATE-V2.1-AUTO |
| G22 | CSV 公式注入 | pytest：含前导空格 `= + - @`、`\t`、`\r`、引号及中文经 `csv.reader` 回读验证 | GATE-V2.0-AUTO |
| G23 | gzip 载荷边界 | pytest：压缩/解压炸弹 `413`、`NaN/越界` `422`、并发短写事务无锁死 | GATE-V2.2-AUTO |
| G24 | `IMAGE` 像素配准 | pytest：含 `2000×1000` 非正方形底图 3 点相似（`<1e-6 m`）、4 点仿射、近共线退化 | GATE-V2.2-AUTO |
| G25 | 历史统计口径 | pytest：`LEGACY`/`RETAKE_V2` 补拍/缺件/异常时钟下统计与 `result_detail` 一致 | GATE-V2.0-AUTO |
| G26 | PNG 战报渲染 | pytest：50 人榜单 PNG 有效、尺寸与像素上限、非空白中文/徽章像素断言、`media/` 无新增 | GATE-V2.0-AUTO |
| G27 | 50 人重型并发 | `pytest tests/heavy -m heavy`：混排并发报名/上传/轨迹/强制关赛/72h 补传/10 次训练零错乱 | GATE-V2.2-AUTO |
| G28 | 90,000 点分析性能（含 F07） | pytest unit（确定性）：O(1) 查询数、内存与网格上界；`tests/heavy` 在基准测试机（记录 CPU/RAM/SQLite 版本）连续 3 次采样断言 **p95 < 1.5s** | GATE-V2.2-AUTO |
| G29 | 静态质量与契约零漂移 | `ruff check .` + `oxlint` + `typecheck` + `test_openapi_contract.py` + `schema.d.ts` 零漂移 + 双端构建 + `assembleDebug` | GATE-V2.0-AUTO、GATE-V2.1-AUTO |
| G30 | `MapLibraryAsset` 清理保护（含 F06） | pytest：独立验证 `media/map-library/` 素材在 `purge-media` 与 `verification.recover(min_age_seconds=0)` 后完好可读 | GATE-V2.0-AUTO |
| G31 | Web 核心交互 E2E（含 F07） | `pnpm exec playwright test -c tests/e2e/playwright.config.ts`：队员导入、历史全员筛选、开关复用、`IMAGE` 分析台叠图与分段懒加载回放 | GATE-V2.2-AUTO |

## 实测映射（`scripts/run_pre_device_gates.ps1`）

统一入口默认按以下实测命令顺序执行 G01–G31；每个 pytest 步骤带 `--junitxml`、Vitest 步骤带 `--reporter=json`、Playwright 步骤写 JSON 报告、Android 单测读取 Gradle JUnit XML，统一解析 `passed / total / skipped`。任一 Gate 失败或 `skipped != 0` 时脚本退出码为 1；测试步骤未产出用例（`total <= 0`）同样判失败。所有测试/构建产物写入隔离运行根（默认 `%TEMP%\orienteering-pre-device-gates`），不污染工作树。

| Gate | 脚本实测命令（摘要） | 说明 |
| --- | --- | --- |
| G01 | `pytest tests/unit/test_v2_schema_migration.py -k g01` | 0008 迁移/回填/外键检查 |
| G02 | `pytest tests/unit/test_v2_schema_migration.py -k g02` | 轨迹归属/索引/级联 |
| G03 | `pytest tests/unit/test_v2_member_race_flow.py -k g03` + Vitest `memberJoinCredentials.test.tsx`、`historyView.test.tsx` | 同榜混排与筛选样式 |
| G04 | pytest `test_v2_member_race_flow.py` + `test_v2_track_upload_pipeline.py -k g04` + Vitest `trackRecorder`、`trackUploadQueue`、`memberExitCleanup` | 轻量模式零轨迹/零定位隔离 |
| G05 | Vitest `athleteSession.test.ts`、`memberJoinCredentials.test.tsx`、`memberExitCleanup.test.ts` | 多服务器/多账号/历史缓存隔离 |
| G06 | Vitest `routesRecovery.test.tsx`、`athleteHubPages.test.tsx` | 启动路由恢复 fail-closed |
| G07 | pytest `test_v2_member_race_flow.py -k g07` + Vitest `memberExitCleanup.test.ts`、`exitRun.test.ts` | `VERIFYING` 退出不破坏记录 |
| G08 | Vitest `memberExitCleanup.test.ts`、`exitRun.test.ts` | 单原子清理与崩溃恢复 |
| G09 | Vitest `exitNotifyQueue.test.ts`、`exitNotifyScheduler.test.ts`、`exitFlow.test.ts` | 退出待发补发队列 |
| G10 | Vitest `memberExitCleanup.test.ts`、`memberJoinCredentials.test.tsx` | 未关赛凭证与注销 |
| G11 | pytest `test_v2_member_race_flow.py` + `test_v2_track_upload_pipeline.py -k g11` + Vitest `trackSegments`、`trackUploadQueue`、`takeoverEntryMode` | 换机接管、段序与断档 |
| G12 | `pytest tests/unit/test_v2_track_upload_pipeline.py::test_g12_grace_window_and_frozen_results` | 72h 补传窗口与冻结成绩 |
| G13 | `pytest tests/unit/test_v2_training_backend.py::test_g13_g16_courses_prepare_fixed_window_and_mid_run_changes` | 训练 prepare 资格/幂等/固定窗 |
| G14 | `pytest tests/unit/test_v2_training_backend.py::test_g14_finish_idempotency_scoring_clock_anomaly_and_poster` | finish 两步幂等 |
| G15 | `pytest tests/unit/test_v2_training_backend.py::test_g15_physical_isolation_across_10_training_runs` | 10 次训练物理隔离 |
| G16 | pytest G13/G16 训练测试 + `test_g16_track_upload_writes_no_media_or_photo_files`；Vitest `trainingDomain`、`trainingPages` | 纸质图零相机/零原片 |
| G17 | PC 层：`gradlew.bat testDebugUnitTest` + Vitest `trackRecorder`、`trackSegments`、`trackUploadQueue` | 设备层由 SIM-DEVICE `D01`/`D06` 与 `D04` 锁屏 5 分钟（300s）驻留自动验收（由 SIM-GATE 统一汇总，不再人工覆盖） |
| G18 | PC 层：`gradlew.bat testDebugUnitTest` + Vitest `trackSegments`、`trackUploadQueue`、`takeoverTrackRecording`、`trackExitCleanup`、`retainedTrackGc` | 设备层受控强杀/重启由 SIM-DEVICE `D05` 自动验收（由 SIM-GATE 统一汇总，不再人工覆盖） |
| G19 | `pytest tests/unit/test_v2_history_backend.py::test_recover_time_injection_cleans_orphans_and_protects_pictures` | 时间注入清理与图片保护 |
| G20 | pytest `test_g20_five_token_class_isolation` + `test_g20_analysis_segments_and_arbitration_token_isolation` | 五类凭证隔离 |
| G21 | pytest `test_v2_athlete_backend.py` 6 项（限流 3 项、令牌隔离、待核验隐藏、核时投影）+ Vitest `athleteHistoryView.test.tsx` | 登录双维度限流与隐藏待核验时长 |
| G22 | `pytest tests/unit/test_v2_history_backend.py::test_history_csv_bom_and_formula_neutralising` | CSV BOM/公式中和 |
| G23 | `pytest tests/unit/test_v2_track_upload_pipeline.py::test_g23_limits_validation_and_concurrent_short_writes` + Vitest `trackSegments`、`trackUploadQueue` | gzip 载荷边界与并发短写 |
| G24 | pytest `test_g24_image_registration_similarity_affine_and_degraded` + `test_g24_north_up_non_square_similarity_and_rms_regression` | IMAGE 像素配准 |
| G25 | pytest `test_history_all_runs_control_stats_and_leg_stats` + `test_leg_stats_without_distance_keeps_duration_samples` | 历史统计口径 |
| G26 | pytest 战报 PNG / 空赛事像素上限 / 热力缩略图兼容与 API 接线（4 项） | 战报 PNG 与 `media/` 零写入 |
| G27 | `pytest tests/heavy/test_g27_mixed_concurrency.py` | 50 人（25 队员 + 25 轻量）混排并发报名/150 次上传/25 条轨迹/强制关赛竞态/72h 补传/10 次训练；输出 `g27.json` 指标 |
| G28 | pytest unit G28 两项 + `pytest tests/heavy/test_g28_analysis_perf.py` | 重型测试连续 3 次 HTTP 采样统计 p95，断言 **p95 < 1.5s**，并用 `sqlite3_memory_highwater` 探针断言原生内存峰值 `< 64 MB`；记录 CPU/RAM/SQLite 版本并输出 `g28.json` |
| G29 | `ruff check .` → `pnpm lint` → `pnpm typecheck` → `pytest tests/unit/test_openapi_contract.py` → schema 零漂移 → `build:web` → `build:mobile` → `gradlew.bat assembleDebug` | schema 零漂移步骤导出 OpenAPI 后用锁定 `openapi-typescript` 生成临时文件与 `schema.d.ts` 比对；仅统一换行后严格比较；注释、类型或路径存在任何差异均阻断 |
| G30 | pytest purge-media 3 项 + `test_recover_time_injection_cleans_orphans_and_protects_pictures` | `MapLibraryAsset` 在清理/恢复后完好 |
| G31 | `pnpm exec playwright test -c tests/e2e/playwright.config.ts tests/e2e/v2-pre-device-gates.spec.ts` | 队员 CSV 导入、历史全员筛选、复用训练开关、IMAGE 分析台叠图、分段懒加载回放；使用隔离 `IMAGE` 演示赛事，不依赖高德 Key |

### 报告与运行入口

```powershell
# 全量强制集（默认 G01–G31）
powershell -ExecutionPolicy Bypass -File scripts/run_pre_device_gates.ps1
# 聚焦排查（仅运行指定 Gate，最终放行仍须全量）
powershell -ExecutionPolicy Bypass -File scripts/run_pre_device_gates.ps1 -Gates G27,G28,G31
```

- 汇总报告默认写入运行隔离根的 `pre-device-gates-report.md` 与 `pre-device-gates-report.json`，包含 commit、分支、工作区状态、OS/PowerShell/Python/SQLite/Node/pnpm/Java/CPU/RAM 版本、每个 Gate 的通过数 / 跳过数 / 耗时 / 性能阈值与实测值、逐步骤日志路径与失败输出尾部。
- G31 Playwright 端口默认使用本任务预留的 `18543`（后端）/ `15543`（前端），可用 `E2E_BACKEND_PORT` / `E2E_FRONTEND_PORT` 覆盖；运行时目录通过 `V2_E2E_RUNTIME_DIR` 隔离。
- R2 已在隔离环境使用锁定的 `openapi-typescript` 重新生成 `schema.d.ts`，同步既有 JSDoc 差异；后续任何生成差异均阻断 G29。

### R1 基线实测（2026-12-19，P7 收尾，旧判定口径）

> 以下为 R1 原始实测记录；当时 G29 对 JSDoc 差异告警但不阻断，不能作为 R2 严格零漂移的通过证据。

- 环境：Windows 11 / AMD Ryzen 7 7800X3D / 31.1 GB RAM / PowerShell 5.1 / Python 3.12.16 / SQLite 3.53.1 / Node v24.9.0 / pnpm 12.28.0 / OpenJDK 21.0.10；分支 `feat/v2-pre-device-gates`，基准 `e25f8652fe1ca81cf1b67a729543d22d4d97e99c`，运行隔离根 `C:/Users/Administrator/.codex/tmp/v2-pre-device-gates-runtime`。
- 全量结果：**Gate 31/31 通过，用例 666/666 通过，skipped=0，总耗时约 224 s，脚本退出码 0**。
- G27：50 人混排（25 队员 + 25 轻量）、150 次上传、25 条正式赛轨迹（含强制关赛竞态与 72h 内补传）、10 次训练，重型用例耗时约 9–13 s，数据库 `PRAGMA integrity_check=ok`，零错乱。
- G28：90000 点（3 人 × 30000 点，gzip 载荷 766580 B）连续 3 次 HTTP 采样 1196.96 / 1076.40 / 1092.98 ms，**p95=1196.96 ms < 1500 ms**；SQLite 原生内存峰值 **8.53 MB**（增量 6.99 MB）< 64 MB。
- G31：4/4 用例通过（队员 CSV 导入、历史全员筛选、复用训练开关、IMAGE 叠图与分段懒加载回放），无跳过。
- 汇总报告与各步骤日志位于上述隔离运行根（`pre-device-gates-report.md` / `.json`、`logs/`、`metrics/`），属于验证产物不入库；运行后工作树无临时数据库、密钥或测试产物残留。

## 放行规则

- 分层入口：`scripts/run_pre_device_gates.ps1` 仍可独立执行 Gate（严格要求**退出码 0 且强制集 `skipped == 0`**）；分项验收由 `scripts/run_v2_acceptance.ps1 -Action RunItem -Item Gxx` 以固定候选逐 Gate 独立执行/封存（每阶段报告须恰含本项单 Gate，复用原 `report.py` 单 Gate 判定与阈值）；完整 Release 套件一次性执行入口已移除。同批次预声明 `G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`（46 项），由 `Finalize` 同候选、同固定测试构建、同固定正式 APK/签名与每机恢复/证据完整性核验后写出 `reports/batch-acceptance.{md,json}`、`batch-coverage.json`、`batch-evidence.sha256`，报告契约见 [v2-simulation-acceptance.md](v2-simulation-acceptance.md)。
- `GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 均按自动化证据签收，不再设置人工功能点测或户外跑测：`GATE-V2.0` / `GATE-V2.1` 按对应 AUTO 集、故事与 W/M 断言判定；`GATE-V2.2-FIELD` 要求同一正式批次全套 `G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`、全部 W/M/F 断言最终采纳通过且 `Release` 模式 `release_eligible = true`（无缺项/重复采纳、`failed = 0`、`skipped = 0`、两台不同真机分时 D04 各 300s 固定分母且每机采样 ≥285/300、窗口 ≥57/60、覆盖率 ≥95%、注入 ≥99%、最长缺失 ≤30s，D02 A→B→A 跨真机链连续，Release APK 无测试桥/素材/附加权限/导出组件/调试入口且签名验证通过，探针/固定构建/恢复/证据哈希完整）。仅 `Release` 模式且独立检验与合入后由主控正式签收；人工仅保留 UI 视觉风格审查；历史 Quick/Diagnostic/单场景/跨提交报告只读追溯，不得拼接。
- 分项验收入口使用：`Probe`（只读探针）→ `CreateBatch`（仓库外新批次根）→ `BuildBatch`（固定构建/APK/签名绑定）→ 逐项 `RunItem`（仅一个 Item；失败/无效项可单项重测并保留历史）→ `PauseBatch`/`ResumeBatch`（连续性校验）→ `Finalize`/`Status`（汇总/只读状态）；旧运行根仅 `Legacy` 只读解析且始终 `release_eligible=false`。探针实测与逐断言覆盖映射见 [v2-staged-acceptance-probe.md](v2-staged-acceptance-probe.md)。
