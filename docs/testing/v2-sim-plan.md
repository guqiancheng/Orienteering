# V2-SIM 无人值守功能验收立项书

> **2026-12-20 负责人裁决，待实现**：正式验收按同一候选、同一正式批次逐项执行并独立验证，不再要求完整 Release 套件或失败后整套重跑；双端业务一端可用非真机，两台不同真机可分时完成锁屏与跨真机接管。生效设计与边界见 [分时验收改造方案](v2-staged-acceptance-plan.md)；现有执行器与汇总器尚未支持，改造并独立检验通过前不得以分阶段结果正式签收。下文双机同时在线及单次运行描述现有实现或历史记录，冲突时裁决以新方案为准。

2026-12-19 冻结。设计基准 master `23dbfaf46468c6f7293eb204ef993b737c9f92c7`。既有 [G01–G31](v2-gates.md) 在 82fc8b3 通过 666/666。保留历史结果，签发时重新实测候选提交。本文规定验收条件，不是通过记录。

## 执行批次与约束

1. SIM-PC 与 SIM-DEVICE 各自独立开发。负责人指定同一代办会话执行，原主控暂停，持有人不变。PC 独占角色操作层，设备任务独占两台手机、驱动及设备适配。开发、独立检验和批准合入遵循 [协作规则](../../AGENTS.md)。两个任务均检验通过且实际合入后才启动 SIM-GATE。
2. 开发、检验先读任务表、PLAYBOOK、TECH_PLAN §6、[设计 §7](../design-proposals/history-and-member-mode.md)、管理员和选手指南。复用 test_race_flow.ps1、test_race_flow.py 的多端接力和 Y4M、race-flow.browser.mjs、admin-flow.spec.ts 的 UI 操作、G31 的 fixtures 与分析台断言、G27 重型并发、Android TrackRecorderService 及其单测。
3. 从固定提交建立临时本地 clone（--no-hardlinks，detached HEAD），校验提交，使用 uv sync --frozen 与 pnpm install --frozen-lockfile --prefer-offline。不得复制 node_modules 联接。每场隔离密钥、数据库、数据目录、端口、代理、浏览器和下载目录。禁止全局 DATABASE_URL 覆盖 L0 迁移用例。重型构建与性能测试错峰。主目录和开发树不得残留任何新产物。
4. 仿真只提供合法前置条件和硬件输入。禁用笛卡尔积、Fuzz、极端连点、瞬移、畸形存储、底层文件竞态、伪造成功响应、改写成绩、令牌、业务 Store 或封存结果。保留真实操作和自然异常，用 UI、请求与独立服务端或设备证据交叉核验。业务 retries=0，只允许有界且留痕的基础设施连接重试。按状态等待，真实长按 3 秒并验证提前松开取消，禁止固定延时猜测成功或全局改钟。72h、7 天、6h 边界沿用 L0。
5. 同一 run_id、commit、mode、scenario、assertion_ids，记录 status、passed、failed、skipped、duration_s、evidence 和失败步骤。日志脱敏 PIN、取回码、令牌及密钥，原始 trace、数据库限本地保管。任一产品问题据实阻断，单独走修复审批。仅按下列文件清单写入，禁改生产业务、共享契约、任务表和清单外依赖，新增路径须先裁决。

## L1 · SIM-PC

真实 FastAPI + Alembic + SQLite，dist-web 和 dist-mobile。W 教练、R 移动裁判、A 队员、B 备用、C 散客使用独立 BrowserContext、存储及网络。真实 UI 完成被验收动作。PC 无需手机，热缓存目标 3–5 分钟。各故事可独立重建。

- S01 从 Excel UTF-8 BOM CSV 文件导入含空格、重复、已有编号和错误口令的名单，逐行核对。用素材库 IMAGE 绑定路线、出图、发布。把实际二维码转成虚拟视频，真实解码。裁判 PIN 输错后重试。队员与轻量独立报名，核对身份、组别快照、号码、徽章与同榜，选手不下载地图。
- S02 在未关赛时验证返主页仍可确认或申诉，另一记录主动注销后重登不恢复操作权。历史仅同服务器本人重登可见，轻量、异账号和异服均隔离。比赛中断网长按退赛，冷开不复活，回网自动出队，仅一次有效转换。VERIFYING 离开不误发 exit。
- S03 A 起表后失联，裁判签发一次性码，B 经设置页领用、续跑。run_id、参赛号、姓名、组别和模式保持，旧凭证失效停传。保留服务端已有段，未传照片和轨迹不虚构迁移，新段追加，断档可辨，无重复报名计分。
- S04 自然偏差、模糊原片与跨启动计时事实触发核验和申诉。选手提交、裁判查看 TrackReferenceCard 段数/点数/提示，读取不改变判分。验证阻断、裁决、核时、有效成绩、正常关赛。按独立事实核对全员、点位通过率、补拍缺件及分段样本。
- S05 接收真实 Download，标准 CSV 解析 BOM、列、行、中文引号逗号、公式起始转义。两版战报检 PNG 魔数、尺寸、像素上限、完整解码、非空和热力区域差异。UI 清理后核对原片、逐点定位和计数，刷新验证幂等。底图、素材、其他赛事、产物哈希不变且可读，成绩和长期轨迹完好。
- S06 Web 关开复用，队员准备、纸图顺序打卡、精度下降补打、停表、回网上传与历史。零地图下载、相机、OCR、原片。正常传感器回放与明确 mock 被拒分开验证，不修改提交标记。正式榜、人数、容量和 state_version 不变。使用本轮数据切换教练正式赛与训练，验证热力、已知控制点投影、按需加载完整段、切换清空、播放暂停重置和断档。

## L2 · SIM-DEVICE

ADB 自动匹配小米 17 Ultra 和 12 Ultra，设备身份见主控台记录。自动安装独立 com.orienteering.app.sim，保留正式包和数据。独立 com.orienteering.sim.location 驱动 LocationManager。Playwright 通过目标 PID 的 WebView CDP 操作。仅 simDebug 可提供真实扫码组件的原始帧、相机采集返回的 JPEG 和标明来源的定位读数，保留原权限、解码、落盘、重拍、核验及服务。禁止 root、绕过安全锁、清正式包、改相册、加入省电白名单、开放通用执行入口。首次信任和自动安装等是预检条件，禁止等待人工点击。

- D01 不同真机同赛报名、起表、打卡、停表并上传。A 队员有真实服务、通知、文件及上传，B 轻量无连续服务、上传及历史。两端核对混排徽章和成绩。
- D02 A 失联，裁判签码，B 接管续跑，A 回网失效。核对身份、旧段、新段和断档。另场验证返主页、主动注销、本人缓存及异账号隔离。
- D03 报名后起表、赛中、终点分别失联，离线打卡和停表，回网补图补轨迹，冻结成绩；另场退赛自动补发。业务经真实 LAN，禁用 adb reverse，系统状态、请求失败与服务端收件共同证明断网。
- D04 双队员同时起表。服务写点后 battery unplug、息屏锁屏，系统状态取证，不通过 UI 轮询唤醒。Quick 120s，Release 连续 300s。每秒一路，3–6 min/km，3–15m 缓变漂移、弯道、停留、折返。独立记录注入源并在锁屏前及每 30 秒通过 ADB 只读保留原生文件快照，核对同一设备/赛事的已上传段与封存清单；有原生身份锚点且摘要一致的服务端段可补充，重建单调时间仅具毫秒精度，边界模糊项保守排除，身份、清单或完整性无法核对则阻断。按设备单调时间和路线匹配去重，排除窗口外样本。每机有效 5s 窗 ≥57/60，独立采样 ≥285/300，最长缺失 ≤30s，注入完整率 ≥99%。不得缩短分母或双机平均，注入或连接中断阻断。结束后正常停表上传。
- D05 记录 PID、旧段名及完整行摘要，force-stop 后确认 PID 消失再冷启，恢复同场并新增段，不强求 bootId 变化。核实旧段未截断，正常封存、上传、合并、排序及断档。另行从最近任务划掉重开。不得替应用发布 .ndjson.active，TRACK_UNPUBLISHED_PENDING 长期未收口须失败。
- D06 撤相机权限完成 S06 纸图训练，零相机申请和调用、OCR、原片及地图下载。保留 mock 拒绝。独立验证仅粗略定位、通知撤权、录制中撤定位及自动恢复，查 UI、原生状态和文件。
- 每次先保存状态，finally 恢复电池、网络、位置、测试授权、转发、服务及测试数据。断连写恢复清单，下次优先处理。恢复未完成阻断。仿真不能证明户外 GNSS、光学对焦和真实续航，无须另设人工功能闸门。

## SIM-GATE · 统一放行

拟建 scripts/run_v2_acceptance.ps1，PC 运行 S01–06，DeviceQuick 快速双机，Diagnostic -Scenario D05 聚焦，只有 Release 可签收。依次预检、隔离、L0、L1、L2、正式构建审计、恢复、完整性复核。预检版本和 clean，G27/G28 单独运行不争资源。

- R01 设置 CAP_RELEASE=1 后依次 build:mobile、cap sync android、assembleRelease。审计 APK 的 applicationId、非调试、HTTPS、明文及混合内容策略，无测试类、资源、插件、权限及导出组件。
- R02 对批准基线核对权限、导出组件、插件、依赖和资产。仅允许明确差异，排除签名时间戳噪声。
- R03 绑定完整提交、版本号、工具链、实际 APK SHA-256、签名验证及报告摘要。无签名材料仅诊断。
- reports 下生成 acceptance.md、acceptance.json、coverage.json、release-audit.json、evidence.sha256。列出各项数量、耗时、阈值、设备身份和指标、G27–29、证据、告警、恢复、三 Gate 判定和 release_eligible。失败留截图、trace、脱敏请求、服务端和设备日志、电源、进程、轨迹、下载与恢复证据。
- 强制清单 G01–31、S01–06、D01–06、R01–03 及下表每一项。拒绝缺项、重复、空断言、旧报告、提交不符、失败、跳过、pending、todo、单设备及不足时长。退出 0 PASS、1 NEEDS_FIX、2 BLOCKED_ENV、3 INVALID_EVIDENCE、4 RESTORE_FAILED。非正式模式 release_eligible 始终为 false。
- GATE-V2.0 需对应 AUTO 集及 S01/S04/S05、全部 W。GATE-V2.1 需对应 AUTO 集及 S01–04/D01–03、全部 M。GATE-V2.2-FIELD 需全套、全部 F 与正式资格。按证据签收，发布另按授权。

## 冻结验收映射

|编号|要求|原门禁|仿真|
|---|---|---|---|
|W01|全员成绩单|G03/G25/G31|S01/S04|
|W02|双模式筛选|G03/G31|S04|
|W03|点位统计|G25|S04|
|W04|分段统计|G25|S04|
|W05|CSV真实下载|G22|S05|
|W06|CSV公式防注入|G22|S05|
|W07|PNG长图|G26|S05|
|W08|热力缩略图|G26|S05|
|W09|UI清理原片|G19/G30|S05|
|W10|底图与素材保护|G19/G30|S05|
|W11|成绩与轨迹保护|G19/G25|S05|
|W12|清理幂等与跨赛隔离|G19/G30|S05|
|M01|Excel名单导入|G31|S01|
|M02|登录及错误PIN|G05/G21|S01|
|M03|双机同场|G03/G27|S01/D01|
|M04|混排和徽章|G03/G31|S01/D01|
|M05|轻量隔离|G04|D01|
|M06|身份与组别快照|G03|S01|
|M07|返主页保留凭证|G05/G10|S02|
|M08|主动注销|G05/G10|S02/D02|
|M09|缓存隔离|G05|S02|
|M10|断网退赛|G07–G09|S02/D03|
|M11|回网补发|G08/G09|S02/D03|
|M12|签发取回码|G11/G20|S03|
|M13|跨真机接管|G11|S03/D02|
|M14|旧机失效新机续录|G11/G18|D02|
|M15|轨迹参考、申诉、核时和关赛|G07/G20/G25|S04|
|F01|两台国产机识别及安装|G17/G18|D01|
|F02|前台服务实际启动|G17|D01/D04|
|F03|权限撤回及恢复|G17|D06|
|F04|未充电息屏|—|D04|
|F05|连续驻留300秒|—|D04|
|F06|双机各自覆盖率≥95%|—|D04|
|F07|起点断网|G06/G09|D03|
|F08|赛中断网|G08/G23|S02/D03|
|F09|终点断网|G12/G23|D03|
|F10|强杀和冷启动|G18|D05|
|F11|旧段保护、新段追加及合并|G11/G18|D05|
|F12|划掉重开|G06/G17|D05|
|F13|训练资格|G13/G31|S06|
|F14|纯纸质图|G16|S06/D06|
|F15|零相机、OCR和原片|G16|D06|
|F16|训练成绩及上传|G13–G15|S06/D06|
|F17|训练物理隔离|G15/G27|S06|
|F18|教练热力图|G28/G31|S06|
|F19|IMAGE配准叠图|G24/G31|S06|
|F20|分段懒加载、回放及断档|G11/G31|S06/D02/D05|
|F21|迟到补传和冻结成绩|G12/G27|D03|

## 文件授权

### SIM-PC

- scripts/run_sim_pc.ps1
- client/tests/e2e/sim-pc/playwright.config.ts
- client/tests/e2e/sim-pc/actors.ts
- client/tests/e2e/sim-pc/browser-device.ts
- client/tests/e2e/sim-pc/observations.ts
- client/tests/e2e/sim-pc/downloads.ts
- client/tests/e2e/sim-pc/scenario-data.ts
- client/tests/e2e/sim-pc/s01-club.spec.ts
- client/tests/e2e/sim-pc/s02-exit.spec.ts
- client/tests/e2e/sim-pc/s03-takeover.spec.ts
- client/tests/e2e/sim-pc/s04-review.spec.ts
- client/tests/e2e/sim-pc/s05-history.spec.ts
- client/tests/e2e/sim-pc/s06-training.spec.ts
- server/tests/heavy/sim_pc/__init__.py
- server/tests/heavy/sim_pc/coordinator.py
- server/tests/heavy/sim_pc/fixtures.py
- server/tests/heavy/sim_pc/evidence.py
- server/tests/heavy/sim_pc/test_sim_pc.py
- docs/testing/v2-sim-pc.md

### SIM-DEVICE

- scripts/run_sim_device.ps1
- scripts/sim-device/adb.ps1
- scripts/sim-device/preflight.ps1
- scripts/sim-device/network.ps1
- scripts/sim-device/power.ps1
- scripts/sim-device/restoration.ps1
- scripts/sim-device/evidence.ps1
- scripts/sim-device/track_coverage.py
- scripts/sim-device/test_track_coverage.py
- client/tests/e2e/sim-device/cdp.ts
- client/tests/e2e/sim-device/device-actor.ts
- client/tests/e2e/sim-device/device-input.ts
- client/tests/e2e/sim-device/device-observer.ts
- client/tests/e2e/sim-device/device-scenarios.ts
- client/tests/e2e/sim-device/device-runner.ts
- client/android/app/build.gradle（仅 simDebug 独立包及测试配置，禁改签名、正式依赖和版本）
- client/android/app/src/simDebug/AndroidManifest.xml
- client/android/app/src/simDebug/java/com/orienteering/app/sim/SimInputBridge.java
- client/android/app/src/simDebug/java/com/orienteering/app/sim/SimInputInstaller.java
- client/android/app/src/simDebug/assets/sim/media-input.js
- client/android/app/src/androidTest/java/com/orienteering/app/SimTrackServiceTest.java
- tools/sim-location/settings.gradle
- tools/sim-location/build.gradle
- tools/sim-location/app/build.gradle
- tools/sim-location/app/src/main/AndroidManifest.xml
- tools/sim-location/app/src/main/java/com/orienteering/sim/location/LocationFeedService.java
- tools/sim-location/app/src/main/java/com/orienteering/sim/location/RoutePlayer.java
- tools/sim-location/app/src/main/java/com/orienteering/sim/location/FeedController.java
- docs/testing/v2-sim-device.md

### SIM-GATE

- scripts/run_v2_acceptance.ps1
- scripts/sim-gate/workspace.ps1
- scripts/sim-gate/manifest.json
- scripts/sim-gate/report.py
- scripts/sim-gate/release_audit.py
- scripts/sim-gate/test_report.py
- scripts/sim-gate/test_release_audit.py
- scripts/run_pre_device_gates.ps1（仅 G17/G18 说明、隔离兼容与报告接口）
- scripts/run_sim_pc.ps1（仅调度及报告）
- scripts/run_sim_device.ps1（仅调度及报告）
- client/tests/e2e/sim-device/device-actor.ts（仅接入共享角色操作）
- docs/testing/v2-gates.md
- docs/testing/v2-simulation-acceptance.md
- docs/design-proposals/history-and-member-mode.md（仅 §7）
- docs/TECH_PLAN.md（仅自动化验收及设备替代）
- README.md（仅测试及放行）
