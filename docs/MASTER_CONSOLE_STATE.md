# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-17（UTC+8）负责人指定 Trae Dot 会话接手主控台，接替前持有人（2026-12-16 Trae 主控台会话，登记至 `a33d089`），标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：v1.6 双端视觉与宽屏排版升级共 5 项任务：`V1.6-UI-FOUNDATION`（merge `36ec1b0`，登记 `cabc287`）、`V1.6-WEB-WORKSPACE-HUD`（开发 `2d241e1`，采纳 `V1.6-WEB-WORKSPACE-HUD-R1-Hydrogen-201145.md` PASS，merge `e86df4e`，登记 `cbbaf24`）、`V1.6-APP-SPORT-UI`（开发 `e71bb6b`，采纳 `V1.6-APP-SPORT-UI-R1-Hydrogen-201245.md` PASS，merge `55aad96`，登记 `29fd14c`）、`V1.6-WEB-SHELL-PAGES`（开发 `6d2ab7d`，采纳 `V1.6-WEB-SHELL-PAGES-R1-Hydrogen-201032.md` PASS，merge `d274072`，登记 `e40931a`）均已闭环合入 master，对应 worktree/分支/收件箱已清理；`V1.6-UI-DOCS-VERIFY`（开发 `bf0620e`，采纳 `V1.6-UI-DOCS-VERIFY-R1-Neon-213001.md` PASS，merge `64e53ce`，登记 `ca64b5f`，worktree/分支/收件箱已清理），v1.6 全部 5 项任务均已闭环合入 master。v1.7「四链路解耦 + 线上底图库 + 一体化布点关联」共 2 项串行任务：`V1.7-BACKEND-MAP-LIB` 已闭环合入（R1，开发 `9d7c385`，采纳报告 `V1.7-BACKEND-MAP-LIB-R1-Hydrogen-223705.md` PASS，merge `16b7786`，登记 `9cc6de5`，含 0007 迁移与 schema.d.ts 契约更新，worktree/分支/收件箱已清理）；`V1.7-WEB-FLOW-REFACTOR` 已闭环合入（R1，开发 `37039c5`，采纳报告 `V1.7-WEB-FLOW-REFACTOR-R1-Neon-225853.md` PASS，merge `d250327`，登记 `cc6f81d`，worktree/分支/收件箱已清理）。v1.7 原 2 项任务均已闭环合入 master；负责人试用后反馈 9 项界面交互缺陷，登记 `V1.7-WEB-UX-FIX` 并已闭环合入（R1，开发 `e64ae7a`，采纳报告 `V1.7-WEB-UX-FIX-R1-Gemini-001825.md` PASS，merge `e062bc9`，登记 `0ec8f0e`，worktree/分支/收件箱已清理）；负责人试用后追加反馈 3 项问题（产物一键下载改 ZIP 压缩包、路线编辑器点位列表排版统一与删除按钮对齐、选中打卡点内描边导致的双圆环），`V1.7-WEB-UX-FIX2` R1 已闭环合入（修复，开发 `6e35ceb`，采纳报告 `V1.7-WEB-UX-FIX2-R1-DeepSeek-013644.md` PASS，merge `60ea892`，登记 `5327583`，worktree/分支/收件箱已清理）。v1.5 全部任务与更早里程碑已全部闭环合入；`GATE-V1.4`、`GATE-V1.5` 已通过（GATE-V1.5 证据根 `C:/Users/Administrator/.codex/gate-v15-evidence`）；v1.5.0 已发布 GitHub Release（tag `v1.5.0`，APK 6,758,122 bytes，SHA-256 `B541ECFBAF74A1DE2FF71EDB56B57C2482C9E0782484C0AED492FCCF3876264B`），外部资料导航与阅读快照已同步至 `64e53ce`（V1.6-UI-DOCS-VERIFY，含 admin.md、player.md、ui_demo.html 与 51 张指南截图，2026-12-16）；v1.7.0 已发布 GitHub Release（tag `v1.7.0`，APK `Orienteering-v1.7.0-debug.apk` 6,761,012 bytes，SHA-256 `3716D77825D0BEBDC2AFFF26A64E8B787AF6F98A6D1EF512E7710093AD076B0E`，更新说明 `docs/releases/v1.7.0.md`，外部交付目录已同步 APK 与更新说明、导航更新至 2026-12-17）；v1.7.1 补丁版本已发布 GitHub Release（tag `v1.7.1`，仅文档类变更，代码与 v1.7.0 一致故复用 v1.7.0 APK，SHA-256 同上，更新说明 `docs/releases/v1.7.1.md`，外部交付目录与导航已同步至 v1.7.1，2026-12-17）；`V1.7-DOCS-SYNC` R1 已闭环合入（开发 `2a52ab4`，采纳报告 `V1.7-DOCS-SYNC-R1-DeepSeek-100927.md` PASS，0 严重/0 一般/1 T级建议，merge `fd31e31`，登记 `c551eaf`，worktree/分支/收件箱已清理；T 级建议来源说明措辞已修正）。v1.8「Web 端战术指挥台视觉与遥测升级」立项：设计方案与交互小样已收归 `docs/design-proposals/ui-and-telemetry-design-proposals.md` 与 `docs/design-proposals/tactical-hud-demo.html`（`b6568ba`），任务引用已同步（`e153933`）；`V1.8-A1-WEB-VISUAL` R1 已闭环合入（开发 `4cb2b03`，采纳报告 `V1.8-A1-WEB-VISUAL-R1-Codex-122236.md` PASS，0严重/0一般/1 T级建议不阻断，merge `ad8bb3c`，登记 `886304b`，worktree/分支/收件箱已清理）；`V1.8-A2-WEB-BENTO`（前置 A1 已满足，可派发）与 `V1.8-B1-TELEMETRY`（依赖 A2 合入且须共享契约专项授权）在任务表登记为待开发。当前无待人工验收闸门，活跃开发 worktree 0/10。本地预览服务：前端 Vite `127.0.0.1:5173`（2026-12-16 已用根 `.env` 的 `VITE_AMAP_JS_KEY`/`VITE_AMAP_SECURITY_CODE` 重启，供负责人测试高德在线制图），后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，已应用 0007 迁移，管理员口令见根 `.env`）。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：
  - JDK：`C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME`：`C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB：`C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`。
  - 常用测试机：小米 17 Ultra（ADB `8ef364e5`，型号 `25128PNA1C`）、小米 12 Ultra（ADB `ca3b0b06`，型号 `2203121C`）。
  - 调试包构建流程：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **在途工作树**（0/10）：无。
- **检验临时残留**：`V1.8-A1-WEB-VISUAL` R1 检验在系统临时目录留有副本 `C:/Users/Administrator/AppData/Local/Temp/orienteering-review-2f5c7fd1cd5342a0a95b79e2fb59e1c1`（其中 `client/node_modules` 为指向原任务工作树依赖的 junction），待负责人确认后清理。
- **历史残留清理**：2026-12-17 经负责人确认后，已清理 `C:/Users/Administrator/.codex/worktrees` 下 53 个残留目录（51 个空目录、`m3-gate3-gps` 整份旧副本、`v1.5-web-ocad-studio` 及其未采纳候选报告），仅保留在途 `v1.7-web-ux-fix2`；`C:/Users/Administrator/.codex/tmp` 下全部内容未动。
- **本地工作区注意**：`.codex-attachments/` 为用户上传附件，不属于业务开发遗留，保留且不暂存或清理；主目录 `.agents/skills/ui-ux-pro-max/scripts/__pycache__/*.pyc` 为运行缓存变动，非开发提交，保留且不暂存或清理。

## 待裁决与延后事项入口

- **管理员指南接口与截图同步**：`V1.7-DOCS-SYNC` R1 已合入并收口（merge `fd31e31`、登记 `c551eaf`），外部资料导航与阅读快照已同步至本次合入结果（2026-12-17）。
- **v1.7.0 发布收尾**：GitHub Release 已发布（APK 与更新说明已上传）；`V1.7-DOCS-SYNC` 合入后已补充 v1.7.0 更新说明与外部导航中的指南同步完成状态，GitHub Release 说明已同步更新。
- 无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
