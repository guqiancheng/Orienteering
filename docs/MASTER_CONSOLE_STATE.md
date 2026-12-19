# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-18（UTC+8）负责人指定 Antigravity（Gemini 4 Hydrogen）会话（本会话）接手主控台，接替前持有人（登记至 `47a879b` 的 Trae Dot 主控台会话，最后主控写入为整批合入 `V2-HISTORY-BACKEND` R2 与 `API-SYNC-3` R1）；接管时主目录位于 `master`、工作区 clean、`git branch --no-merged master` 为空、`docs/relay/STATE.md` 无在途任务。标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：`V2-CONTRACTS-DB` R2（`43b326c`）、`V2-ANDROID-FGS-SPIKE` R3（`918b8b1`）、`V2-HISTORY-WEB` R2（`83c8213`）、`V2-HISTORY-BACKEND` R2（`ac63971`）、`API-SYNC-3` R1（`6aaac0d`）、`V2-ATHLETE-BACKEND` R2（`f6e863e`）、`V2-ATHLETE-WEB` R1（`080fa71`）、`V2-ATHLETE-APP-HUB` R2（`e901a95`）、`V2-MEMBER-RACE-FLOW` R4（`4ac382a`）、`V2-TRACK-UPLOAD-PIPELINE` R7（`d96ca6f`）、`V2-TRAINING-BACKEND` R3（`ffd799d`）、`V2-TRACK-RETAINED-GC` R4（`f9daec5`）、`V2-COACH-ANALYSIS-BACKEND` R3（`e28d857`）、`V2-TRAINING-APP` R3（`efdd231`）均已合入 master 且清理复核完成；`V2-COACH-ANALYSIS-APP` R1（`1541d01`，待清理）、`V2-COACH-ANALYSIS-WEB` R2（`d2e9dc3`，待清理）、`V2-PRE-DEVICE-GATES` R2（`b00b9b6`，采纳报告 `V2-PRE-DEVICE-GATES-R2-Gemini-143843.md` PASS，merge `e7eb193`，待清理）已合入 master。**全仓 114/114 开发任务已全部合入 master！** 下一步进入统一自动化 Gate（`GATE-V2.0-AUTO`、`GATE-V2.1-AUTO`、`GATE-V2.2-AUTO`）执行与后续真机/人工验收收口。活跃开发在途 0/10，待清理工作树 3 项。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：JDK `C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME` `C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB `C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`；常用测试机 小米 17 Ultra（ADB `8ef364e5`）、小米 12 Ultra（ADB `ca3b0b06`）。调试包构建：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **本地预览服务**（观察记录，使用前复核）：前端 Vite `127.0.0.1:5173`，后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，管理员口令见根 `.env`）。
- **在途工作树**（活跃开发 0/10）：无。
- **待清理残留**（3 项，快速合入延后清理，清理沿用对应合入批准）：
  1. `V2-COACH-ANALYSIS-APP` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-coach-analysis-app/Orienteering`（HEAD `0b87e1c`，clean）、分支 `feat/v2-coach-analysis-app`、收件箱 `docs/reviews/inbox/`（R1 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-coach-analysis-app-runtime`；检验临时副本 `C:/Users/Administrator/AppData/Local/Temp/orienteering-review-49f3b3e24e364a2fb65775a33d7ae926` 与 `%TEMP%/orienteering-review-app-path.txt`。
  2. `V2-COACH-ANALYSIS-WEB` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-coach-analysis-web/Orienteering`（HEAD `b535ed7`，clean）、分支 `feat/v2-coach-analysis-web`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-coach-analysis-web-runtime`；检验临时副本 `C:/Users/Administrator/.codex/tmp/coach-r2-independent`（含指向工作树 `node_modules` 的目录联接，清理前先识别联接、不得跟随）。
  3. `V2-PRE-DEVICE-GATES` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-pre-device-gates/Orienteering`（HEAD `b00b9b6`，clean）、分支 `feat/v2-pre-device-gates`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-pre-device-gates-runtime`（R2 检验临时目录已清理）。
- **本地工作区**：主目录 clean；更早清理记录见 Git 历史。

## 待裁决与延后事项入口

- **契约同步已闭环**：`V2-HISTORY-BACKEND` R2 与 `API-SYNC-3` R1 已按 `TECH_PLAN.md` §6.2.1 整批合入（固定组合 master `b4a08b2` + 业务提交 `cd9a3fa` + 同步提交 `d0bc21d`，组合契约测试 78 项通过、前端类型检查通过、生成类型零漂移）。候选核验临时副本 `C:/Users/Administrator/AppData/Local/Temp/history-review-4e8192f4ec014204a54678f39a372a24` 待后续核实登记清理。
- **管理员指南同步**：已由 `V2-PRE-DEVICE-GATES` 合入 `docs/user-guides/admin.md` 与 `docs/user-guides/images/admin/18,28-32-*.png`；外部阅读导航 `D:/Learning _projects/定向越野文档/我的定向越野资料导航.md` 仍停留在 v1.8（2026-12-17）说明，待主控台或负责人按需同步。
- **v2.0/v2.1/v2.2 后续收口**：全仓 114/114 开发任务已合入 master；`V2-COACH-ANALYSIS-BACKEND` R3 T1（`schema.d.ts:875` 战报接口 1 行 JSDoc 注释漂移）已在 `V2-PRE-DEVICE-GATES` R2 再生成闭环消除。下一步：① 在干净 `master` 运行 `scripts/run_pre_device_gates.ps1` 完成 `G01–G31` 全量实测并登记 `GATE-V2.0-AUTO`、`GATE-V2.1-AUTO`、`GATE-V2.2-AUTO`；② 按序开展 `GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 验收；③ 全部通过后构建并发布 `v2.0.0` 正式 Release 与 APK（附更新说明与 SHA-256）。另记非阻断 T 级备忘：`V2-PRE-DEVICE-GATES` R2 T1 `run_pre_device_gates.ps1:576-580` 失败时差异示例未同时内联至控制台 `$tail`；`V2-COACH-ANALYSIS-APP` R1 `TrackReferenceCard.tsx:237` `coverage_ratio` 标签措辞建议；`V2-TRACK-RETAINED-GC` R4 `SettingsPage.tsx:727` 文案建议；`V2-TRAINING-APP` R3 `cleanup.ts:166-170` 极早期无 `trackArchiveId` 日志回读状态建议。另记 `V2-ATHLETE-BACKEND` R2 T 级建议：`admin_athletes.py` 组别变更保持不递增 `token_version`（与已冻结 `UpdateAthleteRequest` 一致，待后续文档对齐口径）；`V2-ATHLETE-APP-HUB` R2 T 级建议：`athleteSession.test.ts:231` 后续可补充主页组件级异步卸载/取消与重登交错回归测试；`V2-MEMBER-RACE-FLOW` R4 T 级建议：`exitNotifyQueue.ts:90,:256-328` 旧无目标记录淘汰说明与发送锁粒度非阻断备忘。
- **存量告警**：v1.8 管理员指南同步、SonarCloud 修复与 v1.8.1 发布均已闭环（详见 Git 历史）；未决项仅剩 3 项存量 Android 清单 Security 告警（负责人已决定保持现状，不影响新代码门禁）。
- 无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
