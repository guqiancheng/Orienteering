# V2 门禁与用例索引

当前正式签收以 [验收指南](v2-acceptance-guide.md) 的分项口径与 `V2-ZERO-TOUCH-CORE` / `V2-ZERO-TOUCH-GUARD`（选项 A，C01–C08）契约为准：默认 `dual_online` 双 USB 常驻编排（`RunAll` / `RestoreStage` / `DeviceFast`）、`D02 dual_direct` 直通与 `D04` 正式 120 秒窗口（120 样本 / 24 窗，每机独立 ≥114 样本、≥23 窗、覆盖率 ≥95%、注入率 ≥99%、最长缺失 ≤30s，历史 300s 报告保留原始分母），并启用设备守护（`cdp-forwards.json` 按归属精确回收、真实电量 ≥25% 门禁、`stay_on_while_plugged_in` 位掩码保护与按序基线恢复、动态滑屏、不修改全局 DND、沿用 `wakeup_for_keyguard_notification=0`、ADB 分级掉线处理且不默认重启 `adb server`）。以下历史映射中的一次性 Release 全套或旧 300s 描述仅供追溯，不作为当前执行要求。

## v2 自动化 Gate 清单（G01–G31）

> 本索引汇总 G01–G31 与里程碑归属，当前裁决与正式批次操作见 [验收指南](v2-acceptance-guide.md)。

### 里程碑聚合门禁映射

| 聚合门禁 | 里程碑 | 覆盖 Gate |
| --- | --- | --- |
| GATE-V2.0-AUTO | v2.0 | G01、G02、G19、G22、G25、G26、G29、G30 |
| GATE-V2.1-AUTO | v2.1 | G03–G11、G20、G21、G29 |
| GATE-V2.2-AUTO | v2.2 | G12–G18、G23、G24、G27、G28、G31（运行 `scripts/run_pre_device_gates.ps1` 退出码 0 且强制 `skipped == 0`） |

### G01–G31 细则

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
| G12 | 72 小时补传窗口 | pytest：模拟时钟 `72h` 内补传成功、逾期 `410 TRACK_WINDOW_CLOSED`，成绩与 `state_version` 不变 | GATE-V2.2-AUTO |
| G13 | 训练资格与固定窗（含 F02） | pytest：`prepare` 响应丢失幂等重放不延后 `expires_at`、异赛事 `409`、开关/停用后已开跑仍可提交、超期 `410 TRAINING_WINDOW_CLOSED` 收口 | GATE-V2.2-AUTO |
| G14 | 训练两步幂等 | pytest：重复 `finish` 200 幂等、异内容 `409 TRAINING_CONFLICT`、分段轨迹幂等与跨 boot `duration_ms=None` | GATE-V2.2-AUTO |
| G15 | 训练物理隔离 | pytest：对 `ENDED` 赛事跑 10 次训练并上传，原赛事榜单、人数与 `state_version` 前后全等 | GATE-V2.2-AUTO |
| G16 | 纸质图与零相机（含 F06） | Vitest + pytest：正式赛与赛后训练全流程零电子地图图片下载请求；训练零相机/OCR/原片写入 | GATE-V2.2-AUTO |
| G17 | 原生服务状态机（PC+设备分层） | PC 层 `client\android\gradlew.bat testDebugUnitTest` + Vitest：精细定位/通知前检、6 小时自停、状态机；设备层由 SIM-DEVICE `D01`/`D06` 与 `D04` 锁屏 5 分钟（300 s）驻留自动覆盖 `TrackRecorderService` 启停与权限撤回 | GATE-V2.2-AUTO |
| G18 | 原生分段与受控重启（含 F07） | PC 层 `gradlew.bat testDebugUnitTest` + Vitest：跨 `bootId` 新段、停服务→flush→关句柄后再删文件；设备层由 SIM-DEVICE `D05` 自动覆盖受控强杀/重启与最近任务重开后的新段追加与旧段完好 | GATE-V2.2-AUTO |
| G19 | 媒体清理与时间注入（含 F06） | pytest：构造 `PunchAttempt` + `BaseImage`，向 `verification.recover(min_age_seconds=0)` 注入零等待阈值执行清理与重启恢复，断言原片删除而 `BaseImage`/产物/轨迹完整 | GATE-V2.0-AUTO |
| G20 | 鉴权五类凭证隔离 | pytest：互换 Admin/EventAdmin/Athlete/TrainingUpload/Run 五类 Token 全部 401/403，跨赛事仲裁轨迹拒绝 | GATE-V2.1-AUTO |
| G21 | 登录双维度限流 | pytest：先限流后 scrypt，按 `member_code` 规范化与 IP 触发 `429`，4,096 LRU 上限 | GATE-V2.1-AUTO |
| G22 | CSV 公式注入 | pytest：含前导空格 `= + - @`、`\t`、`\r`、引号及中文经 `csv.reader` 回读验证 | GATE-V2.0-AUTO |
| G23 | gzip 载荷边界 | pytest：压缩/解压炸弹 `413`、`NaN/越界` `422`、并发短写事务无锁死 | GATE-V2.2-AUTO |
| G24 | `IMAGE` 像素配准 | pytest：含 `2,000×1,000` 非正方形底图 3 点相似（`<1e-6 m`）、4 点仿射、近共线退化 | GATE-V2.2-AUTO |
| G25 | 历史统计口径 | pytest：`LEGACY`/`RETAKE_V2` 补拍/缺件/异常时钟下统计与 `result_detail` 一致 | GATE-V2.0-AUTO |
| G26 | PNG 战报渲染 | pytest：50 人榜单 PNG 有效、尺寸与像素上限、非空白中文/徽章像素断言、`media/` 无新增 | GATE-V2.0-AUTO |
| G27 | 50 人重型并发 | `pytest tests/heavy -m heavy`：混排并发报名/上传/轨迹/强制关赛/72 小时补传/10 次训练零错乱 | GATE-V2.2-AUTO |
| G28 | 90,000 点分析性能（含 F07） | pytest unit（确定性）：O(1) 查询数、内存与网格上界；`tests/heavy` 在基准测试机（记录 CPU/RAM/SQLite 版本）连续 3 次采样断言 **p95 < 1.5 s** | GATE-V2.2-AUTO |
| G29 | 静态质量与契约零漂移 | `ruff check .` + `oxlint` + `typecheck` + `test_openapi_contract.py` + `schema.d.ts` 零漂移 + 双端构建 + `assembleDebug` | GATE-V2.0-AUTO、GATE-V2.1-AUTO |
| G30 | `MapLibraryAsset` 清理保护（含 F06） | pytest：独立验证 `media/map-library/` 素材在 `purge-media` 与 `verification.recover(min_age_seconds=0)` 后完好可读 | GATE-V2.0-AUTO |
| G31 | Web 核心交互 E2E（含 F07） | `pnpm exec playwright test -c tests/e2e/playwright.config.ts`：队员导入、历史全员筛选、开关复用、`IMAGE` 分析台叠图与分段懒加载回放 | GATE-V2.2-AUTO |

### 实测映射（`scripts/run_pre_device_gates.ps1`）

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
| G12 | `pytest tests/unit/test_v2_track_upload_pipeline.py::test_g12_grace_window_and_frozen_results` | 72 小时补传窗口与冻结成绩 |
| G13 | `pytest tests/unit/test_v2_training_backend.py::test_g13_g16_courses_prepare_fixed_window_and_mid_run_changes` | 训练 prepare 资格/幂等/固定窗 |
| G14 | `pytest tests/unit/test_v2_training_backend.py::test_g14_finish_idempotency_scoring_clock_anomaly_and_poster` | finish 两步幂等 |
| G15 | `pytest tests/unit/test_v2_training_backend.py::test_g15_physical_isolation_across_10_training_runs` | 10 次训练物理隔离 |
| G16 | pytest G13/G16 训练测试 + `test_g16_track_upload_writes_no_media_or_photo_files`；Vitest `trainingDomain`、`trainingPages` | 纸质图零相机/零原片 |
| G17 | PC 层：`gradlew.bat testDebugUnitTest` + Vitest `trackRecorder`、`trackSegments`、`trackUploadQueue` | 设备层由 SIM-DEVICE `D01`/`D06` 与 `D04` 锁屏 5 分钟（300 s）驻留自动验收（由 SIM-GATE 统一汇总，不再人工覆盖） |
| G18 | PC 层：`gradlew.bat testDebugUnitTest` + Vitest `trackSegments`、`trackUploadQueue`、`takeoverTrackRecording`、`trackExitCleanup`、`retainedTrackGc` | 设备层受控强杀/重启由 SIM-DEVICE `D05` 自动验收（由 SIM-GATE 统一汇总，不再人工覆盖） |
| G19 | `pytest tests/unit/test_v2_history_backend.py::test_recover_time_injection_cleans_orphans_and_protects_pictures` | 时间注入清理与图片保护 |
| G20 | pytest `test_g20_five_token_class_isolation` + `test_g20_analysis_segments_and_arbitration_token_isolation` | 五类凭证隔离 |
| G21 | pytest `test_v2_athlete_backend.py` 6 项（限流 3 项、令牌隔离、待核验隐藏、核时投影）+ Vitest `athleteHistoryView.test.tsx` | 登录双维度限流与隐藏待核验时长 |
| G22 | `pytest tests/unit/test_v2_history_backend.py::test_history_csv_bom_and_formula_neutralising` | CSV BOM/公式中和 |
| G23 | `pytest tests/unit/test_v2_track_upload_pipeline.py::test_g23_limits_validation_and_concurrent_short_writes` + Vitest `trackSegments`、`trackUploadQueue` | gzip 载荷边界与并发短写 |
| G24 | pytest `test_g24_image_registration_similarity_affine_and_degraded` + `test_g24_north_up_non_square_similarity_and_rms_regression` | IMAGE 像素配准 |
| G25 | pytest `test_history_all_runs_control_stats_and_leg_stats` + `test_leg_stats_without_distance_keeps_duration_samples` | 历史统计口径 |
| G26 | pytest 战报 PNG / 空赛事像素上限 / 热力缩略图兼容与 API 接线（4 项） | 战报 PNG 与 `media/` 零写入 |
| G27 | `pytest tests/heavy/test_g27_mixed_concurrency.py` | 50 人（25 队员 + 25 轻量）混排并发报名/150 次上传/25 条轨迹/强制关赛竞态/72 小时补传/10 次训练；输出 `g27.json` 指标 |
| G28 | pytest unit G28 两项 + `pytest tests/heavy/test_g28_analysis_perf.py` | 重型测试连续 3 次 HTTP 采样统计 p95，断言 **p95 < 1.5 s**，并用 `sqlite3_memory_highwater` 探针断言原生内存峰值 `< 64 MB`；记录 CPU/RAM/SQLite 版本并输出 `g28.json` |
| G29 | `ruff check .` → `pnpm lint` → `pnpm typecheck` → `pytest tests/unit/test_openapi_contract.py` → schema 零漂移 → `build:web` → `build:mobile` → `gradlew.bat assembleDebug` | schema 零漂移步骤导出 OpenAPI 后用锁定 `openapi-typescript` 生成临时文件与 `schema.d.ts` 比对；仅统一换行后严格比较；注释、类型或路径存在任何差异均阻断 |
| G30 | pytest purge-media 3 项 + `test_recover_time_injection_cleans_orphans_and_protects_pictures` | `MapLibraryAsset` 在清理/恢复后完好 |
| G31 | `pnpm exec playwright test -c tests/e2e/playwright.config.ts tests/e2e/v2-pre-device-gates.spec.ts` | 队员 CSV 导入、历史全员筛选、复用训练开关、IMAGE 分析台叠图、分段懒加载回放；使用隔离 `IMAGE` 演示赛事，不依赖高德 Key |

#### 报告与运行入口

```powershell
# 全量强制集（默认 G01–G31）
powershell -ExecutionPolicy Bypass -File scripts/run_pre_device_gates.ps1
# 聚焦排查（仅运行指定 Gate，最终放行仍须全量）
powershell -ExecutionPolicy Bypass -File scripts/run_pre_device_gates.ps1 -Gates G27,G28,G31
```

- 汇总报告默认写入运行隔离根的 `pre-device-gates-report.md` 与 `pre-device-gates-report.json`，包含 commit、分支、工作区状态、OS/PowerShell/Python/SQLite/Node/pnpm/Java/CPU/RAM 版本、每个 Gate 的通过数 / 跳过数 / 耗时 / 性能阈值与实测值、逐步骤日志路径与失败输出尾部。
- G31 Playwright 端口默认使用本任务预留的 `18543`（后端）/ `15543`（前端），可用 `E2E_BACKEND_PORT` / `E2E_FRONTEND_PORT` 覆盖；运行时目录通过 `V2_E2E_RUNTIME_DIR` 隔离。
- R2 已在隔离环境使用锁定的 `openapi-typescript` 重新生成 `schema.d.ts`，同步既有 JSDoc 差异；后续任何生成差异均阻断 G29。

#### R1 基线实测（2026-12-19，P7 收尾，旧判定口径）

> 以下为 R1 原始实测记录；当时 G29 对 JSDoc 差异告警但不阻断，不能作为 R2 严格零漂移的通过证据。

- 环境：Windows 11 / AMD Ryzen 7 7800X3D / 31.1 GB RAM / PowerShell 5.1 / Python 3.12.16 / SQLite 3.53.1 / Node v24.9.0 / pnpm 12.28.0 / OpenJDK 21.0.10；分支 `feat/v2-pre-device-gates`，基准 `e25f8652fe1ca81cf1b67a729543d22d4d97e99c`，运行隔离根 `C:/Users/Administrator/.codex/tmp/v2-pre-device-gates-runtime`。
- 全量结果：**Gate 31/31 通过，用例 666/666 通过，skipped=0，总耗时约 224 s，脚本退出码 0**。
- G27：50 人混排（25 队员 + 25 轻量）、150 次上传、25 条正式赛轨迹（含强制关赛竞态与 72 小时内补传）、10 次训练，重型用例耗时约 9–13 s，数据库 `PRAGMA integrity_check=ok`，零错乱。
- G28：90,000 点（3 人 × 30,000 点，gzip 载荷 766,580 B）连续 3 次 HTTP 采样 1,196.96 / 1,076.40 / 1,092.98 ms，**p95 = 1,196.96 ms < 1,500 ms**；SQLite 原生内存峰值 **8.53 MB**（增量 6.99 MB）< 64 MB。
- G31：4/4 用例通过（队员 CSV 导入、历史全员筛选、复用训练开关、IMAGE 叠图与分段懒加载回放），无跳过。
- 汇总报告与各步骤日志位于上述隔离运行根（`pre-device-gates-report.md` / `.json`、`logs/`、`metrics/`），属于验证产物不入库；运行后工作树无临时数据库、密钥或测试产物残留。

#### R2 复测（候选 `82fc8b3`）

据[任务记录](../TASKS.csv)中 `GATE-V2.2-AUTO` 的 R2 登记，G27 在 50 人混排、150 次打卡上传的场景中记录零错乱。G28 在 90,000 点、连续 3 次 HTTP 采样下的 p95 为 **1,160.91 ms**，SQLite 原生内存峰值 **8.53 MB**。以上为该候选的历史结果，与上方 R1 基线分开记录。

### 放行规则

- 分层入口：`scripts/run_pre_device_gates.ps1` 仍可独立执行 Gate（严格要求**退出码 0 且强制集 `skipped == 0`**）；分项验收由 `scripts/run_v2_acceptance.ps1 -Action RunItem -Item Gxx` 以固定候选逐 Gate 独立执行/封存（每阶段报告须恰含本项单 Gate，复用原 `report.py` 单 Gate 判定与阈值）；完整 Release 套件一次性执行入口已移除。同批次预声明 `G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`（46 项），由 `Finalize` 同候选、同固定测试构建、同固定正式 APK/签名与每机恢复/证据完整性核验后写出 `reports/batch-acceptance.{md,json}`、`batch-coverage.json`、`batch-evidence.sha256`，报告契约见 [v2-acceptance-guide.md](v2-acceptance-guide.md)。
- `GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 均按自动化证据签收，不再设置人工功能点测或户外跑测：`GATE-V2.0` / `GATE-V2.1` 按对应 AUTO 集、故事与 W/M 断言判定；`GATE-V2.2-FIELD` 要求同一正式批次全套 `G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`、全部 W/M/F 断言最终采纳通过且 `Release` 模式 `release_eligible = true`（无缺项/重复采纳、`failed = 0`、`skipped = 0`、两台不同真机分时 D04 各 300 s 固定分母且每机采样 ≥285/300、窗口 ≥57/60、覆盖率 ≥95%、注入 ≥99%、最长缺失 ≤ 30 s，D02 A→B→A 跨真机链连续，Release APK 无测试桥/素材/附加权限/导出组件/调试入口且签名验证通过，探针/固定构建/恢复/证据哈希完整）。仅 `Release` 模式且独立检验与合入后由主控正式签收；人工仅保留 UI 视觉风格审查；历史 Quick/Diagnostic/单场景/跨提交报告只读追溯，不得拼接。
- 分项验收入口使用：`Probe`（只读探针）→ `CreateBatch`（仓库外新批次根）→ `BuildBatch`（固定构建/APK/签名绑定）→ 逐项 `RunItem`（仅一个 Item；失败/无效项可单项重测并保留历史）→ `PauseBatch`/`ResumeBatch`（连续性校验）→ `Finalize`/`Status`（汇总/只读状态）；旧运行根仅 `Legacy` 只读解析且始终 `release_eligible=false`。探针实测与逐断言覆盖映射见 [v2-acceptance-guide.md](v2-acceptance-guide.md)。


## v2-sim-pc 场景与断言映射

### V2 PC 无人值守仿真（SIM-PC）

本小节描述 SIM-PC 的 PC 全栈仿真落地（对应 [验收指南](v2-acceptance-guide.md)「逐断言覆盖映射与证据来源」中的 S01–S06 故事）：两个浏览器（Web 管理端 + 移动端 Web 构建）在真实 FastAPI 服务、真实 SQLite 数据目录与真实产物文件上完成 S01–S06 六个故事。所有断言由独立 Python 证据脚本对下载字节、数据库与公开 API 响应复核，不以 UI 文本自证。

> **2026-12-20 分项验收同步（R1 实现，已合入 master）**：正式验收不再一次执行全部故事，而由 `scripts/run_v2_acceptance.ps1 -Action RunItem -Item Sxx` 以固定候选 `-Commit` 逐故事执行、校验并归档到同批次阶段包（`evidence/pc.json`、`evidence/pc-run.json`、`evidence/Sxx/{checks.json,tests.json,...}`）；仅本故事结果进入该阶段，失败/证据无效项可单项重测并保留历史。`run_sim_pc.ps1 -Scenario S01,S04` 仍仅作独立聚焦诊断，不构成批次正式通过；详见 [验收指南](v2-acceptance-guide.md)。

### 架构与隔离

| 组件 | 说明 |
| --- | --- |
| `server/tests/heavy/sim_pc/coordinator.py` | 每个故事独立新建 `data` 目录、随机 `APP_SECRET_KEY`、独立端口（后端 18661，S02 异服 18662）并运行 `alembic upgrade head`；执行 Playwright 并汇总 `pc.json`。不桩任何业务路由。 |
| `client/tests/e2e/sim-pc/playwright.config.ts` | 单 worker、零重试、无跳过；`tests.json`/`checks.json`/附件全部写入外部 `SIM_DIR`，不污染工作树。 |
| `observations.ts` | 强制启动 `dist-web`(15661) 与 `dist-mobile`(15662) 预览服务并代理 `/api` 到 18661；封装 `verify`（证据脚本）、`fixture`（输入夹具）与 `done`（断言编号清单）。 |
| `browser-device.ts` | 角色浏览器会话（独立 Chromium 与 BrowserContext、可带虚拟摄像头 Y4M 文件）、真实文件选择器拍照、3 秒长按、以及仅用于纸质图训练的虚拟 `NativeGps` 传感器输入桥。 |
| `actors.ts` | 真实页面动作：Web 管理员登录、赛事管理员 PIN 登录、队员登录/注销、扫码/输入赛事码报名、起表、确认成绩、提交申诉、返回队员主页、切换服务器、领用取回码。 |
| `scenario-data.ts` | 通过公开 API 准备合法前置条件（开放赛事、异服赛事、地图素材库对照）与会话/文件读取工具。 |
| `server/tests/heavy/sim_pc/fixtures.py` | 只生成输入：BOM CSV、PIL 控制点符号照片（A7/T4/模糊）、实际二维码 PNG→Y4M 视频。 |
| `server/tests/heavy/sim_pc/evidence.py` | 只读证据：直接读取故事数据库（`mode=ro` + `query_only`）与下载文件，独立核对结果、分段、清理、PNG 解码像素、统计口径。 |

端口与运行时：15661（Web 预览）/15662（移动端预览）/18661（主后端）/18662（S02 异服后端，仅 `S02` 启动）。每个故事使用全新数据目录；证据与截图、轨迹、日志仅存于外部 `SIM_DIR`。

#### 硬件输入与前置条件边界

- **扫码**：从发布页读取实际 `join-qr-image` 字节 → `fixtures.py qr` 转成 Y4M → Chromium `--use-file-for-fake-video-capture` 虚拟摄像头 → 页面真实解码（断言输入框等于赛事码）。
- **照片打卡**：真实 `input[type=file]` 选择由 `fixtures.py photo` 生成的照片；判分完全由服务端 RapidOCR 与定位规则完成（S01 使用编辑器首存自动分配的点标码生成对应照片）。
- **训练传感器**：`S06` 的成员浏览器会话通过 `addInitScript` 注入虚拟 `NativeGps`（提供 `lat/lng/accuracy/provider` 读数与空轨迹探针结果），仅作为 PC 没有真机传感器的硬件输入替代；不修改令牌、业务 Store、提交载荷或 `is_mock_location` 标记。明确 mock 配置另起无传感器会话验证被生产构建拒绝（服务端记录 no-fix 与 `is_mock_location=false`，未采购任何伪造）。
- **API 前置条件**：仅用于在被测动作之前建立合法状态（如 S04 的跨开机核时、自然偏移、缺件选手、S02 异服对照记录、S06 双段训练轨迹与分段上传）。浏览器 Web 构建无原生前台轨迹服务，S03/S04 的轨迹段通过公开轨迹接口以各演员 UI 实际领用的 run_token 上传；不替代任何 UI 验收动作。
- **不伪造**：没有业务路由桩、没有改包、没有改令牌/结果/封存文件。S04 将 `REVIEW_WINDOW_SECONDS` 设为真实的 1 秒服务端配置，使正常关赛在仿真时间窗内可达。

### 故事与映射

| 故事 | 断言 | 主要动作 | 独立核对 |
| --- | --- | --- | --- |
| S01 社团混排 | W01 M01 M02 M03 M04 M06 | 错误口令重试；BOM CSV 导入（空格/重复/坏口令/空组）；新建 IMAGE 赛事并凭素材库导入；图片编辑器落点绑定真实坐标、保存、出图、发布；两台虚拟摄像头设备真实扫码；队员与轻量独立报名、OCR 打卡、确认；裁判错 PIN 后重试并正常关赛；同榜徽章与历史页；选手请求日志零地图产物 | `s01`：赛事已结束、产物文件就绪、导入仅 3 人、同场 2 记录模式/分组快照/3 位号码/双点通过 |
| S02 隔离与退赛 | M07 M08 M09 M10 M11 F08 | 未关赛返主页再继续确认；轻量无效成绩返主页仍可申诉；另一队员未确认即注销重登无操作权；本人重登历史可见；异账号 0 条；切换异服只看到异服自己的记录并切换恢复；线上完成记录退出不发 `/exit`；轻量断网长按退赛、冷开仍为已弃权、回网自动补传 | `s02`：4 条记录状态（已确认/无效未确认/已弃权/有效保留）、仅 1 条 ABANDONED |
| S03 失联取回 | M12 M13 | 成员本地起表后断网打卡；服务端预存 A 轨迹段；裁判页面签发一次性码；新设备设置页领用进入候赛、起表续跑、OCR 打卡确认；旧凭证 401 停传；B 新段追加 | `s03`：run_id/姓名/组别/模式保持、单条记录、旧段摘要不变、两段不同 boot、旧本地 attempt 未迁移、分段 UPLOADED |
| S04 核验申诉核时 | W01 W02 W03 W04 M15 | 真实 UI 模糊原片→重拍；模糊原片无效→提交申诉；跨开机核时；自然 GPS 偏移 OCR 兜底；缺件记录；裁判查看 TrackReferenceCard 段数/点数/断档且判分摘要不变；关赛被待办阻断；驳回申诉、批准核时；正常关赛；Web 历史双模式筛选 | `s04`：5 人结果/申诉/核时/缺件、`history.json` 点位与分段统计按 DB 重算逐项一致 |
| S05 下载与清理 | W05–W12 | 真实下载 CSV（BOM、引号逗号、公式前缀）、战报长图；清理原片；下载字节与客户端解析 | `before/after/downloads/png`：8 张原片与坐标清空、地图/素材/产物/其他赛事不变、CSV 解析与 PNG 尺寸像素 |
| S06 纸图训练与分析 | F13 F14 F16–F20 | 教练关开训练复用并持久化；成员准备、精度下降未通过、返点补打、顺序打卡、停表、断网自动回传、有效结果与历史；零地图/相机/OCR/原片；明确 mock 配置被拒；教练分析台正式赛/训练/对比切换、已知控制点投影、按需加载双段轨迹（含 1 处断档）、播放/暂停/重置、切换清空 | `s06`：训练有效与补打序列、mock 记录无效且无坐标、正式榜/人数/容量/state_version/媒体哈希不变 |

### 证据目录

每次运行在外部 `SIM_DIR` 写出：`pc.json`（总览）、`<故事>/tests.json`、`<故事>/checks.json`、`<故事>/history.json`、`s06-before.json`/`s06-after.json`、`*.log`、`artifacts/`（失败截图与 trace）与数据库 `data/app.db`。

### 命令

```powershell
# 分项批次正式调用（推荐：固定候选提交、单故事独立执行/归档；由 run_v2_acceptance.ps1 独占阶段）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item S01

# 独立聚焦诊断（非批次、非正式签收；-Commit 可指定完整候选 SHA 并在隔离 clone 中检出）
pwsh -File scripts/run_sim_pc.ps1 -Scenario S01 -Commit <完整SHA>   # 单故事
pwsh -File scripts/run_sim_pc.ps1 -Scenario S01,S04                 # 子集诊断

# 仅安装 Windows PowerShell 5.1 时改用：
powershell -ExecutionPolicy Bypass -File scripts/run_sim_pc.ps1 -Scenario S01 -Commit <完整SHA>
powershell -ExecutionPolicy Bypass -File scripts/run_sim_pc.ps1 -Scenario S01,S04

# 轻量工具自检
server/.venv/Scripts/python.exe -m pytest server/tests/heavy/sim_pc/test_sim_pc.py -q
```

退出码：0 所选故事 PASS；1 存在 NEEDS_FIX；2 克隆/构建失败；3 证据不完整或环境错误。`PC` 独立结果为本地仿真诊断，始终 `release_eligible=false`，不能替代批次分项汇总与 Release 正式放行；阶段端口（15661/15662/18661/18662 及探针核验 15663）须按阶段独占并在执行后核验释放。

### 已知边界

- 浏览器 Web 构建没有原生前台定位/轨迹探针与系统相机，因此轨迹分段上传与传感器读数在 PC 以公开接口/虚拟传感器桥提供输入；真实原生录迹、锁屏与权限行为由 SIM-DEVICE 覆盖。
- PC 场景时长约 2.5 分钟（全部 6 个故事），单独故事 6–42 秒。
- 测试照片依赖服务端 RapidOCR 对渲染字形（A7/T4）的识别；模糊图作为失败原片。


## v2-sim-device 场景与断言映射

### V2 双真机无人值守仿真（SIM-DEVICE）

> **2026-12-20 负责人裁决**：正式验收在同一候选、同一正式批次逐项执行并独立验证，不再要求完整 Release 套件或失败后整套重跑；双端业务一端可用非真机，两台不同真机可分时完成锁屏与跨真机接管。裁决、实现、探针与断言映射见 [验收指南](v2-acceptance-guide.md)。R3 已独立检验 PASS，实际正式批次仍须满足全部证据与恢复条件；双机同时在线和旧运行仅为历史记录。

### 分项验收设备适配（R1 实现，R2 修复同步）

- **单机阶段发现与身份核对（R2）**：`-DeviceRole A|B` 与 `-ChainPhase A1|B|A2` 只要求当前角色真机在线，入口与预检不再要求两台手机同时在线；另一角色从批次持久真机身份或 `chain.json` 核对，`register-device` 拒绝角色/型号/serial 变化及 A/B 同 serial。`run_sim_device.ps1` 非批次普通运行也会检查共享锁根的待恢复记录，存在待恢复设备时拒绝使用；设备驱动只要求活动角色 serial 环境变量。探针按当前在线角色逐个校验真机身份（重复角色或同 serial 阻断）。
- **D02 A1 双端业务边界**：`RunItem -Item D02 -ChainPhase A1` 先执行双端业务，仍需要 A 真机与 B 端点（真实 B 或显式批准并标记的模拟器）；随后链阶段 `A1` 本身只连接 A，`B` 阶段只连接 B，`A2` 只连接 A。A1/B 持久登记共享待恢复（`pending_resume` + `chain_id`）与批次待恢复，仅同批次同链后续阶段可接续，其他批次和普通设备任务被拒绝；A2 仅恢复并核验当前在线且已持锁的 A；B 经 `-Action RestoreChainRole` / `-RestoreOnly` 独立持锁恢复与核验；全部角色恢复完成后才可清除待恢复并封存 D02。
- **D04 分时单机**：`run_sim_device.ps1 -Scenario D04 -DeviceRole A|B` 只预检/锁/重置/取证/恢复活动角色；驱动从 `SIM_STAGE_ROLE` 进入单机完整锁屏流程（固定 300 s 分母，各机独立 285 样本/57 窗/95%/99%/30 s 阈值），在场景目录生成阶段校验所需独立文件 `lock-proof.json`、`native-snapshot.ndjson`、`injection.ndjson`、`server-segments.json`（另有 `result.json` 标记 `partial_scope=d04_device` 与 `coverage_<role>`）。两机部件在同一 stage 分时非重叠、serial 不同且仅真实设备，不平均不补造。
- **D02 双端业务 + A→B→A 链**：双端业务可显式允许一端非真机（`-EndpointRoleB emulator -AllowEmulatorB`，仅 D01/D02，需探针能力 PASS 与真实硬件属性标记一致）；链阶段用 `-Scenario D02 -ChainPhase A1|B|A2 -ChainDir <仓库外共享链目录> -DeviceRole A|B`，共享同一后端数据/应用离线旧态/`chain.json` 连续性与 `pending-state.json` 待续；A1 仅 A 失联起表/旧段/取回码与旧尝试持久化（M12），B 仅 B 领用接管/新段/尝试归属（M13），A2 仅 A 回网旧 token 401/停传与历史/缓存隔离（M08/M09/M14），结果均带顶层 `partial_scope=d02_chain_phase`、`chain_phase`、`chain_id` 与连续 `input/output_state_digest`；中间阶段不清除应用状态；A2 仅恢复并核验当前在线且已持锁的 A，B 经 `-Action RestoreChainRole` / `-RestoreOnly` 独立持锁恢复与核验，全部角色恢复完成后才可封存 D02。链阶段只接受真实且不同的 A/B 真机，非真机不替代真机观察。
- **锁/恢复/端点标记**：活动设备预检/安装/基线保存前即取得共享每机锁（`%USERPROFILE%/.codex/tmp/orienteering-sim/device/locks` 与批次共享锁根），退出按恢复结果更新待恢复日志并释放；`device.json` 记录 `device_locks`、`endpoint_sources`、`build`（固定 APK SHA-256）、`stage_role`/`chain_phase` 与逐场景恢复；非真机通过 `getprop` 与预检端点分类如实标记，不得冒充真机。正式批次阶段包归档 `device-run.json` 与链阶段 `pending-state.json`；`admin_password` 仅留在仓库外链目录，不写入阶段证据。
- 固定构建：传 `-ApkSim`/`-ApkLocation` 时跳过重建与同步，使用批次 `BuildBatch` 固定测试 APK；D03/D05/D06 保持既有断言与流程，且仅真实设备。

本小节描述 SIM-DEVICE 的落地（对应 [验收指南](v2-acceptance-guide.md)「逐断言覆盖映射与证据来源」中的 D01–D06 场景）：通过 ADB 自动匹配小米 17 Ultra（A）与小米 12 Ultra（B），安装独立 `com.orienteering.app.sim`（simDebug 构建）与独立定位源 `com.orienteering.sim.location`，保留正式包 `com.orienteering.app` 数据与安全锁，通过目标 PID 的 WebView CDP 用 Playwright 操作真实移动端页面，并对服务端 SQLite、原生轨迹文件、独立注入日志与系统状态做交叉取证。

### 结构与隔离

| 组件 | 说明 |
| --- | --- |
| `scripts/run_sim_device.ps1` | 从 clean commit 建临时本地 clone（`--no-hardlinks` detached），`uv sync --frozen` / `pnpm install --frozen-lockfile --prefer-offline`，构建 `assembleSimDebug`、`assembleSimDebugAndroidTest` 与独立定位 APK，运行预检，逐场景起独立 LAN 后端（0.0.0.0:18663，全新 data/app.db），执行 `device-runner.ts`。外层 `finally` 与设备互斥锁（`pair.lock`）覆盖预检前基线保存、逐场景恢复与退出恢复；恢复清单持久化到 `pending-restore.json` 并合并双机失败，下一次启动优先重试历史未恢复设备；场景恢复失败立即停止后续场景。核对 node 退出码与 `result.json` 的 commit/run_id/mode/scenario/status 一致性，输出 `device.json`（`release_eligible=false`）。退出码 0 PASS / 1 NEEDS_FIX / 2 BLOCKED_ENV / 3 INVALID_EVIDENCE / 4 RESTORE_FAILED。 |
| `scripts/sim-device/adb.ps1` | 设备按型号/产品名自动匹配（25128PNA1C/nezha=A，2203121C/thor=B）、包与权限状态、APK 哈希、appop、网络/电源快照；JSON 原子写入使用 .NET SHA256（不依赖子进程 `Get-FileHash`）。 |
| `scripts/sim-device/preflight.ps1` | 自动安装/校验两个独立 APK（`adb install -r`；`USER_RESTRICTED` 如实阻断不修改系统安全设置）、标准 `pm grant` 逐项授权并反复复核 `granted=true`、定位 App `mock_location` appop 与 SIM App `SCHEDULE_EXACT_ALARM` appop、禁止 SIM App 自任 mock provider、校验 `adb reverse` 为空与真实 LAN 子网、屏幕唤醒/解锁预检；写 `preflight.json`/`preflight-state.json`。独立运行预检默认只读（不安装、不授权、不唤醒，`-Install`/`-ForceInstall` 仅允许由 `run_sim_device.ps1` 托管调用）。 |
| `scripts/sim-device/network.ps1` | 标准开关 `cmd connectivity airplane-mode` / `svc wifi` / `svc data` 离线与在线切换、恢复与系统状态证明（Active default network、wlan IP、adb reverse）；恢复按保存快照逐开关还原（含 wifi/data 关闭与原 airplane 状态），不只强制上线。 |
| `scripts/sim-device/power.ps1` | `dumpsys battery unplug` / `reset`（重置后回读 AC/USB/Wireless 与基线一致）、`KEYCODE_SLEEP` 息屏锁屏（系统状态取证）、唤醒与 `wm dismiss-keyguard` 恢复；按基线 `awake` 状态决定是否恢复息屏；不修改安全锁。 |
| `scripts/sim-device/restoration.ps1` | 预检前与场景前保存电池/网络/权限/appop/转发/服务/屏幕基线；finally 停止测试服务（STOP Intent 在旧进程存活或已死亡时都会清理遗留 mock provider）、清理两个隔离包数据、必要时先唤醒并解除无安全凭证锁屏后 6 轮复核权限/appop 基线、清理测试 forward/reverse、按快照恢复网络与电池、唤醒解锁、8 秒轮询确认 mock provider 已清除；任何恢复缺口写 `restore-manifest.json` 并合并双机 pending，阻断后续（退出码 4）。 |
| `scripts/sim-device/evidence.ps1` | 拉取电量、电源、窗口策略、网络、位置、服务、进程冻结状态、logcat 摘要、截图、原生 `tracks/*` 与定位 `feed.ndjson`/`feed-status.json`（二进制安全），写 `summary.json` 与文件哈希；关键取证缺失/权限拒绝/包不存在直接抛错阻断；logcat 过滤凭据与表单输入；截图缺失阻断；定位/录迹证据缺失记入 summary。 |
| `scripts/sim-device/track_coverage.py` / `test_track_coverage.py` | 单机 D04 覆盖分析：按计划分母（不缩短、不双机平均）计算注入完整率、按 `elapsedRealtimeNanos` 与路线匹配去重/排除非路线样本、支持 `--start-ns/--end-ns` 固定计量窗口（start 包含、end 排除，窗口外样本忽略且不补齐，超长 feed 按计划时长截断）、有效 5 s 窗、独立采样数、最长缺失；失败边界单测覆盖 57/60、56/60、285/300、重复样本、窗口外、setup/tail 排除、长缺失、注入中断、非路线样本与 `TRACK_UNPUBLISHED_PENDING` 收口判定。 |
| `client/android/app/src/simDebug/` | 仅 simDebug：`SimInputInstaller`（showWhenLocked 启动器、启用 WebView 调试、挂载只读 `SimInputBridge`）；`SimInputBridge`（设备信息、带来源的 LocationManager 读数与 mock 标记/appop、原生录迹状态、`tracks/` 文件摘要与哈希，无通用执行入口、不写文件）；`assets/sim/media-input.js`（由驱动经 CDP 显式安装并在每次文档创建时注入，在调用入口统计 Camera `requestPermissions` / `getPhoto` / `getUserMedia`（含参数/夹具失败分支），计数用 `sessionStorage` 跨整页导航累计；仅提供原始扫码帧/相机 JPEG，保留真实 ZXing 解码、Camera 插件调用链、落盘、重拍、核验与服务）。 |
| `tools/sim-location/` | 独立定位 App：`FeedController`（前台 Trampoline 启动/停止/重定位，避免 stopped-state 后台限制）、`LocationFeedService`（LocationManager test provider、可编排 1 Hz 注入、`feed.ndjson` 带 `source:"sim-location"` 与 `feed-status.json`、前台服务 + 有界 PARTIAL_WAKE_LOCK）；每次 START（含重定位）都重新调用 `startForeground` 满足 Android `startForegroundService` 契约；STOP 即使旧进程已被杀也会在新进程清理遗留 mock provider。`RoutePlayer` 支持 `loop`/`out-back`/`line`/`checkpoint`，checkpoint 从上一实际注入定位点出发连续移动（速度 1–8m/s、到点自然停驻、不跳变），`feed.ndjson` 记录 `next_leg` 与独立 fix 序列。不访问被测 App 存储、轨迹或网络。 |
| `client/tests/e2e/sim-device/*.ts` | `cdp.ts`（ADB/WebView socket 按 PID 连接，`noDefaults` 兼容 WebView CDP；最近任务仅识别/移除唯一归属全屏单子任务根任务并兼容 `taskId=数字:` 格式，验证移除消失与重开）；`device-input.ts`（媒体脚本 `addInitScript` 持续注入、缺失观察抛 `Missing camera observation`、JPEG/二维码夹具、定位源注入/重定位/日志读取）；`device-actor.ts`（真实页面操作：设置地址、扫码/手输报名、队员登录/注销、起表、拍照确认、真实 3 s 长按停表/弃权、接管领用、纸图训练、真实 Web 历史页混排徽章核对与截图）；`device-observer.ts`（公开 API 前置、只读 SQLite、桥接读数、证据收集校验、`EvidenceError`；关赛先读取 `end-preview` 再按服务器要求的模式/受影响 run 确认提交；报告/异常/令牌/PIN/密码/脱敏）；`device-scenarios.ts`（D01–D06 R2 全流程，所有 CDP 句柄统一登记关闭）；`device-runner.ts`（六场景预期唯一断言集合校验，拒绝缺失/重复/未知/空断言，关键取证失败阻断，失败保留完成进度与失败步骤，输出 `result.json`/`tests.json`）。 |
| `client/android/app/src/androidTest/java/com/orienteering/app/SimTrackServiceTest.java` | simDebug instrumentation（`testBuildType "simDebug"`，包 `com.orienteering.app.sim.test`）：设备端分段发布与旧段字节保护、停止记录往返、不可见 Activity 启动门禁、SIM App 无 mock appop 时禁止自注册 test provider。 |

### 硬件输入边界

- **定位注入**：仅独立 `com.orienteering.sim.location` 调用 LocationManager `addTestProvider`/`setTestProviderLocation`；SIM App 不持有 `mock_location` appop。测试驱动只通过控制 Intent 下发路线配置并读取其独立日志，不写被测 App 轨迹或令牌。控制点走位使用同一 feed 进程内重定位（不摘除 provider，避免监听丢失），以实际上一定位点为下一段起点连续移动并自然停留，驱动等待真实位置到达（`elapsedRealtimeNanos` 与位移/连续性校验）；重定位与首次启动一样重新调用 `startForeground`，避免 Android FGS 超时回收。
- **扫码**：从服务端下载实际 `join_qr.png` 作为 `window.simMedia.qr`，驱动经 CDP 注入 simDebug 媒体脚本，页面真实 `getUserMedia + ZXing` 解码并核对赛事码；接管码走真实设置页手动输入。
- **拍照**：PIL 渲染 A7/T4 控制点照片为 JPEG data URL，走真实 `Camera.getPhoto` 调用路径、持久化到 `Directory.Data` 与上传队列；GPS 通过真实位置注入使服务端判分。未伪造成绩、令牌或服务端响应。
- **自动化前置**：赛事/报名档案/赛道/发布/关赛/训练开关/裁判取回码由公开 HTTP API 建立；D02 将设备已录制的旧段用 App 自身存储的真实 run token 经公开轨迹接口物化为“失联前已上传段”（同 SIM-PC S03 前置），所有设备动作均由 CDP UI 完成。

### 场景与映射

| 场景 | 断言 | 主要动作与独立核对 |
| --- | --- | --- |
| D01 双机同赛 | F01 F02 M03 M04 M05 | A 队员模式（真实扫码报名、前台服务、轮询取证系统通知 `id=21586`/频道 `track_recorder`、原生轨迹文件）与 B 轻量模式（零连续服务、零原生轨迹文件、无轻量历史缓存）同赛，两控制点连续走位拍照确认、3 s 长按停表上传；DB 核对混排徽章/组别快照/两张有效成绩、A 轨迹段上传而 B 零轨迹零服务；两端核对成绩、榜单条目字段与分数；A/B 手机主页历史核对「队员模式」徽章与轻量不可见；调用真实 Vite Web 页面 `/history/:eventId` 登录后核对两行混排徽章并截图；关赛经 `end-preview` 读取服务器状态后按预览确认受影响者真实关赛至 `ENDED`。 |
| D02 失联接管与隔离 | M08 M09 M12 M13 M14 | A 报名后断网起表打卡；旧段经公开接口物化；读取 A 持久化状态确认真实 attempt id；裁判签一次性码；B 领用同身份续跑并上传新段，读取 B 真实持久化 attempt id 与 DB 归属一一对应；A 回网旧 run token 请求 `/result` 返回 401 `INVALID_TOKEN`，等待 A 客户端进入 `auth_failed` 后确认不再上传；DB 核对单一 run、身份/组别/模式、轮换 token、仅 B 尝试、旧/新两段不同设备前缀可辨断档；另验证返主页保留凭证、主动注销、本人历史重登可见与异账号隔离（空历史提示与无泄露）。 |
| D03 三阶段断网与退赛补发 | F07 F08 F09 F21 M10 M11 | 起表断网→回网补起表；赛中失联离线打卡+停表→回网补图补轨迹；终点断网停表→回网补传；退赛断网长按弃权→回网自动补发 ABANDONED。断网以 `adb reverse --list` 为空、airplane=1/无 wlan IP/Active default network 为 none、真实 curl 退出码（7/28）且输出 `000` 判定，配合服务端收件断言。F21 对轨迹 PUT 请求做原样短延迟（不改请求字节/响应、不干预独立照片上传队列），等待并读取服务端成绩冻结快照（`result_ready_at` 且尚无轨迹段）后放行原请求一次，再比对冻结前后 outcome/duration/clock_review_state/result_detail/event state_version 完全一致。 |
| D04 锁屏长跑 | F04 F05 F06 | 按批次分时执行，记录起表，完成两点连续走位拍照；`dumpsys battery unplug` + `KEYCODE_SLEEP` 后以设备单调 uptime 纳秒与锁屏证明确定固定 120 s（Quick）/300 s（Release）计量窗口；每 30 s 仅通过 ADB /proc 与 dumpsys 取证（电池 false、Asleep/Dozing、keyguard showing、boot_id、进程 PID、mLastWakeTime 不变且单调推进），并监听 `adb wait-for-disconnect`；锁屏前及每次 30 s 取证时只读保存原生段快照；上传后核对赛事封存清单、服务端段摘要及与原生点的 boot/坐标/单调时间锚点，匹配段可补充，服务端毫秒时间按误差保守处理，身份或清单不一致阻断。轨迹样本只取窗口内（`--start-ns/--end-ns`），按每机独立分母计算 95% 样本/窗口、99% 注入完整率与 30 s 最长缺失。收尾按非安全锁流程唤醒并解除无安全凭证锁屏（不改安全锁），立即完成 3 s 长按停表上传，再停止定位源。A 机若被 HyperOS Greeze 冻结则覆盖率如实失败并保留双机独立指标。 |
| D05 强杀/划掉重开 | F10 F11 F12 F20 | 记录 PID 与旧段完整内容；`am force-stop` 确认 PID 消失再冷启恢复同场并新开段，核对旧段完整行/SHA-256 不被截断；最近任务检查仅操作唯一归属（全屏、单子任务根、顶层 Activity 匹配，兼容 `taskId=数字:` 格式）的根任务，核对移除后消失、重启、恢复同场录制及同 run；停表后用真实单调时间每个采样点记录 `settlement.json`（pending 状态、封存标志、活动文件、服务端段数/上传状态、失败原因），以 `check_pending_settlement` 核对无遗留 `.ndjson.active` 且 `TRACK_UNPUBLISHED_PENDING` 不超过 30 s；通过只读 `admin/tracks/RACE/{runId}/segments` 核对服务端段列表与 manifest、回放排序、断档原因（DEVICE_CHANGE/BOOT_CHANGE）及旧段原生点在回放中精确保留。不代发布/改名/删除/上传遗留 `.ndjson.active`，产品阻断如实失败。 |
| D06 纸图训练与权限 | F03 F13 F14 F15 F16 F17 | 结束并开放复用的赛事上，撤相机权限完成纸图连续走位训练（零地图请求、零相机/扫码调用/原片、零 OCR 尝试）；媒体脚本计数从安装持续至训练结果完成（跨整页导航由 init script+sessionStorage 保持），核对请求/拍照/扫码均为 0；核对训练有效、轨迹上传、正式赛事 state_version 与底图不变；客户端 mock GPS 配置在正式构建被拒；分别单独撤精确定位与通知权限，核对 coarse-only/notification 原生门禁返回精确拒绝码、未创建轨迹，并恢复权限再复核；录制中撤定位导致进程终止后重新授权冷启自动新开段恢复、新段实际写点且旧段字节不变。 |

### 命令

```powershell
# 分项批次正式调用（推荐：由 run_v2_acceptance.ps1 独占批次、固定构建与归档；以下为单项示例）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D04 -DeviceRole A
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D04 -DeviceRole B
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase A1
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase B
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase A2
# 双端业务允许模拟器作为 B（仅 D01/D02，仍需探针能力与阶段时硬件标记）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D01 -EndpointRoleB emulator -AllowEmulatorB

# 独立聚焦诊断（非批次、非正式签收；历史 Quick/双机同时模式保留用于追溯）
powershell -ExecutionPolicy Bypass -File scripts/run_sim_device.ps1 -Scenario D01,D02,D03 -Mode Quick
powershell -ExecutionPolicy Bypass -File scripts/run_sim_device.ps1 -Scenario D04 -Mode Release -DeviceRole A -Commit <完整SHA>
# 预检（独立运行默认只读：不安装、不授权、不唤醒；安装/授权仅由 run_sim_device.ps1 托管调用）
powershell -ExecutionPolicy Bypass -File scripts/sim-device/preflight.ps1 -SimDir <外部目录>
# 轨迹覆盖单测
python scripts/sim-device/test_track_coverage.py
```

退出码：0 全部 PASS；1 存在 NEEDS_FIX；2 BLOCKED_ENV（设备/安装/权限/防火墙/端口/探针等）；3 证据不完整；4 恢复失败。批次完成与正式签收只由 `staged.py` 同候选同批次汇总判定；独立运行 `run_sim_device.ps1` 始终 `release_eligible=false`。
