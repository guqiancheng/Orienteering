# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-17（UTC+8）负责人指定 Trae Dot 会话接手主控台，接替前持有人（2026-12-17 Trae Dot 主控台会话，登记至 `46f0278`），标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：v1.8 已合入 `V1.8-A1-WEB-VISUAL` R1（merge `ad8bb3c`）、`V1.8-A2-WEB-BENTO` R1→R4（最终开发 `e5c395f`，merge `0bd0399`）、`V1.8-B1-TELEMETRY` R1→R5（最终开发 `aa97cf9`，merge `226d503`，含只读遥测接口与 `schema.d.ts` 同步）；`V1.8-SIM-RUNNERS` R1→R2 已闭环合入（两轮提交 `130752f`→`e5b1dcd`，最终开发 `e5b1dcd`，采纳报告 `V1.8-SIM-RUNNERS-R2-Codex-151710.md` PASS，merge `3b99f59`，快速合入，收件箱与 worktree/分支已清理）；`V1.8-B1-APP-ADMIN` R1 已闭环合入（方案②专项授权 client/src/mobile/pages/admin/、client/tests/、server/app/api/、server/app/schemas.py、server/tests/、client/src/shared/api/schema.d.ts，未改 models.py/迁移；开发 `62bc434`，采纳报告 `V1.8-B1-APP-ADMIN-R1-Codex-153212.md` PASS，merge `6436daf`，快速合入，收件箱与 worktree/分支已清理）。`master`《真机回归前测试完善》R1→R2 已闭环收口（基准 `6a672b2`，顺序提交 `5406984`→`0d5643d`，采纳报告 `master-R2-DeepSeek-200913.md` PASS，提交直接落 master，无需 Git merge）。v1.7.1 已发布 GitHub Release（详情见 `docs/releases/v1.7.1.md` 与 Git 历史）。工程维护 `MERGE-FLOW-OPT` R1 已合入 master（开发 `c38d5d1`，merge `501bc30`，采纳报告 `MERGE-FLOW-OPT-R1-Hydrogen-150116.md` PASS；合入流程优化已生效，模板 4 默认快速合入；收件箱与 worktree/分支已清理）。`ENG-RACE-FLOW-T5` R1 已合入 master（开发 `173f519`，采纳报告 `ENG-RACE-FLOW-T5-R1-Trae-GLM-205831.md` PASS，merge `a9afea7`，快速合入，收件箱与 worktree/分支登记待清理清单）。`V1.8-DOCS-SYNC` R1 已合入 master（开发 `aee9557`，采纳报告 `V1.8-DOCS-SYNC-R1-TraeGLM-210520.md` PASS，merge `55b8cbf`，快速合入，收件箱与 worktree/分支登记待清理清单；报告作者已补第 7 节机械核查字段，`merge_precheck.ps1` 全项通过）。`V1.8-COPY-FIX` R1 已合入 master（开发 `ce6dd6b`，采纳报告 `V1.8-COPY-FIX-R1-Codex-212400.md` PASS，merge `cb8591c`，快速合入，收件箱与 worktree/分支登记待清理清单）。更早里程碑、发布记录与合入明细见 Git 历史及 `docs/TASKS.csv`。`V1.8-DOCS-WRAP` R1 已合入 master（开发 `6961771`，采纳报告 `V1.8-DOCS-WRAP-R1-Gemini-214230.md` PASS，merge `8dde921`，快速合入，收件箱与 worktree/分支登记待清理清单）。当前无待人工验收闸门，活跃开发 worktree 0/10。本地预览服务：前端 Vite `127.0.0.1:5173`（2026-12-16 已用根 `.env` 的 `VITE_AMAP_JS_KEY`/`VITE_AMAP_SECURITY_CODE` 重启，供负责人测试高德在线制图），后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，已应用 0007 迁移，管理员口令见根 `.env`）。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：
  - JDK：`C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME`：`C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB：`C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`。
  - 常用测试机：小米 17 Ultra（ADB `8ef364e5`，型号 `25128PNA1C`）、小米 12 Ultra（ADB `ca3b0b06`，型号 `2203121C`）。
  - 调试包构建流程：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **在途工作树**（0/10）：无。
- **待清理残留**（1 项）：
  - `V1.8-DOCS-WRAP` R1（worktree `C:/Users/Administrator/.codex/worktrees/v1.8-docs-wrap/Orienteering`，分支 `fix/v1.8-docs-wrap`，merge `8dde921`，收件箱报告 `docs/reviews/inbox/V1.8-DOCS-WRAP-R1-Gemini-214230.md`）。
- **已完成清理**（2026-12-17，负责人批准）：`V1.8-COPY-FIX` R1、`V1.8-DOCS-SYNC` R1、`ENG-RACE-FLOW-T5` R1 的 worktree/分支/收件箱报告（含忽略的 `__pycache__`、`client/node_modules`）已按 `scripts/cleanup_worktree.ps1` 预检→执行→复核均为 `Absent`，空父目录已删除；`V1.8-DOCS-SYNC` 隔离根 `C:/Users/Administrator/.codex/tmp/v1.8-docs-sync-runtime` 与 `V1.8-COPY-FIX` 检验临时副本 `C:/Users/Administrator/AppData/Local/Temp/orienteering-review-copy-810cbeeeea2f4e19a5eb74430c992db9` 已按 `temporary-copy` 证据清单复核 `Absent`，临时证据文件与生成脚本已清理。`normal-race` 工作树占用已解除（负责人批准关闭占用目录的 Codex 桌面应用 `ChatGPT.exe` 进程组），`git worktree prune` 清除失效注册 `Orienteering3` 后，按 `ExpectedHead 194dea1` 与 `orphaned-worktree` 证据清单执行 `scripts/cleanup_worktree.ps1` 预检→执行→复核，物理目录、worktree 注册、分支 `codex/normal-race` 均为 `Absent`，空父目录已删除，临时证据文件已清理；`MERGE-FLOW-OPT`、`V1.8-SIM-RUNNERS` R2、`V1.8-B1-APP-ADMIN` R1 的 worktree/分支/收件箱与 5 个空目录（`v1.7-docs-sync`、`v1.7-web-ux-fix2`、`v1.8-a1-web-visual`、`v1.8-a2-web-bento`、`v1.8-b1-telemetry`）已按清理脚本复核 Absent；6 个 `orienteering-review-*` 临时检验副本已按证据清单复核 Absent。此前经负责人确认的 53 个历史残留目录已于 2026-12-17 清理；`C:/Users/Administrator/.codex/tmp` 下其他内容未动。
- **本地工作区注意**：`.codex-attachments/` 为用户上传附件，不属于业务开发遗留，保留且不暂存或清理；主目录 `.agents/skills/ui-ux-pro-max/scripts/__pycache__/*.pyc` 为运行缓存变动，非开发提交，保留且不暂存或清理。

## 待裁决与延后事项入口

- **管理员指南接口与截图同步**：`V1.7-DOCS-SYNC` R1 已合入并收口（merge `fd31e31`、登记 `c551eaf`），外部资料导航与阅读快照已同步至本次合入结果（2026-12-17）。`V1.8-A1-WEB-VISUAL`、`V1.8-A2-WEB-BENTO`、`V1.8-B1-TELEMETRY`、`V1.8-B1-APP-ADMIN` 与 `master` R2（`0d5643d`）改动了 Web 顶部导航、赛事列表/详情与遥测 Bento，以及 App 管理员监控页顶部实时态势指标卡（2×2 → 3×2，新增「核验完成」「成绩有效」并将「完赛」统一为「冲线」）；已派发 `V1.8-DOCS-SYNC` R1（基准 `deb87c8`）按当前 master 实际界面重拍 `docs/user-guides/admin.md` 受影响截图并核查描述与锚点，已于 2026-12-17 合入 master（merge `55b8cbf`）；**主控台已完成外部资料导航与阅读快照同步（2026-12-17）**：`指南草稿快照/admin.md` 与 `images/admin/` 32 张截图已同步至 master `689f5a4`，导航说明已更新为 v1.8，链接目标核查 25/25 存在。
- **测试脚本微调（T5）**：`ENG-RACE-FLOW-T5` R1 已合入 master（开发 `173f519`，merge `a9afea7`，采纳报告 `ENG-RACE-FLOW-T5-R1-Trae-GLM-205831.md` PASS），完成 `client/tests/e2e/race-flow.browser.mjs` 移动端指标精确匹配及长按 `3200ms`→`3300ms`；已过检的 `0d5643d` 业务代码快照未变。
- **管理员指南后续文案小项（T1，已闭环）**：`client/src/web/pages/ImageMaterialsPanel.tsx:579` 空状态提示已由「左侧一级导航」改为「顶部导航」，`V1.8-COPY-FIX` R1 已合入 master（开发 `ce6dd6b`，merge `cb8591c`，采纳报告 `V1.8-COPY-FIX-R1-Codex-212400.md` PASS）。
- **管理员指南截图来源段落排版（T2，已闭环）**：`docs/user-guides/admin.md` 末尾「本次管理员指南截图来源」超长单行已由 `V1.8-DOCS-WRAP` R1 整理为引导句与 4 条列表项（开发 `6961771`，采纳报告 `V1.8-DOCS-WRAP-R1-Gemini-214230.md` PASS，merge `8dde921`），去除列表前缀后与原句 805 字符逐字一致；**主控台已完成外部资料导航与阅读快照同步（2026-12-17）**：`指南草稿快照/admin.md` 已同步至 master `8dde921` 并与主干逐字节一致，导航说明已更新。
- **v1.7.0／v1.7.1 发布收尾**：GitHub Release 已发布（APK 与更新说明已上传），详情见 `docs/releases/`。
- 无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
