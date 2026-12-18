# v2 自动化 Gate 清单（G01–G31）

> 来源：[history-and-member-mode.md](../design-proposals/history-and-member-mode.md) §7.2–§7.3（v2.3 定稿版）。`docs/TASKS.csv` 仅保留按里程碑聚合的门禁行，本文件保留 G01–G31 细则与里程碑归属，供派发、检验与门禁汇总引用。更新日期：2026-12-18。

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
| G17 | 原生服务状态机（PC+设备分层） | PC 层 `client\android\gradlew.bat testDebugUnitTest` + Vitest：精细定位/通知前检、6h 自停、状态机；设备/模拟器层 `gradlew.bat connectedDebugAndroidTest` + ADB 验证 `TrackRecorderService` 启停与权限撤回 | GATE-V2.2-AUTO |
| G18 | 原生分段与受控重启（含 F07） | PC 层 `gradlew.bat testDebugUnitTest` + Vitest：跨 `bootId` 新段、停服务→flush→关句柄后再删文件；设备/模拟器层用受控强杀/重启（`adb shell am force-stop` 或 Instrumentation 进程终止 hook，先断言进程 PID 确已消失）重启后验证新段追加且旧段完好 | GATE-V2.2-AUTO |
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

## 放行规则

- 统一汇总入口 `scripts/run_pre_device_gates.ps1` 严格要求**退出码 0 且强制集 `skipped == 0`**，自动输出包含 `commit`、环境版本、逐 Gate 通过数/耗时/性能阈值的汇总报告；任一强制 Gate 失败或跳过均阻断放行。
- 各里程碑自动化 Gate（`GATE-V2.0-AUTO`、`GATE-V2.1-AUTO`、`GATE-V2.2-AUTO`）通过后，进入对应人工验收闸门（`GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD`）。
