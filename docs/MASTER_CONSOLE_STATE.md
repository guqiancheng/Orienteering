# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-18（UTC+8）负责人指定 Antigravity（Gemini 4 Hydrogen）会话（本会话）接手主控台，接替前持有人（登记至 `47a879b` 的 Trae Dot 主控台会话，最后主控写入为整批合入 `V2-HISTORY-BACKEND` R2 与 `API-SYNC-3` R1）；接管时主目录位于 `master`、工作区 clean、`git branch --no-merged master` 为空、`docs/relay/STATE.md` 无在途任务。标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **本次代办**：负责人确认原主控暂停，持有人不变。2026-12-19 由 Codex 在同一会话代办 V2-SIM 立项、规则、任务表与首批开发，不向其他窗口派发。进度以任务表为准。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：JDK `C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME` `C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB `C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`；常用测试机 小米 17 Ultra（ADB `8ef364e5`）、小米 12 Ultra（ADB `ca3b0b06`）。调试包构建：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **本地预览服务**（观察记录，使用前复核）：前端 Vite `127.0.0.1:5173`，后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，管理员口令见根 `.env`）。
- **运行隔离**：SIM-PC 预留 15661/15662、18661/18662，SIM-DEVICE 独占双机及 15663/18663，目录分别在 %USERPROFILE%/.codex/tmp/orienteering-sim/pc 和 device 下按运行分开。
- **待清理残留**（7 项，快速合入延后清理，清理沿用对应合入批准）：
  1. `V2-COACH-ANALYSIS-APP` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-coach-analysis-app/Orienteering`（HEAD `0b87e1c`，clean）、分支 `feat/v2-coach-analysis-app`、收件箱 `docs/reviews/inbox/`（R1 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-coach-analysis-app-runtime`；检验临时副本 `C:/Users/Administrator/AppData/Local/Temp/orienteering-review-49f3b3e24e364a2fb65775a33d7ae926` 与 `%TEMP%/orienteering-review-app-path.txt`。
  2. `V2-COACH-ANALYSIS-WEB` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-coach-analysis-web/Orienteering`（HEAD `b535ed7`，clean）、分支 `feat/v2-coach-analysis-web`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-coach-analysis-web-runtime`；检验临时副本 `C:/Users/Administrator/.codex/tmp/coach-r2-independent`（含指向工作树 `node_modules` 的目录联接，清理前先识别联接、不得跟随）。
  3. `V2-PRE-DEVICE-GATES` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-pre-device-gates/Orienteering`（HEAD `b00b9b6`，clean）、分支 `feat/v2-pre-device-gates`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-pre-device-gates-runtime`（R2 检验临时目录已清理）。
  4. `SIM-DEVICE` R2 — worktree `C:/Users/Administrator/.codex/worktrees/sim-device/Orienteering`（HEAD `5b65d38`，clean）、分支 `feat/sim-device`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、诊断证据 `C:/Users/Administrator/.codex/tmp/orienteering-sim/device/R2-1797677970422`（保留供后续追溯）。
  5. `V2-TRACK-COLD-RECOVERY` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-track-cold-recovery/Orienteering`（HEAD `6f6d941`，clean）、分支 `feat/v2-track-cold-recovery`、收件箱 `docs/reviews/inbox/`（R1 报告，忽略目录）。
  6. `SIM-PC` R2 — worktree `C:/Users/Administrator/.codex/worktrees/sim-pc/Orienteering`（HEAD `9841292`，clean）、分支 `feat/sim-pc`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）。
  7. `SIM-GATE` R3 — worktree `C:/Users/Administrator/.codex/worktrees/sim-gate/Orienteering`（HEAD `5f95007`，clean）、分支 `feat/sim-gate`、收件箱 `docs/reviews/inbox/`（R1/R2/R3 报告，忽略目录）。
- **本地工作区**：主目录 clean；更早清理记录见 Git 历史。

## 待裁决与延后事项入口

- **契约同步已闭环**：`V2-HISTORY-BACKEND` R2 与 `API-SYNC-3` R1 已按 `TECH_PLAN.md` §6.2.1 整批合入（固定组合 master `b4a08b2` + 业务提交 `cd9a3fa` + 同步提交 `d0bc21d`，组合契约测试 78 项通过、前端类型检查通过、生成类型零漂移）。候选核验临时副本 `C:/Users/Administrator/AppData/Local/Temp/history-review-4e8192f4ec014204a54678f39a372a24` 待后续核实登记清理。
- **管理员指南同步**：已由 `V2-PRE-DEVICE-GATES` 合入 `docs/user-guides/admin.md` 与 `docs/user-guides/images/admin/18,28-32-*.png`；外部阅读导航 `D:/Learning _projects/定向越野文档/我的定向越野资料导航.md` 仍停留在 v1.8（2026-12-17）说明，待主控台或负责人按需同步。
- **V2 收口**：按 [无人值守方案](testing/v2-sim-plan.md) 执行，三项 AUTO 的 82fc8b3 证据保留在任务表。`SIM-DEVICE` R2（merge `3350690`）、`V2-TRACK-COLD-RECOVERY` R1（merge `5c0f0b6`）、`SIM-PC` R2（merge `7115c18`，0/0/0 PASS）、`SIM-GATE` R3（merge `db8ae09`，0/0/2 PASS）均已合入 master（快速合入，待清理）；V2 全部开发任务已闭环，仅剩 `GATE-V2.0` / `GATE-V2.1` / `GATE-V2.2-FIELD` 待自动化验收。另记 `SIM-GATE` R3 非阻断 T 级建议（`report.py:173-180` `_exact_assertions` 断言问题未带 `scenario` 仅影响计数口径、`test_release_audit.py:43-48` 夹具 action 名 `BENCHMARK` 与真实 `BENCHMARK_OPERATION` 不一致）。另记 `SIM-DEVICE` R2 非阻断 T 级建议（`evidence.ps1:246`、`restoration.ps1:212`、`LocationFeedService.java:95,112`）与 `V2-TRACK-COLD-RECOVERY` R1 非阻断 T 级建议（`trackRecorder.ts:245-254`、`files.ts:266-282`）；D04 设备 A（小米 17 Ultra）息屏冻结：负责人已于 2026-12-19 将省电策略设为「无限制」（设备 A `dumpsys deviceidle whitelist` 已含 `com.orienteering.app.sim`），并列为任务表运行前提示项 `REMINDER-SIM-BATTERY`，每次真机运行前须复核。候选包同步更新版本号，正式验收后按授权发布 v2.0.0，附更新说明和 SHA-256。另记非阻断 T 级备忘：`V2-PRE-DEVICE-GATES` R2 T1 `run_pre_device_gates.ps1:576-580` 失败时差异示例未同时内联至控制台 `$tail`；`V2-COACH-ANALYSIS-APP` R1 `TrackReferenceCard.tsx:237` `coverage_ratio` 标签措辞建议；`V2-TRACK-RETAINED-GC` R4 `SettingsPage.tsx:727` 文案建议；`V2-TRAINING-APP` R3 `cleanup.ts:166-170` 极早期无 `trackArchiveId` 日志回读状态建议；`V2-ATHLETE-BACKEND` R2 `admin_athletes.py` 组别变更保持不递增 `token_version`；`V2-ATHLETE-APP-HUB` R2 `athleteSession.test.ts:231` 组件级异步回归建议；`V2-MEMBER-RACE-FLOW` R4 `exitNotifyQueue.ts:90,:256-328` 旧无目标记录淘汰说明与发送锁粒度备忘。
- **正式验收启动条件（2026-12-19 更新）**：候选 master HEAD（clean）；双机已连接（8ef364e5 小米 17 Ultra、ca3b0b06 小米 12 Ultra）；防火墙入站规则 `Orienteering SIM-DEVICE LAN 18663` 存在。Release 签名材料已由主控台按负责人指定口令在仓库外生成：密钥库 `C:/Users/Administrator/.codex/keys/orienteering-release.jks`（PKCS12，别名 `orienteering-release`，证书 SHA-256 `B7:78:C8:B3:99:9B:4C:75:31:48:3D:C8:88:A5:3A:36:92:D5:AA:5A:A5:0A:B6:3B:C6:DB:AB:55:CF:F9:37:E6`），属性文件 `C:/Users/Administrator/.codex/keys/orienteering-release.properties`，用户环境变量 `KEYSTORE_PROPERTIES` 已指向该属性文件；口令仅保存在属性文件中，不入库、不写入本记录。后续 v2.0.0 正式发布须沿用同一密钥库。2026-12-19 启动 Release 验收时发现 `scripts/sim-gate/workspace.ps1` 的 `Get-SimGateGitState` 在 PS 5.1 下因 `Select-Object -First 1` 提前终止原生管道使 `$LASTEXITCODE=-1`、误报 Not a git repository 并以 `BLOCKED_ENV` 退出；负责人授权主控台直接热修，commit `81a3447`（先整体捕获 git 输出再取首行），随后在干净 master 上启动 `run_v2_acceptance.ps1 -Mode Release`。
- **存量告警**：v1.8 管理员指南同步、SonarCloud 修复与 v1.8.1 发布均已闭环（详见 Git 历史）；未决项仅剩 3 项存量 Android 清单 Security 告警（负责人已决定保持现状，不影响新代码门禁）。
- 无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
