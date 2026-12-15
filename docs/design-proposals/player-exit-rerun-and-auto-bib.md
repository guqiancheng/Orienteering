# 设计提案（v2 定稿）：选手端退出 / 重跑 / 设备复用与系统自动分配参赛号

- **状态**：已定稿（已按独立评审修订并经负责人裁决全部交互细节，待后续拆任务派发）
- **关联文档**：`docs/PRD.md`、`docs/TECH_PLAN.md`、`docs/DESIGN.md`
- **局部交互原型**：[player-exit-flow-demo.html](./player-exit-flow-demo.html)（仅演示退出/重跑/自动编号核心流程，非完整页面替换依据）

---

## 1. 背景与问题现状

当前实现中，选手一旦进入比赛或完成/弃权结束，在移动端与后端存在以下联锁限制，导致**无法自助退出、无法即时重跑、无法复用设备，甚至在管理员关赛后也无法回到报名页**：

1. **前端无退出/重置入口**：
   - `JoinPage.tsx` 的 `clearPlayerSession()` 与 `raceStore.ts` 的 `resetAll()` / `clearPersisted()` 未绑定到任何 UI 按钮。
   - `routes.tsx` 的 `PlayerHomeRedirect` 在本地 `raceStore` 处于 `upload` / `result` 态时，启动即跳回对应页；`410 EVENT_ENDED` 亦保留本机记录，无回到 `/join` 的出口。
2. **后端同设备互斥锁死 `SUBMITTED`、离线强退与换机领用**：
   - `server/app/api/player.py` 中 `_ACTIVE_PHASES = ("REGISTERED", "RUNNING", "FINISHING", "SUBMITTED")` 阻断同一 `device_id` 再次报名（`409 DEVICE_ALREADY_ACTIVE`）。
   - `server/app/api/event_admin.py` 的 `redeem_takeover_code` 亦存在同设备互斥校验；且 `SettingsPage.tsx` 领用后按“同赛事”猜测复用上一轮姓名与 `bib`。
3. **后端容量口径与同赛事参赛号唯一约束阻断自助重跑**：
   - `player.py` 按赛事累计全部 `Run` 数量判断 `max_runners`，50 人完赛退出后第 51 次报名或重复重跑仍会触发 `409 EVENT_FULL`。
   - `runs` 表的 `UniqueConstraint("event_id", "bib")` 使手动填写参赛号易与重跑或他人误输冲突。
4. **本地双份持久化与异步回调竞争**：
   - `PlayerSession` 与 `raceStore` 分存两处，且照片平铺在 `photos/<attemptId>.<ext>`，无 `runId` 子目录；`uploadQueue.stop()` 不取消在途请求，迟到回调可能写回新会话。

---

## 2. 已确认的产品原则

1. **娱乐向定位**：不考虑防刷成绩，不由管理员审批重跑。选手上传成绩或直接放弃后，均可自助清空本机回到空白报名页。
2. **系统自动分配 3 位顺序参赛号**：每场赛事由服务端按顺序生成不重复的 3 位及以上号码（`001`、`002`、`003`…，超过 `999` 自然递增为 `1000`），前台取消参赛号输入框。
3. **重名不拦截、排行榜带开始时间区分**：前台报名不对重名做校验或提示；排行榜自动在姓名旁附加开始时间戳，如 `李明 (11:45)`、`李明 (12:13)`，同时保留 `bib` 作为最终区分依据。
4. **仅假设起点与终点有 Wi-Fi（候赛与上传均可能断线）**：
   - 任何退出流程在**有网时**尽力通知后端；**无网/断线时绝不阻塞本地退出**。
   - 本机存在任何未同步到服务器的资料时（无论赛事是否已结束），一律触发**强警告**。
5. **关键确认与退出操作须长按 3 秒决定**：避免误触（具体按钮清单见 §4.3 与 §7 待确认项）。
6. **增量改动原则**：不删减 `SettingsPage`、`JoinPage` 等页面已有功能（换机领用、服务器地址、扫码/手输赛事码、管理员登录等全部保留）。
7. **文案中性化与实事求是**：使用“重跑或退出比赛”“更换选手”等中性表述；不暗示离线已完成同步，不将“照片传齐”等同“已出分/上榜”。

---

## 3. 后端设计方案

### 3.1 数据模型与 Alembic 迁移（最小变更路径）
- **`runs` 表新增可空列**：`registration_cancelled_at: Mapped[int | None]`（UTC 毫秒，旧记录默认 `NULL`）。
- **候赛取消语义**：复用 `phase = "CLOSED"`、`outcome = None` 并写入 `registration_cancelled_at`：
  - 不修改 `ck_runs_outcome` 枚举约束，避免 SQLite 重建表；
  - 不伪装成 `DNF` / `ABANDONED`，不删除 `Run` 行，号码不复用；
  - 不借用 `finish_type` / `incomplete_upload_reason` / `result_detail` 混杂语义。
- **关赛与状态机兼容**（`server/app/domain/state.py`、`server/app/api/event_admin.py`）：
  - `auto_lock()`、正常关赛与强制关赛预览显式跳过 `registration_cancelled_at IS NOT NULL` 的记录，认定该组合（`phase=CLOSED, outcome=None, registration_cancelled_at!=NULL`）为合法终态。

### 3.2 报名自动分配顺序号、容量口径与设备复用
- **接口**：`POST /api/v1/events/{id}/runs`
- **契约变更**：
  - `JoinRunRequest`：移除必填 `bib`（不校验 `player_name` 重名）。
  - `JoinRunResponse`：新增 `bib: str`。
- **严格纯数字顺序号生成**（在 `BEGIN IMMEDIATE` 写事务内）：
  1. 先按 `(event_id, join_request_id)` 查幂等重试，命中直接返回原记录与原 `bib`，不消耗新号；
  2. 检查容量上限；
  3. 读取该赛事已有 `bib`，**仅将严格匹配 ASCII `^[0-9]+$` 的值**转为整数求最大值 `+ 1`（绝不对所有旧值直接 SQLite `CAST`，防止历史非纯数字号如 `A01`、`12A`、`1e3` 被误转），格式化为至少 3 位（`f"{next_num:03d}"`）；
  4. 插入新 `Run`（保留 `UNIQUE(event_id, bib)` 约束，事务失败不消耗已提交序号）。
- **容量口径调整（`max_runners`）**：
  - 报名容量由“累计全部 Run”改为 **“当前占位中的参赛记录数”**：仅统计 `phase IN ('REGISTERED', 'RUNNING', 'FINISHING')`（以及 `upload_state == 'VERIFYING'` 期间）。已出分 `SUBMITTED` 与所有 `CLOSED`（含候赛取消、弃权关闭）不再占位。
  - **同步统计口径**：`admin_events._run_counts()`、现场监控与历史统计统一区分“累计报名 / 候赛取消 / 当前占位”，避免各处口径打架。
  - **运营边界说明**：若选手离线直接清空本机退出，服务端遗留的 `REGISTERED` / `RUNNING` / `FINISHING` 记录在关赛前仍会暂时占位，这是离线无法通知服务端的必然后果，由管理员在关赛时统一收口（或后续按需提供管理员手工清理入口）。
- **放开同设备复用（报名 + 换机领用同步调整）**：
  - `join_event_run` 移除 `DEVICE_ALREADY_ACTIVE` 拦截；
  - `event_admin.py` 的 `redeem_takeover_code` 同步移除“当前设备不能关联其他活跃记录”的互斥拦截，但**保留 `_ACTIVE_PHASES` 用于校验目标被接管记录是否可接管**；
  - `RedeemTakeoverResponse` 新增返回目标记录真实的 `player_name` 与 `bib`，前端不再按同赛事猜测复用旧身份。

### 3.3 显式意图退出接口与终态防竞争
- **接口**：`POST /api/v1/runs/{id}/exit`（需 `Bearer <run_token>`，幂等）
- **请求体**：`{ "intent": "CANCEL_REGISTRATION" | "ABANDON" }`
  - `CANCEL_REGISTRATION`：仅当本机未起表（`!startSnapshot`）时发送；
  - `ABANDON`：本机已起表或决定放弃未上传资料时发送；
  - 本机已确认服务端收齐/出分（`SUBMITTED` / `CLOSED`）时，仅清本机，无需修改服务端状态（或调用后原样返回）。
- **写事务内终态防竞争规则**（`BEGIN IMMEDIATE`）：
  - **候赛取消防误判**：收到 `CANCEL_REGISTRATION` 时，仅当服务端 `phase == "REGISTERED"` 且 `started_boot_id is None` 才置 `phase = "CLOSED"`、`registration_cancelled_at = now`；若服务端已 `RUNNING` 或更高阶段（例如离线起表后起表请求刚到达），绝不改为候赛取消，按当前状态处理或拒绝误降级。
  - **放弃与核验/出分竞争**：
    - 收到 `ABANDON` 时，若 `phase in ("REGISTERED", "RUNNING", "FINISHING")`：置 `phase = "CLOSED"`、`outcome = "ABANDONED"`、`finish_type = "ABANDONED"`，并**将 `upload_state` 置为终态 `READY`**（不得残留 `VERIFYING`，防止阻塞正常关赛或被后台写回）；
    - 若服务端已先提交出分（`phase in ("SUBMITTED", "CLOSED")`）：**保留已有成绩/状态不变**，直接返回 200（幂等不递增 `state_version`）。
  - **后台核验写回防重开**（`player.py`）：
    - 核验写回事务必须同时校验 `phase == "FINISHING"` 与 `upload_state == "VERIFYING"`；若记录已先被退出关闭（`phase == "CLOSED"`），丢弃写回结果，不得重开为 `SUBMITTED`。
  - **最后一张上传防重开**：沿用 `phase == "FINISHING"` 检查，退出提交后不再接收新照片。
  - **版本递增**：每次实际状态变更递增 `event.state_version`，幂等重试不递增。
  - 赛事已 `ENDED` 时可继续返回 `410`，客户端忽略该错误并照常完成本地清理。

### 3.4 排行榜开始时间戳
- **契约**：`LeaderboardEntry` 新增可空字段 `started_at_device: int | None`（UTC 毫秒，必要时附 `server_started_at: int | None`）。
- **时区与展示**：
  - 三端统一固定按 `Asia/Shanghai` 格式化为 `HH:MM`（不依赖终端默认时区）；
  - `player_name` 原字段保持纯净，仅在界面展示层拼接为 `李明 (11:45)`，不污染搜索与导出；
  - `started_at_device` 缺失时显示“开始时间未知”；若展示 `server_started_at` 须明确标注“上报时间”，不与出发时间混用；
  - 历史旧数据按 `NULL` 兼容展示，不重算 `result_detail`、不改变排名与用时。

---

## 4. 移动端前端设计方案

### 4.1 防竞争、可崩溃恢复的统一清理服务（`exitCurrentRun`）
严格按以下顺序执行，杜绝迟到回调污染新会话和半截清理：

1. **先冻结与失效本轮异步回调**：
   - 冻结当前页面退出操作，停止 `uploadQueue` 调度；
   - 递增全局单调的 `sessionGeneration`（会话代次）；`uploadQueue`、`LobbyPage`、`ResultPage`、`UploadPage` 的所有异步成功/失败/`finally` 回调写回 store 前，必须校验 `currentRunId === runId && currentGen === gen`，不匹配则静默丢弃。
2. **联网尽力通知服务端（不阻塞）**：
   - 若需要通知（未出分状态且有 `runToken`）且在线，带短超时（约 2–3 秒）调用 `POST /api/v1/runs/{id}/exit`，显式传入 `intent`；超时、断网或返回 `410` 均继续向下执行。
3. **持久化待清理清单（崩溃恢复兜底）**：
   - 在清空 `raceStore` **之前**，收集全部待删本地照片路径：
     - `raceStore.attempts` 中全部尝试照片（含所有补拍记录）；
     - `pendingCapture.photoFile`；
     - 相机恢复/暂存中的文件路径；
   - 释放内存中的照片预览 Object URL；
   - 将 `{ runId, photoFiles }` 写入独立持久化键 `orienteering.player.pending_cleanup.v1`。
4. **清理选手会话与状态（绝不吞错）**：
   - 清除 `raceStore`（`clearPersisted()`）、`PlayerSession`、`JOIN_REQUEST_KEY`；
   - **严禁**调用全局 `Preferences.clear()` 或删除整个 `Directory.Data`，完整保留 `server_url`、`device_id` 与管理员离线采点数据；
   - 若本地持久化删除抛错，**不吞掉错误**，如实提示“本机清理未完成，请重试”并提供重试按钮。
5. **逐个删除本地照片并收尾**：
   - 遍历 `pending_cleanup` 清单删除照片文件；全部删除成功后再移除 `pending_cleanup` 标记；
   - App 启动时（`createPlayerRuntime` 早期）若检测到 `pending_cleanup` 存在，优先继续清理残留文件与旧会话，确保重启后仍回到干净空白态。
6. **路由复位**：跳转至 `/join`（`replace: true`）。

### 4.2 准确的强警告判定与文案规范
- **是否走“常规确认”的唯一判定标准：本机不存在任何尚未同步到服务器的资料**（**赛事已结束 `eventEnded` 不豁免强警告**）：
  - **常规确认**：
    1. 候赛未起表（`!startSnapshot` 且无本地照片）；
    2. 本机已停表 **且** 已收到服务端回执（`receipt !== null`）**且** `upload.status === 'complete'`（含 0 照片弃权已拿到服务端回执）。
  - **强警告确认**（其余全部情况，含：计时中、已停表未拿回执、照片未传齐、离线、以及**赛事已结束但本机仍有未上传照片**）：
    - 红框警示：“本机仍有未上传的比赛记录或照片。继续退出后，本机未上传资料将被永久删除且无法找回；服务器已收到的记录将按实际状态保留。”
- **文案边界**：
  - 候赛离线退出时明确提示：“当前无网络，退出后仅清空本机记录，不阻塞退出”；
  - 退出后明确说明：“退出后本机将无法再查看本次结果或发起新申诉；已提交的申诉与待核时仍由管理员继续处理”；
  - 隐私提示改为：“本机当前无其他选手的个人参赛记录与照片”（不宣称排行榜不可见）。

### 4.3 长按 3 秒交互（增强现有 `HoldButton`）
不复制 Demo 实现，直接增强 `client/src/shared/ui/index.tsx` 现有的 `HoldButton` 并配合 Radix `Dialog`：
- 支持 `duration={3000}`，进度动画仅作视觉反馈，完成判定以单调时间计时为准；
- **严格取消条件**：松开、滑出、失焦、`visibilitychange`/App 切后台、锁屏、弹窗关闭、禁用、`pointercancel`、会话切换时全部归零取消，返回前台不续算；
- **单指与滚动兼容**：仅响应主指针，抑制原生长按菜单与重复 `click`，完成即锁定防连点；`touch-action` 仅作用于长按控件本身，不影响页面滚动；
- **焦点与无障碍**：复用 Radix `Dialog` 焦点约束与恢复，危险弹窗初始焦点落在“取消”按钮；倒计时按整秒播报（`3`、`2`、`1`），避免屏幕阅读器高频播报；
- **已知无障碍限制**：长按 3 秒作为唯一确认方式对 TalkBack/开关控制用户存在操作门槛，按产品要求保留为已知限制，不擅自提供绕过 3 秒的单击确认通道。

### 4.4 各页面增量改动清单（不删减已有功能）
- `JoinPage.tsx`：移除参赛号输入与“预计号码”预告，只填姓名（不拦重名），保存服务端返回的 `bib`；保留扫码、赛事码、管理员登录与隐私说明。
- `LobbyPage.tsx`：底部增量添加“退出候赛 / 更换选手”（常规确认 + 长按 3 秒，离线不阻塞）。
- `RacePage.tsx`：停表与放弃比赛统一长按 3 秒；停表在 3 秒完成后读取时钟快照并提示“长按期间继续计时”。
- `UploadPage.tsx`：按 §4.2 自动展示“重跑或退出比赛”（常规 + 长按 3 秒）或“放弃上传并退出”（强警告 + 长按 3 秒）。
- `ResultPage.tsx`：底部增量添加“重跑或退出比赛”卡片（常规/强警告 + 长按 3 秒）；“确认成绩”弹窗确认改为长按 3 秒。
- `SettingsPage.tsx`：保留全部原有模块；“本机参赛记录”卡片增量添加退出兜底入口；换机领用前若本机已有记录先提示并走清理流程，领用后直接使用服务端返回的真实 `player_name` 与 `bib`。

---

## 5. 必测验收场景清单（实施与独立检验基线）

1. **异步竞争**：旧 `finish-intent` / 上传 / 照片请求在退出或新选手报名后迟到返回，不得写入当前会话或跳转回 `/upload`。
2. **服务端终态竞争**：`POST /exit`（`ABANDON`）与最后一张照片上传、后台核验写回并发竞争时，先提交的终态生效，已关闭记录不可被核验重开，正常关赛不被残留 `VERIFYING` 阻塞。
3. **离线起表后退出**：本机已离线起表而服务端仍为 `REGISTERED`，恢复网络退出时发 `intent=ABANDON`，不被误判为候赛取消。
4. **名额容量与重跑**：达到 `max_runners` 上限后，选手完赛出分（`SUBMITTED`）或候赛取消后，新报名与自助重跑正常放行，不再误报 `EVENT_FULL`。
5. **换机领用**：同一设备连续多轮参赛（含离线强退旧记录）后领用取回码成功，且显示目标记录真实的 `player_name` 与 `bib`。
6. **崩溃恢复清理**：清理中途模拟中断或文件删除失败，重启 App 后自动继续清理并回到空白 `/join`，且 `server_url`、`device_id`、管理员采点数据完好无损。
7. **关赛未上传强警告**：赛事已 `ENDED` 但本机仍有未上传照片时，退出仍弹出强警告而非静默放行。
8. **并发自动编号**：并发报名、重复 `join_request_id` 重试、以及历史混合非纯数字旧 `bib`（如 `A01`、`12A`）共存时，新号严格纯数字 3 位递增、唯一且幂等。
9. **Android 真机长按验证**：覆盖拖出、页面滚动、切后台、锁屏、多指触控、外接键盘与 TalkBack 场景。

---

## 6. 本轮暂不做（刻意精简）

- 不引入离线退出重试队列（避免为了重发退出而长期保留旧凭据，离线遗留记录交由现有管理员关赛收口）。
- 不新增独立编号服务或拆分 `UNIQUE(event_id, bib)` 约束。
- 不修改现有 `410 EVENT_ENDED` 关赛写接口契约。

---

## 7. 负责人已裁决的交互细节

1. **长按 3 秒按钮边界**：
   - **长按 3 秒**：所有退出/放弃弹窗的最终确认按钮、比赛页“停表”与“放弃比赛”、结果页“确认成绩”弹窗确认。
   - **保持普通点击**：候赛页“确认起表”、打卡页“确认打卡照片”、结果页“提交申诉”（避免发令起跑延迟与逐点打卡耗时增加）。
2. **触发方式**：采用 **按满 3 秒直接执行**（完成即锁定防连点；3 秒内松开、滑出、失焦或切后台均归零取消）。

---

## 8. 受影响文档、图例资料与截图同步清单

功能实现与验收通过后，需按以下清单同步更新文档、截图与图例资料（建议拆为独立收口任务或在对应阶段交付时同步，避免并行覆盖）：

1. **核心规范文档**：
   - `docs/PRD.md`：更新免填参赛号/自动 3 位顺序号、重名不拦截、排行榜带开始时间戳、自助退出/重跑/设备复用、离线退出与强警告、长按 3 秒及容量按当前占位计算等条款。
   - `docs/TECH_PLAN.md`：更新 `runs.registration_cancelled_at` 迁移、`JoinRunRequest`/`JoinRunResponse`、`POST /api/v1/runs/{id}/exit`、`RedeemTakeoverResponse`、`LeaderboardEntry` 契约、严格纯数字顺序号规则、`BEGIN IMMEDIATE` 终态防竞争规则及前端 `pending_cleanup` 崩溃恢复清理机制。
   - `docs/DESIGN.md`：更新 `HoldButton` 长按 3 秒交互规范（满 3 秒直发、失焦/切后台/多指取消、局部 `touch-action`、已知无障碍限制）与两档退出确认弹窗规范。
2. **选手端指南、截图与图例海报**：
   - `docs/user-guides/player.md`：更新报名流程、新增候赛退出/重跑/退出比赛/无 Wi-Fi 强退说明、更新停表/放弃/确认成绩长按 3 秒说明及换机领用说明。
   - `docs/user-guides/images/player/` 重截或增补：
     - `03-join-form.png`（去掉参赛号输入）
     - `04-lobby.png`（新增退出候赛按钮）
     - `08-race-finish-card.png`、`09-finish-dialog.png`（长按 3 秒停表与放弃）
     - `10-upload-pending.png`、`11-upload-received.png`（放弃上传强退与已完成退出）
     - `12-result-overview.png`、`14-result-confirm-dialog.png`（底部退出卡片与确认成绩长按 3 秒）
     - `16-settings-redeem.png`、`17-redeem-success.png`（设置页退出入口与领用真实姓名/参赛号）
     - 增补退出常规确认与强警告弹窗截图。
   - `docs/user-guides/player-illustrated/` 图例资料核查与同步更新：`guide-v2.html`、`poster-v1.html`、`poster-v1.png`、`DESIGN-LOG.md`（移除“填写参赛号”旧指引，补充自动分号、退出/重跑与长按 3 秒防误触提示，并重新导出 PNG）。
3. **管理员指南与截图**：
   - `docs/user-guides/admin.md`：更新监控统计口径（累计报名 / 候赛取消 / 当前占位）、排行榜开始时间戳展示、关赛说明（候赛取消不阻塞关赛，离线退出遗留记录由强制关赛收口）。
   - `docs/user-guides/images/admin/` 核查并重截：`02-web-event-list.png`、`10-app-monitor.png`、`14-app-end-preview.png`、`15-app-force-end.png`、`16-app-leaderboard.png`、`18-web-history-detail.png`。
4. **负责人外部阅读导航与快照**：
   - 按 `AGENTS.md` 规定，上述文档合入收口后，由主控台同步更新 `D:/Learning _projects/定向越野文档/我的定向越野资料导航.md` 及对应阅读快照（记录来源版本与更新日期，核查跳转链接）。
