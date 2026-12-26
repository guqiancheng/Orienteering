# 更新记录

## 版本号对应说明

- 阶段版本 `v2.0` / `v2.1` / `v2.2` 为 PRD 与任务表口径的内部研发阶段。
- Android 源码当前为 `versionName 2.0.1` / `versionCode 3`；`client/package.json` 与 `server/pyproject.toml` 的 `version` 仍为 `0.1.0`（现状，未改代码）。
- 正式发布计划仍按 [`AGENTS.md`](AGENTS.md) 的统一 `v2.0.0` Release 执行；本文件不改动 `AGENTS.md` 规则，如有口径疑问交主控台登记待裁决。

## v2.1.0（2026-12-26，正式发布）

Android 正式发布版本升级为 **2.1.0**（[构建配置](client/android/app/build.gradle) 中 `versionName "2.1.0"`、`versionCode 4`）。本版本汇总自 `v2.0.1`（`541fbd6`）以来的全部 Web/App UI 升级、赛事与个人手机大字版战报长图、架构优化、文档与 2x 截图同步，以及 V2 无人值守验收与双真机零插拔工具链。

### 主要更新与修复（`v2.0.1..v2.1.0`）

- **Web 端战术 UI 与主题升级（v2.1）**：新增「瑞士图纸白」双主题与物理滑动拨杆开关；统一玻璃透明度 Token、卡片悬浮分级与 `TacticalCanvasField` 四变体背景；升级新建赛事左右分栏一步直达、路线编辑高德底图预览、制图台静默画布与右侧栏可拖拽拉伸、赛事列表/历史赛事/队员管理/热力分析多轮体验精修。
- **战报长图手机大字版**：重构赛事战报长图与个人/训练战报长图为等高线杂志排版（2x2 KPI、阶梯领奖台、卡片流榜单、配速/组别/用时分布与成绩构成），并完成多边界独立检验。
- **App 端体验与电池优化**：新增电池优化检测与设置跳转引导卡（不新增权限），优化移动端主题变量与 GPU 合成微动。
- **架构优化与测试补强**：完成服务导入规范化、历史成绩计算复用、历史分段矩阵/失误雷达及 GPX 解析纯计算提取（保持业务行为等价）、后端高危盲区补测、`ruff check .` 全绿及 Gradle 依赖校验补齐。
- **文档与 V2 验收体系**：同步全套用户指南、设计规范与 2x 截图；落地 V2 全无人值守自动化验收体系及双 USB 零插拔编排/设备守护/精确 CDP 回收工具链（`GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 全部通过）。

## v2.0.1（历史内部阶段版本）

Android 源码为 **2.0.1**（[构建配置](client/android/app/build.gradle) 中 `versionName "2.0.1"`、`versionCode 3`）。截至 2026-12-23，本地 Git 标签 `v2.0.0`、`v2.0.1` 分别指向 `0628cd9`、`541fbd6`；v2.1 UI 与功能升级已合入至 `5c6a09e`（其后为文档同步提交，未改源码版本）。GitHub 最新公开发布仍为 [v1.8.1](https://github.com/guqiancheng/Orienteering/releases/tag/v1.8.1)，附件为该版调试包。V2 尚无公开 Release 或正式 APK。

### 变更摘要（`v2.0.0..v2.0.1`，共 31 条提交）

- **`3f8f549` 升级版本号至 v2.0.1**：`client/android/app/build.gradle` 的 `versionCode 2→3`、`versionName 2.0.0→2.0.1`，并注销双端精修工作树。
- **`V2-WEB-UI-POLISH`**：Web 端走查 12 项精修（队员管理搜索/筛选与 CSV 导入模板、实时成绩榜全员切换、待核申诉同步遥测计数、导出下拉菜单、历史页原片清理与轨迹上传文案统一、登录页移除环境变量名等），经 R2/R3 修复后合入。
- **`V2-APP-UI-POLISH`**：安卓端走查 6 项精修（状态徽章防折行、训练库返回入口、路线距离改 km、72 小时提交窗口与 GPS 打卡说明通俗化等）。
- **`V2-WEB-HISTORY-LINKS`**：Web 跨页快捷跳转链接与教练分析台入口（历史页来源跳转、队员姓名直达个人战绩）。
- **`V2-ATHLETE-RECORD-DETAIL-BE` / `V2-ATHLETE-RECORD-DETAIL-WEB`**：新增队员单场复盘详情与单人战报只读接口（`GET /api/v1/admin/athletes/{athlete_id}/records/{kind}/{record_id}` 及 `poster.png`，同步 OpenAPI 与 `schema.d.ts`），以及 Web 队员单场复盘页（个人轨迹画布与回放、横向对比、逐点拆解、战报预览下载）。
- **`V2-ATHLETE-TRACK-PACE`**：个人轨迹配速色阶、实时配速与累计里程读数、迷你配速条；R2 修复长轨迹配速色阶间断并统一图例阈值。

### 已合入但未发版的非文档提交（`v2.0.1..5c6a09e`）

截至 2026-12-23，`v2.0.1..5c6a09e` 之间共有 **32 个非文档提交**（4 个既有提交 + 28 个 v2.1 UI / 功能升级提交；其余为 `docs(...)` 文档提交与文档工具提交，不在此列）已合入 master，但尚未随任何正式版本发布，源码版本仍为 `2.0.1` / `versionCode 3`：

**既有 4 个（v2.0.1 之后、v2.1 UI 波次之前）**

- `f359660`：`V2-ATHLETE-TRACK-AUTOLOAD`，打开队员单场复盘页自动加载个人轨迹分段。
- `ed2b08d`：`V2-ATHLETE-TRACK-REALMAP`，在个人复盘轨迹上叠加真实赛事底图（图片配准或在线高德视口，底图不可用时回退）。
- `7e75839`：`SEED-DEMO-FIX`，修复 `scripts/seed_demo.py` 的结果详情导入路径（改从 `app.services.run_results` 导入 `build_result_detail`），演示数据脚本恢复可用。
- `11b6276`：`V2-APP-BATTERY-PROMPT`，新增电池优化检测与设置跳转引导卡片（队员主页与训练课程页，不新增权限）。

**v2.1 UI 与功能升级 28 个**

- `10deb91`：`UI-FOUNDATION-POLISH`，升级深曜石四色 Token 与共享控件交互节奏（玻璃透明度、按钮按压缩放与焦点样式）。
- `bcde9f8` / `4b9a418`：`UI-WEB-CANVAS-ENGINE`，升级 `TacticalCanvasField` 2D 背景引擎并接入四变体页面映射（R2 重建 xray 透视镜外环路径并补充单测）。
- `a55d1a8`：`UI-WEB-MAPSTUDIO-POLISH`，制图台静默画布、SVG 无障碍与深曜石 Token 对齐。
- `98ed532`：`UI-MOBILE-POLISH-AND-MOTION`，修复移动端主题变量与 GPU 合成动画（扫光改纯 `transform`），落地非赛中页轻量微动。
- `2cf1d8b` / `fef00a2`：`UI-WEB-GLASS-TRANSPARENCY`，Web 卡片透明度两档玻璃方案（R2 同步令牌测试断言与 Tailwind 兜底值）。
- `1d50d402`：`UI-WEB-BLUEPRINT-LIGHT-THEME`，新增 Web「瑞士图纸白」双主题与赤霞红图 X-Ray 亮色显影。
- `dcf1d72`：`UI-WEB-GLASS-AND-FLOAT-UNIFY`，统一 Web 玻璃层、高对比控件保护并实现小卡片悬停上浮分级。
- `0814182`：master，将顶栏双主题切换按钮改为物理滑动拨杆开关（`role="switch"`、`aria-checked`）。
- `7bd8c7d` / `b1d6642`：`UI-WEB-5IN1-CHROME-AND-SELECT`，满屏地形背景、顶栏居中、`trails` / `blueprint` 动效与 `TacticalSelect`（R2 修复 Portal 脱离 `.web-tactical` 主题作用域）。
- `ca9c9ea`：`UI-WEB-EVENT-NEW-ONE-STEP`，新建赛事左右分栏一步直达整合（赛制标签、底图本地暂存 / 线上底图库导入）与 `blueprint` 背景。
- `8fe57bd`：master，优化路线编辑顶栏工具栏（保存并入顶栏、工具分组）并新增高德底图路线预览。
- `05be42f`：master，优化指标卡筛选交互、教练分析热力叠图高德底图对齐，并为删除队员轨迹增加 `X-Admin-Password` 口令二次校验。
- `fa5c40b`：test(web-ui)，补齐 `MetricTile` 交互态与激活态单元测试。
- `db52509` / `8941d81`：`WEB-UPGRADE-W1-BASE`，完成战术升级 Wave 1 数据底座与态势卡片补齐（迁移 `0009_event_soft_delete_format_clone`、软删除恢复、克隆、赛制标签、摩擦度体检、分段矩阵、赛季积分榜与 1v1 对决、分段 CSV 与 GPX 1.1 前端导出等；R2 再生成 `schema.d.ts` 并修复契约与迁移测试）。
- `43e1163`：`WEB-UPGRADE-W2-LIST-NAV`，完成 Web 战术升级 W2 列表导航（三视图、时间筛选、按月折叠、已删除草稿面板、全局指令面板、顶栏调整与移动端卡片）。
- `e6b7950`：`WEB-UPGRADE-W4-COURSE-TELEMETRY`，完成选点难度诊断（克隆源检查点摩擦度）与实时态势大屏演练。
- `65742a1`：`WEB-UPGRADE-W3-ANALYSIS-ATHLETE`，补齐分析分段矩阵、2–4 人 Ghost Replay 与 GPX 导出，以及队员战绩升级（365 天热力日历、勋章与战术风格、按月明细、分页）。
- `d691952` / `31edde5`：`WEB-POLISH-AND-DEMO-RICH`，Web 体验修复与演示库扩充（`server/scripts/seed_demo.py`、`scripts/seed_demo_rich.py`；R2 修正符号栏拖拽宽度偏移并统一文案与无障碍标签）。
- `1561ecd` / `777f6df`：`WEB-POLISH-ROUND2`，二轮 Web 体验精修与分段失误雷达重设计（R2 统一 Ghost Replay 受控选中态并补齐真实入口交互测试）。
- `cad0afc`：master，优化队员列表排版、新增 10 份真实地形演示底图（`scripts/generate_demo_maps.py` 与 `scripts/assets/demo_maps/`）并修正失误雷达文案。
- `3269089`：master，支持路线态势预览在「铺满视口」模式下拖动平移。
- `5c6a09e`：master，全面优化手机浏览器排版（双排指标卡、横向滚动、卡片布局），新增制图台 `< 1024px` 触控绘制并移除侧栏只读底图列表。

以上合入均未发版；`client/package.json` 与 `server/pyproject.toml` 的 `version` 仍为 `0.1.0`，正式发布仍按 `AGENTS.md` 统一 `v2.0.0` Release 口径执行。

## v2.0.0（研发记录，未正式发布）

研发阶段增加队员与轻量模式混排、个人战绩、轨迹回放、教练分析及无人值守验收工具。

`GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 及对应三项 AUTO 门禁均有[历史通过记录](docs/TASKS.csv)。截至 2026-12-20，当前候选的分项正式验收尚未启动。正式发布仍需按[验收指南](docs/testing/v2-acceptance-guide.md)完成同一候选、同一批次的验证并获发布批准。发布时另列实际版本、变更、安装兼容说明、APK 与 SHA-256。

## v1.8.1

发布时间：2026-12-18
GitHub Release：https://github.com/guqiancheng/Orienteering/releases/tag/v1.8.1

Orienteering v1.8.1：工程维护与代码质量收口版本，无新增业务功能与数据库迁移；集中清理 SonarCloud 告警、落地前后端静态检查护栏、拆分路由与后端模块，并移除前端死代码与冗余依赖。

### 主要更新

- **前端死代码与冗余依赖清理**：移除未被引用的 `SurveyLoadPanel.tsx`、`imageModel.ts` 及旧测试，移除 `client/src/main.tsx` 中 react-query Provider 与 `@tanstack/react-query` 依赖；恢复设置页地址示例与 Android 清单原行为（debug 允许明文、release 禁止明文、备份行为不变）。
- **前端路由常量拆分**：新增 `client/src/web/paths.ts` 与 `client/src/mobile/paths.ts`，页面与测试统一从 paths 导入路由常量，打破循环依赖。
- **后端查询映射复用与绘图拆分**：新增 `event_views.py`、`run_views.py`、`event_helpers.py` 复用查询映射，拆分 `render_geo_map.py` 绘图合成。
- **前后端静态质量护栏**：后端引入 ruff 配置（`server/pyproject.toml`，规则集 E/F/W/I/UP/B/SIM，行宽 120），前端引入 oxlint 配置（`client/.oxlintrc.json`），检查命令写入 `docs/TECH_PLAN.md` §6.3。
- **SonarCloud 集中清理**：修复浮点比较、冗余表达式、脚本路径校验与伪随机回退；处理无障碍与正则性能问题；统一使用 `Number.parseInt`/`Number.parseFloat`；修复 ruff `I001` 与 `admin_map_library.py` 私有符号间接导入。推送后 SonarCloud 结论 `Quality Gate passed`，新代码未解决问题 0，存量未解决总数 37→3（剩余 3 项为 Android 清单等价保留的 allowBackup ×2 与隐式明文 ×1）。
- **文档**：新增 v1.8.0 / v1.8.1 更新说明；同步主控台运行记录与流水线状态。

### APK 说明

- `Orienteering-v1.8.1-debug.apk` 为局域网调试包（Android 5.1+，minSdk 22，targetSdk 34），由 `pnpm run android:build` 在 master（提交 `d82fb6b`）构建；支持连接局域网内 HTTP 部署的后端，安装后可在 App「设置 → 服务器地址」填写部署电脑地址。
- 大小：6,761,856 bytes
- SHA-256：`CC127029EE22FD6C6EDC072D7757B235ED308440DB76A801D2893368FEF4FCEB`

### 兼容与升级说明

- 本版本相对 v1.8.0 无数据库迁移与共享契约变化，无新增第三方依赖（同时移除未使用的 `@tanstack/react-query`）；前后端需同版本匹配部署。
- 前端与后端静态检查命令：`client` 目录执行 `pnpm lint`，`server` 目录执行 `uv run ruff check .`。
- 在线高德模式仍需在部署环境（仓库根 `.env` 或服务器环境变量）配置 `VITE_AMAP_JS_KEY` / `VITE_AMAP_SECURITY_CODE` 与高德 Web 服务 Key；图片制图与 Web 制图工作台基础绘制/导出不依赖高德 Key。
- 从 v1.5.0 及更早版本升级时，后端会自动应用 0007 迁移（兼容既有 SQLite 数据库，升级前建议备份 `server/data` 数据目录）。

## v1.8.0

发布时间：2026-12-17
GitHub Release：https://github.com/guqiancheng/Orienteering/releases/tag/v1.8.0

Orienteering v1.8.0：Web 端「战术指挥台」视觉与实时遥测升级、App 管理员监控页实时态势指标卡，并汇总整场赛事仿真脚本、合入流程优化与 v1.8 管理员指南同步。

### 主要更新

- **Web 端战术指挥台视觉原语与悬浮骨架**：Web 端升级为冷青深板岩底色与微光 HUD 视觉原语，顶部改为悬浮玻璃胶囊导航（赛事列表、历史赛事、制图台、新建赛事），统一等宽数字、语义色与轻量动效原语，兼容 `prefers-reduced-motion` 与 WCAG 对比度要求。
- **Web 核心页面 Bento 化与新皮肤适配**：赛事列表改为 Bento 态势卡与悬浮玻璃列表并放大路线拓扑缩略图；赛事详情改为 Bento 非对称两栏（左侧路线态势预览与比例尺/总长，右侧关键进度与待处理事项入口，底部等宽数字指标卡），并预留实时遥测容器；登录页、新建赛事、历史赛事补齐毛玻璃表单表面，制图台与路线编辑器同步工具栏与浮层质感。
- **实时赛事遥测流与聚合指标**：新增只读聚合接口 `GET /api/v1/admin/events/{event_id}/telemetry/summary` 与 `/feed`，基于既有管理员可见记录汇总实时态势；Web 赛事详情新增「网页实时赛事态势」七项指标卡（7 秒轮询，含冲线、核验完成、成绩有效口径）；同步 OpenAPI 与 `schema.d.ts`，未改 `models.py` 与数据库迁移。
- **App 管理员监控页融合实时态势摘要**：管理员监控页顶部改为 3×2 紧凑指标卡（在途/总人数、最快配速、近 10 分钟完赛、待办申诉/核时、核验完成、成绩有效），复用 5 秒轮询与后端同源聚合口径，并将「完赛」统一为「冲线」；monitor 响应扩展保持向后兼容。
- **整场赛事仿真脚本**：新增独立 CLI 脚本 `scripts/simulate_runners.py`（仅用标准库、多线程并发），默认 30 人分 3 波在 3 分钟内持续完成加入、起跑、分段延时、停表回执、上传测试图并随机触发核验与申诉，便于网页端与手机端同屏观察实时态势变化。
- **工程与测试完善**：新增只读合入预检脚本 `scripts/merge_precheck.ps1` 并优化工作树清理脚本性能，模板 4 支持默认快速合入；赛事流程浏览器回归脚本微调（移动端指标断言收紧为精确匹配，退赛与退出长按阈值 3200ms 放宽至 3300ms）；补齐整场赛事仿真与关键场景回归覆盖。
- **文档与管理员指南同步**：`docs/user-guides/admin.md` 按 v1.8 实际界面更新顶部悬浮导航、赛事列表/详情 Bento、网页实时赛事态势与 App 现场看板 3×2 实时态势说明，受影响截图重拍 22 张、新增 5 张（共 32 张）；修正线上底图库空状态导航文案；整理指南末尾「截图来源」段落排版。

### APK 说明

- `Orienteering-v1.8.0-debug.apk` 为局域网调试包（Android 5.1+，minSdk 22，targetSdk 34），由 `build:mobile` + `cap sync android` + `assembleDebug` 在 master（提交 `382d6bb`）构建；支持连接局域网内 HTTP 部署的后端，安装后可在 App「设置 → 服务器地址」填写部署电脑地址。
- 大小：6,761,790 bytes
- SHA-256：`B7957F57A193B33FCB6E8AA1459D65248B05D94F452FA03D32DD5EE7F9AB3166`

### 兼容与升级说明

- 本版本相对 v1.7.1 无数据库迁移与 `models.py` 变化；新增只读遥测接口并向后兼容地扩展 monitor 响应，`schema.d.ts` 已同步，前后端需同版本匹配部署。
- 前端未新增第三方依赖（`framer-motion`、`clsx`、`tailwind-merge` 已于 v1.7.0 引入），升级部署后建议重新执行 `pnpm install` 与 `pnpm build:web`。
- 从 v1.5.0 及更早版本升级时，后端会自动应用 0007 迁移（兼容既有 SQLite 数据库，升级前建议备份 `server/data` 数据目录）。
- 在线高德模式仍需在部署环境（仓库根 `.env` 或服务器环境变量）配置 `VITE_AMAP_JS_KEY` / `VITE_AMAP_SECURITY_CODE` 与高德 Web 服务 Key；图片制图与 Web 制图工作台基础绘制/导出不依赖高德 Key。

## v1.7.1

发布时间：2026-12-17
GitHub Release：https://github.com/guqiancheng/Orienteering/releases/tag/v1.7.1

Orienteering v1.7.1：文档类补丁版本，汇总 v1.7.0 之后的管理员指南 v1.7 界面与截图同步及发布说明更新；代码、数据库迁移与 API 契约与 v1.7.0 完全一致。

### 主要更新

- **管理员指南同步 v1.7 界面与截图**：重拍 12 张受 v1.7 影响的网页截图（图 03、04、05、06、07、08、17、19、19A、20、21、22），新增 5 张截图（图 19B 线上底图库导入弹窗、20A 成品图出图实效预览、26 制图台与线上底图库、27 保存到线上底图库弹窗），图 08A、18 经复核界面未变、沿用 V1.6 截图；更新新建赛事地图模式链路、赛事详情主入口、在线路线编辑器搜索定位与缩放全部点、图片制图 A 纯净底图/B 成品图双方式（本地上传与线上底图库导入）、制图台保存入库、一体化布点编辑器的绑定/采集点池/先画后绑/出图实效预览/分段距离样式，以及「一键下载全部」ZIP 打包下载说明与 FAQ；104 处相对链接与锚点核查 0 错误，全部图片 PNG 完整性校验通过。
- **发布说明与导航状态同步**：更新 v1.7.0 更新说明与外部资料导航中的管理员指南同步状态（由在途更新为已完成），同步更新 v1.7.0 GitHub Release 说明。
- **流水线与主控台记录收口**：`docs/relay/STATE.md` 登记本次文档同步收口，`docs/MASTER_CONSOLE_STATE.md` 登记合入收口与发布状态；管理员指南来源说明按检验建议细化表述。

### APK 说明

- `Orienteering-v1.7.1-debug.apk` 与 v1.7.0 附件为同一构建产物：`v1.7.0..v1.7.1` 仅包含 `docs/` 文档与截图变更，未改动 `client/`、`server/`、`client/android/`、共享契约或依赖锁文件，APK 内嵌的移动端前端代码与 v1.7.0 完全一致，按项目规则复用原构建产物。
- 该包为局域网调试包（Android 5.1+，minSdk 22，targetSdk 34），由 `build:mobile` + `cap sync android` + `assembleDebug` 在 master 构建；支持连接局域网内 HTTP 部署的后端，安装后可在 App「设置 → 服务器地址」填写部署电脑地址。
- 大小：6,761,012 bytes
- SHA-256：`3716D77825D0BEBDC2AFFF26A64E8B787AF6F98A6D1EF512E7710093AD076B0E`

### 兼容与升级说明

- 本版本相对 v1.7.0 无代码、依赖、API 契约、`schema.d.ts` 或数据库迁移变化；后端与前端部署可直接沿用 v1.7.0，仅文档与管理员指南截图更新。
- 从 v1.5.0 及更早版本升级至 v1.7.1 时，后端会自动应用 0007 迁移（兼容既有 SQLite 数据库，升级前建议备份 `server/data` 数据目录）；前端需重新执行 `pnpm install` 与 `pnpm build:web`。
- 在线高德模式仍需在部署环境（仓库根 `.env` 或服务器环境变量）配置 `VITE_AMAP_JS_KEY` / `VITE_AMAP_SECURITY_CODE` 与高德 Web 服务 Key；图片制图与 Web 制图工作台基础绘制/导出不依赖高德 Key。

## v1.7.0

发布时间：2026-12-17
GitHub Release：https://github.com/guqiancheng/Orienteering/releases/tag/v1.7.0

Orienteering v1.7.0：汇总 v1.6 双端视觉与宽屏排版升级、v1.7 四链路解耦与线上底图库，以及 Web 端与图片制图编辑器的多轮交互修复。

### 主要更新

- **双端视觉与宽屏排版（v1.6）**：Web 端升级为暗黑战术指挥台（`#09090B` 深炭底、微光边框 HUD、`tabular-nums` 等宽数字与 IOF 品红/赛场绿/竞技琥珀语义色），引入轻量动效原语并兼容 `prefers-reduced-motion`；App 端升级为「户外高对比运动码表风 + 暗黑夜跑 OLED 双光学模式」，设置页可一键切换。Web 页面改为可折叠侧边导航 + 顶部状态条 + 宽屏流式内容区，选点工作台与制图工作台改为全视口沉浸式 HUD，登录页、赛事列表、赛事详情、新建赛事与赛后榜单同步换肤。
- **四链路解耦与线上底图库（v1.7 后端）**：赛事创建落库 `map_mode`（`ONLINE | IMAGE`）；新增线上底图库（保存原图、按类型筛选、读取、删除、一键导入为指定赛事底图，保留赛事 DRAFT 校验与底图版本/元数据）；图片制图模式支持先落画布圆心点位、再绑定/解绑/改绑本赛事手机采集点的真实 GPS 坐标；出图与发布前强制校验全部路线点位已绑定真实坐标与圆心，未满足返回明确错误码；新增 0007 数据库迁移并同步 OpenAPI 与 `schema.d.ts`。
- **Web 一体化布点与制图台（v1.7 前端）**：在线高德模式创建赛事后直达高德选点页，选点即得坐标并自动连线；图片制图模式区分「A 纯净底图 / B 成品图」，支持本地上传与从线上底图库导入；制图台独立为一级导航，保留本地 PNG/SVG/.omap 导出并新增「保存到线上底图库」；图片路线编辑器重构为左画布 + 右双区块（路线点位与坐标绑定表、手机采集点池），支持先画后绑、待绑数量提示与成品图实效预览开关。
- **Web 交互缺陷修复（v1.7 修复）**：制图台始终提供返回按钮；新建赛事表单项高度与基线统一；Vite 改为从仓库根加载 `.env`，在线高德选点页不再出现「未配置高德 Web 端 Key」；图片制图编辑器默认适应窗口、支持平移、放大不裁切，「适应窗口」按钮正确重算；全屏/适应窗口按钮行为与图标语义一致；赛事详情页入口去重；高德在线路线编辑器新增地点搜索定位与「缩放到全部点」修复。
- **产物与点位列表修复（v1.7 二次修复）**：产物面板「一键下载全部」改为在前端自包含打包为单个 ZIP（CRC-32 + STORE，无新增第三方依赖，含全部可下载产物及原文件名，异常不残留空文件），单个下载按钮行为不变；路线编辑器起点/打卡点/终点卡片统一结构，删除按钮上下对齐、窄屏不换行；选中态改为外圈光晕，打卡点始终单圆环、仅终点双圆环，地图标记与列表符号一致。
- **文档与指南**：v1.6 双端界面升级后已重拍管理员指南 27 张、选手使用指南 24 张截图（共 51 张）并更新 `docs/ui_demo.html` 与链接核查；v1.7 界面变更对应的管理员指南已完成同步：重拍 12 张受 v1.7 影响截图、新增 5 张（线上底图库导入、成品图实效预览、制图台与线上底图库、保存到线上底图库弹窗），更新地图模式链路、线上底图库、制图台、一体化布点与 ZIP 打包下载说明，104 处相对链接与锚点核查无误。

### APK 说明

- `Orienteering-v1.7.0-debug.apk` 为局域网调试包（Android 5.1+，minSdk 22，targetSdk 34），由 `build:mobile` + `cap sync android` + `assembleDebug` 在 master 构建；支持连接局域网内 HTTP 部署的后端，安装后可在 App「设置 → 服务器地址」填写部署电脑地址。
- 大小：6,761,012 bytes
- SHA-256：`3716D77825D0BEBDC2AFFF26A64E8B787AF6F98A6D1EF512E7710093AD076B0E`

### 兼容与升级说明

- 后端从 v1.5.0 升级至 v1.7.0 时会自动应用 0007 迁移（新增线上底图库与图片点位坐标绑定相关表/字段），兼容既有 SQLite 数据库；升级前建议备份 `server/data` 数据目录。
- 前端新增 `framer-motion`、`clsx`、`tailwind-merge` 依赖并锁定于 `client/package.json` 与 `client/pnpm-lock.yaml`；升级部署需重新执行 `pnpm install` 与 `pnpm build:web`。
- 现有 API 与既有任务状态机保持兼容；`schema.d.ts` 已随 OpenAPI 同步，前后端需同版本匹配部署。
- 在线高德模式仍需在部署环境（仓库根 `.env` 或服务器环境变量）配置 `VITE_AMAP_JS_KEY` / `VITE_AMAP_SECURITY_CODE` 与高德 Web 服务 Key；图片制图与 Web 制图工作台基础绘制/导出不依赖高德 Key。

## v1.5.0

发布时间：2026-12-16
GitHub Release：https://github.com/guqiancheng/Orienteering/releases/tag/v1.5.0

Orienteering v1.5.0：新增 Web 制图工作台与选手退出/重跑流程，完善路线点位符号与工程稳定性。

### 主要更新

- **Web-OCAD Lite 制图工作台（MapStudio）**：新增 Web 端 ISSprOM 符号制图工作台，支持 24 个常用符号、网格/参考线、标尺、缩放/适应、撤销/重做与快捷键；支持导入底图与 GPX、新建空白画布及加载示范校园片段；支持导出白底高清 PNG（无网格/辅助线）、SVG 矢量图及 OpenOrienteering Mapper `.omap` XML；带赛事进入时可“保存为赛场底图并去布点”，保存后自动跳转至路线编辑页，并在赛事详情页刷新底图预览。
- **路线编辑器点位符号统一**：Web 路线编辑器起点改为空心三角形（无序号），打卡点改为细线单圆环加圈外紫色序号（无白底、无阴影），终点改为双同心圆环，统一使用 ISSprOM 紫色 `#a626aa`，赛段连线同步调整；地图标记、右侧点位列表与图例保持一致。
- **选手退出、重跑与设备复用**：新增高风险操作长按 3 秒确认交互，完善选手退出/重跑/更换选手流程、无 Wi-Fi 离线退出与重启清理、同机连续参赛与自动 3 位顺序参赛号、多轮换机领用真实身份，以及排行榜开始时间与占位口径；管理员端补充累计报名、候赛取消与当前占位统计。
- **界面与流程修复**：包含卡片样式、离线采点页按钮与列表顺序、图片路线编辑器工具栏/提示/预览、分段距离文字样式独立保存路径、补拍继续比赛与打卡提示分级等修复。
- **文档与指南同步**：管理员指南、选手使用指南、运动员图解小册子、立式海报及外部阅读快照同步至 V1.4 内容（自动顺序号、长按 3 秒、退出/重跑与清理说明）；管理员指南残留旧截图引用已清理。
- **代码质量与稳定性（内部）**：清理未使用文件/导出/函数并移除 8 个冗余前端依赖；拆分 `render_map.py` 双模式渲染；下沉移动端媒体鉴权与会话存储；解耦后端路由与 `player.py` 后台核验、拆分前端 `raceStore` / `surveyStore` 模块；修复 `guide-v2.html` 与 `mock.ts` 的 SonarQube 高优问题，复扫高优问题清零、技术债由约 633 分钟降至 225 分钟。

### APK 说明

- `Orienteering-v1.5.0-debug.apk` 为局域网调试包（Android 5.1+，minSdk 22，targetSdk 34），支持连接局域网内 HTTP 部署的后端；安装后可在 App「设置 → 服务器地址」填写部署电脑地址。
- 大小：6,758,122 bytes
- SHA-256：`B541ECFBAF74A1DE2FF71EDB56B57C2482C9E0782484C0AED492FCCF3876264B`

> 在线高德模式仍需在部署时配置高德 Key；图片制图与 Web 制图工作台基础绘制/导出不依赖高德 Key。
