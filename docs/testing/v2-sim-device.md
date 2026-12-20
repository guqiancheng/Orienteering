# V2 双真机无人值守仿真（SIM-DEVICE）

> **2026-12-20 负责人裁决**：正式验收在同一候选、同一正式批次逐项执行并独立验证，不再要求完整 Release 套件或失败后整套重跑；双端业务一端可用非真机，两台不同真机可分时完成锁屏与跨真机接管。裁决见 [分时验收改造方案](v2-staged-acceptance-plan.md)，实现、探针与断言映射见 [统一验收](v2-simulation-acceptance.md) 和 [探针与覆盖映射](v2-staged-acceptance-probe.md)。R3 已独立检验 PASS，实际正式批次仍须满足全部证据与恢复条件；双机同时在线和旧运行仅为历史记录。

## 分项验收设备适配（R1 实现，R2 修复同步）

- **单机阶段发现与身份核对（R2）**：`-DeviceRole A|B` 与 `-ChainPhase A1|B|A2` 只要求当前角色真机在线，入口与预检不再要求两台手机同时在线；另一角色从批次持久真机身份或 `chain.json` 核对，`register-device` 拒绝角色/型号/serial 变化及 A/B 同 serial。`run_sim_device.ps1` 非批次普通运行也会检查共享锁根的待恢复记录，存在待恢复设备时拒绝使用；设备驱动只要求活动角色 serial 环境变量。探针按当前在线角色逐个校验真机身份（重复角色或同 serial 阻断）。
- **D02 A1 双端业务边界**：`RunItem -Item D02 -ChainPhase A1` 先执行双端业务，仍需要 A 真机与 B 端点（真实 B 或显式批准并标记的模拟器）；随后链阶段 `A1` 本身只连接 A，`B` 阶段只连接 B，`A2` 只连接 A。A1/B 持久登记共享待恢复（`pending_resume` + `chain_id`）与批次待恢复，仅同批次同链后续阶段可接续，其他批次和普通设备任务被拒绝；A2 仅恢复并核验当前在线且已持锁的 A；B 经 `-Action RestoreChainRole` / `-RestoreOnly` 独立持锁恢复与核验；全部角色恢复完成后才可清除待恢复并封存 D02。
- **D04 分时单机**：`run_sim_device.ps1 -Scenario D04 -DeviceRole A|B` 只预检/锁/重置/取证/恢复活动角色；驱动从 `SIM_STAGE_ROLE` 进入单机完整锁屏流程（固定 300s 分母，各机独立 285 样本/57 窗/95%/99%/30s 阈值），在场景目录生成阶段校验所需独立文件 `lock-proof.json`、`native-snapshot.ndjson`、`injection.ndjson`、`server-segments.json`（另有 `result.json` 标记 `partial_scope=d04_device` 与 `coverage_<role>`）。两机部件在同一 stage 分时非重叠、serial 不同且仅真实设备，不平均不补造。
- **D02 双端业务 + A→B→A 链**：双端业务可显式允许一端非真机（`-EndpointRoleB emulator -AllowEmulatorB`，仅 D01/D02，需探针能力 PASS 与真实硬件属性标记一致）；链阶段用 `-Scenario D02 -ChainPhase A1|B|A2 -ChainDir <仓库外共享链目录> -DeviceRole A|B`，共享同一后端数据/应用离线旧态/`chain.json` 连续性与 `pending-state.json` 待续；A1 仅 A 失联起表/旧段/取回码与旧尝试持久化（M12），B 仅 B 领用接管/新段/尝试归属（M13），A2 仅 A 回网旧 token 401/停传与历史/缓存隔离（M08/M09/M14），结果均带顶层 `partial_scope=d02_chain_phase`、`chain_phase`、`chain_id` 与连续 `input/output_state_digest`；中间阶段不清除应用状态；A2 仅恢复并核验当前在线且已持锁的 A，B 经 `-Action RestoreChainRole` / `-RestoreOnly` 独立持锁恢复与核验，全部角色恢复完成后才可封存 D02。链阶段只接受真实且不同的 A/B 真机，非真机不替代真机观察。
- **锁/恢复/端点标记**：活动设备预检/安装/基线保存前即取得共享每机锁（`%USERPROFILE%/.codex/tmp/orienteering-sim/device/locks` 与批次共享锁根），退出按恢复结果更新待恢复日志并释放；`device.json` 记录 `device_locks`、`endpoint_sources`、`build`（固定 APK SHA-256）、`stage_role`/`chain_phase` 与逐场景恢复；非真机通过 `getprop` 与预检端点分类如实标记，不得冒充真机。正式批次阶段包归档 `device-run.json` 与链阶段 `pending-state.json`；`admin_password` 仅留在仓库外链目录，不写入阶段证据。
- 固定构建：传 `-ApkSim`/`-ApkLocation` 时跳过重建与同步，使用批次 `BuildBatch` 固定测试 APK；D03/D05/D06 保持既有断言与流程，且仅真实设备。

本文件描述冻结方案 `docs/testing/v2-sim-plan.md` §L2 的落地：通过 ADB 自动匹配小米 17 Ultra（A）与小米 12 Ultra（B），安装独立 `com.orienteering.app.sim`（simDebug 构建）与独立定位源 `com.orienteering.sim.location`，保留正式包 `com.orienteering.app` 数据与安全锁，通过目标 PID 的 WebView CDP 用 Playwright 操作真实移动端页面，并对服务端 SQLite、原生轨迹文件、独立注入日志与系统状态做交叉取证。

## 结构与隔离

| 组件 | 说明 |
| --- | --- |
| `scripts/run_sim_device.ps1` | 从 clean commit 建临时本地 clone（`--no-hardlinks` detached），`uv sync --frozen` / `pnpm install --frozen-lockfile --prefer-offline`，构建 `assembleSimDebug`、`assembleSimDebugAndroidTest` 与独立定位 APK，运行预检，逐场景起独立 LAN 后端（0.0.0.0:18663，全新 data/app.db），执行 `device-runner.ts`。外层 `finally` 与设备互斥锁（`pair.lock`）覆盖预检前基线保存、逐场景恢复与退出恢复；恢复清单持久化到 `pending-restore.json` 并合并双机失败，下一次启动优先重试历史未恢复设备；场景恢复失败立即停止后续场景。核对 node 退出码与 `result.json` 的 commit/run_id/mode/scenario/status 一致性，输出 `device.json`（`release_eligible=false`）。退出码 0 PASS / 1 NEEDS_FIX / 2 BLOCKED_ENV / 3 INVALID_EVIDENCE / 4 RESTORE_FAILED。 |
| `scripts/sim-device/adb.ps1` | 设备按型号/产品名自动匹配（25128PNA1C/nezha=A，2203121C/thor=B）、包与权限状态、APK 哈希、appop、网络/电源快照；JSON 原子写入使用 .NET SHA256（不依赖子进程 `Get-FileHash`）。 |
| `scripts/sim-device/preflight.ps1` | 自动安装/校验两个独立 APK（`adb install -r`；`USER_RESTRICTED` 如实阻断不修改系统安全设置）、标准 `pm grant` 逐项授权并反复复核 `granted=true`、定位 App `mock_location` appop 与 SIM App `SCHEDULE_EXACT_ALARM` appop、禁止 SIM App 自任 mock provider、校验 `adb reverse` 为空与真实 LAN 子网、屏幕唤醒/解锁预检；写 `preflight.json`/`preflight-state.json`。独立运行预检默认只读（不安装、不授权、不唤醒，`-Install`/`-ForceInstall` 仅允许由 `run_sim_device.ps1` 托管调用）。 |
| `scripts/sim-device/network.ps1` | 标准开关 `cmd connectivity airplane-mode` / `svc wifi` / `svc data` 离线与在线切换、恢复与系统状态证明（Active default network、wlan IP、adb reverse）；恢复按保存快照逐开关还原（含 wifi/data 关闭与原 airplane 状态），不只强制上线。 |
| `scripts/sim-device/power.ps1` | `dumpsys battery unplug` / `reset`（重置后回读 AC/USB/Wireless 与基线一致）、`KEYCODE_SLEEP` 息屏锁屏（系统状态取证）、唤醒与 `wm dismiss-keyguard` 恢复；按基线 `awake` 状态决定是否恢复息屏；不修改安全锁。 |
| `scripts/sim-device/restoration.ps1` | 预检前与场景前保存电池/网络/权限/appop/转发/服务/屏幕基线；finally 停止测试服务（STOP Intent 在旧进程存活或已死亡时都会清理遗留 mock provider）、清理两个隔离包数据、必要时先唤醒并解除无安全凭证锁屏后 6 轮复核权限/appop 基线、清理测试 forward/reverse、按快照恢复网络与电池、唤醒解锁、8 秒轮询确认 mock provider 已清除；任何恢复缺口写 `restore-manifest.json` 并合并双机 pending，阻断后续（退出码 4）。 |
| `scripts/sim-device/evidence.ps1` | 拉取电量、电源、窗口策略、网络、位置、服务、进程冻结状态、logcat 摘要、截图、原生 `tracks/*` 与定位 `feed.ndjson`/`feed-status.json`（二进制安全），写 `summary.json` 与文件哈希；关键取证缺失/权限拒绝/包不存在直接抛错阻断；logcat 过滤凭据与表单输入；截图缺失阻断；定位/录迹证据缺失记入 summary。 |
| `scripts/sim-device/track_coverage.py` / `test_track_coverage.py` | 单机 D04 覆盖分析：按计划分母（不缩短、不双机平均）计算注入完整率、按 `elapsedRealtimeNanos` 与路线匹配去重/排除非路线样本、支持 `--start-ns/--end-ns` 固定计量窗口（start 包含、end 排除，窗口外样本忽略且不补齐，超长 feed 按计划时长截断）、有效 5s 窗、独立采样数、最长缺失；失败边界单测覆盖 57/60、56/60、285/300、重复样本、窗口外、setup/tail 排除、长缺失、注入中断、非路线样本与 `TRACK_UNPUBLISHED_PENDING` 收口判定。 |
| `client/android/app/src/simDebug/` | 仅 simDebug：`SimInputInstaller`（showWhenLocked 启动器、启用 WebView 调试、挂载只读 `SimInputBridge`）；`SimInputBridge`（设备信息、带来源的 LocationManager 读数与 mock 标记/appop、原生录迹状态、`tracks/` 文件摘要与哈希，无通用执行入口、不写文件）；`assets/sim/media-input.js`（由驱动经 CDP 显式安装并在每次文档创建时注入，在调用入口统计 Camera `requestPermissions` / `getPhoto` / `getUserMedia`（含参数/夹具失败分支），计数用 `sessionStorage` 跨整页导航累计；仅提供原始扫码帧/相机 JPEG，保留真实 ZXing 解码、Camera 插件调用链、落盘、重拍、核验与服务）。 |
| `tools/sim-location/` | 独立定位 App：`FeedController`（前台 Trampoline 启动/停止/重定位，避免 stopped-state 后台限制）、`LocationFeedService`（LocationManager test provider、可编排 1Hz 注入、`feed.ndjson` 带 `source:"sim-location"` 与 `feed-status.json`、前台服务 + 有界 PARTIAL_WAKE_LOCK）；每次 START（含重定位）都重新调用 `startForeground` 满足 Android `startForegroundService` 契约；STOP 即使旧进程已被杀也会在新进程清理遗留 mock provider。`RoutePlayer` 支持 `loop`/`out-back`/`line`/`checkpoint`，checkpoint 从上一实际注入定位点出发连续移动（速度 1–8m/s、到点自然停驻、不跳变），`feed.ndjson` 记录 `next_leg` 与独立 fix 序列。不访问被测 App 存储、轨迹或网络。 |
| `client/tests/e2e/sim-device/*.ts` | `cdp.ts`（ADB/WebView socket 按 PID 连接，`noDefaults` 兼容 WebView CDP；最近任务仅识别/移除唯一归属全屏单子任务根任务并兼容 `taskId=数字:` 格式，验证移除消失与重开）；`device-input.ts`（媒体脚本 `addInitScript` 持续注入、缺失观察抛 `Missing camera observation`、JPEG/二维码夹具、定位源注入/重定位/日志读取）；`device-actor.ts`（真实页面操作：设置地址、扫码/手输报名、队员登录/注销、起表、拍照确认、真实 3s 长按停表/弃权、接管领用、纸图训练、真实 Web 历史页混排徽章核对与截图）；`device-observer.ts`（公开 API 前置、只读 SQLite、桥接读数、证据收集校验、`EvidenceError`；关赛先读取 `end-preview` 再按服务器要求的模式/受影响 run 确认提交；报告/异常/令牌/PIN/密码/脱敏）；`device-scenarios.ts`（D01–D06 R2 全流程，所有 CDP 句柄统一登记关闭）；`device-runner.ts`（六场景预期唯一断言集合校验，拒绝缺失/重复/未知/空断言，关键取证失败阻断，失败保留完成进度与失败步骤，输出 `result.json`/`tests.json`）。 |
| `client/android/app/src/androidTest/java/com/orienteering/app/SimTrackServiceTest.java` | simDebug instrumentation（`testBuildType "simDebug"`，包 `com.orienteering.app.sim.test`）：设备端分段发布与旧段字节保护、停止记录往返、不可见 Activity 启动门禁、SIM App 无 mock appop 时禁止自注册 test provider。 |

## 硬件输入边界

- **定位注入**：仅独立 `com.orienteering.sim.location` 调用 LocationManager `addTestProvider`/`setTestProviderLocation`；SIM App 不持有 `mock_location` appop。测试驱动只通过控制 Intent 下发路线配置并读取其独立日志，不写被测 App 轨迹或令牌。控制点走位使用同一 feed 进程内重定位（不摘除 provider，避免监听丢失），以实际上一定位点为下一段起点连续移动并自然停留，驱动等待真实位置到达（`elapsedRealtimeNanos` 与位移/连续性校验）；重定位与首次启动一样重新调用 `startForeground`，避免 Android FGS 超时回收。
- **扫码**：从服务端下载实际 `join_qr.png` 作为 `window.simMedia.qr`，驱动经 CDP 注入 simDebug 媒体脚本，页面真实 `getUserMedia + ZXing` 解码并核对赛事码；接管码走真实设置页手动输入。
- **拍照**：PIL 渲染 A7/T4 控制点照片为 JPEG data URL，走真实 `Camera.getPhoto` 调用路径、持久化到 `Directory.Data` 与上传队列；GPS 通过真实位置注入使服务端判分。未伪造成绩、令牌或服务端响应。
- **自动化前置**：赛事/报名档案/赛道/发布/关赛/训练开关/裁判取回码由公开 HTTP API 建立；D02 将设备已录制的旧段用 App 自身存储的真实 run token 经公开轨迹接口物化为“失联前已上传段”（同 SIM-PC S03 前置），所有设备动作均由 CDP UI 完成。

## 场景与映射

| 场景 | 断言 | 主要动作与独立核对 |
| --- | --- | --- |
| D01 双机同赛 | F01 F02 M03 M04 M05 | A 队员模式（真实扫码报名、前台服务、轮询取证系统通知 `id=21586`/频道 `track_recorder`、原生轨迹文件）与 B 轻量模式（零连续服务、零原生轨迹文件、无轻量历史缓存）同赛，两控制点连续走位拍照确认、3s 长按停表上传；DB 核对混排徽章/组别快照/两张有效成绩、A 轨迹段上传而 B 零轨迹零服务；两端核对成绩、榜单条目字段与分数；A/B 手机主页历史核对「队员模式」徽章与轻量不可见；调用真实 Vite Web 页面 `/history/:eventId` 登录后核对两行混排徽章并截图；关赛经 `end-preview` 读取服务器状态后按预览确认受影响者真实关赛至 `ENDED`。 |
| D02 失联接管与隔离 | M08 M09 M12 M13 M14 | A 报名后断网起表打卡；旧段经公开接口物化；读取 A 持久化状态确认真实 attempt id；裁判签一次性码；B 领用同身份续跑并上传新段，读取 B 真实持久化 attempt id 与 DB 归属一一对应；A 回网旧 run token 请求 `/result` 返回 401 `INVALID_TOKEN`，等待 A 客户端进入 `auth_failed` 后确认不再上传；DB 核对单一 run、身份/组别/模式、轮换 token、仅 B 尝试、旧/新两段不同设备前缀可辨断档；另验证返主页保留凭证、主动注销、本人历史重登可见与异账号隔离（空历史提示与无泄露）。 |
| D03 三阶段断网与退赛补发 | F07 F08 F09 F21 M10 M11 | 起表断网→回网补起表；赛中失联离线打卡+停表→回网补图补轨迹；终点断网停表→回网补传；退赛断网长按弃权→回网自动补发 ABANDONED。断网以 `adb reverse --list` 为空、airplane=1/无 wlan IP/Active default network 为 none、真实 curl 退出码（7/28）且输出 `000` 判定，配合服务端收件断言。F21 对轨迹 PUT 请求做原样短延迟（不改请求字节/响应、不干预独立照片上传队列），等待并读取服务端成绩冻结快照（`result_ready_at` 且尚无轨迹段）后放行原请求一次，再比对冻结前后 outcome/duration/clock_review_state/result_detail/event state_version 完全一致。 |
| D04 锁屏长跑 | F04 F05 F06 | 双机 `Promise.all` 同时起表，完成两点连续走位拍照；`dumpsys battery unplug` + `KEYCODE_SLEEP` 后以设备单调 uptime 纳秒与锁屏证明确定固定 120s（Quick）/300s（Release）计量窗口；每 30s 仅通过 ADB /proc 与 dumpsys 取证（电池 false、Asleep/Dozing、keyguard showing、boot_id、进程 PID、mLastWakeTime 不变且单调推进），并监听 `adb wait-for-disconnect`；锁屏前及每次 30s 取证时只读保存原生段快照；上传后核对赛事封存清单、服务端段摘要及与原生点的 boot/坐标/单调时间锚点，匹配段可补充，服务端毫秒时间按误差保守处理，身份或清单不一致阻断。轨迹样本只取窗口内（`--start-ns/--end-ns`），按每机独立分母计算 95% 样本/窗口、99% 注入完整率与 30s 最长缺失。收尾按非安全锁流程唤醒并解除无安全凭证锁屏（不改安全锁），立即完成 3s 长按停表上传，再停止定位源。A 机若被 HyperOS Greeze 冻结则覆盖率如实失败并保留双机独立指标。 |
| D05 强杀/划掉重开 | F10 F11 F12 F20 | 记录 PID 与旧段完整内容；`am force-stop` 确认 PID 消失再冷启恢复同场并新开段，核对旧段完整行/SHA-256 不被截断；最近任务检查仅操作唯一归属（全屏、单子任务根、顶层 Activity 匹配，兼容 `taskId=数字:` 格式）的根任务，核对移除后消失、重启、恢复同场录制及同 run；停表后用真实单调时间每个采样点记录 `settlement.json`（pending 状态、封存标志、活动文件、服务端段数/上传状态、失败原因），以 `check_pending_settlement` 核对无遗留 `.ndjson.active` 且 `TRACK_UNPUBLISHED_PENDING` 不超过 30s；通过只读 `admin/tracks/RACE/{runId}/segments` 核对服务端段列表与 manifest、回放排序、断档原因（DEVICE_CHANGE/BOOT_CHANGE）及旧段原生点在回放中精确保留。不代发布/改名/删除/上传遗留 `.ndjson.active`，产品阻断如实失败。 |
| D06 纸图训练与权限 | F03 F13 F14 F15 F16 F17 | 结束并开放复用的赛事上，撤相机权限完成纸图连续走位训练（零地图请求、零相机/扫码调用/原片、零 OCR 尝试）；媒体脚本计数从安装持续至训练结果完成（跨整页导航由 init script+sessionStorage 保持），核对请求/拍照/扫码均为 0；核对训练有效、轨迹上传、正式赛事 state_version 与底图不变；客户端 mock GPS 配置在正式构建被拒；分别单独撤精确定位与通知权限，核对 coarse-only/notification 原生门禁返回精确拒绝码、未创建轨迹，并恢复权限再复核；录制中撤定位导致进程终止后重新授权冷启自动新开段恢复、新段实际写点且旧段字节不变。 |

## R2 修复与实跑验证结论（2026-12-19 R2）

### R2 改动摘要

- **01 设备恢复与运行隔离**：预检前保存双机原始基线；增加外层 `finally` 与设备互斥锁 `pair.lock`；恢复清单持久化到 `pending-restore.json` 并合并双机失败项，下一次启动优先重试历史未恢复设备；网络按原始开关快照恢复，电池 `reset` 后回读，屏幕按基线 `awake` 恢复；恢复权限前唤醒并解除无安全凭证锁屏（R2 实测 MIUI 息屏会拒绝 `pm grant`），权限恢复增至 6 轮复核；`FeedController STOP` 在旧进程已死后也能在新进程清理遗留 mock test provider（R2 在 D02 复现残留），并以 8s 轮询确认；场景恢复失败立即停止后续场景；JSON 原子写入与 .NET SHA256。
- **02 D04 锁屏计量**：双机并行起表，两控制点连续走位拍照；用设备单调时钟（`/proc/uptime`）+ 锁屏/电池/boot_id/PID/`mLastWakeTime` 证明固定 120s（Release 300s）窗口；每 30s 仅经 ADB 非 UI 取证，并用 `adb wait-for-disconnect` 监测断连；`track_coverage.py` 支持 `--start-ns/--end-ns`（start 含 end 排除，忽略窗口外样本且不补齐），新增 2 项 Python 回归测试（共 18 项）。唤醒收尾改为解除无安全凭证锁屏后立即长按停表（R2 实测锁屏态存在 `activityTimeoutWM=10000` 且 `showWhenLocked` activity 会被立即暂停，导致停表等待超时）。
- **03 最近任务**：删除“全局首个任务”回退逻辑；只对唯一归属、全屏、单子任务且顶层 Activity 匹配的根任务执行移除，兼容 HyperOS `taskId=数字:` 格式；核对移除后消失、重开及恢复同场录制/同 run。
- **04 脱敏**：报告、异常、结果 JSON、客户端状态与设备日志统一处理令牌、PIN、密码、取回码；`writeJson` 对敏感键与字符串值脱敏。
- **05 连续路线**：独立定位 App 增加 `checkpoint` 形状，从上一实际注入点连续移动并自然停驻；`next_leg` 标记与 fix 时序/位移由驱动校验；D01–D06 控制点流程改用连续走位（Quick 时长因此明显增加）。同时修复重定位分支未再次调用 `startForeground` 导致 Android `ForegroundServiceDidNotStartInTimeException` 并提前回收定位服务的问题（R2 在 D03 离线阶段复现）。
- **06 D01/D02**：D01 增加前台通知轮询取证（`id=21586` / `track_recorder`）、真实原生文件与轻量历史隔离、榜单和成绩核对、真实 Web 历史页混排徽章与截图、经 `end-preview` 确认的服务器真实关赛；D02 读取真实持久化 attempt id 并核对 DB 归属，核对旧 token `/result` 返回 401 `INVALID_TOKEN`，等待旧机进入 `auth_failed` 停止上传，继续验证主动注销、本人历史与异账号隔离。
- **07 D03**：断网以 `adb reverse` 为空、系统网络状态及真实 `curl` 失败（退出码 7/28 且状态码 `000`）共同判定；F21 对轨迹 PUT 请求做原样短延迟（不改请求字节/响应、不干预独立照片上传队列），等待服务端成绩冻结快照后放行一次并逐字段比对，验证迟到轨迹不改冻结成绩。
- **08 D05**：停表后用真实单调时间逐秒采样并写入 `settlement.json`，检查客户端封存错误/封存挂起标志、活动文件、服务端段数与上传状态；核对旧段完整行/SHA-256、冷启新段、经只读 `admin/tracks/RACE/{runId}/segments` 核对合并回放、排序与断档，不强求同机重启后 bootId 变化；不代封存、改名、删除或上传遗留 `.ndjson.active`，产品问题如实记为失败检查。
- **09 D06**：拆分粗略定位与通知撤权门禁检查；媒体脚本在调用入口统计 `Camera.requestPermissions` / `getPhoto` / `getUserMedia`（覆盖夹具未设置等失败分支），并通过 CDP `addInitScript` + `sessionStorage` 计数跨整页导航持续观察至训练结果完成；恢复后确认新段实际写点；保留 `c44b8edf` 的训练结果字段、等待与权限恢复逻辑。
- **10 证据完整性**：六场景各自唯一预期断言集，拒绝缺失、重复、未知或空断言；F06 保留 A/B 各自独立覆盖指标；关键取证失败以 `EvidenceError` 阻断并保留失败步骤/完成进度；主流程核对 node 退出码与 commit/run_id/mode/scenario/status 一致性；场景结束统一关闭本次打开的全部 Playwright CDP 句柄，避免 Node 事件循环挂起。

### R2 环境变化

- 负责人已为主机添加防火墙入站规则；主机 LAN `192.168.31.121:18663` 可达，双机 `8ef364e5`（Xiaomi 17 Ultra / Android 17）与 `ca3b0b06`（Xiaomi 12 Ultra / Android 15）通过真实 LAN 访问隔离后端 `/health` 成功且 `server_instance_id` 一致。脚本不自动修改防火墙或系统安全/省电策略。
- R2 开发期实跑使用外部隔离 clone（commit 标识 `diagnostic-c44b8edf-with-R2-working-changes`，含未提交 R2 工作改动）及临时诊断入口 `scripts/diag.ps1`（仅存在于外部运行目录，不入库）。它复用实际编排函数、预检、恢复、真实后端与场景驱动，用于验证 R2 工作改动，**不代表 clean commit 独立检验或 Release/SIM-GATE 正式放行结果**。
- 运行根：`C:\Users\Administrator\.codex\tmp\orienteering-sim\device\R2-1797677970422`（Quick 运行目录 `quick2`–`quick6`）。所有场景及顶层恢复清单均为 `complete=true`、`pending=[]`，双机已还原至基线（应用已停止、权限/appop/网络/电池/转发/位置开关均恢复）。

### R2 实跑结果（Quick，2026-12-19）

| 场景 | 结果 | 实测摘要 |
| --- | --- | --- |
| D01 | **PASS 5/5**（182.5s，`quick5`） | 通知/双机成绩/榜单/历史页混排徽章/真实关赛全部通过；恢复 `complete=true`。 |
| D02 | **PASS 5/5**（115.8s，`quick4`） | 旧凭证 401、`auth_failed` 停止上传、真实尝试 ID、旧/新段断档与缓存隔离全部通过；恢复 `complete=true`。 |
| D03 | **PASS 6/6**（267.8s，`quick5`） | 定位 App 重定位 `startForeground` 修复后，三个断网阶段、弃权补发与迟到轨迹冻结成绩（F21）全部通过；恢复 `complete=true`。 |
| D04 | **NEEDS_FIX 2/3**（235.9s，`quick6`） | F04/F05 通过：双机锁屏 120s + 电池未充电取证完整，停表上传流程在解除无安全锁后完成。F06 失败：设备 A 在息屏后仍被 HyperOS Greeze 冻结，`coverage_A` 注入 0/120、样本 0/120、窗口 0/24；设备 B 通过（注入 119/120=99.17%，样本 119/120=99.17%，窗口 24/24=100%，最大间隔 1.007s）。双机独立指标与 lock 证明均保留，恢复 `complete=true`。 |
| D05 | **NEEDS_FIX 2/4**（194.5s，`quick4`） | F10 强杀/冷启，F12 最近任务移除/重开/同场恢复通过。F11/F20 如实失败：冷启新段追加但旧 `.ndjson.active` 未封存，`TRACK_UNPUBLISHED_PENDING` 持续 30.9s>30s，`trackSealPending=true`，服务端仅 1 段且旧段原生点不在 manifest/回放中。`settlement.json`、回放段列表与原生旧段 SHA 证据完整，恢复 `complete=true`。 |
| D06 | **PASS 6/6**（135.5s，`quick4`；`quick2` 134.8s 亦通过） | 撤相机纸图训练、媒体调用计数 0（跨导航持续观察）、训练轨迹上传、正式赛事隔离、mock 拒绝、粗定位/通知分别撤权拒绝与恢复、录制中撤定位后冷启新段写点与旧段保护全部通过；恢复 `complete=true`。 |

收尾轻量验证：`python scripts/sim-device/test_track_coverage.py` 18 项通过；7 个 PowerShell 脚本语法解析通过；`pnpm exec tsc --noEmit` 通过；独立定位 APK `assembleDebug --offline` 与 SIM Debug APK `assembleSimDebug --offline` 构建通过；`git diff --check` 通过。

### R2 剩余阻塞与未完成项

1. **D04 环境/平台阻断（设备 A Greeze）**：小米 17 Ultra（HyperOS 3 / Android 17）息屏后被系统 Greeze 以 `screen_off/tobg` 冻结，定位注入与原生录迹同时中断，覆盖率 0/120；禁止加入省电白名单或绕过系统冻结策略，需负责人裁决设备锁屏/省电策略或产品层方案。设备 B 同条件稳定通过。驱动侧仅保证完整取证与如实阻断。
2. **D05 产品阻断**：强杀冷启遗留 `.ndjson.active` 未封存上传、`TRACK_UNPUBLISHED_PENDING` 长期挂起，已另立 `V2-TRACK-COLD-RECOVERY` 任务；SIM-DEVICE 驱动禁止代封存/改名/删除/上传，当前结果不代表 D05 通过。
3. **正式模式未运行**：本次仅 Quick 本地诊断；Release 300s、完整 Release 审计与统一 `SIM-GATE` 放行尚未执行，需 clean commit 独立检验并合入后由 SIM-GATE 统一判定。
4. **诊断环境边界**：上述结果来自含未提交 R2 改动的外部 clone 与临时 `diag.ps1`，仅用于开发自验；正式结论以 clean commit 的独立检验报告为准。

## 已知边界与现场验证结论（2026-12-19 R1 历史，仅作对照，不代表 R2 通过）

> 以下为 R1 阶段的原始记录，保留用于追溯；R2 的改动与结论以上一节为准。

- 本机实操（外部 `SIM_DIR`，临时使用主机已放行端口 18510；正式脚本端口 18663 需主机防火墙允许入站 TCP 18663，脚本会以 LAN 可达性检查在阻塞时返回 BLOCKED_ENV，不自动修改防火墙）：
  - D01 PASS（5/5，44.3s）：双机真实扫码/拍照/长按停表/上传；GPS 与 OCR/判分、轨迹/轻量服务隔离全部通过。
  - D02 PASS（5/5，67.3s）：断网起表、取回码领用、同身份续跑、旧凭证失效、旧/新段断档与缓存隔离通过。
  - D03 PASS（6/6，90.5s）：起表/赛中/终点三处断网与离线弃权自动补发全部通过。
  - D04 Quick：设备 B 注入完整（123/122s）；**设备 A（小米 17 Ultra / HyperOS 3 / Android 17）在息屏后约 3–10 秒被系统 Greeze/PolicyMaker 以 `screen_off/tobg/from system` 冻结**（即使前台服务 + 高优先级通知 + 有界 PARTIAL_WAKE_LOCK 仍被 `freezeUid SUCCESS: uid=... reason=screen_off`，WakeLock 被系统置 DISABLED），注入与录迹同时中断；严格遵循“禁止加入省电白名单/绕过系统限制”，未做任何白名单或系统冻结策略修改，覆盖分析将如实失败阻断。设备 B（小米 12 Ultra / Android 15）同等条件下未冻结。此项需负责人裁决（设备锁屏/省电策略或产品层方案），不得由仿真脚本绕过。
  - D05 Quick：强杀、冷启恢复同场与新段追加通过；停表后客户端把旧 `.ndjson.active` 识别为 `TRACK_UNPUBLISHED_PENDING` 残片而不封存上传（服务端只收到 1 段），`check_pending_settlement` 如实失败。按方案“不得替应用发布 .ndjson.active，TRACK_UNPUBLISHED_PENDING 长期未收口须失败”，这是需要修复审批/负责人裁决的产品问题，仿真脚本未代修。
  - D06 PASS（6/6，64.8s）：撤相机纸图训练有效（2 个打卡点、轨迹已上传、零地图请求/相机/扫码/OCR/原片）、训练资格与正式物理隔离、客户端 mock 配置拒绝、粗略定位/通知撤权原生门禁拒绝与恢复、录制中撤定位进程终止后重新授权冷启自动新段恢复且旧段字节不变均通过（驱动已修正结果页等待、`training_runs.finished_received_at` 查询、权限恢复重试与录制启动等待）。
- 安全锁：两台测试机无安全凭证（`locksettings verify` 无凭据通过），`wm dismiss-keyguard` 可恢复；脚本严禁修改安全锁、root、清正式包、改相册或加入省电白名单。
- CDP 使用 Playwright `connectOverCDP(..., { noDefaults: true })` 以兼容 Android WebView（避免 Browser 级默认覆盖）。
- 本地面板报告仅代表 Quick 本地仿真；Release 300s 与正式放行由 SIM-GATE 统一汇总判定。

## 命令

```powershell
# 分项批次正式调用（推荐：由 run_v2_acceptance.ps1 独占批次、固定构建与归档；以下为单项示例）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D04 -DeviceRole A
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D04 -DeviceRole B
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase A1
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase B
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase A2
# 双端业务允许模拟器作为 B（仅 D01/D02，仍需探针能力与阶段时硬件标记）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D01 -EndpointRoleB emulator -AllowEmulatorB

# 独立聚焦诊断（非批次、非正式签收；历史 Quick/双机同时模式保留用于追溯）
powershell -ExecutionPolicy Bypass -File scripts/run_sim_device.ps1 -Scenario D01,D02,D03 -Mode Quick
powershell -ExecutionPolicy Bypass -File scripts/run_sim_device.ps1 -Scenario D04 -Mode Release -DeviceRole A -Commit <完整SHA>
# 预检（独立运行默认只读：不安装、不授权、不唤醒；安装/授权仅由 run_sim_device.ps1 托管调用）
powershell -ExecutionPolicy Bypass -File scripts/sim-device/preflight.ps1 -SimDir <外部目录>
# 轨迹覆盖单测
python scripts/sim-device/test_track_coverage.py
```

退出码：0 全部 PASS；1 存在 NEEDS_FIX；2 BLOCKED_ENV（设备/安装/权限/防火墙/端口/探针等）；3 证据不完整；4 恢复失败。批次完成与正式签收只由 `staged.py` 同候选同批次汇总判定；独立运行 `run_sim_device.ps1` 始终 `release_eligible=false`。
