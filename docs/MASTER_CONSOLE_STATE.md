# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-17（UTC+8）负责人指定 Trae Dot 会话接手主控台，接替前持有人（2026-12-17 Trae Dot 主控台会话，登记至 `46f0278`），标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：v1.8 已合入 `V1.8-A1-WEB-VISUAL` R1（merge `ad8bb3c`）、`V1.8-A2-WEB-BENTO` R1→R4（最终开发 `e5c395f`，merge `0bd0399`）、`V1.8-B1-TELEMETRY` R1→R5（最终开发 `aa97cf9`，merge `226d503`，含只读遥测接口与 `schema.d.ts` 同步）；`V1.8-SIM-RUNNERS` R1→R2 已闭环合入（两轮提交 `130752f`→`e5b1dcd`，最终开发 `e5b1dcd`，采纳报告 `V1.8-SIM-RUNNERS-R2-Codex-151710.md` PASS，merge `3b99f59`，快速合入，收件箱与 worktree/分支清理登记待清理清单）；`V1.8-B1-APP-ADMIN` R1 已闭环合入（方案②专项授权 client/src/mobile/pages/admin/、client/tests/、server/app/api/、server/app/schemas.py、server/tests/、client/src/shared/api/schema.d.ts，未改 models.py/迁移；开发 `62bc434`，采纳报告 `V1.8-B1-APP-ADMIN-R1-Codex-153212.md` PASS，merge `6436daf`，快速合入，收件箱与 worktree/分支清理登记待清理清单）。`master`《真机回归前测试完善》R1→R2 已闭环收口（基准 `6a672b2`，顺序提交 `5406984`→`0d5643d`，采纳报告 `master-R2-DeepSeek-200913.md` PASS，提交直接落 master，无需 Git merge）。v1.7.1 已发布 GitHub Release（详情见 `docs/releases/v1.7.1.md` 与 Git 历史）。工程维护 `MERGE-FLOW-OPT` R1 已合入 master（开发 `c38d5d1`，merge `501bc30`，采纳报告 `MERGE-FLOW-OPT-R1-Hydrogen-150116.md` PASS；合入流程优化已生效，模板 4 默认快速合入）。更早里程碑、发布记录与合入明细见 Git 历史及 `docs/TASKS.csv`。当前无待人工验收闸门，活跃开发 worktree 0/10。本地预览服务：前端 Vite `127.0.0.1:5173`（2026-12-16 已用根 `.env` 的 `VITE_AMAP_JS_KEY`/`VITE_AMAP_SECURITY_CODE` 重启，供负责人测试高德在线制图），后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，已应用 0007 迁移，管理员口令见根 `.env`）。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：
  - JDK：`C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME`：`C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB：`C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`。
  - 常用测试机：小米 17 Ultra（ADB `8ef364e5`，型号 `25128PNA1C`）、小米 12 Ultra（ADB `ca3b0b06`，型号 `2203121C`）。
  - 调试包构建流程：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **在途工作树**（0/10）：无。
- **待清理已合入工作树**（快速合入延后清理清单，共 3 项，沿用各次合入批准，待批量清理）：
  - `MERGE-FLOW-OPT`（worktree `C:/Users/Administrator/.codex/worktrees/merge-flow-optimize/Orienteering`，分支 `chore/merge-flow-optimize`，收件箱报告 `docs/reviews/inbox/MERGE-FLOW-OPT-R1-Hydrogen-150116.md`）。
  - `V1.8-SIM-RUNNERS` R2（worktree `C:/Users/Administrator/.codex/worktrees/v1.8-sim-runners/Orienteering`，分支 `feat/v1.8-sim-runners`，merge `3b99f59`，收件箱报告 `docs/reviews/inbox/V1.8-SIM-RUNNERS-R1-Codex-152500.md`、`docs/reviews/inbox/V1.8-SIM-RUNNERS-R2-Codex-151710.md`）。
  - `V1.8-B1-APP-ADMIN` R1（worktree `C:/Users/Administrator/.codex/worktrees/v1.8-b1-app-admin/Orienteering`，分支 `feat/v1.8-b1-app-admin`，merge `6436daf`，收件箱报告 `docs/reviews/inbox/V1.8-B1-APP-ADMIN-R1-Codex-153212.md`）。
  - `normal-race`（历史残留，worktree `C:/Users/Administrator/.codex/worktrees/normal-race/Orienteering`，分支 `codex/normal-race`，HEAD `194dea1` 已包含于 master，工作区 clean，无收件箱）。
- **检验临时残留**：系统临时目录 `C:/Users/Administrator/AppData/Local/Temp/` 下留有以下检验副本，待负责人确认后清理：`orienteering-review-2f5c7fd1cd5342a0a95b79e2fb59e1c1`（V1.8-A1-WEB-VISUAL R1，其中 `client/node_modules` 为指向原任务工作树依赖的 junction）、`orienteering-review-a2-15200d0f0d37463cba5aef94a0b0f0cf`、`orienteering-review-r3-7779f2b0b27a43f8be2ca7fd27c9e978`、`orienteering-review-r4-7f473c8b834d444f9b61fc1df0460e40`（V1.8-A2-WEB-BENTO 各轮检验）、`orienteering-review-55808d8c72b74896904d0cfdc32ee7d9`（2026-12-14 遗留）、`orienteering-review-50f231d02817486399963d4c724bad14`（V1.8-B1-APP-ADMIN R1，含指向主目录客户端依赖的 junction）。
- **历史残留清理**：2026-12-17 经负责人确认后，已清理 `C:/Users/Administrator/.codex/worktrees` 下 53 个残留目录（51 个空目录、`m3-gate3-gps` 整份旧副本、`v1.5-web-ocad-studio` 及其未采纳候选报告）。当前 `C:/Users/Administrator/.codex/worktrees` 下另有 5 个空目录（`v1.7-docs-sync`、`v1.7-web-ux-fix2`、`v1.8-a1-web-visual`、`v1.8-a2-web-bento`、`v1.8-b1-telemetry`），未注册为 worktree，待负责人批准后清理；`C:/Users/Administrator/.codex/tmp` 下全部内容未动。
- **本地工作区注意**：`.codex-attachments/` 为用户上传附件，不属于业务开发遗留，保留且不暂存或清理；主目录 `.agents/skills/ui-ux-pro-max/scripts/__pycache__/*.pyc` 为运行缓存变动，非开发提交，保留且不暂存或清理。

## 待裁决与延后事项入口

- **管理员指南接口与截图同步**：`V1.7-DOCS-SYNC` R1 已合入并收口（merge `fd31e31`、登记 `c551eaf`），外部资料导航与阅读快照已同步至本次合入结果（2026-12-17）。`V1.8-A1-WEB-VISUAL`、`V1.8-A2-WEB-BENTO`、`V1.8-B1-TELEMETRY`、`V1.8-B1-APP-ADMIN` 与 `master` R2（`0d5643d`）依次改动了 Web 顶部导航、赛事列表/详情与遥测 Bento，以及 App 管理员监控页顶部实时态势指标卡（`V1.8-B1-APP-ADMIN` 2×2 卡片 → `master` R2 `0d5643d` 扩为 3×2 卡片，新增「核验完成」「成绩有效」并将「完赛」统一为「冲线」，`docs/user-guides/admin.md` 第 7 节与 `docs/user-guides/images/admin/10-app-monitor.png` 受影响）等界面，`docs/user-guides/admin.md` 及受影响截图不在任务授权内，待主控台登记后另行安排同步（含外部阅读目录快照）。
- **测试脚本微调延后项（T5）**：`master-R2-DeepSeek-200913.md` 中的 T5 建议（`client/tests/e2e/race-flow.browser.mjs` 移动端指标收紧为精确数值匹配及长按 `3200ms` 放宽至 `3300ms`）留待后续测试维护一并处理，不改动已过检的 `0d5643d` 代码快照。
- **v1.7.0／v1.7.1 发布收尾**：GitHub Release 已发布（APK 与更新说明已上传），详情见 `docs/releases/`。
- 无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
