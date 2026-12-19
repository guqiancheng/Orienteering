# V2 双真机无人值守仿真（SIM-DEVICE）

本文件描述冻结方案 `docs/testing/v2-sim-plan.md` §L2 的落地：通过 ADB 自动匹配小米 17 Ultra（A）与小米 12 Ultra（B），安装独立 `com.orienteering.app.sim`（simDebug 构建）与独立定位源 `com.orienteering.sim.location`，保留正式包 `com.orienteering.app` 数据与安全锁，通过目标 PID 的 WebView CDP 用 Playwright 操作真实移动端页面，并对服务端 SQLite、原生轨迹文件、独立注入日志与系统状态做交叉取证。

## 结构与隔离

| 组件 | 说明 |
| --- | --- |
| `scripts/run_sim_device.ps1` | 从 clean commit 建临时本地 clone（`--no-hardlinks` detached），`uv sync --frozen` / `pnpm install --frozen-lockfile --prefer-offline`，构建 `assembleSimDebug`、`assembleSimDebugAndroidTest` 与独立定位 APK，运行预检，逐场景起独立 LAN 后端（0.0.0.0:18663，全新 data/app.db），执行 `device-runner.ts`，finally 恢复设备，输出 `device.json`（`release_eligible=false`）。退出码 0 PASS / 1 NEEDS_FIX / 2 BLOCKED_ENV / 3 INVALID_EVIDENCE / 4 RESTORE_FAILED。 |
| `scripts/sim-device/adb.ps1` | 设备按型号/产品名自动匹配（25128PNA1C/nezha=A，2203121C/thor=B）、包与权限状态、APK 哈希、appop、网络/电源快照。 |
| `scripts/sim-device/preflight.ps1` | 自动安装/校验两个独立 APK（`adb install -r`；`USER_RESTRICTED` 如实阻断不修改系统安全设置）、标准 `pm grant` 逐项授权并反复复核 `granted=true`、定位 App `mock_location` appop 与 SIM App `SCHEDULE_EXACT_ALARM` appop、禁止 SIM App 自任 mock provider、校验 `adb reverse` 为空与真实 LAN 子网、屏幕唤醒/解锁预检；写 `preflight.json`/`preflight-state.json`。 |
| `scripts/sim-device/network.ps1` | 标准开关 `cmd connectivity airplane-mode` / `svc wifi` / `svc data` 离线与在线切换、恢复与系统状态证明（Active default network、wlan IP、adb reverse）。 |
| `scripts/sim-device/power.ps1` | `dumpsys battery unplug` / `reset`、`KEYCODE_SLEEP` 息屏锁屏（系统状态取证）、唤醒与 `wm dismiss-keyguard` 恢复；不修改安全锁。 |
| `scripts/sim-device/restoration.ps1` | 场景前保存电池/网络/权限/appop/转发/服务/屏幕快照；finally 停止测试服务、清理两个隔离包数据并恢复权限/appop 基线、清理测试 forward/reverse、恢复网络与电池、唤醒解锁、清理 mock provider；任何恢复缺口写 `restore-manifest.json` 并阻断（退出码 4）。 |
| `scripts/sim-device/evidence.ps1` | 拉取电量、电源、窗口策略、网络、位置、服务、进程冻结状态、logcat 摘要、截图、原生 `tracks/*` 与定位 `feed.ndjson`/`feed-status.json`（二进制安全），写 `summary.json` 与文件哈希。 |
| `scripts/sim-device/track_coverage.py` / `test_track_coverage.py` | 单机 D04 覆盖分析：按计划分母（不缩短、不双机平均）计算注入完整率、按 `elapsedRealtimeNanos` 与路线匹配去重/排除非路线样本、窗口外样本排除、有效 5s 窗、独立采样数、最长缺失；失败边界单测覆盖 342/360、341/360、1710/1800、重复样本、窗口外、长缺失、注入中断、非路线样本与 `TRACK_UNPUBLISHED_PENDING` 收口判定。 |
| `client/android/app/src/simDebug/` | 仅 simDebug：`SimInputInstaller`（showWhenLocked 启动器、启用 WebView 调试、挂载只读 `SimInputBridge`）；`SimInputBridge`（设备信息、带来源的 LocationManager 读数与 mock 标记/appop、原生录迹状态、`tracks/` 文件摘要与哈希，无通用执行入口、不写文件）；`assets/sim/media-input.js`（由驱动经 CDP 显式安装，仅提供原始扫码帧/相机 JPEG，保留真实 ZXing 解码、Camera 插件调用链、落盘、重拍、核验与服务）。 |
| `tools/sim-location/` | 独立定位 App：`FeedController`（前台 Trampoline 启动/停止/重定位，避免 stopped-state 后台限制）、`LocationFeedService`（LocationManager test provider、可编排 1Hz 注入、`feed.ndjson` 带 `source:"sim-location"` 与 `feed-status.json`、前台服务 + 有界 PARTIAL_WAKE_LOCK）、`RoutePlayer`（3–6 min/km 速度、loop/out-back 弯道折返、停留、3–15m 慢漂移）。不访问被测 App 存储、轨迹或网络。 |
| `client/tests/e2e/sim-device/*.ts` | `cdp.ts`（ADB/WebView socket 按 PID 连接，`noDefaults` 兼容 WebView CDP）、`device-input.ts`（媒体脚本注入、JPEG/二维码夹具、定位源注入/重定位/日志读取）、`device-actor.ts`（真实页面操作：设置地址、扫码/手输报名、队员登录/注销、起表、拍照确认、真实 3s 长按停表/弃权、接管领用、纸图训练）、`device-observer.ts`（公开 API 前置、只读 SQLite、桥接读数、证据收集）、`device-scenarios.ts`（D01–D06）、`device-runner.ts`（单场景结果 `result.json`/`tests.json`）。 |
| `client/android/app/src/androidTest/java/com/orienteering/app/SimTrackServiceTest.java` | simDebug instrumentation（`testBuildType "simDebug"`，包 `com.orienteering.app.sim.test`）：设备端分段发布与旧段字节保护、停止记录往返、不可见 Activity 启动门禁、SIM App 无 mock appop 时禁止自注册 test provider。 |

## 硬件输入边界

- **定位注入**：仅独立 `com.orienteering.sim.location` 调用 LocationManager `addTestProvider`/`setTestProviderLocation`；SIM App 不持有 `mock_location` appop。测试驱动只通过控制 Intent 下发路线配置并读取其独立日志，不写被测 App 轨迹或令牌。控制点走位使用同一 feed 进程内重定位（不摘除 provider，避免监听丢失）。
- **扫码**：从服务端下载实际 `join_qr.png` 作为 `window.simMedia.qr`，驱动经 CDP 注入 simDebug 媒体脚本，页面真实 `getUserMedia + ZXing` 解码并核对赛事码；接管码走真实设置页手动输入。
- **拍照**：PIL 渲染 A7/T4 控制点照片为 JPEG data URL，走真实 `Camera.getPhoto` 调用路径、持久化到 `Directory.Data` 与上传队列；GPS 通过真实位置注入使服务端判分。未伪造成绩、令牌或服务端响应。
- **自动化前置**：赛事/报名档案/赛道/发布/关赛/训练开关/裁判取回码由公开 HTTP API 建立；D02 将设备已录制的旧段用 App 自身存储的真实 run token 经公开轨迹接口物化为“失联前已上传段”（同 SIM-PC S03 前置），所有设备动作均由 CDP UI 完成。

## 场景与映射

| 场景 | 断言 | 主要动作与独立核对 |
| --- | --- | --- |
| D01 双机同赛 | F01 F02 M03 M04 M05 | A 队员模式（真实扫码报名、前台服务、通知、轨迹）与 B 轻量模式（零连续服务）同赛，两控制点拍照确认、3s 长按停表上传；DB 核对混排徽章/组别快照/两张有效成绩、A 轨迹段上传而 B 零轨迹零服务。 |
| D02 失联接管与隔离 | M08 M09 M12 M13 M14 | A 报名后断网起表打卡；旧段经公开接口物化；裁判签一次性码；B 领用同身份续跑并上传新段；A 回网旧凭证失效不再上传；DB 核对单一 run、身份/组别/模式、轮换 token、仅 B 尝试、旧/新两段不同设备前缀可辨断档；另验证返主页保留凭证、主动注销、本人历史重登可见与异账号隔离。 |
| D03 三阶段断网与退赛补发 | F07 F08 F09 F21 M10 M11 | 起表断网→回网补起表；赛中失联离线打卡+停表→回网补图补轨迹；终点断网停表→回网补传；退赛断网长按弃权→回网自动补发 ABANDONED。断网以 airplane/wlan/Active default network 与 curl 健康检查失败证明，配合服务端收件断言；全程 `adb reverse` 为空。 |
| D04 锁屏长跑 | F04 F05 F06 | 双机同时起表建点后 `dumpsys battery unplug` + `KEYCODE_SLEEP`，锁屏 Quick 120s / Release 1800s；中点仅 ADB 取证不唤醒 UI；醒后唤醒并 `showWhenLocked` 启动器保持锁屏完成 3s 长按停表上传；原先停止前快照原生轨迹文件，用 `track_coverage.py` 按每机独立分母计算 95% 窗口/采样、30s 最长缺失与 99% 注入完整率。 |
| D05 强杀/划掉重开 | F10 F11 F12 F20 | 记录 PID 与旧段完整内容哈希；`am force-stop` 确认 PID 消失再冷启恢复同场，新段追加，旧段字节不变；尝试 `am task remove` 最近任务划掉重开；停表上传后 DB 核对多段合并/有序；以 `check_pending_settlement` 核对无遗留 `.ndjson.active` 且 `TRACK_UNPUBLISHED_PENDING` 不长期挂起。 |
| D06 纸图训练与权限 | F03 F13 F14 F15 F16 F17 | 结束并开放复用的赛事上，撤相机权限完成纸图训练（零地图请求、零相机/扫码调用/原片、零 OCR 尝试）；核对训练有效、轨迹上传、正式赛事 state_version 与底图不变；验证客户端 mock GPS 配置在正式构建被拒；撤定位/通知校验原生门禁 COARSE_ONLY/NOTIFICATION 拒绝与恢复；录制中撤定位导致进程终止后重新授权冷启自动新开段恢复且旧段不变。 |

## 已知边界与现场验证结论（2026-12-19 R1）

- 本机实操（外部 `SIM_DIR`，临时使用主机已放行端口 18510；正式脚本端口 18663 需主机防火墙允许入站 TCP 18663，脚本会以 LAN 可达性检查在阻塞时返回 BLOCKED_ENV，不自动修改防火墙）：
  - D01 PASS（5/5，44.3s）：双机真实扫码/拍照/长按停表/上传；GPS 与 OCR/判分、轨迹/轻量服务隔离全部通过。
  - D02 PASS（5/5，67.3s）：断网起表、取回码领用、同身份续跑、旧凭证失效、旧/新段断档与缓存隔离通过。
  - D03 PASS（6/6，90.5s）：起表/赛中/终点三处断网与离线弃权自动补发全部通过。
  - D04 Quick：设备 B 注入完整（123/122s）；**设备 A（小米 17 Ultra / HyperOS 3 / Android 17）在息屏后约 3–10 秒被系统 Greeze/PolicyMaker 以 `screen_off/tobg/from system` 冻结**（即使前台服务 + 高优先级通知 + 有界 PARTIAL_WAKE_LOCK 仍被 `freezeUid SUCCESS: uid=... reason=screen_off`，WakeLock 被系统置 DISABLED），注入与录迹同时中断；严格遵循“禁止加入省电白名单/绕过系统限制”，未做任何白名单或系统冻结策略修改，覆盖分析将如实失败阻断。设备 B（小米 12 Ultra / Android 15）同等条件下未冻结。此项需负责人裁决（设备锁屏/省电策略或产品层方案），不得由仿真脚本绕过。
  - D05 Quick：强杀、冷启恢复同场与新段追加通过；停表后客户端把旧 `.ndjson.active` 识别为 `TRACK_UNPUBLISHED_PENDING` 残片而不封存上传（服务端只收到 1 段），`check_pending_settlement` 如实失败。按方案“不得替应用发布 .ndjson.active，TRACK_UNPUBLISHED_PENDING 长期未收口须失败”，这是需要修复审批/负责人裁决的产品问题，仿真脚本未代修。
  - D06 PASS（6/6，64.8s）：撤相机纸图训练有效（2 个打卡点、轨迹已上传、零地图请求/相机/扫码/OCR/原片）、训练资格与正式物理隔离、客户端 mock 配置拒绝、粗略定位/通知撤权原生门禁拒绝与恢复、录制中撤定位进程终止后重新授权冷启自动新段恢复且旧段字节不变均通过（驱动已修正结果页等待、`training_runs.finished_received_at` 查询、权限恢复重试与录制启动等待）。
- 安全锁：两台测试机无安全凭证（`locksettings verify` 无凭据通过），`wm dismiss-keyguard` 可恢复；脚本严禁修改安全锁、root、清正式包、改相册或加入省电白名单。
- CDP 使用 Playwright `connectOverCDP(..., { noDefaults: true })` 以兼容 Android WebView（避免 Browser 级默认覆盖）。
- 本地面板报告仅代表 Quick 本地仿真；Release 1800s 与正式放行由 SIM-GATE 统一汇总判定。

## 命令

```powershell
# 正式运行（要求 clean 提交；克隆到外部 runtime 并构建）
powershell -ExecutionPolicy Bypass -File scripts/run_sim_device.ps1 -Scenario D01,D02,D03 -Mode Quick
powershell -ExecutionPolicy Bypass -File scripts/run_sim_device.ps1 -Scenario D04 -Mode Release
# 预检
powershell -ExecutionPolicy Bypass -File scripts/sim-device/preflight.ps1 -SimDir <外部目录>
# 轨迹覆盖单测
python scripts/sim-device/test_track_coverage.py
```

退出码：0 全部 PASS；1 存在 NEEDS_FIX；2 BLOCKED_ENV（设备/安装/权限/防火墙等）；3 证据不完整；4 恢复失败。
