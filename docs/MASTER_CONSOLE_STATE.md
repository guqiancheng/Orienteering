# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-18（UTC+8）负责人指定 Antigravity（Gemini 4 Hydrogen）会话（本会话）接手主控台，接替前持有人（登记至 `47a879b` 的 Trae Dot 主控台会话，最后主控写入为整批合入 `V2-HISTORY-BACKEND` R2 与 `API-SYNC-3` R1）；接管时主目录位于 `master`、工作区 clean、`git branch --no-merged master` 为空、`docs/relay/STATE.md` 无在途任务。标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：`V2-CONTRACTS-DB` R1→R2 已合入 master（R2 `6e6a7cc`，merge `43b326c`，待清理）；`V2-ANDROID-FGS-SPIKE` R1→R3 已合入 master（R3 `819a8f5`，merge `918b8b1`，待清理）；`V2-HISTORY-WEB` R1→R2 已合入 master（R1 `d8e8caa` NEEDS_FIX、R2 `43fe695`，采纳报告 `V2-HISTORY-WEB-R2-Codex-191602.md` PASS，merge `83c8213`，待清理）；`V2-HISTORY-BACKEND` R1→R2 已合入 master（R1 `1f3bd0d`、R2 `cd9a3fa`，采纳报告 `V2-HISTORY-BACKEND-R2-Codex-195258.md` PASS，merge `ac63971`，待清理）；`API-SYNC-3` R1 已合入 master（`d0bc21d`，采纳报告 `API-SYNC-3-R1-Codex-194217.md` PASS，merge `6aaac0d`，固定组合 master `b4a08b2` + `cd9a3fa` + `d0bc21d` 业务在前、同步在后整批合入，契约同步闭环，待清理）；`V2-ATHLETE-BACKEND` R1→R2 已合入 master（R1 `4c05d3c` NEEDS_FIX、R2 `4abd636`，采纳报告 `V2-ATHLETE-BACKEND-R2-Codex-203537.md` PASS，merge `f6e863e`，待清理）；`V2-ATHLETE-WEB` R1 已合入 master（`3c64187`，采纳报告 `V2-ATHLETE-WEB-R1-Codex-205100.md` PASS，merge `080fa71`，待清理）；`V2-ATHLETE-APP-HUB` R1 已定稿范围并派发开发中（基准 `f1c8a20`）。v1.8.1 及更早发布与合入明细见 Git 历史、`docs/TASKS.csv` 与 `docs/releases/`。当前无直接待人工验收闸门（`GATE-V2.0` 待 `GATE-V2.0-AUTO` 验证通过后开启）；活跃开发在途 1/10（另有 7 个已合入待清理工作树）。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：JDK `C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME` `C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB `C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`；常用测试机 小米 17 Ultra（ADB `8ef364e5`）、小米 12 Ultra（ADB `ca3b0b06`）。调试包构建：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **本地预览服务**（观察记录，使用前复核）：前端 Vite `127.0.0.1:5173`，后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，管理员口令见根 `.env`）。
- **在途工作树**（活跃开发 1/10）：
  - `V2-ATHLETE-APP-HUB` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-athlete-app-hub/Orienteering`（分支 `feat/v2-athlete-app-hub`，基准 `f1c8a20`），隔离根 `C:/Users/Administrator/.codex/tmp/v2-athlete-app-hub-runtime`，预留后端 `18534`／前端 `15534`（已派发开发窗口，等待回报模板 2）。
- **待清理残留**（7 项，快速合入延后清理，清理沿用对应合入批准）：
  1. `V2-CONTRACTS-DB` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-contracts-db/Orienteering`（HEAD `6e6a7cc`，clean）、分支 `feat/v2-contracts-db`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-contracts-db-runtime`；临时副本 `C:/Users/Administrator/AppData/Local/Temp/orienteering-review-fde70fe374034661a5d3d512cb15c9ee`（含指向主目录 `client/node_modules` 的目录联接，清理前先识别联接、不得跟随）、`C:/Users/Administrator/AppData/Local/Temp/v2-r2-review-11c86c3b6bb047358d97614d95722eb7`、`C:/Users/Administrator/AppData/Local/Temp/v2-contracts-db-r2-root-181518`、`C:/Users/Administrator/AppData/Local/Temp/v2-contracts-db-r2-verify-181452`（后两者待逐项核实归属后按 `temporary-copy` 证据清单处理）。
  2. `V2-ANDROID-FGS-SPIKE` R3 — worktree `C:/Users/Administrator/.codex/worktrees/v2-android-fgs-spike/Orienteering`（HEAD `819a8f5`，clean）、分支 `feat/v2-android-fgs-spike`、收件箱 `docs/reviews/inbox/`（R1/R2/R3 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-android-fgs-spike-runtime`、检验目录 `C:/Users/Administrator/.codex/tmp/v2-fgs-r2-review` 与 `C:/Users/Administrator/.codex/tmp/v2-fgs-r3-review-codex`。
  3. `V2-HISTORY-WEB` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-history-web/Orienteering`（HEAD `43fe695`，clean）、分支 `feat/v2-history-web`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-history-web-runtime`、检验临时副本 `C:/Users/Administrator/AppData/Local/Temp/v2-history-web-review-b6f9e75d34dc4024819aafc68cea8157`（其中 `client/node_modules` 为指向主目录的目录联接，清理时不得跟随或递归删除目标）。
  4. `V2-HISTORY-BACKEND` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-history-backend/Orienteering`（HEAD `cd9a3fa`，clean）、分支 `feat/v2-history-backend`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-history-backend-runtime`。
  5. `API-SYNC-3` R1 — worktree `C:/Users/Administrator/.codex/worktrees/api-sync-3/Orienteering`（HEAD `d0bc21d`，clean）、分支 `feat/api-sync-3`、收件箱 `docs/reviews/inbox/`（R1 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/api-sync-3-runtime`。
  6. `V2-ATHLETE-BACKEND` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-athlete-backend/Orienteering`（HEAD `4abd636`，clean）、分支 `feat/v2-athlete-backend`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-athlete-backend-runtime`；检验临时副本 `C:/Users/Administrator/AppData/Local/Temp/athlete-review-5d0990962e6e43149533e14684ffbbc8`（R1）与 `C:/Users/Administrator/AppData/Local/Temp/athlete-r2-review-237c1ac4854c424d8fff7365be16217b`（R2）。
  7. `V2-ATHLETE-WEB` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-athlete-web/Orienteering`（HEAD `3c64187`，clean）、分支 `feat/v2-athlete-web`、收件箱 `docs/reviews/inbox/`（R1 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-athlete-web-runtime`（含快照 `athletes-page-15533.png`）；检验临时副本 `C:/Users/ADMINI~1/AppData/Local/Temp/athlete-review-840b0829899a4ea688543d221b5f8dce`。
- **本地工作区**：主目录 clean；更早清理记录见 Git 历史。

## 待裁决与延后事项入口

- **契约同步已闭环**：`V2-HISTORY-BACKEND` R2 与 `API-SYNC-3` R1 已按 `TECH_PLAN.md` §6.2.1 整批合入（固定组合 master `b4a08b2` + 业务提交 `cd9a3fa` + 同步提交 `d0bc21d`，组合契约测试 78 项通过、前端类型检查通过、生成类型零漂移）。候选核验临时副本 `C:/Users/Administrator/AppData/Local/Temp/history-review-4e8192f4ec014204a54678f39a372a24` 待后续核实登记清理。
- **管理员指南同步**：`V2-HISTORY-WEB` 与 `V2-HISTORY-BACKEND` R2、`V2-ATHLETE-WEB` R1 报告均记载 `docs/user-guides/admin.md` 需同步更新相关操作章节及截图（含队员管理、CSV 导入与个人战绩页面），纳入已登记的 `V2-PRE-DEVICE-GATES` 文档同步收口。
- **v2.1 后续派发**：`V2-ATHLETE-BACKEND` 与 `V2-ATHLETE-WEB` 已合入 master；`V2-ATHLETE-APP-HUB` R1 开发中；`V2-MEMBER-RACE-FLOW` 待 `V2-ATHLETE-APP-HUB` 合入（P2 全部任务收口）后解锁；其余 v2.1/v2.2 任务依赖按最新 `docs/TASKS.csv` 顺序解锁。另记 `V2-ATHLETE-BACKEND` R2 T 级建议：`admin_athletes.py` 组别变更保持不递增 `token_version`（与已冻结 `UpdateAthleteRequest` 一致，待后续文档对齐口径）。
- **存量告警**：v1.8 管理员指南同步、SonarCloud 修复与 v1.8.1 发布均已闭环（详见 Git 历史）；未决项仅剩 3 项存量 Android 清单 Security 告警（负责人已决定保持现状，不影响新代码门禁）。
- 无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
