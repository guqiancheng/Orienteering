# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-18（UTC+8）负责人指定 Trae Dot 会话（本会话）接手主控台，接替前持有人（登记至 `40fd2aa` 的 Trae Dot 主控台会话）；当前持有人最后主控写入为登记 API-SYNC-3 R1 待合入与 R2 复核入口。标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：`V2-CONTRACTS-DB` R1→R2 已合入 master（R2 `6e6a7cc`，merge `43b326c`，待清理）；`V2-ANDROID-FGS-SPIKE` R1→R3 已合入 master（R3 `819a8f5`，merge `918b8b1`，待清理）；`V2-HISTORY-WEB` R1→R2 已合入 master（R1 `d8e8caa` NEEDS_FIX、R2 `43fe695`，采纳报告 `V2-HISTORY-WEB-R2-Codex-191602.md` PASS，merge `83c8213`，待清理）；`V2-HISTORY-BACKEND` R1→R2 已登记待检验（R1 `1f3bd0d` NEEDS_FIX、R2 `cd9a3fa` 修复后 R2 报告判定前置条件阻塞、暂不作 PASS/NEEDS_FIX 结论：四条新增路由未进入冻结路由清单与 `schema.d.ts`）；`API-SYNC-3` R1 已交付并登记待合入（`d0bc21d`，采纳报告 `API-SYNC-3-R1-Codex-194217.md` PASS，组合验证固定 master `b4a08b2` + 业务提交 `cd9a3fa` + 同步提交 `d0bc21d`；预检机械核查通过），待 V2-HISTORY-BACKEND/R2 在固定组合上复核 PASS 后由负责人整批批准并按业务在前、同步在后串行合入。v1.8.1 及更早发布与合入明细见 Git 历史、`docs/TASKS.csv` 与 `docs/releases/`。当前无待人工验收闸门；活跃开发在途 2/10（另有 3 个已合入待清理工作树）。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：JDK `C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME` `C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB `C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`；常用测试机 小米 17 Ultra（ADB `8ef364e5`）、小米 12 Ultra（ADB `ca3b0b06`）。调试包构建：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **本地预览服务**（观察记录，使用前复核）：前端 Vite `127.0.0.1:5173`，后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，管理员口令见根 `.env`）。
- **在途工作树**（2/10）：
  - `V2-HISTORY-BACKEND` R2：worktree `C:/Users/Administrator/.codex/worktrees/v2-history-backend/Orienteering`，分支 `feat/v2-history-backend`，基准 `e635dc2`，最后开发提交 `cd9a3fa`，隔离根 `C:/Users/Administrator/.codex/tmp/v2-history-backend-runtime`，预留后端 18529、前端 15529。
  - `API-SYNC-3` R1：worktree `C:/Users/Administrator/.codex/worktrees/api-sync-3/Orienteering`，分支 `feat/api-sync-3`，基准 `b4a08b2`（固定 master），隔离根 `C:/Users/Administrator/.codex/tmp/api-sync-3-runtime`，预留后端 18531、前端 15531。
- **待清理残留**（3 项，快速合入延后清理，清理沿用对应合入批准）：
  1. `V2-CONTRACTS-DB` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-contracts-db/Orienteering`（HEAD `6e6a7cc`，clean）、分支 `feat/v2-contracts-db`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-contracts-db-runtime`；临时副本 `C:/Users/Administrator/AppData/Local/Temp/orienteering-review-fde70fe374034661a5d3d512cb15c9ee`（含指向主目录 `client/node_modules` 的目录联接，清理前先识别联接、不得跟随）、`C:/Users/Administrator/AppData/Local/Temp/v2-r2-review-11c86c3b6bb047358d97614d95722eb7`、`C:/Users/Administrator/AppData/Local/Temp/v2-contracts-db-r2-root-181518`、`C:/Users/Administrator/AppData/Local/Temp/v2-contracts-db-r2-verify-181452`（后两者待逐项核实归属后按 `temporary-copy` 证据清单处理）。
  2. `V2-ANDROID-FGS-SPIKE` R3 — worktree `C:/Users/Administrator/.codex/worktrees/v2-android-fgs-spike/Orienteering`（HEAD `819a8f5`，clean）、分支 `feat/v2-android-fgs-spike`、收件箱 `docs/reviews/inbox/`（R1/R2/R3 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-android-fgs-spike-runtime`、检验目录 `C:/Users/Administrator/.codex/tmp/v2-fgs-r2-review` 与 `C:/Users/Administrator/.codex/tmp/v2-fgs-r3-review-codex`。
  3. `V2-HISTORY-WEB` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-history-web/Orienteering`（HEAD `43fe695`，clean）、分支 `feat/v2-history-web`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-history-web-runtime`、检验临时副本 `C:/Users/Administrator/AppData/Local/Temp/v2-history-web-review-b6f9e75d34dc4024819aafc68cea8157`（其中 `client/node_modules` 为指向主目录的目录联接，清理时不得跟随或递归删除目标）。
- **本地工作区**：主目录 clean；更早清理记录见 Git 历史。

## 待裁决与延后事项入口

- **API-SYNC-3 与 V2-HISTORY-BACKEND 复核**：固定组合为 master `b4a08b2` + V2-HISTORY-BACKEND 开发提交 `cd9a3fa`（含 `1f3bd0d`）+ API-SYNC-3 同步提交 `d0bc21d`。API-SYNC-3 R1 已交付 PASS（采纳报告 `API-SYNC-3-R1-Codex-194217.md`，组合契约测试 29 项通过、前端类型检查通过、生成类型零漂移，预检机械核查通过、已登记待合入）；当前不可单独先合入同步提交，待 V2-HISTORY-BACKEND/R2 在固定组合上复核并取得 PASS 后，由负责人同批批准两项并按业务在前、同步在后串行合入。候选核验临时副本 `C:/Users/Administrator/AppData/Local/Temp/history-review-4e8192f4ec014204a54678f39a372a24` 待后续核实登记清理。
- **管理员指南同步**：`V2-HISTORY-WEB` 与 `V2-HISTORY-BACKEND` R2 报告均记载 `docs/user-guides/admin.md` 第 12、13 节及相关截图需反映新历史操作，纳入已登记的 `V2-PRE-DEVICE-GATES` 文档同步收口。
- **v2.3 后续派发**：按最新任务表与“路由变更契约自闭环”口径，`V2-ATHLETE-BACKEND` 须待 `V2-HISTORY-BACKEND` 与 `API-SYNC-3` 合入 master（提供 `poster.py` 且收口 v2.0 契约）后再定稿派发；`V2-ATHLETE-WEB` 与 `V2-ATHLETE-APP-HUB` 待 `V2-ATHLETE-BACKEND` 合入（生成真实 `schema.d.ts` 路径）后再并行派发；其余 v2.1/v2.2 任务依赖按最新 `docs/TASKS.csv` 顺序解锁。
- **存量告警**：v1.8 管理员指南同步、SonarCloud 修复与 v1.8.1 发布均已闭环（详见 Git 历史）；未决项仅剩 3 项存量 Android 清单 Security 告警（负责人已决定保持现状，不影响新代码门禁）。
- 无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
