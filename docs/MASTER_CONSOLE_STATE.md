# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-16（UTC+8）负责人在本 Trae 会话下达「现在你是主控台」，接替前持有人（2026-12-16 前序主控台会话，登记至 `8093afb`），标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：v1.6 双端视觉与宽屏排版升级共 5 项任务，`V1.6-UI-FOUNDATION` 已闭环合入（R1，开发 `bcb6836`，基准 `257d6a1`，采纳报告 `V1.6-UI-FOUNDATION-R1-Hydrogen-193800.md` PASS，merge `36ec1b0`，登记 `cabc287`，worktree/分支/收件箱已清理）；当前在途：`V1.6-WEB-SHELL-PAGES`（R1 开发中，基准 `e811ad2`，登记 `6441bc9`）、`V1.6-WEB-WORKSPACE-HUD`（R1 开发中，基准 `d768365`，登记 `230e40a`）、`V1.6-APP-SPORT-UI`（R1 开发中，基准 `d768365`，登记 `1871f2f`）、`V1.6-UI-DOCS-VERIFY`（待开发，待前三项合入后派发）。v1.5 全部任务（含 `V1.5-WEB-ENTRY-FLOW`，merge `5f5524a`）与更早里程碑已全部闭环合入；`GATE-V1.4`、`GATE-V1.5` 均已通过（GATE-V1.5 证据根 `C:/Users/Administrator/.codex/gate-v15-evidence`）；v1.5.0 已发布 GitHub Release（tag `v1.5.0`，APK 6,758,122 bytes，SHA-256 `B541ECFBAF74A1DE2FF71EDB56B57C2482C9E0782484C0AED492FCCF3876264B`），外部资料导航与阅读快照已同步至 `36ec1b0`（2026-12-16）；当前无待人工验收闸门。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：
  - JDK：`C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME`：`C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB：`C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`。
  - 常用测试机：小米 17 Ultra（ADB `8ef364e5`，型号 `25128PNA1C`）、小米 12 Ultra（ADB `ca3b0b06`，型号 `2203121C`）。
  - 调试包构建流程：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **在途工作树**（3/10，均已派发待开发执行，尚无开发提交）：
  - `V1.6-WEB-SHELL-PAGES` R1（`feat/v1.6-web-shell-pages`，基准 `e811ad2`，worktree `C:/Users/Administrator/.codex/worktrees/v1.6-web-shell-pages/Orienteering`，隔离根 `C:/Users/Administrator/.codex/tmp/v1.6-web-shell-pages-runtime`，后端 18505 / 前端 15505）；
  - `V1.6-WEB-WORKSPACE-HUD` R1（`feat/v1.6-web-workspace-hud`，基准 `d768365`，worktree `C:/Users/Administrator/.codex/worktrees/v1.6-web-workspace-hud/Orienteering`，隔离根 `C:/Users/Administrator/.codex/tmp/v1.6-web-workspace-hud-runtime`，后端 18506 / 前端 15506）；
  - `V1.6-APP-SPORT-UI` R1（`feat/v1.6-app-sport-ui`，基准 `d768365`，worktree `C:/Users/Administrator/.codex/worktrees/v1.6-app-sport-ui/Orienteering`，隔离根 `C:/Users/Administrator/.codex/tmp/v1.6-app-sport-ui-runtime`，后端 18507 / 前端 15507）。
- **本地工作区注意**：`.codex-attachments/` 为用户上传附件，不属于业务开发遗留，保留且不暂存或清理；主目录 `.agents/skills/ui-ux-pro-max/scripts/__pycache__/*.pyc` 为运行缓存变动，非开发提交，保留且不暂存或清理。

## 待裁决与延后事项入口

- **无未登记的已批合入决定**；无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
