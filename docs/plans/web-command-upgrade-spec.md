# Web 管理端战术升级任务方案书与技术规范

## 0. 背景、目标与范围边界

### 0.1 核心目标
将现有 Web 管理端从“基础赛事数据管理”升级为具备**运营闭环、深度复盘闭环、队员成长闭环**的战术定向指挥台，修复实时态势页网格空缺，替换无意义的「累计报名」面板，并用大规模仿真演示数据验证真实体量下的交互体验。

### 0.2 明确纳入（In Scope）
1. **实时赛事态势页（`TelemetryBento.tsx`）**：拆出第 8 张 `MetricTile`（「待核时人数」）补齐 4×2 网格；新增现场大屏模式、纯前端模拟演练模式及默认静音的 Web Audio API 合成提示音。
2. **赛事软删除与「已删除」面板（方案 A）**：`events` 表新增 `deleted_at`，改造 `DELETE` 为软删除并补「恢复草稿」接口；`EventListPage` 顶部第 4 张卡由「累计报名」替换为「已删除」筛选面板。
3. **赛制预设标签与赛事一键克隆**：`events` 表新增 `format_tag` 与 `cloned_from_event_id`，新增事务克隆接口 `POST /admin/events/{id}/clone`。
4. **大规模演示数据与队员关联**：幂等脚本 `server/scripts/seed_demo.py`，严格遵守**“同时正在进行的赛事最多 1 场”**原则，构造 50 场历史赛事 + 1 场进行中赛事 + 14 场草稿 + 6 场已删除草稿，按相对当前时间打散，关联 18 名队员并写入真实参赛与轨迹数据。
5. **公共时间筛选与按月分组平铺**：抽离 `TimeRangeFilter` 与 `MonthGroupSection`，接入赛事列表、历史赛事、队员历史档案与教练分析；列表页不分页，按月分组平铺并保持 UI 分割线一致。
6. **效率与可玩性升级**：
   - 全局 `Ctrl+K` / `⌘+K` 战术命令面板；
   - 赛事列表多视图切换（分组卡片 / 紧凑表格 / 月历）；
   - 历史赛事顶部「赛季编年史高光横轴」；
   - 历史详情页「分段矩阵 & 失误雷达」、分段 CSV 导出、可打印「分段配速参考卡（Pace Card）」；
   - 教练分析页「2–4 人同步轨迹回放（Ghost Replay）」与标准 GPX 1.1 轨迹导出；
   - 队员档案页「年度参赛热力日历（点击联动时间筛选）」、荣誉勋章、战术风格画像；
   - 队员管理页「赛季积分榜视图」与「1v1 战术对决台」；
   - 选点编辑页「路线难度与风格自动诊断」及基于克隆来源的「检查点摩擦度体检提醒」。

### 0.3 明确剔除（Out of Scope）
- **不重做战报长图**：仓库 `server/app/services/poster.py`、`ArtifactPanel.tsx` 与 `AthleteRecordDetailPage.tsx` 已完整内置赛事及个人战报 PNG。
- **不做「路线抉择自动聚类」（Route Choice Lab）**：GPS 漂移与断档下自动聚类左右绕行极易失真，核心价值已由「多人同步回放 + 现有分段绕行系数」覆盖。
- **不新增「未结束赛事」独立分类**：业务约束下同时进行的 `PUBLISHED` 赛事至多 1 场，列表状态保持 `全部 / 已发布 / 草稿 / 已删除`（历史页固定查 `ENDED`）。
- **不修改核心计分与判卡规则引擎**：`format_tag` 本轮仅作为分类元数据、徽章展示与筛选维度。

## 1. 数据库与契约技术细节

### 1.1 Alembic 迁移（单次可逆迁移 `0009_event_soft_delete_format_clone.py`）
在 `server/app/models.py` 的 `Event` 模型新增 3 列（兼容 SQLite batch alter，`upgrade()` 与 `downgrade()` 均须可逆）：
- `deleted_at`: `BigInteger`, nullable, 默认 `NULL`，建索引 `ix_events_deleted_at`。
- `format_tag`: `String(32)`, not null, `default="STANDARD"`, `server_default="STANDARD"`，`CheckConstraint("format_tag IN ('STANDARD', 'MICRO', 'SCORE', 'NIGHT')")`。
- `cloned_from_event_id`: `Integer`, nullable, `ForeignKey("events.id", ondelete="SET NULL")`。

### 1.2 软删除全仓读路径审计
1. `server/app/services/run_helpers.py`：`get_event(db, event_id, *, include_deleted: bool = False)`，默认过滤 `Event.deleted_at.is_(None)`。
2. `server/app/api/admin_events.py`：
   - `DELETE /admin/events/{id}`：条件 `status == 'DRAFT' AND deleted_at IS NULL` 更新 `deleted_at = utc_now_ms()`，禁止物理删除。
   - `GET /admin/events`：新增 `deleted_only: bool = False`；响应增加 `counts`（`active_total` / `published` / `draft` / `ended` / `deleted`）。
   - `POST /admin/events/{id}/restore`：仅允许 `deleted_at IS NOT NULL AND status == 'DRAFT'` 恢复为 `deleted_at = NULL`。
3. `server/app/api/player.py`（`get_event_by_code`）与 `server/app/api/training.py`（`list_training_courses`）：均过滤 `Event.deleted_at.is_(None)`。
4. 同步适配既有物理删除断言单测。

### 1.3 新增/扩展接口（同步更新 `server/tests/unit/test_openapi_contract.py` 与 `client/src/shared/api/schema.d.ts`）
1. `POST /api/v1/admin/events/{id}/clone`：单事务复制源赛事元数据、`format_tag`、检查点（清空 `bound_survey_point_id`）及 `IMAGE` 模式 `BaseImage` 浅引用；清空 `join_code`/发布结束时间/出图状态，写入 `cloned_from_event_id`。
2. `GET /api/v1/admin/events/{id}/checkpoint-friction`：若存在 `cloned_from_event_id`，聚合源赛事各点位 `gps_fail_rate`、`retake_count`、`missing_rate`、`appeal_count` 并返回预警等级与调优建议。
3. `GET /api/v1/admin/events/{id}/history`：增补 `per_run_splits: list[RunSplitRow]`，复用 `_leg_stats` 解析逻辑。
4. `GET /api/v1/admin/events/{id}/analysis`：新增可选 `start_at` / `end_at`（UTC ms）过滤，纳入 `cache_key`。
5. `GET /api/v1/admin/athletes/leaderboard`：可选 `start_at` / `end_at` / `group_name`，单次查库聚合正式赛积分、有效场次、训练场次、总里程、均配速、前三次数、连胜零失误、最快赛段次数、自动荣誉勋章与战术风格画像（有效正式赛 ≥ 3 场才颁发）。

## 2. 演示数据脚本规范（`server/scripts/seed_demo.py`）
- 幂等可重入（支持 `--reset-demo` 清理重建），总计 71 场：`PUBLISHED` 严格 1 场（今日）、`ENDED` 50 场、`DRAFT` 14 场、软删除草稿 6 场。
- 按相对脚本执行时刻动态偏移：今日/近 7 天约 8 场、近 30 天约 12 场、本季度约 16 场、今年更早约 20 场、去年约 15 场。
- 队员补足至 18 名（精英组 / 进阶组 / 校园新星，含 1 名停用边界样本）。
- 10 场精装样板赛（每场 8–14 名队员、完整 `result_detail`、高摩擦点位、4–6 名队员真实可配准 `RunTrack` 轨迹段，其中 4 场含跨周 `TrainingRun`）；其余 40 场轻装历史赛（完整成绩与分段，不塞海量轨迹点）。

## 3. 前端公共组件与页面改造规范
- `client/src/web/ui/`：`TimeRangeFilter.tsx`（快捷预设 + 自定义 `Asia/Shanghai` 日期 + 时间依据切换 + 命中计数）、`MonthGroupSection.tsx`（按月分组头 + 横向分割线 + 折叠/展开 + 未排期草稿分组，不分页）、`CommandPalette.tsx`（`Ctrl+K` / `⌘+K` 懒加载搜索与快捷指令）。
- `TelemetryBento.tsx`：补齐第 8 张「待核时人数」卡（同步 `docs/user-guides/admin.md`）；新增现场大屏模式（Fullscreen 失败自动降级页内全屏）、纯前端隔离模拟演练模式（醒目非真实数据横幅 + 一键退出）与默认静音的 Web Audio API 合成提示音。
- `EventListPage.tsx` & `EventNewPage.tsx`：顶部 4 卡改为 `赛事总数（不含已删除）/ 已发布 / 草稿 / 已删除`（支持恢复草稿）；接入时间筛选、按月分组、卡片/表格/月历三视图、赛制徽章与克隆入口；新建页落库 `format_tag`。
- `HistoryPage.tsx`：列表页接入时间筛选、按月分组、赛季编年史高光横轴与克隆入口；详情页新增分段矩阵 & 失误雷达（样本 ≥ 3 才标红）、分段 CSV 导出与可打印 Pace Card。
- `CoachAnalysisPage.tsx` & `client/src/web/analysis/`：接入时间筛选、升级 `SegmentReplayPanel.tsx` 为 2–4 人同步轨迹回放（相对起跑/真实时间切换、断档停插值、abort 取消）及标准 GPX 1.1 导出。
- `AthleteHistoryPage.tsx`：年度参赛热力日历（点击联动时间筛选）、荣誉勋章与战术风格画像、时间筛选联动趋势图与按月明细。
- `AthletesPage.tsx`：新增「赛季积分榜」视图与「1v1 战术对决台」。
- `EventCoursePage.tsx`：平面米制路线难度与风格自动诊断卡 + 克隆源检查点摩擦度提醒。

## 4. 四波次交付节奏与验收红线
- **Wave 1 (`WEB-UPGRADE-W1-BASE`)**：Alembic `0009`；软删除全仓过滤 + 恢复 + 克隆 + 摩擦度接口；`format_tag`；`seed_demo.py`；OpenAPI 契约与 `schema.d.ts`；`TelemetryBento` 补第 8 张「待核时人数」卡 + `admin.md`。验收：`pytest`、`ruff`、Alembic upgrade/downgrade、`test_openapi_contract.py`、前端单测全绿。
- **Wave 2 (`WEB-UPGRADE-W2-LIST-NAV`)**：`TimeRangeFilter`、`MonthGroupSection`、`CommandPalette`；`EventListPage` 替换「已删除」面板 + 三视图 + 赛制徽章 + 克隆；`EventNewPage` 落库 `format_tag`；`HistoryPage` 列表改造 + 高光横轴。验收：`client_typecheck`、`client_lint`、`client_test` 全绿。
- **Wave 3 (`WEB-UPGRADE-W3-ANALYSIS-ATHLETE`)**：后端补 `per_run_splits`、`leaderboard` 与分析时间参数；历史详情分段矩阵/失误雷达 + 分段 CSV + Pace Card；教练分析时间筛选 + Ghost Replay + GPX；队员档案热力日历 + 勋章/风格 + 按月明细；队员管理赛季积分榜 + 1v1 对决。验收：10 场样板赛全链路跑通、前后端单测与契约全绿。
- **Wave 4 (`WEB-UPGRADE-W4-COURSE-TELEMETRY`)**：选点页难度诊断 + 摩擦度提醒；实时态势大屏模式 + 纯前端隔离演练模拟 + 默认静音 Web Audio 提示音。验收：模拟零写请求、全量 `pytest`、`ruff`、`client_typecheck`、`client_lint`、`client_test`、`client_build_web` 全绿。
