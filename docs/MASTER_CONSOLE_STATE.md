# 主控台运行交接记录

仅当前主控台维护；现场使用前复核设备、端口和进程，历史见 Git。

## 当前持有人与运行现场

- **当前持有人**：2026-12-20（UTC+8）负责人指定本 Antigravity 会话接管主控台；前持有人已停止派发、转交和主控写入。接管前 master 为 `d26fb31`、主目录 clean；未合并分支与现场保留待核实，不因此变更任务状态。此前持有人写入前须核对本记录。
- **分项验收现场**：负责人批准前置 `60051a5` 与 R3 `3dad7d3` 合入，三份验收文档冲突按 R3 逐设备恢复口径解决，合入 commit `ed6707d`；代码树与 R3 一致。正式验收未启动；业务可行性探针尚需同候选真实证据，历史报告保留原位。
- **独立验收历史现场**：原独立工具工作树 `C:/Users/Administrator/.codex/worktrees/v2-release-acceptance/Orienteering`（`15aeaa9`）已注销 Git worktree（仅目录因 Windows 长路径残留，分支 `codex/v2-release-acceptance` 保留）；负责人已批准工具前置恢复并随 `ed6707d` 合入 master。统一报告 SHA-256 清单位于 `C:/Users/Administrator/.codex/tmp/orienteering-acceptance-handoff-75d685a.json`。
- **本机构建与真机工具链**：JDK `C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME` `C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB `C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`；常用测试机 小米 17 Ultra（ADB `8ef364e5`）、小米 12 Ultra（ADB `ca3b0b06`）。调试包构建：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **本地预览服务**（观察记录，使用前复核）：前端 Vite `127.0.0.1:5173`，后端 uvicorn `127.0.0.1:18000`（`DATA_DIR=server/data`，管理员口令见根 `.env`）。
- **运行隔离**：SIM-PC 预留 15661/15662、18661/18662，SIM-DEVICE 独占双机及 15663/18663，目录分别在 %USERPROFILE%/.codex/tmp/orienteering-sim/pc 和 device 下按运行分开。
- **待清理残留**（快速合入延后清理；执行清理前复核归属与授权）：
  1. `V2-COACH-ANALYSIS-APP` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-coach-analysis-app/Orienteering`（HEAD `0b87e1c`，clean）、分支 `feat/v2-coach-analysis-app`、收件箱 `docs/reviews/inbox/`（R1 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-coach-analysis-app-runtime`；检验临时副本 `C:/Users/Administrator/AppData/Local/Temp/orienteering-review-49f3b3e24e364a2fb65775a33d7ae926` 与 `%TEMP%/orienteering-review-app-path.txt`。
  2. `V2-COACH-ANALYSIS-WEB` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-coach-analysis-web/Orienteering`（HEAD `b535ed7`，clean）、分支 `feat/v2-coach-analysis-web`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-coach-analysis-web-runtime`；检验临时副本 `C:/Users/Administrator/.codex/tmp/coach-r2-independent`（含指向工作树 `node_modules` 的目录联接，清理前先识别联接、不得跟随）。
  3. `V2-PRE-DEVICE-GATES` R2 — worktree `C:/Users/Administrator/.codex/worktrees/v2-pre-device-gates/Orienteering`（HEAD `b00b9b6`，clean）、分支 `feat/v2-pre-device-gates`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、隔离根 `C:/Users/Administrator/.codex/tmp/v2-pre-device-gates-runtime`（R2 检验临时目录已清理）。
  4. `SIM-DEVICE` R2 — worktree `C:/Users/Administrator/.codex/worktrees/sim-device/Orienteering`（HEAD `5b65d38`，clean）、分支 `feat/sim-device`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）、诊断证据 `C:/Users/Administrator/.codex/tmp/orienteering-sim/device/R2-1797677970422`（保留供后续追溯）。
  5. `V2-TRACK-COLD-RECOVERY` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-track-cold-recovery/Orienteering`（HEAD `6f6d941`，clean）、分支 `feat/v2-track-cold-recovery`、收件箱 `docs/reviews/inbox/`（R1 报告，忽略目录）。
  6. `SIM-PC` R2 — worktree `C:/Users/Administrator/.codex/worktrees/sim-pc/Orienteering`（HEAD `9841292`，clean）、分支 `feat/sim-pc`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，忽略目录）。
  7. `SIM-GATE` R3 — worktree `C:/Users/Administrator/.codex/worktrees/sim-gate/Orienteering`（HEAD `5f95007`，clean）、分支 `feat/sim-gate`、收件箱 `docs/reviews/inbox/`（R1/R2/R3 报告，忽略目录）。
  8. `V2-TRACK-ORDER-FIX` R1 — worktree `C:/Users/Administrator/.codex/worktrees/v2-track-order-fix/Orienteering`（HEAD `743557e`，clean）、分支 `feat/v2-track-order-fix`、收件箱 `docs/reviews/inbox/`（R1 报告，忽略目录）；检验临时副本 `C:/Users/Administrator/AppData/Local/Temp/track-review-9a78f07b10744578a16b9ab8571dcedc`。
  9. `V2-DEVICE-DIAGNOSTICS` R1 — 移植候选 worktree `v2-device-integration-candidate` 与已合并分支 `codex/v2-device-integration`（`7bd2805`）已清理；原开发 worktree `v2-device-diagnostics` 已注销释放名额，未整体合入分支 `codex/v2-device-diagnostics`（`db6283a`）保留。
  10. `V2-STAGED-ACCEPTANCE` R3 — 任务 worktree `C:/Users/Administrator/.codex/worktrees/v2-staged-acceptance/Orienteering`、分支 `codex/v2-staged-acceptance`（HEAD `3dad7d3`）及 R1–R3 收件箱；合入候选 worktree `C:/Users/Administrator/.codex/tmp/v2-staged-merge-candidate`、分支 `codex/v2-staged-merge-candidate`（HEAD `ed6707d`）。快速合入，清理延后；既有外部验收证据和未合并独立验收工作树不在此清理范围。
  11. `V2-ATHLETE-TRACK-AUTOLOAD` R1 — 已注销 Git 工作树、分支 `feat/v2-athlete-track-autoload` 已删除；目录 `C:/Users/Administrator/.codex/worktrees/v2-athlete-track-autoload/Orienteering` 仍存在，归属及清理由主控台复核。
  12. `V2-ATHLETE-TRACK-REALMAP` R1 — 已注销 Git 工作树、分支 `feat/v2-athlete-track-realmap` 已删除；目录 `C:/Users/Administrator/.codex/worktrees/v2-athlete-track-realmap/Orienteering` 仍存在，归属及清理由主控台复核。
  13. `V2-APP-BATTERY-PROMPT` R1 — 已注销 Git 工作树、分支 `codex/v2-app-battery-prompt` 已删除；目录 `C:/Users/Administrator/.codex/worktrees/v2-app-battery-prompt/Orienteering` 因 Windows 长路径残留，归属及清理由主控台复核。
  14. `DOCS-FACTS-SYNC` R1 — worktree `C:/Users/Administrator/.codex/worktrees/docs-facts-sync/Orienteering`（HEAD `5942d3c`，clean）、分支 `codex/docs-facts-sync`、收件箱 `docs/reviews/inbox/DOCS-FACTS-SYNC-R1-Gemini-161605.md`（快速合入 `bbde385`，待清理）。
  15. `DOCS-ADMIN-GUIDE-REFRESH` R1 — worktree `C:/Users/Administrator/.codex/worktrees/docs-admin-guide-refresh/Orienteering`（HEAD `8b745ce`，clean）、分支 `codex/docs-admin-guide-refresh`、收件箱 `docs/reviews/inbox/DOCS-ADMIN-GUIDE-REFRESH-R1-Gemini-163637.md`（快速合入 `b6994fd`，待清理）。
  16. `DOCS-PLAYER-GUIDE-REFRESH` R1 — worktree `C:/Users/Administrator/.codex/worktrees/docs-player-guide-refresh/Orienteering`（HEAD `bcdf417`，clean）、分支 `codex/docs-player-guide-refresh`、收件箱 `docs/reviews/inbox/DOCS-PLAYER-GUIDE-REFRESH-R1-Gemini-164830.md`（快速合入 `e7da8b8`，待清理）。
  17. `DOCS-SHOTS-2X-UNIFY` R1 — worktree `C:/Users/Administrator/.codex/worktrees/docs-shots-2x-unify/Orienteering`（HEAD `747d6ba`，clean）、分支 `codex/docs-shots-2x-unify`、收件箱 `docs/reviews/inbox/DOCS-SHOTS-2X-UNIFY-R1-Gemini-183258.md`（快速合入 `df42a78`，待清理）。
  18. `UI-FOUNDATION-POLISH` R1 — worktree `C:/Users/Administrator/.codex/worktrees/ui-foundation-polish/Orienteering`（HEAD `10deb91`，clean）、分支 `codex/ui-foundation-polish`、收件箱 `docs/reviews/inbox/`（2 份 R1 报告，采纳 `UI-FOUNDATION-POLISH-R1-Neon-192200.md`，快速合入 `682ca2a`，待清理）。
  19. `UI-WEB-MAPSTUDIO-POLISH` R1 — worktree `C:/Users/Administrator/.codex/worktrees/ui-web-mapstudio-polish/Orienteering`（HEAD `a55d1a8`，clean）、分支 `codex/ui-web-mapstudio-polish`、收件箱 `docs/reviews/inbox/UI-WEB-MAPSTUDIO-POLISH-R1-Gemini-193333.md`（快速合入 `7da6b1a`，待清理）。
  20. `UI-MOBILE-POLISH-AND-MOTION` R1 — worktree `C:/Users/Administrator/.codex/worktrees/ui-mobile-polish-and-motion/Orienteering`（HEAD `98ed532`，clean）、分支 `codex/ui-mobile-polish-and-motion`、收件箱 `docs/reviews/inbox/UI-MOBILE-POLISH-AND-MOTION-R1-Gemini-193301.md`（快速合入 `690c59a`，待清理）。
  21. `UI-WEB-CANVAS-ENGINE` R2 — worktree `C:/Users/Administrator/.codex/worktrees/ui-web-canvas-engine/Orienteering`（HEAD `4b9a418`，clean）、分支 `codex/ui-web-canvas-engine`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，采纳 `UI-WEB-CANVAS-ENGINE-R2-Gemini-194046.md`，快速合入 `840bfb2`，待清理）。
  22. `UI-WEB-GLASS-TRANSPARENCY` R2 — worktree `C:/Users/Administrator/.codex/worktrees/ui-web-glass-transparency/Orienteering`（HEAD `fef00a2`，clean）、分支 `codex/ui-web-glass-transparency`、收件箱 `docs/reviews/inbox/`（R1/R2 报告，采纳 `UI-WEB-GLASS-TRANSPARENCY-R2-Gemini-202327.md`，快速合入 `da04ca1`，待清理）。
- 候选核验临时副本 `C:/Users/Administrator/AppData/Local/Temp/history-review-4e8192f4ec014204a54678f39a372a24` 待核实清理。
- Release 签名配置位于 `C:/Users/Administrator/.codex/keys/orienteering-release.properties`，密钥库位于同目录；口令不入库。

## 未闭环事项

- `GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 及对应 AUTO 门禁均已在 `docs/TASKS.csv` 登记为「已通过」（L0/L1/R01–R03 依据 `81721d5`，D04/D05 复验依据 `61782e4`）；历史诊断与验收证据目录只读保留。
- 外部阅读导航 `D:/Learning _projects/定向越野文档/我的定向越野资料导航.md` 已于 2026-12-21 完成同步并闭环（`EXT-NAV-SYNC` R1 PASS，SHA-256 `202975E08E546F5CF8AC1CA38AFE482A10309B671BCCEE1704FA08BC91FF6D7D`，修复 13 处失效链接、补登 4 份核心入口，35 条链接零失效，无 Git merge/worktree）。
- 未闭环的 T 级建议、历史设备诊断和发布授权见 Git 历史及任务表；v2.0.0 尚未正式发布。
