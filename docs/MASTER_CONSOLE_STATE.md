# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-18（UTC+8）负责人指定 Antigravity（Gemini 4 Hydrogen）会话（本会话）接手主控台，接替前持有人（登记至 `47a879b` 的 Trae Dot 主控台会话，最后主控写入为整批合入 `V2-HISTORY-BACKEND` R2 与 `API-SYNC-3` R1）；接管时主目录位于 `master`、工作区 clean、`git branch --no-merged master` 为空、`docs/relay/STATE.md` 无在途任务。标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：`V2-CONTRACTS-DB` R2（`43b326c`）、`V2-ANDROID-FGS-SPIKE` R3（`918b8b1`）、`V2-HISTORY-WEB` R2（`83c8213`）、`V2-HISTORY-BACKEND` R2（`ac63971`）、`API-SYNC-3` R1（`6aaac0d`）、`V2-ATHLETE-BACKEND` R2（`f6e863e`）、`V2-ATHLETE-WEB` R1（`080fa71`）、`V2-ATHLETE-APP-HUB` R2（`e901a95`）、`V2-MEMBER-RACE-FLOW` R4（`4ac382a`）、`V2-TRACK-UPLOAD-PIPELINE` R7（`d96ca6f`）、`V2-TRAINING-BACKEND` R3（`ffd799d`）、`V2-TRACK-RETAINED-GC` R4（`f9daec5`）、`V2-COACH-ANALYSIS-BACKEND` R3（`e28d857`）、`V2-TRAINING-APP` R3（`efdd231`）均已合入 master，且对应 14 个工作树、收件箱与已合并分支已通过 `scripts/cleanup_worktree.ps1` 全部清理复核为 `Absent`；`V2-COACH-ANALYSIS-WEB` R1 与 `V2-COACH-ANALYSIS-APP` R1 已定稿范围并无冲突并行派发开发中。`v2.1` 全部开发任务已收口，解锁 `GATE-V2.1-AUTO`。v1.8.1 及更早发布与合入明细见 Git 历史、`docs/TASKS.csv` 与 `docs/releases/`。当前无直接待人工验收闸门（`GATE-V2.0`、`GATE-V2.1` 分别待对应自动化 Gate 验证通过后开启）；活跃开发在途 2/10，待清理工作树 0 项。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：JDK `C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME` `C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB `C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`；常用测试机 小米 17 Ultra（ADB `8ef364e5`）、小米 12 Ultra（ADB `ca3b0b06`）。调试包构建：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **本地预览服务**（观察记录，使用前复核）：前端 Vite `127.0.0.1:5173`，后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，管理员口令见根 `.env`）。
- **在途工作树**（活跃开发 2/10）：
  - `V2-COACH-ANALYSIS-WEB` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-coach-analysis-web/Orienteering`（分支 `feat/v2-coach-analysis-web`，基准 `b742019`），隔离根 `C:/Users/Administrator/.codex/tmp/v2-coach-analysis-web-runtime`，预留后端 `18541`／前端 `15541`（已派发开发窗口，等待回报模板 2）。
  - `V2-COACH-ANALYSIS-APP` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-coach-analysis-app/Orienteering`（分支 `feat/v2-coach-analysis-app`，基准 `b742019`），隔离根 `C:/Users/Administrator/.codex/tmp/v2-coach-analysis-app-runtime`，预留后端 `18542`／前端 `15542`（已派发开发窗口，等待回报模板 2）。
- **待清理工作树**：0 项（上述 14 个已合入工作树、收件箱及 `feat/*` 分支均已于 2026-12-19 通过 `scripts/cleanup_worktree.ps1` 清理并复核为 `Absent`；各任务历史外部隔离根 `C:/Users/Administrator/.codex/tmp/*` 与检验临时副本未纳入本次 worktree 清理，如需释放磁盘可另行指定按 `temporary-copy` 证据清单清理）。
- **本地工作区**：主目录 clean；更早清理记录见 Git 历史。

## 待裁决与延后事项入口

- **契约同步已闭环**：`V2-HISTORY-BACKEND` R2 与 `API-SYNC-3` R1 已按 `TECH_PLAN.md` §6.2.1 整批合入（固定组合 master `b4a08b2` + 业务提交 `cd9a3fa` + 同步提交 `d0bc21d`，组合契约测试 78 项通过、前端类型检查通过、生成类型零漂移）。候选核验临时副本 `C:/Users/Administrator/AppData/Local/Temp/history-review-4e8192f4ec014204a54678f39a372a24` 待后续核实登记清理。
- **管理员指南同步**：`V2-HISTORY-WEB` 与 `V2-HISTORY-BACKEND` R2、`V2-ATHLETE-WEB` R1、`V2-COACH-ANALYSIS-BACKEND` R3 报告均记载 `docs/user-guides/admin.md` 需同步更新相关操作章节及截图（含队员管理、CSV 导入、个人战绩页面、教练分析与战报选项），纳入已登记的 `V2-PRE-DEVICE-GATES` 文档同步收口。
- **v2.1/v2.2 后续派发**：`v2.1` 全部开发任务（P2 + P3 `V2-MEMBER-RACE-FLOW`）已合入 master，解锁 `GATE-V2.1-AUTO`；`v2.2` 的 `V2-COACH-ANALYSIS-BACKEND` R3（`e28d857`）与 `V2-TRAINING-APP` R3（`efdd231`）均已合入 master，解锁 `V2-COACH-ANALYSIS-WEB` 与 `V2-COACH-ANALYSIS-APP` 无冲突并行派发。另记 T 级备忘：`V2-TRACK-RETAINED-GC` R4 `SettingsPage.tsx:727` 文案可说明无法确认时间的残留需手动处理；`V2-COACH-ANALYSIS-BACKEND` R3 T1 `schema.d.ts:875` 战报接口说明注释一处轻微漂移（后续契约同步再生成消除）、T2 `analysis.py:528` 窗口查询携带 blob 的 SQLite 原生内存峰值待集中性能 Gate 补测；`V2-TRAINING-APP` R3 `cleanup.ts:166-170` 极早期无 `trackArchiveId` 日志回读状态建议。另记 `V2-ATHLETE-BACKEND` R2 T 级建议：`admin_athletes.py` 组别变更保持不递增 `token_version`（与已冻结 `UpdateAthleteRequest` 一致，待后续文档对齐口径）；`V2-ATHLETE-APP-HUB` R2 T 级建议：`athleteSession.test.ts:231` 后续可补充主页组件级异步卸载/取消与重登交错回归测试；`V2-MEMBER-RACE-FLOW` R4 T 级建议：`exitNotifyQueue.ts:90,:256-328` 旧无目标记录淘汰说明与发送锁粒度非阻断备忘。
- **存量告警**：v1.8 管理员指南同步、SonarCloud 修复与 v1.8.1 发布均已闭环（详见 Git 历史）；未决项仅剩 3 项存量 Android 清单 Security 告警（负责人已决定保持现状，不影响新代码门禁）。
- 无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
