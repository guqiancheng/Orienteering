# 设计方案（v2.3 最终定稿版）：比赛历史增强与「队员模式」轨迹复盘系统

> **文档状态**：v2.3 最终定稿版（已闭环全部三轮源码审查、F01–F07 终审修订与负责人最终裁决；可直接归档入 `docs/design-proposals/` 并进入 P0–P7 分阶段立项）
> **关联基线**：`D:\Learning _projects\Orienteering` master `325cb1e`（`docs/PRD.md`、`docs/TECH_PLAN.md`、`docs/DESIGN.md`、`server/app/models.py`、`server/app/api/player.py`、`server/app/api/event_admin.py`、`server/app/api/admin_events.py`、`server/app/api/admin_artifacts.py`、`server/app/api/admin_auth.py`、`server/app/api/admin_map_library.py`、`server/app/services/storage.py`、`server/app/services/verification.py`、`client/src/mobile/routes.tsx`、`client/src/mobile/native/location.ts`、`client/src/mobile/pages/exitFlow.ts`、`client/src/mobile/race/exitRun.ts`、`client/tests/e2e/playwright.config.ts`、`client/android/app/build.gradle`）

---

## 1. 设计前提、已拍板业务契约与范围

1. **部署与分享形态**：校园 / 私人局域网部署（不上公网）。Web 端仅管理员/教练员操作（分析画面由教练自行共享屏幕，不生成离线 HTML 复盘包）；微信群分享由管理员手动生成**战报长图 PNG**。
2. **纸质地图契约**：无论正式比赛还是赛后训练，**比赛地图始终为纸质地图**，移动端 App 不下载、不展示任何赛事地图图片。
3. **现场网络与名额契约**：
   - **起点一定有 Wi-Fi**（队员登录、扫码报名、联网同步个人历史、赛后训练起训校验均在起点联网完成）；
   - **赛中默认无网**，**终点通常有 Wi-Fi**，中途放弃位置可能无网；
   - **名额弹性**：预计名额（如 50 人）允许弹性，偶发离线放弃导致的短暂占位不构成运行事故，由断网异步补发与关赛兜底自然消解。
4. **二维码职责不变**：仅保留赛事报名二维码、草稿采点二维码与换机接管二维码，**不新增队员登录二维码**；队员统一使用「队员编号 + 口令」登录。
5. **双模式、混排与隔离**：
   - **轻量模式（默认，维持现状）**：免注册扫码填名即跑，**完全关闭连续轨迹采集**（零前台定位服务、零轨迹上传），**不保留任何本地历史记录**，退出清理回 `/join`。
   - **队员模式（新增）**：登录后绑定 `athlete_id` 参赛，开启前台连续轨迹采集；联网时拉取更新个人历史并按 `(server_instance_id, athlete_id)` 缓存在本机，**退出队员模式时保留已同步历史缓存以方便本人重登切回**（未重登本人前对任何其他模式/账号不可见）。
   - **同场混排与样式区分**：正式赛（`PUBLISHED`）允许队员与轻量同榜混排，并在 Web 历史、App 榜单与战报长图上通过模式徽章与筛选明确区分。
6. **统一「赛事 + 赛后复用训练」模型**：
   - 管理员建赛发布后，`PUBLISHED` 阶段为正式比赛，成绩入正式榜单。
   - **即使赛事已结束（`ENDED`）**，只要未关闭复用开关（`allow_post_event_training = True`），队员模式可携带原纸质地图随时复用该赛事路线进行训练并上传记录。
   - **物理隔离原则**：赛后训练存入独立 `training_runs` 表，**绝不写入 `runs`、不进入正式赛榜单/人数统计、不占 `max_runners`、不修改 `events.state_version`**。
7. **轨迹用途与端侧留存口径**：
   - 连续轨迹**不参与自动判分**，仅在正式赛申诉仲裁时供管理员作可选人工参考；
   - **App 侧**：打卡原片与未传轨迹在上传完成或离场时即清；
   - **服务端 / 管理员侧**：打卡原片与轻量逐点定位按 7 天口径精确清理，**队员正式赛/训练赛成绩摘要与连续轨迹长期持久化保留**。

---

## 2. 双模式状态机、本地数据隔离与退出流（含 F01, F04 修复）

### 2.1 本机存储分层（按 `server_instance_id` 强隔离）

所有持久化业务状态均绑定服务端返回的稳定标识 `server_instance_id`（首次建库生成 UUID 并持久化），防止多局域网服务器 `athlete_id`/`run_id` 碰撞：

1. **在途赛道态与临时媒体**（`raceStore` / `trainingStore`、待传照片、未上传轨迹文件 `tracks/*.ndjson`）：**退出本场或退出队员模式时必须强制清理**。
2. **未关赛正式场次操作凭证**（`activeRunCredentials_<serverInstanceId>_<athleteId>`）：
   - 仅在队员**「返回队员主页但未退出队员模式」**时保留（用于赛事 `ENDED` 前继续确认成绩或提交申诉）；
   - **一旦手动点击「退出队员模式」，立即随队员会话一并清空注销（重登不保留该操作权）**；赛事 `ENDED`、确认锁定或换机被接管时亦自动清理。
3. **队员个人历史摘要缓存**（`athlete_history_<serverInstanceId>_<athleteId>.json`）：
   - 仅保存从服务端拉取的轻量化成绩/训练摘要（不含照片与轨迹 blob）；
   - **手动退出队员模式时不删除**，仅在重新验证登录同一 `(server_instance_id, athlete_id)` 后可读，联网时从服务端刷新覆盖；切至其他服务器自动切换对应隔离槽位。
4. **设备级退出通知待发队列**（`pending_exit_notifies`）：
   - 仅存 `{ serverInstanceId, runId, runToken, intent, createdAt, retryCount }`，与账号解耦，退出队员模式不清空；
   - **入队条件**：退出正式赛（且需要通知服务端时）未尝试或请求因网络错误/超时/5xx 失败；收到 `200` / `401` / `404` / `410` 等确定性终态出队移除；上限 50 条、7 天过期自动清理。

### 2.2 状态流转与启动路由恢复

```mermaid
flowchart TD
    Boot["App 启动 -> createPlayerRuntime"] --> PendingCheck{"存在 pending_cleanup?"}
    PendingCheck -- 是 --> ResumeClean["执行 resumePendingCleanup: 先幂等入队 pendingNotify -> 停服务 -> 清状态 -> 删文件"]
    ResumeClean -- 失败 --> RetryScreen["fail-closed: 停留清理重试界面 (禁止复活旧会话)"]
    ResumeClean -- 成功 --> ActiveCheck
    PendingCheck -- 否 --> ActiveCheck{"存在活动场次? (Lobby / Race / Confirm / Upload / Result, 正式与训练互斥单槽)"}

    ActiveCheck -- 是 --> ResumeRun["恢复至对应候赛/赛道/上传/结果页"]
    ActiveCheck -- 否 --> MemberCheck{"存在有效队员会话?"}
    MemberCheck -- 是 --> Hub["队员主页 /hub (读本人隔离历史缓存 + 联网同步 + 训练库 + 扫码)"]
    MemberCheck -- 否 --> Join["轻量模式初始页 /join (无本地历史)"]
```

### 2.3 冻结的核心状态与分段契约（含 F01, F04）

1. **正式赛完赛回执/照片完整性与轨迹待传完全解耦**：
   - 新增独立判定 `isRacePayloadComplete`（本机已停表 + 已收到 `finish-intent` 回执 + 所有打卡照片队列 `complete`）：
     - 若 `isRacePayloadComplete === true`，即使本地仍有轨迹尚未传完（例如服务端正处于 `FINISHING / VERIFYING`），**严禁向服务端发送 `POST /runs/{id}/exit (ABANDON)`**；
     - 此时若存在未传轨迹且未收到 `410 TRACK_WINDOW_CLOSED` / `401`，仅弹出**强警告**提示“轨迹尚未传完，继续离开将丢弃未传轨迹但不影响已上传成绩”；确认后仅停服务并清理本机轨迹缓冲；
     - 仅当回执或照片未收齐（或候赛未起表）离开时，才纳入待发正式赛 `/exit`。
2. **【F01】单原子退出日志与清理顺序（不可逆序）**：
   - 将待发退出意图直接合并进 `pending_cleanup` 的**单次写入**中，消除两次持久化之间的崩溃丢单窗口：
   - **执行顺序**：
     1. 冻结队列调度并递增 `sessionGeneration`；
     2. **单次原子持久化 `pending_cleanup`**：`{ scope: 'RACE_LEAVE' | 'TRAINING_LEAVE' | 'MEMBER_LOGOUT', runId, photoFiles, trackFiles, needStopService, pendingNotify: { serverInstanceId, runId, runToken, intent, createdAt } | null }`；
     3. 若 `pendingNotify` 非空：先将其**幂等写入 `pending_exit_notifies`**（按 `(serverInstanceId, runId)` 去重），有网时立即短超时发送一次（收到 `200`/`401`/`404`/`410` 则出队，网络/超时/5xx 留队列）；
     4. 停止原生 `TrackRecorderService` 并 `await` 注销监听、flush 缓冲与关闭文件句柄；
     5. 清理本次作用域对应的会话与持久化槽位（`RACE_LEAVE`/`TRAINING_LEAVE` 不清 `memberSession`；`MEMBER_LOGOUT` 清 `memberSession` 与 `activeRunCredentials`，**保留 `athlete_history` 与 `pending_exit_notifies`**）；
     6. 逐一删除 `photoFiles` 与 `trackFiles`，全部成功后移除 `pending_cleanup`；任何一步失败保留 `pending_cleanup` 并在页面及下次冷启强制重试（`routes.tsx` 禁止 `catch {}` 吞错）。
   - **`resumePendingCleanup` 崩溃恢复顺序**：读取 `pending_cleanup` → 若含 `pendingNotify` 先幂等合入 `pending_exit_notifies` → 停服务 → 清作用域状态 → 删文件 → 移除 `pending_cleanup`（任一步抛错即停留重试清理界面）。
3. **【F04】72 小时宽限期、换机接管与多段 `UPLOADED` 判定**：
   - **72 小时宽限期**：正式赛 `PUT /api/v1/runs/{id}/track` 在服务器 `ended_at + TRACK_UPLOAD_GRACE_HOURS`（默认 72h）内有效；短写事务内仅更新 `run_tracks` 与 `runs.track_status`，**正式赛成绩、名次、人数与 `state_version` 永久冻结**。逾期返回 `410 TRACK_WINDOW_CLOSED`，客户端解除轨迹强警告并清理缓冲。
   - **换机接管语义**：接管前旧手机已上传段保留；接管使旧 `run_token` 立即失效，旧手机未传段不再补传（收到 `401 INVALID_TOKEN` 停传并允许清理）；新手机通过 `RedeemTakeoverResponse.entry_mode` 继承录制资格，以新 `segment_key` 追加并标明“换机断档”。
   - **段序分配、拼接排序与收齐状态**：
     - 客户端生成唯一 `segment_key = "<device_id>:<boot_seq>:<seg_index>"` 并可上报 `client_segment_seq`；服务端写事务内按当前归属已有最大 `segment_seq + 1` 递增分配持久化 `segment_seq`；读取拼接按 `(device_order_or_takeover_epoch, start_boot_id, start_elapsed_ms, segment_seq)` 排序并在跨 `boot_id`/跨设备处标出断档。
     - **封存清单与 `track_status` 判定**：停表提交（正式赛 `finish-intent` 或训练 `finish`）及客户端在上传轨迹时附带本设备封存段清单 `expected_segment_keys`（写入 `runs.expected_track_segments` / `training_runs.expected_track_segments`；换机接管时仅校验接管后新设备自身封存的段清单，或按设备分段登记）：
       - 仅收到部分预期分段时，`track_status = 'PARTIAL'`；
       - 预期分段全部到达（或当前仅 1 段且无后续未传段）时，置 `track_status = 'UPLOADED'`。

---

## 3. 赛后复用训练流程（`ENDED` 赛事 + 全程纸质地图，含 F02 修复）

1. **资格保障依据**：`admin_artifacts.py:309–332, 720–724` 保证所有已发布及已结束赛事的全部点位均具备有效 `lng_gcj02 / lat_gcj02`。
2. **后台复用开关**：新增 `PATCH /api/v1/admin/events/{id}/training-setting`（`PUBLISHED` / `ENDED` 状态可修改 `allow_post_event_training`）。
3. **【F02】起点联网起训、72 小时固定许可期与超期收口**：
   - 队员选中 `ENDED` 赛事点击开始训练时，联网调用 **`POST /api/v1/athlete/training-runs/prepare`**：
     - **首次创建**：校验 `athlete.is_active == True`、`event.status == 'ENDED'`、`event.allow_post_event_training == True`；创建 `training_runs`（`status='IN_PROGRESS'`），**固化首次 `prepared_at = now` 与 `expires_at = prepared_at + 72h`**（快照 `rule_version` 与 `group_name_snapshot`），签发绑定 `(athlete_id, training_run_id)` 且至 `expires_at` 有效的 `training_upload_token`。
     - **幂等重放规则**：
       - 同 `(athlete_id, client_training_id)` 且 **`event_id` 一致**：若 `now <= expires_at`，幂等返回原 `training_run_id` 与**原固定的 `prepared_at / expires_at`**（**绝不因重放延长 72 小时**，且即使此时开关已关或账号已停用，仍允许合法已起训的响应丢失重放）；若 `now > expires_at`，返回 `410 TRAINING_WINDOW_CLOSED`。
       - 同 `(athlete_id, client_training_id)` 但 **`event_id` 不同**：返回 `409 TRAINING_CONFLICT`。
   - **途中变更包容**：一旦合法 `prepare` 成功，途中即使管理员关闭 `allow_post_event_training` 或将队员设为 `is_active = false`，**已开跑的这一趟仍允许在 `expires_at` 前用 `training_upload_token` 正常提交结果与补传轨迹**（仅阻止新 `prepare` 与新登录）。
   - **超期收口**：`finish` 与 `PUT /track` 均在写事务内检查 `now <= training_run.expires_at`；逾期返回 `410 TRAINING_WINDOW_CLOSED`。客户端收到 `410` 后解除强警告、清理本地缓冲并返回 `/hub`。服务端超期未提交的 `IN_PROGRESS` 记录保留审计（展示为“未交卷/已过期”，不计入有效训练统计）。
4. **纯纸质图 + 顺序 GPS 打卡与两步提交**：
   - 赛中**零电子底图展示、零拍照、零 RapidOCR**；按 `1..n` 顺序采集精细 GPS（无定位 / 模拟定位 / `accuracy_m > 50` 记 `gps_pass = False`），同点补打与顺序判定沿用 `training_run.rule_version`；跨 `boot_id` 则 `duration_ms = None` 且 `clock_anomaly = True`。
   - **第一步** `POST /api/v1/athlete/training-runs/{id}/finish`（`training_upload_token`）：校验 `now <= expires_at` 及 `payload_sha256`（同 200 幂等 / 异 409 `TRAINING_CONFLICT`），记录 `expected_track_segments`，算分并置 `status = 'SUBMITTED'`；
   - **第二步** `PUT /api/v1/athlete/training-runs/{id}/track`（`training_upload_token`）：校验 `now <= expires_at`，按 `segment_key` 分段幂等上传并维护 `PARTIAL` / `UPLOADED`。

---

## 4. 数据模型与统一迁移设计（F03 修复：0008 迁移前置至 P1）

> **【F03】迁移顺序修正**：将包含全部新增表和扩展列的 **0008 迁移统一提前至 P1 首步完成**（或按各表归属拆为严格递增的 0008–0011，推荐在 P1 一步完成并随 P1 交付 `G01`、`G02` 验证，避免后续阶段交叉修改 `models.py` 与迁移链）。

1. **`athletes`**：`id`、`member_code`（`UNIQUE`, 规范化 `strip().upper()` ASCII `^[A-Z0-9_-]+$`）、`name`、`group_name`、`pin_hash`（scrypt）、`token_version`（`>= 1`）、`is_active`、`created_at`、`updated_at`。
2. **`events` 新增**：`photo_purged_at: BigInteger | None`、`allow_post_event_training: Boolean NOT NULL DEFAULT True`。
3. **`runs` 新增**：`athlete_id`（`FK athletes.id, ondelete='RESTRICT'`, index）、`entry_mode`（`LIGHTWEIGHT | MEMBER`）、`track_status`（`NONE | RECORDING | PARTIAL | UPLOADED | FAILED`）、`expected_track_segments`（`JSON NULL`）、`group_name_snapshot: String(64) | None`。
   - 约束：`ck_runs_entry_mode_athlete` 保证 `MEMBER <-> athlete_id IS NOT NULL`；`ck_runs_lightweight_no_track` 保证 `LIGHTWEIGHT -> track_status == 'NONE'`。
4. **`training_runs`**：`id`、`event_id`（`CASCADE`）、`athlete_id`（`RESTRICT`）、`client_training_id`（`UNIQUE(athlete_id, client_training_id)`）、`status`（`IN_PROGRESS | SUBMITTED | ABANDONED`）、`rule_version`、`group_name_snapshot`、`payload_sha256`、`started_*`、`finished_*`、`duration_ms`、`clock_anomaly`、`outcome`（`VALID | INVALID | ABANDONED | NULL`）、`punch_detail`（JSON）、`track_status`（`NONE | RECORDING | PARTIAL | UPLOADED | FAILED`）、`expected_track_segments`（`JSON NULL`）、`prepared_at`、`expires_at`、`finished_received_at`。
5. **`run_tracks`**：`id`、`owner_type`（`RACE | TRAINING`）、`run_id`、`event_id`、`training_run_id`（`CASCADE`）、`segment_key`、`segment_seq`（`>= 1`）、`start_boot_id`、`start_elapsed_ms`、`content_sha256`、`point_count`、`cleaned_point_count`（`0 <= cleaned <= point`）、`total_distance_m`（`>= 0`）、`points_blob`（gzip）、`uploaded_at`。
   - 约束：互斥归属 `CHECK`（`RACE` 时 `run_id, event_id` 非空且 `training_run_id` 空；`TRAINING` 反之）、正式赛组合外键 `fk_run_tracks_run_event(run_id, event_id -> runs.id, runs.event_id)`、`sqlite_where` 部分唯一索引 `(run_id, segment_key)` 与 `(training_run_id, segment_key)`。
6. **迁移安全**：0008 迁移按 `alembic/env.py` 批处理规范回填存量 `runs` 为 `LIGHTWEIGHT / NULL / NONE / NULL`，升级后执行 `PRAGMA foreign_key_check` 并验证 `PRAGMA foreign_keys=ON` 下 `TRAINING` 插入（正式赛双列为 `NULL`）通过、跨赛事/无归属/双归属/重复段拒绝。

---

## 5. 完整接口契约、鉴权隔离、媒体清理与性能（含 F05 修复）

### 5.1 鉴权与限流
- **`Athlete Token`**：`itsdangerous` 签名（独立 `salt="orienteering-athlete-auth"`、`role="athlete"`、TTL 与 `token_version`）；
- **`training_upload_token`**：`itsdangerous` 独立 `salt="orienteering-training-upload"`，绑定 `(athlete_id, training_run_id, expires_at)`；
- **Web Admin Token**：补齐 `admin_auth.require_admin` 的 `claims.get("role") == "admin"` 显式断言；
- **登录限流**：`POST /api/v1/athlete/login` **先规范化 `member_code` 并查双维度限流（4096 容量 LRU，5 次/300s/账号、10 次/60s/IP -> `429 ATHLETE_LOCKED`）再执行 scrypt**，错误统一 `401 INVALID_CREDENTIALS`；所有接口从 DB 记录反查真实 `event_id` / `athlete_id`。

### 5.2 完整 REST API 契约清单（`/api/v1/...`）

| 分组 | 方法与路径 | 鉴权与角色 | 核心行为与错误码契约 |
| --- | --- | --- | --- |
| **系统标识** | `GET /api/v1/health` | 公开 | 返回稳定 `server_instance_id`（用于本机多服隔离） |
| **历史与导出** | `GET /api/v1/admin/events/{id}/history` | `Web Admin` | 返回 `leaderboard`（含 `entry_mode`、`group_name_snapshot`）、`all_runs`、`control_stats`/`leg_stats`（严格从 `result_detail` 聚合，兼容 `RETAKE_V2`）、`photo_purged_at`、`allow_post_event_training` |
| **CSV 导出** | `GET /api/v1/admin/events/{id}/history/export.csv` | `Web Admin` | UTF-8 BOM + 标准 `csv.writer` + 对 `lstrip()` 以 `= + - @` 或 `\t`/`\r` 起始单元格加 `'` 转义 |
| **战报长图** | `POST /api/v1/admin/events/{id}/poster` | `Web Admin` | 即时返回 `image/png`（`1080px` 宽、像素上限、`NotoSansSC-Bold.otf`、含模式徽章与可选热力缩略图，复用 `map_player` 与 `basemap_meta`，**不落 `media/`**） |
| **原片清理** | `POST /api/v1/admin/events/{id}/purge-media` | `Web Admin` | 仅限 `ENDED`；只删本赛事 `PunchAttempt.photo_path` 并置空逐点经纬度、写 `photo_purged_at`；**不伤 `BaseImage`/`MapLibraryAsset`/轨迹**，不阻断 72h 补传 |
| **复用开关** | `PATCH /api/v1/admin/events/{id}/training-setting` | `Web Admin` | `PUBLISHED`/`ENDED` 可改 `allow_post_event_training` |
| **队员管理** | `GET/POST /api/v1/admin/athletes`<br>`POST /api/v1/admin/athletes/import`<br>`PATCH /api/v1/admin/athletes/{id}`<br>`DELETE /api/v1/admin/athletes/{id}/tracks`<br>`GET /api/v1/admin/athletes/{id}/history` | `Web Admin` | 建档、CSV 逐行校验导入、改组别/停用/重置口令（递增 `token_version`）、删除个人轨迹、查看个人正式赛+训练历史 |
| **分析与懒加载** | `GET /api/v1/admin/events/{id}/analysis`<br>`GET /api/v1/admin/tracks/{owner_type}/{owner_id}/segments` | `Web Admin` | 筛选正式赛/训练/对比，返回服务端聚合热力网格、`IMAGE` 像素配准矩阵与 RMS、分段绕行系数、停顿热点、抽稀预览及按需懒加载完整分段；缓存键绑定 `max(uploaded_at)` |
| **仲裁轨迹参考** | `GET /api/v1/admin/runs/{id}/track-reference` | `Web/Event Admin` | 复用 `_require_event_access` 隔离单赛事权限，仅作人工申诉参考 |
| **队员登录与历史** | `POST /api/v1/athlete/login`<br>`GET /api/v1/athlete/me`<br>`GET /api/v1/athlete/runs`<br>`GET /api/v1/athlete/runs/{run_id}`<br>`GET /api/v1/athlete/runs/{run_id}/poster.png` | `Athlete Token` | 登录返回 `server_instance_id` 与档案；历史列表含正式赛+训练赛摘要（未关赛标暂定）；个人详情与即时渲染战报 PNG（`run.athlete_id` 越权返回 `403`） |
| **赛后训练** | `GET /api/v1/athlete/training-courses`<br>`POST /api/v1/athlete/training-runs/prepare`<br>`GET /api/v1/athlete/training-runs/{id}`<br>`GET /api/v1/athlete/training-runs/{id}/poster.png` | `Athlete Token` | `training-courses` 列 `ENDED` 且允许复用课程（**无地图图片接口**）；`prepare` 校验资格与开关并固化 72h `expires_at`（冲突 `409 TRAINING_CONFLICT`、禁训 `409 TRAINING_DISABLED`、停用 `403 ATHLETE_INACTIVE`） |
| **训练提交与轨迹** | `POST /api/v1/athlete/training-runs/{id}/finish`<br>`PUT /api/v1/athlete/training-runs/{id}/track` | `Training Upload Token` | 校验 `now <= expires_at`（逾期 `410 TRAINING_WINDOW_CLOSED`）；`finish` 验 `payload_sha256`；`PUT /track` 同正式赛分段协议 |
| **正式赛兼容** | `POST /api/v1/events/{id}/runs`<br>`PUT /api/v1/runs/{id}/track`<br>`POST /api/v1/takeover/redeem` | 公开/`Athlete` / `Run Token` | 报名路径沿用 **`/api/v1/events/{id}/runs`**（可选 `Athlete Token` 写 `MEMBER`、锁定姓名、重放验 `athlete_id` 冲突 `409 JOIN_CONFLICT`）；正式赛 `PUT /track` 限 `MEMBER`（轻量 `409 TRACK_NOT_ALLOWED`）、72h 宽限期（逾期 `410 TRACK_WINDOW_CLOSED`）、压缩 ≤2MB/解压 ≤10MB/≤30,000 点（`413 TRACK_TOO_LARGE`）、异内容 `409 TRACK_CONFLICT`；接管返回 `entry_mode` |

- **同步修复既有 `verification.recover()`（N-B5）**：增加可选 `min_age_seconds: float | None = None` 参数便于测试注入；引用集合改为 **`PunchAttempt.photo_path ∪ BaseImage.storage_key ∪ MapLibraryAsset.storage_key`**，彻底保护底图与素材库不被启动清理误删。

---

## 6. Android 14 前台服务与 `IMAGE` 像素平面配准

1. **Android 14 (`targetSdk 34`) 原生服务**：
   - 清单声明 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_LOCATION`、`POST_NOTIFICATIONS`（运行时申请）；
   - 新增专用 `ensureFineLocationForTracking()`（**强校验 `hasFinePermission === true`，拒绝 COARSE-only**）；仅在「队员模式确认起表（正式/训练）」或「接管 `MEMBER` 记录」且可见 Activity 在前台时启动；内置 6h 自动停止并持久化停止原因；
   - 点位携带 `bootId` + `elapsedRealtimeNanos` 追加写 `Directory.Data/tracks/...ndjson`，进程重启开新段不覆盖；原生 `stop()` 仅在注销监听、flush、关闭文件句柄并移除前台通知后 resolve；轻量模式全路径零调用。
2. **`IMAGE` 底图配准（像素平面修正）**：
   - 控制点 `(image_x, image_y)` 先乘 `(BaseImage.width_px, BaseImage.height_px)` 转**真实像素平面**，轨迹经 `wgs84_to_gcj02` 转局部正交米制平面 `(E, N)`：`< 3` 非共线点降级不叠图；`== 3` 点做 4 参数相似变换并算米制 RMS；`>= 4` 点做 6 参数仿射变换并检条件数、秩与覆盖度。

---

## 7. 分阶段立项规划与真机回归前自动化 Gate（含 F06, F07 修复）

### 7.1 建议阶段拆分（P0–P7，依赖理顺）
- **P0**：v2.3 契约、错误码、OpenAPI 增量草案与 Gate 矩阵冻结；
- **P1**：**统一 0008 数据库迁移（全部新表/列/约束 + `G01`、`G02`）** + 历史增强（`control_stats`/`leg_stats`、全员表、CSV 防注入）+ `purge-media` & `verification.recover()` 修复 + 战报 PNG；
- **P2**：Web 队员建档/CSV 批量导入、限流与 `Athlete Token`、App 队员主页与按 `(server_instance_id, athlete_id)` 隔离的历史缓存；
- **P3**：正式赛队员模式、全槽位 `PlayerHomeRedirect`、单原子 `pending_cleanup` fail-closed、`pending_exit_notifies`、接管 `entry_mode` 继承；
- **P4**：Android 14 `TrackRecorderService`、分段上传与 `PARTIAL`/`UPLOADED`、72h 补传、gzip 边界校验；
- **P5**：`ENDED` 训练闭环（`training-setting`、`prepare`/`finish`/`track`、`expires_at` 72h 固定窗口与物理隔离）；
- **P6**：教练分析台（热力图、叠图、懒加载完整段、`IMAGE` 像素配准、仲裁轨迹参考与战报含轨迹）；
- **P7**：综合自动化 Gate 全绿通关 + 双真机与 Release APK 统一无人值守验收（SIM-GATE）。

### 7.2 真机回归前自动化 Gate 清单（G01–G31，共 31 项）

| Gate | 验证项 | 执行载体与确定性断言 |
| --- | --- | --- |
| **G01** | SQLite 0008 迁移 | pytest：存量库快照升级、回填校验、`PRAGMA foreign_key_check` 零异常 |
| **G02** | 轨迹归属与索引 | pytest (`PRAGMA foreign_keys=ON`)：合法 `RACE`/`TRAINING` 通过，跨赛事/双无归属/重复段拒绝 |
| **G03** | 双模式同榜混排 | pytest + Vitest：同榜排名、`entry_mode`/`group_name_snapshot` 与筛选样式正确 |
| **G04** | 轻量模式隔离 | Vitest + pytest：零原生定位服务调用、零轨迹上传（409）、退出后无历史残留 |
| **G05** | 账号与服务器隔离 | Vitest：多 `server_instance_id`、多账号切换、退出清凭证与保留隔离历史缓存 |
| **G06** | 启动路由恢复 | Vitest：覆盖候赛/正式赛/训练赛/上传/结果/清理失败重试屏（fail-closed） |
| **G07** | 退出与核验竞态 | pytest + Vitest：照片已齐 `VERIFYING` 时离开不发 `/exit`，不破坏待出分记录 |
| **G08** | 单原子清理恢复（含 F01） | Vitest：在 `writePendingCleanup`、入队 `pending_exit_notifies`、停服务、清状态、删文件各步注入崩溃故障，重建 runtime 先补发通知再清理、不复活旧场次、不误删他数据 |
| **G09** | 退出待发补发队列（含 F06） | Vitest：离线/超时/5xx 入队，200/401/**404**/410 出队，退避、50 条上限及 **7 天过期淘汰** |
| **G10** | 未关赛凭证规则 | Vitest：返主页保留确认/申诉；手动退出队员模式立即清空注销，重登不再保留 |
| **G11** | 换机接管与分段（含 F04） | pytest + Vitest：接管继承 `entry_mode`、旧令牌 `401` 停传清理、段序分配、部分上传 `PARTIAL` 与全齐 `UPLOADED`、断档标记 |
| **G12** | 72h 补传窗口 | pytest：模拟时钟 `72h` 内补传成功、逾期 `410 TRACK_WINDOW_CLOSED`，成绩与 `state_version` 不变 |
| **G13** | 训练资格与固定窗（含 F02） | pytest：`prepare` 响应丢失幂等重放不延后 `expires_at`、异赛事 `409`、开关/停用后已开跑仍可提交、超期 `410 TRAINING_WINDOW_CLOSED` 收口 |
| **G14** | 训练两步幂等 | pytest：重复 `finish` 200 幂等、异内容 `409 TRAINING_CONFLICT`、分段轨迹幂等与跨 boot `duration_ms=None` |
| **G15** | 训练物理隔离 | pytest：对 `ENDED` 赛事跑 10 次训练并上传，原赛事榜单、人数与 `state_version` 前后全等 |
| **G16** | 纸质图与零相机（含 F06） | Vitest + pytest：**正式赛与赛后训练全流程**零电子地图图片下载请求；训练零相机/OCR/原片写入 |
| **G17** | 原生服务状态机（PC+设备分层） | PC 层 `client\android\gradlew.bat testDebugUnitTest` + Vitest：精细定位/通知前检、6h 自停、状态机；设备层由 SIM-DEVICE `D01`/`D06` 与 `D04` 锁屏 10 分钟（600s）驻留自动验证 `TrackRecorderService` 启停与权限撤回（SIM-GATE 统一放行） |
| **G18** | 原生分段与受控重启（含 F07） | PC 层 `gradlew.bat testDebugUnitTest` + Vitest：跨 `bootId` 新段、停服务→flush→关句柄后再删文件；设备层由 SIM-DEVICE `D05` 自动验证受控强杀/重启与最近任务重开后的新段追加与旧段完好（SIM-GATE 统一放行） |
| **G19** | 媒体清理与时间注入（含 F06） | pytest：构造 `PunchAttempt` + `BaseImage`，向 `verification.recover(min_age_seconds=0)` 注入零等待阈值执行清理与重启恢复，断言原片删除而 `BaseImage`/产物/轨迹完整 |
| **G20** | 鉴权五类凭证隔离 | pytest：互换 Admin/EventAdmin/Athlete/TrainingUpload/Run 五类 Token 全部 401/403，跨赛事仲裁轨迹拒绝 |
| **G21** | 登录双维度限流 | pytest：先限流后 scrypt，按 `member_code` 规范化与 IP 触发 `429`，4096 LRU 上限 |
| **G22** | CSV 公式注入 | pytest：含前导空格 `= + - @`、`\t`、`\r`、引号及中文经 `csv.reader` 回读验证 |
| **G23** | gzip 载荷边界 | pytest：压缩/解压炸弹 `413`、`NaN/越界` `422`、并发短写事务无锁死 |
| **G24** | `IMAGE` 像素配准 | pytest：含 `2000×1000` 非正方形底图 3 点相似（`<1e-6 m`）、4 点仿射、近共线退化 |
| **G25** | 历史统计口径 | pytest：`LEGACY`/`RETAKE_V2` 补拍/缺件/异常时钟下统计与 `result_detail` 一致 |
| **G26** | PNG 战报渲染 | pytest：50 人榜单 PNG 有效、尺寸与像素上限、非空白中文/徽章像素断言、`media/` 无新增 |
| **G27** | 50 人重型并发 | `pytest tests/heavy -m heavy`：混排并发报名/上传/轨迹/强制关赛/72h 补传/10 次训练零错乱 |
| **G28** | 90,000 点分析性能（含 F07） | pytest unit（确定性）：O(1) 查询数、内存与网格上界；`tests/heavy` 在基准测试机（记录 CPU/RAM/SQLite 版本）连续 3 次采样断言 **p95 < 1.5s** |
| **G29** | 静态质量与契约零漂移 | `ruff check .` + `oxlint` + `typecheck` + `test_openapi_contract.py` + `schema.d.ts` 零漂移 + 双端构建 + `assembleDebug` |
| **G30** | `MapLibraryAsset` 清理保护（含 F06） | pytest：独立验证 `media/map-library/` 素材在 `purge-media` 与 `verification.recover(min_age_seconds=0)` 后完好可读 |
| **G31** | Web 核心交互 E2E（含 F07） | `pnpm exec playwright test -c tests/e2e/playwright.config.ts`：队员导入、历史全员筛选、开关复用、`IMAGE` 分析台叠图与分段懒加载回放 |

### 7.3 统一汇总入口与放行规则
- 分层入口：L0 由 `scripts/run_pre_device_gates.ps1` 执行，严格要求**退出码 0 且强制集 `skipped == 0`**，自动输出包含 `commit`、环境版本、逐 Gate 通过数/耗时/性能阈值的汇总报告；任一强制 Gate 失败或跳过均阻断。
- 统一放行入口 `scripts/run_v2_acceptance.ps1` 在**同一干净候选提交**上串联 L0（`G01–G31`，`G27`/`G28` 单独运行）、L1（SIM-PC `S01–S06`）、L2（SIM-DEVICE `D01–D06`，`Quick`/`Diagnostic` 仅诊断、`Release` 正式双机各锁屏 600s）与 R（Release APK 审计 `R01–R03`、无测试桥/素材/附加权限/导出组件/调试入口、签名与绑定）。落盘报告契约、退出码与三 Gate 判定见 [v2-simulation-acceptance.md](../../testing/v2-simulation-acceptance.md)。
- 永久取消人工功能点测和户外人工跑测；`GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 均按自动化证据签收。`Release` 模式必须强制项全部通过、失败与 `skipped` 均为 0、双机覆盖率与采样完整率均 `≥95%`、签名验证通过且 `release_eligible = true`；人工仅按需审查 UI 视觉风格。
