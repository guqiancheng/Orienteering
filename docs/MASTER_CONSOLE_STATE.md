# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-16（UTC+8）负责人在本 Trae 会话下达「现在你是主控台」，接替前持有人（2026-12-15 TraeCode 会话），标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：`GATE-V1.3` 已于 2026-12-15 经负责人确认通过，v1.3 全部代码任务（`IMG-1`–`IMG-4`）及验收反馈三项修复（`V1.3-CARD-STYLE`、`V1.3-APP-SURVEY-FIX`、`V1.3-WEB-IMAGE-FIX`）、后续 `V1.3-WEB-DISTANCE-FORM`、`V1.3-DOCS-SYNC`、`V1.3-RETAKE-RESUME` 与 `V1.3-RETAKE-RESUME-FIX` 均已闭环合入 `master`；随后负责人定稿的选手退出/重跑/设备复用与自动参赛号方案已入库（`5890233`），V1.4-EXIT 四项任务已登记（`d9871f5`），GATE-V1.4 人工闸门已登记（`8093e6d`）；其中 V1.4-EXIT-BACKEND 已闭环合入（merge `70199d4`，登记 `16fa687`），V1.4-EXIT-CORE 已闭环合入（R2，开发 `501c28e`，采纳报告 `V1.4-EXIT-CORE-R2-GLM-233430.md` PASS，merge `d362b40`，登记 `3453ea3`），V1.4-EXIT-UI 已闭环合入（R1，开发 `e7274ae`，采纳报告 `V1.4-EXIT-UI-R1-Qwen-001557.md` PASS，merge `ee36d1b`，登记 `6817afa`），V1.4-EXIT-DOCS 已闭环合入（R1，开发 `83a43a0`，采纳报告 `V1.4-EXIT-DOCS-R1-GLM-012114.md` PASS（0 严重/0 一般/3 T级不阻断），merge `9782c66`，登记 `27ee565`，worktree/分支/收件箱已清理）；存量代码质量优化批次已启动：`.sonar-config.json` 已入库（`d8e02b4`），`ENG-CODE-AUDIT` 已由负责人验收收口（剩余 44 条 MAJOR/MINOR 转入后续阶段跟踪），`ENG-DEAD-CLEANUP` 已闭环合入（R1，开发 `b9e788d`，采纳报告 `ENG-DEAD-CLEANUP-R1-Neon-013930.md` PASS（0 严重/0 一般/0 T级），merge `0dfa8d7`，登记 `f7d4a89`，worktree/分支/收件箱已清理），`ENG-RENDER-MAP-SPLIT` 已闭环合入（R2，开发 `7108723`，采纳报告 `ENG-RENDER-MAP-SPLIT-R2-Neon-014618.md` PASS（0 严重/0 一般/1 T级不阻断），merge `6a88e99`，登记 `33bdcab`，worktree/分支/收件箱已清理），`ENG-MOBILE-AUTH-SESSION` 已闭环合入（R1，开发 `ed8e8499`，采纳报告 `ENG-MOBILE-AUTH-SESSION-R1-Neon-013300.md` PASS（0 严重/0 一般/2 T级不阻断），merge `bb99730`，登记 `ef10f16`，worktree/分支/收件箱已清理；T级建议：调用方兼容重导出待 ENG-DEAD-CLEANUP 收口后统一整理、新增会话/媒体模块后续可补独立单测），`ENG-GUIDE-V2-BLOCKER` 已闭环合入（R1，开发 `4d698a2`，采纳报告 `ENG-GUIDE-V2-BLOCKER-R1-Neon-015345.md` PASS（0 严重/0 一般/1 T级不阻断），merge `2657523`，登记 `4275d3e`，worktree/分支/收件箱已清理）；P1 架构减法（`ENG-CODE-SLIM`）已闭环合入（R1，开发 `a6d0333`，采纳报告 `ENG-CODE-SLIM-R1-Neon-020500.md` PASS（0 严重/0 一般/2 T级不阻断），merge `c48880f`，登记 `a8d7faf`，worktree/分支/收件箱已清理；T级建议：`media.py` 后续触及改为直接从 `app.services.run_tokens` 导入、`run_helpers.py` 的 `ApiError` 依赖后续视需要下沉）；v1.5 制图原型 `WEB-OCAD-LITE` 已收口检验通过（原型 `1a2b84c`）；`V1.5-WEB-OCAD-STUDIO` 已闭环合入（R1，开发 `b62e438`，采纳报告 `V1.5-WEB-OCAD-STUDIO-R1-Hydrogen-160930.md` PASS（0 严重/0 一般/1 T级不阻断），merge `4281104`，登记 `dca5d55`，worktree/分支/收件箱已清理；T级建议：`MapStudioPage.tsx` JSX 中 `escapeHtml(...)` 后续顺手改为直接渲染 `{activeSym.code}` / `{activeSym.name}`）；当前在途任务 1 个（`V1.5-WEB-COURSE-SYMBOL` R1 开发中，基准 `fd2753b`，活跃 worktree 1/10）；GATE-V1.4 待构建验收APK后组织真机验收。外部资料导航与阅读快照已同步至 `9782c66`（V1.4-EXIT-DOCS，2026-12-16）。早期里程碑（M0–M5、GATE-0 至 GATE-5、v1.1、v1.2）均已闭环合入；GitHub 公开 `main` 与 tag `v1.3.0` 均已更新至孤立分支单提交 `6529b4b`；GitHub Release `v1.3.0` 已发布并上传 `Orienteering-v1.3.0-debug.apk`（6751969 bytes，SHA-256 `890C3B829F92B67E17AB76EF08AA96844375621D6E607A0DE451E9EFCC52E66E`，本地备份 `D:/Learning _projects/定向越野文档/Orienteering-v1.3.0-debug.apk`），历史 Release 保留 `v1.0.0` / `v1.2.0`。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：
  - JDK：`C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME`：`C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB：`C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`。
  - 常用测试机：小米 17 Ultra（ADB `8ef364e5`，型号 `25128PNA1C`）、小米 12 Ultra（ADB `ca3b0b06`，型号 `2203121C`）。
  - 调试包构建流程：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **V1.5-WEB-COURSE-SYMBOL 在途工作树**：`C:/Users/Administrator/.codex/worktrees/v1.5-web-course-symbol/Orienteering`（分支 `feat/v1.5-web-course-symbol`，基准 `fd2753b2c22d971a2af3f6e71b203015ac5c308e`，隔离根 `C:/Users/Administrator/.codex/tmp/v1.5-web-course-symbol-runtime`，端口 18501/15501）。
- **本地工作区注意**：`.codex-attachments/` 为用户上传附件，不属于业务开发遗留，保留且不暂存或清理。

## 待裁决与延后事项入口

- **v1.0 发布时延后至按需处理的事项**：选手印刷物料打样、`M1-2` 境外坐标边界（按中国大陆范围使用，不派发）。
- **无未登记的已批合入决定**；无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
