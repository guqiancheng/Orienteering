# V2 分项验收技术探针与断言覆盖映射（R1）

状态：独立工作树 `V2-STAGED-ACCEPTANCE` R1 探针记录，**不是正式验收签收结果**，不代表任何 Gate 通过。工具实现与裁决依据见 [分时验收改造方案](v2-staged-acceptance-plan.md)、[统一验收](v2-simulation-acceptance.md)、[SIM-DEVICE](v2-sim-device.md)、[SIM-PC](v2-sim-pc.md) 与 [GATES](v2-gates.md)。记录日期：2026-12-20；工具版本：`v2-staged-acceptance-r1`；工作树基准提交：`06ea4de4635bc906136c9e4c965af011ac07dd8b`。

## 1. 只读探针命令与实测结果

探针由 `scripts/sim-gate/staged.py probe`（经 `scripts/run_v2_acceptance.ps1 -Action Probe`）执行，只读检查 ADB/模拟器/AVD/加速/设备属性、阶段端口与旧证据根，不启动模拟器、不安装 APK、不切换网络、不修改设备或仓库外旧证据。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action Probe -Scope all -RuntimeDir <仓库外新目录>
```

本次实际运行结果（退出码 `2`，探针状态 `BLOCKED_ENV`）：

| 能力/检查 | 状态 | 实测证据 |
| --- | --- | --- |
| 真机现场 `real_device` | **BLOCKED_ENV** | 在线真机仅角色 B：`ca3b0b06`（`2203121C/thor`，Xiaomi 12 Ultra，Android 15 / SDK 35），`power_readable=true`、`keyguard_readable=true`、`mWakefulness=Awake`、`showing=false`；角色 A（Xiaomi 17 Ultra，`25128PNA1C/nezha`）在线数 0，双真机现场无法成立；双机分时 D04 与 A→B→A 真机链必须如实阻断 |
| Android 模拟器能力 `android_emulator` | **PASS**（仅静态能力） | `emulator.exe` 存在，AVD `Medium_Phone_API_37.0`，`accel_ok=true`（WHPX 10.0.26300 usable）；探针不启动模拟器，阶段运行时仍需实际启动、设备属性标记与独立取证 |
| PC 替代 `web_browser` | **BLOCKED_ENV** | 需逐项批准且当前未探测，不视为可用 |
| 阶段端口 | 全部空闲 | 18663、15663、18543、15543 均 `free=true`；探针不监听、不占用 |
| 旧证据根保留 | 未修改 | `C:/Users/Administrator/.codex/tmp/orienteering-sim` 存在，目录 `acceptance`、`device`、`pc`、`probes`、`reconstruction` 原样保留 |
| 旧报告只读兼容 | 已验证（轻量冒烟） | `run_v2_acceptance.ps1 -Action Legacy -LegacyRunDir <历史根>` 仅解析、零写入，`formal_batch=false`、`release_eligible=false`，历史结论仅记入 `legacy_release_eligible` |

本次探针原始输出保存在仓库外 `C:/Users/Administrator/.codex/tmp/orienteering-sim/probes/v2-staged-r1/probe.json`（SHA-256 `6c8f5c8310c9b93d16809fae273d68b0160c64e0a0a6e65aaef34fd371b2527e`），不提交入库；`formal_signoff=false`。

### 1.1 Android 模拟器聚焦诊断（非正式）

为验证模拟器除静态能力外可真实启动，另做一次只读/不持久化诊断（`-read-only -no-snapshot -no-window -no-audio -no-boot-anim -port 5556`），仅查询启动属性与 WebView，不运行业务、不写入任何被测状态、不启动正式验收；退出前关闭模拟器并复核 ADB 仅剩原真机 B。

- 启动成功：`emulator-5556` `sys.boot_completed=1`；型号 `sdk_gphone64_x86_64`，Android 17 / SDK 37；`ro.kernel.qemu=1`、`ro.boot.qemu=1`、`ro.build.characteristics=emulator`（可被预检与驱动分类为 `android_emulator`，不得冒充真机）；WebView `com.google.android.webview 145.0.7632.218`；电池 `AC powered: true`。
- 收尾：`adb emu kill` 后进程与端口释放，`adb devices` 仅余 `ca3b0b06`。
- 证据文件位于仓库外同目录：`emulator-boot-diagnostic.json`（SHA-256 `1c7a03e1483b81f053d354ae402ee5612f0e93dbd40abd245a810a37dde80b81`）与启动日志。
- 边界：该诊断仅证明 AVD 可启动且具备移动 WebView；**不证明**厂商电源/原生前台服务/通知/系统定位行为，也不替代正式阶段 D01/D02 双端真实业务与阶段时标记。模拟器不可用或标记不一致时预检/汇总必须阻断，不得以写业务状态、改时钟、跳断言或降阈值替代。

## 2. 跨阶段真实现场可行性结论

> R2 实现同步（非新增实测）：探针真机检查改为按当前在线的 A/B 角色逐个校验身份（重复角色或同 serial 仍阻断）。
>
> R3 实现同步（非新增实测）：探针已拆分 `static_checks`（工具/AVD/加速/在线单角色电源与锁屏/端口）与 `business_feasibility`（模拟器真实客户端扫码/定位/接管/隔离与跨阶段 A→B→A 不同时在线真实现场证据）。仅通过静态检查且缺少同候选可追溯业务探针证据时，`android_emulator` 与 `real_device` 一律维持 `BLOCKED_ENV`，`_probe_capability` 亦拒绝仅静态或跨提交的探针放行；上表 R1 中模拟器 `PASS（仅静态能力）` 仅保留为当时历史输出。

- **当前阻断**：R1 实测时角色 A 未在线，旧探针无法完成双真机配对，`real_device=BLOCKED_ENV`，因此正式批次 `release_eligible` 必为 `false`；双机分时仍需按阶段连接对应真机并由批次身份校验，不得以模拟器或旧报告替代真机现场观察。
- 在线设备 B 的电源、锁屏窗口与基础 shell 读数可读取，满足既有取证入口前提；但双机恢复能力、跨阶段 A/B 设备锁与基线恢复在仅单机在线时无法实测，恢复验证保持待现场条件具备后执行。
- 探针只读、未修改设备/网络/正式包数据；旧运行目录与历史 Quick/Diagnostic/单场景/跨提交报告全部保留，只能只读追溯，不得拼接为新批次正式通过。

## 3. 逐断言覆盖映射与证据来源

强制清单固定为 G01–G31、S01–S06、D01–D06、R01–R03（共 46 项，同一批次预声明）及 W01–W12、M01–M15、F01–F21 全部断言；阈值与断言集合以 `scripts/sim-gate/manifest.json` 为唯一基线。

| 断言 | 覆盖项 | 独立证据来源 |
| --- | --- | --- |
| W01 | S01、S04 | SIM-PC 故事 `checks.json`/`tests.json` + 独立 Python 证据脚本（DB/下载字节/公开 API） |
| W02–W04 | S04 | 同上（模糊原片/重拍、申诉、跨开机核时、关赛阻断） |
| W05–W12 | S05 | 同上（下载 CSV/战报 PNG 字节、清理前后媒体/地图差异） |
| M01、M02、M06 | S01 | SIM-PC 故事证据（BOM 导入、落点绑定出图、OCR/同榜徽章） |
| M03、M04 | S01、D01 | SIM-PC + SIM-DEVICE 双端真实流程（服务通知、原生轨迹、成绩/榜单/历史混排） |
| M05 | D01 | SIM-DEVICE 轻量模式零轨迹/零连续服务与 DB 核对 |
| M07 | S02 | SIM-PC 故事证据（返主页继续确认） |
| M08、M09 | S02、D02（双端业务 + 链阶段 A2） | SIM-PC + SIM-DEVICE：返主页保留/注销清理/本人历史可见/异账号隔离；链证据 `evidence/chain/A2/result.json` 与 DB |
| M10、M11 | S02、D03 | SIM-PC + SIM-DEVICE：退赛补发、三阶段断网与离线退赛 |
| M12 | S03、D02（双端业务 + 链阶段 A1） | SIM-PC + SIM-DEVICE：一次性取回码签发与真实旧尝试持久化；`evidence/chain/A1/result.json` |
| M13 | S03、D02（双端业务 + 链阶段 B） | SIM-PC + SIM-DEVICE：领用同身份续跑/新段/尝试归属；`evidence/chain/B/result.json`、DB 段与尝试 |
| M14 | D02（双端业务 + 链阶段 A2） | SIM-DEVICE：旧 run token 401/停传、token 轮换、旧段不变与新段断档；`evidence/chain/A2/result.json`、DB 段清单 |
| M15 | S04 | SIM-PC 故事证据（申诉/核时/关赛/历史筛选） |
| F01、F02 | D01 | SIM-DEVICE 真机身份/安装/服务通知/原生文件与轻量隔离（两台真机分时识别和安装，双端业务允许一端显式标记非真机） |
| F03、F15 | D06 | SIM-DEVICE 纸图训练零媒体与正式赛隔离、权限撤回/恢复、逻辑门禁 |
| F04、F05、F06 | D04（每机分阶段） | 每台真机独立 `evidence/device-<A|B>/result.json`、`lock-proof.json`、`native-snapshot.ndjson`、`injection.ndjson`、`server-segments.json`、`device-run.json` 与 `coverage_<role>`；固定分母 300s/300 样本/60 窗，各机 ≥285 样本、≥57 窗、≥95%、≥99%、≤30s |
| F07–F09、F21 | D03 | SIM-DEVICE 三阶段断网/回网、服务端收件与迟到轨迹冻结成绩证据 |
| F08 | S02 | SIM-PC 轻量无效成绩返主页/申诉与退赛 |
| F10–F12、F20 | D05 | SIM-DEVICE 强杀/冷启/最近任务、旧段保护、新段追加、封存与回放、`settlement.json` |
| F13、F14、F16、F17 | S06、D06 | SIM-PC + SIM-DEVICE 训练/权限/媒体计数/恢复核对 |
| F18、F19 | S06 | SIM-PC 训练分析与轨迹回放证据 |
| F20 | S06 | SIM-PC 断网回传/训练结果证据 |

| 项层 | 执行与归档 | 证据来源 |
| --- | --- | --- |
| G01–G31 | 每项独立 `RunItem`，在候选 commit 隔离 clone 运行 `run_pre_device_gates.ps1 -Gates <单项>` | `stages/<id>/evidence/pre-device-gates-report.json`（必须恰含本项单 Gate，复用 `report.py` 单 Gate 判定与既有性能/契约阈值） |
| S01–S06 | 每故事独立 `RunItem`，`run_sim_pc.ps1 -Scenario S01 -Commit <commit>` | `evidence/pc.json`、`evidence/pc-run.json`、`evidence/<Sxx>/checks.json` 与 `tests.json`、故事数据库/下载字节；仅本故事进入阶段包 |
| D01、D03、D05、D06 | 单阶段 `RunItem`（单任务绑定同一固定测试构建） | `evidence/result.json`、`evidence/device-run.json`；端点类型/硬件标记与场景真实本地证据，D03/D05/D06 仅真机 |
| D02 | 双端业务独立证据 + 同批次链阶段 `A1 → B → A2`（可跨调用暂停/续跑） | `evidence/result.json`（全 5 断言双端业务，允许一端显式非真机标记）、`evidence/chain/{A1,B,A2}/result.json`（同一 `run_id`/`chain_id`/状态摘要连续，链阶段仅真实且 A/B 为不同真机）、`pending-state.json`、`device-run.json` |
| D04 | 每真机独立阶段部件 `A`/`B`（同批次同一 stage，分时非重叠），单机锁 + 恢复 | 上述 F04–F06 每机独立证据包与 `device-run.json`；两机须不同真机、serial 不同、窗口不重叠、各自固定分母，不平均不补造 |
| R01–R03 | 每项独立 `RunItem`，对批次固定正式 APK 独立调用 `release_audit.py` | `evidence/release-audit.json`、阶段内归档正式 APK、签名证书/绑定摘要与既有隔离策略；同一批次跨 R 需一致绑定 |

D02 断言分配：双端业务固定 `M08 M09 M12 M13 M14`；链阶段 `A1=M12`、`B=M13`、`A2=M08 M09 M14`，三阶段合并恰为全部 5 断言且无重复。D04 每个设备部件结果各自携带 `F04 F05 F06` 三断言与独立覆盖指标，汇总按 `(item, assertion)` 唯一采纳并校验两机身份、时序和各自阈值。

非真机边界：`real_device` 用于全部设备项；`android_emulator` 仅允许 D01/D02 双端业务且最多一端（含 `endpoint_type`、`is_emulator` 与硬件标记一致性校验）；`web_browser` 仅 D01/D02 且需批次逐项批准与探针能力；D02 链阶段、D03–D06 仅真机。使用任一非真机能力要求批次探针状态与对应能力 `PASS` 且探针文件哈希防篡改；非真机不得冒充真机或伪造业务响应，不证明厂商电源/原生服务/通知/系统定位行为。

## 4. 独立性与阻断规则（实现核对入口）

- 批次声明与阶段冻结：`scripts/sim-gate/staged.py`；每个阶段证据不可覆盖，写 `manifest.sha256` 并在批次账本记录 `stage.json` 哈希；汇总重算全部文件/清单哈希，缺失、多余、篡改、未登记阶段均阻断。
- 绑定：阶段与批次候选完整 commit、工具版本、manifest 哈希、固定测试 APK（`sim_debug_apk_sha256`/`location_apk_sha256`）、固定正式 APK（`apk_sha256`/签名证书/`signature_verified`/`binding_digest`）一致；混提交/混构建/签名失败均阻断。
- 重测与重复采纳：仅失败或无效项可创建下一 attempt，保留全部历史失败记录与 `retest_of`；已 PASS 项再次执行或出现多个 PASS 均拒绝并阻断汇总。
- 暂停/续跑/锁/恢复：批次暂停与恢复需 identity 与 continuity 匹配，不匹配使未闭环阶段记为无效证据；每机锁与待恢复日志位于共享锁根，跨阶段/批次拒绝占用；链阶段 `pending-state.json` 记录待续，A2 按基线恢复；恢复失败、端口未释放或待恢复未清均阻断签收。
- 签收：仅末次汇总（`finalize` + `aggregate`）在 `Release` 模式、46 项全部 PASS、W/M/F 全覆盖、探针/固定构建/恢复/设备与证据完整且无任何阻断问题时 `release_eligible=true`；批次未完成保持 `IN_PROGRESS`/`BLOCKED_ENV` 且 `release_eligible=false`。
