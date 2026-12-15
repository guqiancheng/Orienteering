# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 `docs/TASKS.csv` 和 Git 为准。本文件采用**精简活跃态原则**：仅保留**当前 1 条持有人记录 + 当前未闭环的运行现场 + 未落库待裁决事项**；里程碑或 Gate 闭环后直接清理过期现场（完整历史由 Git 保留），长期有效裁决升格写入 `AGENTS.md`。以下为观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与项目现状

- **当前持有人**：2026-12-16（UTC+8）负责人在本 Trae 会话下达「现在你是主控台」，接替前持有人（2026-12-15 TraeCode 会话），标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- **当前进度**：`GATE-V1.3` 已于 2026-12-15 经负责人确认通过，v1.3 全部代码任务（`IMG-1`–`IMG-4`）及验收反馈三项修复（`V1.3-CARD-STYLE`、`V1.3-APP-SURVEY-FIX`、`V1.3-WEB-IMAGE-FIX`）、后续 `V1.3-WEB-DISTANCE-FORM`、`V1.3-DOCS-SYNC`、`V1.3-RETAKE-RESUME` 与 `V1.3-RETAKE-RESUME-FIX` 均已闭环合入 `master`；随后负责人定稿的选手退出/重跑/设备复用与自动参赛号方案已入库（`5890233`），V1.4-EXIT 四项任务已登记（`d9871f5`），GATE-V1.4 人工闸门已登记（`8093e6d`）；其中 V1.4-EXIT-BACKEND 已闭环合入（merge `70199d4`，登记 `16fa687`），V1.4-EXIT-CORE 已闭环合入（R2，开发 `501c28e`，采纳报告 `V1.4-EXIT-CORE-R2-GLM-233430.md` PASS，merge `d362b40`，登记 `3453ea3`），V1.4-EXIT-UI 已闭环合入（R1，开发 `e7274ae`，采纳报告 `V1.4-EXIT-UI-R1-Qwen-001557.md` PASS，merge `ee36d1b`，登记 `6817afa`），V1.4-EXIT-DOCS R1 开发提交 `83a43a0` 已落库（基准 `563c6ae`，分支 `feat/v1.4-exit-docs`，worktree `C:/Users/Administrator/.codex/worktrees/v1.4-exit-docs/Orienteering`，隔离根 `C:/Users/Administrator/.codex/tmp/v1.4-exit-docs`，端口 18495/15495，worktree clean，尚无检验报告），任务表已补登为待检验；存量代码质量优化批次已启动：`.sonar-config.json` 已入库（`d8e02b4`），`ENG-CODE-AUDIT` 已由负责人验收收口（剩余 44 条 MAJOR/MINOR 转入后续阶段跟踪），`ENG-DEAD-CLEANUP`（阶段 2）与 P0 拆分 `ENG-RENDER-MAP-SPLIT`、`ENG-MOBILE-AUTH-SESSION` 已派发为开发中（基准 `b45ff99`），`ENG-GUIDE-V2-BLOCKER` 与 P1 架构减法（`ENG-CODE-SLIM`）记入后续排期；GATE-V1.4 待构建验收APK后组织真机验收。外部资料导航与阅读快照已同步至 `b20e2ea`。早期里程碑（M0–M5、GATE-0 至 GATE-5、v1.1、v1.2）均已闭环合入；GitHub 公开 `main` 与 tag `v1.3.0` 均已更新至孤立分支单提交 `6529b4b`；GitHub Release `v1.3.0` 已发布并上传 `Orienteering-v1.3.0-debug.apk`（6751969 bytes，SHA-256 `890C3B829F92B67E17AB76EF08AA96844375621D6E607A0DE451E9EFCC52E66E`，本地备份 `D:/Learning _projects/定向越野文档/Orienteering-v1.3.0-debug.apk`），历史 Release 保留 `v1.0.0` / `v1.2.0`。

## 当前活跃运行现场与常用环境

- **本机构建与真机工具链**：
  - JDK：`C:/Users/Administrator/.jdks/ms-21.0.10`；`ANDROID_HOME`：`C:/Users/Administrator/AppData/Local/Android/Sdk`；ADB：`C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`。
  - 常用测试机：小米 17 Ultra（ADB `8ef364e5`，型号 `25128PNA1C`）、小米 12 Ultra（ADB `ca3b0b06`，型号 `2203121C`）。
  - 调试包构建流程：在 `client` 执行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 执行 `gradlew.bat assembleDebug`；安装前确认手机无在途拍摄/上传，禁止默认清空数据。
- **V1.4-EXIT-DOCS 在途工作树**：`C:/Users/Administrator/.codex/worktrees/v1.4-exit-docs/Orienteering`（分支 `feat/v1.4-exit-docs`，基准 `563c6ae`，隔离根 `C:/Users/Administrator/.codex/tmp/v1.4-exit-docs`，端口 18495/15495）。
- **ENG-DEAD-CLEANUP 在途工作树**：`C:/Users/Administrator/.codex/worktrees/eng-dead-cleanup/Orienteering`（分支 `codex/eng-dead-cleanup`，基准 `b45ff99`，隔离根 `C:/Users/Administrator/.codex/tmp/eng-dead-cleanup-runtime`，端口 18496/15496）。
- **ENG-RENDER-MAP-SPLIT 在途工作树**：`C:/Users/Administrator/.codex/worktrees/eng-render-map-split/Orienteering`（分支 `codex/eng-render-map-split`，基准 `b45ff99`，隔离根 `C:/Users/Administrator/.codex/tmp/eng-render-map-split-runtime`，端口 18497/15497）。
- **ENG-MOBILE-AUTH-SESSION 在途工作树**：`C:/Users/Administrator/.codex/worktrees/eng-mobile-auth-session/Orienteering`（分支 `codex/eng-mobile-auth-session`，基准 `b45ff99`，隔离根 `C:/Users/Administrator/.codex/tmp/eng-mobile-auth-session-runtime`，端口 18498/15498）。
- **本地工作区注意**：`.codex-attachments/` 为用户上传附件，不属于业务开发遗留，保留且不暂存或清理。

## 待裁决与延后事项入口

- **Web 路线编辑器点位图形调整（待立项）**：现有双环圆形不符合预期；打卡点改为细线单圆环并保留序号，起点用无序号细线单圆环，终点用大小与线宽近似的空心三角形；地图标记、右侧点位列表及相关图例同步，印刷产物是否同步待立项时明确。排查入口：`CourseMap.tsx`、`course-map.css`、`CourseEditor.tsx`。
- **v1.0 发布时延后至按需处理的事项**：选手端 `VITE_PLAYER_API_MOCK` 过渡开关（默认关闭）、`M5-USER-GUIDES` 选手指南真机截图/印刷打样、`M5-WINDOWS-DEPLOY` T1–T3、`M1-2` 境外边界（按中国大陆使用范围保留备注，不自动派发）。
- **存量代码质量优化与架构瘦身（进行中）**：2026-12-16 负责人决定纳入任务表跟踪。已裁决/已执行：① `.sonar-config.json` 已批准入库 master（`d8e02b4`，无密钥/Token，对外推送 GitHub 孤立分支时再按需决定是否排除）；② `ENG-CODE-AUDIT`（阶段 1 只读体检）已由负责人验收收口（2 BLOCKER + 2 CRITICAL 核查 + `architecture-audit` 扫描 + P0/P1/P2 清单完成；剩余 44 条 MAJOR/MINOR 不逐条展开，转入 `ENG-DEAD-CLEANUP` 批量清理与 `ENG-CODE-SLIM` 修复跟踪，如负责人要求补齐全量 48 条可指示重开）；③ 已派发 3 个开发中任务（基准 `b45ff99`，活跃 worktree 4/10）：`ENG-DEAD-CLEANUP`（阶段 2 死代码清理 + mock.ts 2 个 CRITICAL 修复）、`ENG-RENDER-MAP-SPLIT`（P0 拆分 1：render_map.py 双模式等价拆分）、`ENG-MOBILE-AUTH-SESSION`（P0 拆分 2：移动端鉴权/会话下沉）；三任务路径互不交叉（ENG-DEAD-CLEANUP 已排除并发 P0 拆分的目标文件），且均不碰在途 V1.4-EXIT-DOCS 的 docs/ 路径。后续排期（未派发）：`ENG-GUIDE-V2-BLOCKER`（修 guide-v2.html 2 个 BLOCKER `javascript:S2703`，依赖 V1.4-EXIT-DOCS 合入后启动，禁止跨分支改 guide-v2.html）、`ENG-CODE-SLIM` 阶段 3 P1（后端路由解耦 / player.py `_BackgroundVerifier` 拆分、前端 `raceStore`/`surveyStore`/`compass` 模块化，依赖 ENG-DEAD-CLEANUP 完成）。
- **无未登记的已批合入决定**；无法访问外部证据目录时须明确标注，不得将旧记录文字当作验证成功。
