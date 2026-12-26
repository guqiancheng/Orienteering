# V2 无人值守验收指南

> [!IMPORTANT]
> **2026-12-26 负责人放宽裁决（最新生效，覆盖下文旧 300s / 同提交 / 物理拔插描述）**：
> 1. **D04 锁屏时长**：正式锁屏窗口由 300 秒调整为 **120 秒**（120 样本 / 24 窗，每机独立 ≥114 样本、≥23 窗；比例阈值 ≥95% / ≥99% / 最长缺失 ≤30s 不变）。
> 2. **跨提交复用**：同一应用业务代码 / 同构建测试 APK 产物下，仅修改测试脚本或文档不作废已 PASS 证据，允许跨提交复用。
> 3. **取消物理拔插强制校验**：取消 `business_probe.ps1` 的 `other_role_offline` 强制要求，允许双机同时插线直接执行并签收。
> 4. **Quick / 独立分项直接补登记**：允许以已通过的 Quick 或独立分项报告（如 `D02/D03/D05` `c2746ef` + `D01/D04/D06` `4eea993`）直接补登记正式签收，不再强制重跑。
>
> *说明：工具契约已按 `V2-ZERO-TOUCH-CORE`（选项 A，C01–C08）同步；下文保留的历史实现描述仅供追溯。*

## 双真机零插拔核心契约（`V2-ZERO-TOUCH-CORE`）

- **不可变执行模式（`contract_version = 3`）**：`manifest.json` 冻结 `execution_profiles`（`dual_online` 与 `staged_single`）、`d02.dual_direct` 与 `min_battery_level = 25`。新批次将 `execution_mode` / `execution_profile` 纳入 `_batch_identity_digest` 与阶段绑定；新契约（`contract_version >= 3`）缺失必填 `execution_profile` 一律判 `INVALID_EVIDENCE`，严禁静默降级默认值；历史旧契约批次与 `Legacy` 保持只读兼容。
- **`dual_online` 只读快速探针与冻结**：`run_v2_acceptance.ps1 -Action Probe -Scope dual-online` 校验两台在线非模拟器真机、A/B 身份互异及 `ro.serialno` 只读观测、正式包在位、电源/锁屏可读、电量 ≥25% 且无 `UPDATES STOPPED`、无 `adb reverse` 及阶段端口空闲。首次设备阶段开始后冻结探针，禁止 `set_probe` 替换。`dual_online` 下全部 `D01–D06` 仅允许 `real_device`，拒绝模拟器、浏览器及旧 `D02` 分时链混入。
- **`D02 dual_direct` 双真机直通**：修正 `scenarioD02` 时序，将 `goOnline(a.serial)` 后移至 B 完成两次打卡、终点停表与新段入库之后；产出脱敏业务证据 `evidence/d02-direct-evidence.json`（主机协调器单调时钟校验 `a_offline < b_redeemed < b_uploaded < a_online < a_auth_failed`、双通道停传三条件、账号与缓存隔离、禁止明文凭据），与外层恢复证据（`device-run.json` / `restore-{A,B}.json`）联合审计。
- **`D04` 120 秒统一口径、部件清单与 9 级续跑**：`scenarioD04Staged`（及双机路径）统一从已验证配置读取正式 **120 秒**（120 样本 / 24 窗，各机独立 ≥114 样本、≥23 窗，覆盖率 ≥95%、注入率 ≥99%、最长缺失 ≤30 秒）；历史 300 秒报告保留原始测量事实。`add_stage_part` 为每个设备部件写出 `evidence/device-<role>/part-manifest.sha256` 并绑定摘要，组装 `device_endpoints` 与 `recovery` 完全脱离临时 `scratch` 目录；开放 `D04` 阶段按 `d04-resume-plan` 9 级决策表确定性续跑。
- **普通阶段受控恢复 `RestoreStage` 与生命周期分离**：`run_sim_device.ps1 -RestoreStage` / `run_v2_acceptance.ps1 -Action RestoreStage` 执行 10 步同批次受控恢复事务（校验租约/PID 与启动时间、禁止跨批次、核验基线摘要、保留他角色 pending、关闭中断/失败 attempt 并保留历史）；生命周期字段（`COMPLETED` / `INTERRUPTED` / `FAILED`）与正式 6 级评定（`RESTORE_FAILED > INVALID_EVIDENCE > BLOCKED_ENV > IN_PROGRESS > NEEDS_FIX > PASS`）严格分离。
- **`RunAll`、`DeviceFast` 与补登记并存**：`run_v2_acceptance.ps1 -Action RunAll`（默认 `dual_online`，支持 `-Resume`、`-Profile Full|DeviceFast`、`-Only` 逗号分隔、`-FailFast`）提供全自动编排；`Full + Release` 经只读全量预检 46/46 PASS 后自动 `Finalize`。`DeviceFast` 输出独立 `reports/device-fast-diagnostic.{json,md}` 并硬编码 `release_eligible = false`。按 2026-12-26 裁决，同业务代码、同构建测试 APK 下仅改脚本/文档不作废既有 PASS 证据，符合条件的 Quick/分项报告经主控台核实后可独立补登记正式签收。

## 设备守护、CDP 精确回收与恢复加固（`V2-ZERO-TOUCH-GUARD`）

- **CDP 转发精确归属回收**：`cdp.ts` 在每条 `adb forward` 建立后立即按 `(serial, local_port)` 独立持久化 `(serial, local_port, remote_socket, pid, run_id)` 至本次运行的 `cdp-forwards.json`；结束清理与 `Restore-SimAdbForwards` 均仅核对当前 `localabstract:webview_devtools_remote_<pid>` 后精确移除本次创建的转发（已消失跳过，被他用或归属不明保留诊断记录且不误删），已取消对非基线新增转发的无差别差集删除。
- **统一动态滑屏与按序恢复**：`power.ps1`、`restoration.ps1` 与 `preflight.ps1` 全部移除硬编码滑屏，统一使用 `Unlock-SimNonSecureKeyguard` / `Invoke-SimSwipeUnlock`（仅唤醒且非安全滑动锁屏下有限重试并回读；遇安全锁 `inputRestricted=true` 或未知 MIUI/HyperOS 弹窗阻断并输出脱敏焦点诊断）。`Restore-SimDeviceState` 严格按序执行：`业务完成 → 恢复电池真实供电 → 恢复网络与测试权限 → 恢复辅助设置 → 恢复原常亮位掩码 → 恢复原屏幕 awake 状态 → 最终回读`。原始基线为息屏时正确还原息屏不再误报 `RESTORE_FAILED`；已改设备状态但最终恢复未完成维持最高优先级 `RESTORE_FAILED`。
- **真实电量门禁与常亮位掩码**：`battery unplug` 前（`preflight.ps1`、`Set-SimBatteryUnplugged` 及 `D04` `prepareD04Lock` 锁屏前复检）统一检查电量 ≥25%、无 `UPDATES STOPPED` 且读数有效；恢复阶段仅验证真实供电状态与基线一致，不要求百分比回退。设备阶段保存完整 `stay_on_while_plugged_in` 位掩码；进入 `D04` 锁屏前显式置 `0` 并回读确认，结束后精确恢复原位掩码。
- **受控恢复异常审计与异常矩阵**：`run_sim_device.ps1` 在 `$RestoreStage` 调用 `Restore-SimPair` 外包 `try/catch`，异常时补调一次 `--restore-failed` 落盘审计事件并保留原 `pending-restore` 阻断。不修改全局勿扰模式（DND），沿用 `wakeup_for_keyguard_notification=0`。ADB 掉线按阶段分级处理（业务前有限重试、`unauthorized` 立即阻断、`D04` 计量中掉线判失败、恢复中掉线判 `RESTORE_FAILED`，不默认全局重启 `adb server`）。

本指南以最新负责人裁决为准。

## V2 分时无人值守验收改造方案

状态：负责人 2026-12-20 已批准分项验收裁决；`V2-STAGED-ACCEPTANCE` R3 已实现并独立检验 PASS，已随 `ed6707d` 合入 master（`scripts/sim-gate/staged.py` 等工具在 master），同候选正式批次尚未启动。本文不是验收通过报告，不再要求一次完整 Release 套件；各项分别测试、验证通过后汇总。实现入口、探针与逐断言映射见本文相关章节；正式签收仍以实际批次全部要求通过为准。

### 裁决与边界

- 在同一 clean 候选完整 commit、同一正式批次及固定测试构建、正式 APK 下，各强制测试项独立执行、独立验证、分项归档和汇总，可暂停续跑；不启动或要求一次完整 Release 套件。G01–G31、S01–S06、D01–D06、R01–R03、W01–W12、M01–M15、F01–F21 全保留，最终采纳结果失败、缺失、skipped 为零；失败或证据无效项可在同批次同候选、同固定构建下单项重测，历史失败不可删除、不要求重测其余通过项。真实业务及自然异常、独立取证、恢复和正式 APK 隔离审计不放宽。
- D01/D02 双端业务允许一端使用真实非真机客户端，优先 Android 模拟器；独立进程、数据、身份及真实服务端交互，不伪造响应、写入被验收状态或绕过真实动作。PC 替代需先论证实际覆盖并逐项获得裁决；探针不可用则阻断。
- 两台不同真机允许分时执行，D04 各自真实锁屏 300 秒、固定 300 样本及 60 窗分母；各机独立采样 ≥285、窗口 ≥57、注入 ≥99%、最长缺失 ≤30 s，不平均不补造。保留锁屏、电源、时间、原生快照及经身份锚点、摘要、封存清单和量化边界核验的服务端段证据。
- M13/M14 跨真机接管须两台真实不同设备 A→B→A 分时参与同一真实业务链，核验 A 失联、B 领用及新段、A 回网旧凭证失效与停传、身份和旧段/断档；非真机业务端不替代真机观察。允许按需连接设备，暂停不得清除真实测试旧态；取回码自然有效，不改时间或直接写状态。
- 旧 Quick、Diagnostic、单场景及跨提交报告保留原始证据与结论，只用于追溯诊断，不构成新批次签收。单设备阶段、模拟端、双机同时行为分别标识；非真机不证明厂商电源、原生服务、通知及系统定位行为。本方案不声称验证两真机同时运行。

### 场景和证据映射

| 范围 | 执行方式 | 必须证据 |
| --- | --- | --- |
| G01–G31、S01–S06、R01–R03 | PC/正式包，批次内固定候选 | 全断言、性能结果、正式包与签名绑定 |
| D01 M03–M05、F01/F02 | 真机与独立非真机同赛；F01 两台真机分时识别和安装 | 双端真实流程、真机服务通知文件、轻量隔离、两台设备身份与包摘要 |
| D02 M08/M09/M12–M14 | 真机+非真机并行业务；另有 A→B→A 跨真机接管链 | 同一 run、各端身份及真实本地状态、旧机失效、旧段新段断档及回网停传 |
| D03 F07–F09/F21/M10/M11 | 一台真机 | 起赛/途中/终点真实断网与回网、服务端收件、离线退赛 |
| D04 F04–F06 | 两台不同真机分时 | 每台独立完整锁屏、电源、进程、注入与录制指标和恢复 |
| D05 F10–F12/F20 | 一台真机 | 强杀/冷启/最近任务、旧段保护、新段追加及正常封存上传回放 |
| D06 F03/F13–F17 | 一台真机 | 纸图训练、零媒体、权限撤回恢复、正式赛隔离 |

### 批次、隔离、恢复与签收

批次创建时固定 campaign_id、完整 commit 与源码状态、manifest/脚本版本、测试 APK、正式 APK 摘要和签名、设备身份、端点类型及有效执行阶段；仓库外新运行根，克隆绑定 commit，隔离数据库、端口、密钥、浏览器、日志和下载。每阶段建立有序、不可覆盖的原始证据包，记录 stage_id、run_id、模式、场景和断言、时间、commit、构建/包摘要、角色/设备、恢复清单和 SHA-256；禁止改写既有报告。

跨阶段接管必须在同一批次保留真实后台及设备测试状态；有界暂停、取回码自然有效、保护敏感材料和保留恢复清单。进程/主机中断后只有可核对批次身份、服务端及设备状态连续且证据完整才可续跑，否则重跑受影响场景；不直接改业务数据库。每机单独锁及基线，设备离场须标为待续或恢复完成；断连、未知状态、待恢复阻断后续相关工作，恢复失败阻断正式签收。仅设备连接允许人工，其余无人操作。

汇总器只接受本批次预声明的正式阶段，不允许跨批次/跨提交拼接；核对唯一映射、全强制断言、角色与真机身份、时序、commit、构建/签名、哈希、阈值、真实性和逐设备恢复；最终采纳项重复、空断言、缺项、失败、skipped、伪造、证据陈旧或不符均阻断。批次待续显示 IN_PROGRESS/BLOCKED_ENV，release_eligible=false；仅全部分项正式结果通过、证据及恢复完整时正式汇总 PASS、release_eligible=true 并按原规则签收。保留失败原因和阶段来源，不将非真机写成真机；设备身份记录需保护敏感信息。

### 改造与验证

1. 技术探针验证模拟器真实移动客户端、扫码/定位/接管和隔离，以及 A→B→A 不同时在线的同一业务现场和自然有效期；探针失败阻断对应方案，不虚构成功。
2. 重构设备预检、单设备锁与恢复、场景执行和设备角色，D01/D02 双端适配、分时 D04，D03/D05/D06 保持已有断言；保留旧输入桥仅测试包和正式包审计。
3. 实现同批次阶段冻结、状态/证据包、暂停续跑与失败安全恢复；改造 manifest、汇总器及报告，保留旧报告只读解析，移除一次完整 Release 套件执行与签收入口；正式分项独立运行，阶段包不可用于其他批次。
4. 单元及集成测试至少覆盖双机身份不重复、D04 每机各分母、缺阶段/重复/损坏/混提交/混 APK/过期/恢复失败均阻断、A→B→A 身份和状态连续、两端独立以及非真机来源标记。隔离环境完成相关轻量验证；按授权进行聚焦诊断，禁止以聚焦代签收。
5. 独立检验逐项核查覆盖矩阵、固定构建、原生与非真机证据边界、恢复和失败判定，核对历史报告保留及兼容；批准合入后由主控核对候选再执行正式批次。

R1 时工具曾保留在独立验收工作树；负责人已批准恢复并随 `ed6707d` 合入 master。后续工具变更仍须经授权、独立检验与明确批准。不得清理原始运行目录、报告或现有未合并工作树。

### 实现同步（R1，非裁决变更）

- 新增 `scripts/sim-gate/staged.py` 实现批次预声明、阶段生命周期、不可覆盖证据包与清单哈希、固定构建/候选/签名绑定、逐层校验、单项重测保留历史、重复采纳阻断、暂停/续跑连续性、共享每机锁与待恢复日志、只读探针、只读旧报告解析与汇总签收；`scripts/sim-gate/manifest.json` 增加 `staged_acceptance` 配置（46 项计划、端点策略、D04 每机固定阈值、D02 链阶段断言与端口），不改变任何断言、阈值或 Gate 判据。
- `scripts/run_v2_acceptance.ps1` 移除一次性完整 Release 套件执行与签收入口，改为 `Probe` / `CreateBatch` / `BuildBatch` / `RunItem`（仅单项）/ `PauseBatch` / `ResumeBatch` / `Finalize` / `Status` / `Legacy`；阶段执行后校验端口释放并记录恢复/待恢复、归档 `device.json` 与链阶段 `pending-state.json`；旧历史运行根仅 `Legacy` 只读显示。
- `run_sim_device.ps1` / `preflight.ps1` / `adb.ps1` 支持显式端点分类与硬件标记、D04 单机角色 `-DeviceRole`、D02 分阶段 `-ChainPhase`/`-ChainDir` 及共享状态、共享每机锁与待恢复日志、固定测试 APK 跳过重建与角色化预检/恢复；`run_sim_pc.ps1` 增加 `-Commit` 支持隔离固定提交单故事执行。
- `device-runner.ts` / `device-scenarios.ts` 适配 D04 单机完整锁屏与独立证据文件、D02 A1→B→A 分阶段共享业务状态与连续摘要、非真机真实硬件属性标记；D03/D05/D06 保持既有断言与流程。探针实测、阻断结论与 W/M/F 逐断言证据来源见下文「分项探针与覆盖映射」。

### 实现同步（R2，非裁决变更）

- 单机阶段设备发现/预检只需当前角色真机在线：`run_sim_device.ps1` / `preflight.ps1` / `adb.ps1` 按活动角色匹配并预检，另一角色从批次持久真机身份（`register-device`，角色/型号/serial 冲突与 A/B 同 serial 均拒绝）或链状态校验；`device-runner.ts` 仅要求活动角色 serial。只读探针改为按当前在线的 A/B 角色逐个校验（重复角色或同 serial 仍阻断），不再要求两机同时在线。
- 共享待恢复与待续：D02 `A1`/`B` 在共享锁根持久登记 `pending_resume + chain_id` 并同步批次待恢复；仅同批次同链后续阶段可继续占用，其他批次与普通设备任务在真实恢复并核验前拒绝使用该设备；`A2` 仅恢复并核验当前在线且已持锁的 A；B 经 `-Action RestoreChainRole` / `-RestoreOnly` 独立持锁恢复与核验；全部角色恢复完成后才可清除待恢复并封存 D02，失败保持待恢复阻断。
- 清理 `staged.py` 文件末尾多余空行；同步 `test_staged_acceptance.py` 单测，不改变任何冻结断言、阈值或裁决边界。

### 实现同步（R3，非裁决变更）

- 统一逐设备锁与恢复状态机：`restoration.ps1` `Restore-SimPair` 支持 `-PreserveOtherPending` 按角色/serial 合并更新恢复清单并返回 `targets_complete`；单机阶段遇含其他角色的 `pending-restore.json` 直接拒绝阻断，并在执行单机补恢复前先持 OS 锁。
- D02 `A2` 仅对当前在线且已加锁的 `A` 执行一次基线恢复（消除重复 `Restore-SimPair` 与对离线/无锁 `B` 的越权触碰），`A1`/`B` 写入共享 `restore-pending` 时同步登记 `batch-restore-pending`，`A2` 真实恢复失败不再附加 `--pending-resume --chain-id`；默认锁根统一回退至 `staged-locks`。
- 新增独立分时基线恢复入口（`run_sim_device.ps1 -RestoreOnly` / `run_v2_acceptance.ps1 -Action RestoreChainRole`、`staged.py lock-acquire --restore-only`）：仅同批次允许持锁恢复待恢复链设备，D02 仅在双端与链阶段 A/B 均核实恢复完成时才写入 `recovery.complete=true` 并封存阶段。
- 探针拆分 `static_checks` 与 `business_feasibility`：缺同候选可追溯业务探针证据时，`android_emulator` 与 `real_device` 均保持 `BLOCKED_ENV`，`_probe_capability` 阻断仅静态或跨提交探针放行；同步单测与探针说明，不改变负责人裁决与冻结判据。


- **D04 `ssru set-vip` 边界说明**：在 HyperOS 4 / Android 17 真机上，系统 GTO/Ssru 位置优化会在熄屏切入后台后丢弃 GPS/网络定位注册；`preflight.ps1` 在 D04 等真机验收阶段为测试包临时开启 `cmd ssru set-vip 0 <pkg> true`。前序场景恢复可能已撤销该设置，D04 在核对本机恢复快照后于锁屏前对两个测试包再次设置，并保留 `ssru-before-lock-<角色>.json` 回执。HyperOS 4 的 `TempVIPs` 可能在设置成功后仍为空，回执只证明命令执行。F06 仍按原始时间窗和路线计算，网络定位偏离模拟路线的点保留在原始证据中，不补点、不延窗，系统撤销定位注册造成的断档照常判定。`restoration.ps1` 在 `Save/Restore-SimDeviceState` 中记录并按原值还原（失败报 `ssru_vip_restore_failed`）。**该行为与普通用户未获系统 VIP 白名单的实际运行环境存在差异**，正式使用须结合系统省电策略「无限制」提示引导用户完成设置，不以 VIP 白名单替代普通机型电源兼容评估。
- **D03/D05/D06 单真机模式与业务可行性探针**：`run_sim_device.ps1` 与 `run_v2_acceptance.ps1` 支持对 `D03`/`D05`/`D06` 传入 `-DeviceRole A|B` 单真机分时执行（`D03` Phase 2 与 `D06` 权限撤回/恢复顺序复用当前活动设备并重置测试包重连 CDP，断言不变）。`run_v2_acceptance.ps1 -Action Probe` 支持 `-BusinessEvidence` 与 `-Commit` 透传至 `staged.py probe`；可先在仓库外运行根执行 `scripts/sim-device/business_probe.ps1` 生成同候选 `evidence_kind=business_feasibility` JSON（缺设备、缺固定测试包或检查失败时如实保持 `BLOCKED_ENV`）。
- **业务探针与固定构建**。正式批次先执行 `CreateBatch`、`BuildBatch`，再用该批次的 `build-binding.json`、两份固定 APK 和完整提交执行 `business_probe.ps1`。各阶段保持相同的 `-RuntimeDir`、`-Commit`、`-BuildBinding`、`-ApkSim`、`-ApkLocation` 和批次、锁根参数。先以 `-Scope real-site` 依次执行 `-RealPhase A1`、`B`、`A2`、`RestoreB`、`Finalize`。A2 仅恢复 A。需要同时取证模拟器时，在真机链闭环后用同一运行根执行 `-Scope all`，省略 `-RealPhase`。随后用 `run_v2_acceptance.ps1 -Action Probe` 传入 `-Commit`、`-BusinessEvidence`、`-BatchDir` 和对应范围。保留构建来源文件供复核。业务证据和探针使用内部版本 3，旧格式仅供诊断，禁止拼接或重新标注旧结果。
- **待续与恢复**。退出码 2 需读取结构化状态。`IN_PROGRESS` 表示等待下一阶段，`BLOCKED_ENV` 表示阻断。重复成功阶段复用原记录。中断且无法证明连续性时只允许按原链逐机恢复（`RestoreA`、`RestoreB` 或原链 `-RestoreOnly`），保留原始基线和待恢复日志。恢复失败返回 4，未全部恢复不得签收。原先已安装且支持 ssru 的测试包必须取得明确布尔原值才允许修改，恢复后独立重读，未知或不一致保留阻断。原先未安装的包按原有卸载流程恢复。

## 分项探针与覆盖映射

### 1. 技术探针与只读命令（R1）

状态：独立工作树 `V2-STAGED-ACCEPTANCE` R1 探针记录，**不是正式验收签收结果**，不代表任何 Gate 通过。工具实现与裁决依据见本文及 [门禁与用例索引](v2-gates-reference.md)。记录日期：2026-12-20；工具版本：`v2-staged-acceptance-r1`；工作树基准提交：`06ea4de4635bc906136c9e4c965af011ac07dd8b`。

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

#### 1.1 Android 模拟器聚焦诊断（非正式）

为验证模拟器除静态能力外可真实启动，另做一次只读/不持久化诊断（`-read-only -no-snapshot -no-window -no-audio -no-boot-anim -port 5556`），仅查询启动属性与 WebView，不运行业务、不写入任何被测状态、不启动正式验收；退出前关闭模拟器并复核 ADB 仅剩原真机 B。

- 启动成功：`emulator-5556` `sys.boot_completed=1`；型号 `sdk_gphone64_x86_64`，Android 17 / SDK 37；`ro.kernel.qemu=1`、`ro.boot.qemu=1`、`ro.build.characteristics=emulator`（可被预检与驱动分类为 `android_emulator`，不得冒充真机）；WebView `com.google.android.webview 145.0.7632.218`；电池 `AC powered: true`。
- 收尾：`adb emu kill` 后进程与端口释放，`adb devices` 仅余 `ca3b0b06`。
- 证据文件位于仓库外同目录：`emulator-boot-diagnostic.json`（SHA-256 `1c7a03e1483b81f053d354ae402ee5612f0e93dbd40abd245a810a37dde80b81`）与启动日志。
- 边界：该诊断仅证明 AVD 可启动且具备移动 WebView；**不证明**厂商电源/原生前台服务/通知/系统定位行为，也不替代正式阶段 D01/D02 双端真实业务与阶段时标记。模拟器不可用或标记不一致时预检/汇总必须阻断，不得以写业务状态、改时钟、跳断言或降阈值替代。

### 2. 跨阶段真实现场可行性结论

> R2 实现同步（非新增实测）：探针真机检查改为按当前在线的 A/B 角色逐个校验身份（重复角色或同 serial 仍阻断）。
>
> R3 实现同步（非新增实测）：探针已拆分 `static_checks`（工具/AVD/加速/在线单角色电源与锁屏/端口）与 `business_feasibility`（模拟器真实客户端扫码/定位/接管/隔离与跨阶段 A→B→A 不同时在线真实现场证据）。仅通过静态检查且缺少同候选可追溯业务探针证据时，`android_emulator` 与 `real_device` 一律维持 `BLOCKED_ENV`，`_probe_capability` 亦拒绝仅静态或跨提交的探针放行；上表 R1 中模拟器 `PASS（仅静态能力）` 仅保留为当时历史输出。

- **当前阻断**：R1 实测时角色 A 未在线，旧探针无法完成双真机配对，`real_device=BLOCKED_ENV`，因此正式批次 `release_eligible` 必为 `false`；双机分时仍需按阶段连接对应真机并由批次身份校验，不得以模拟器或旧报告替代真机现场观察。
- 在线设备 B 的电源、锁屏窗口与基础 shell 读数可读取，满足既有取证入口前提；但双机恢复能力、跨阶段 A/B 设备锁与基线恢复在仅单机在线时无法实测，恢复验证保持待现场条件具备后执行。
- 探针只读、未修改设备/网络/正式包数据；旧运行目录与历史 Quick/Diagnostic/单场景/跨提交报告全部保留，只能只读追溯，不得拼接为新批次正式通过。

### 3. 逐断言覆盖映射与证据来源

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
| F04、F05、F06 | D04（每机分阶段） | 每台真机独立 `evidence/device-<A|B>/result.json`、`lock-proof.json`、`native-snapshot.ndjson`、`injection.ndjson`、`server-segments.json`、`device-run.json` 与 `coverage_<role>`；固定分母 300 s/300 样本/60 窗，各机 ≥285 样本、≥57 窗、≥95%、≥99%、≤30 s |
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

### 4. 独立性与阻断规则（实现核对入口）

- 批次声明与阶段冻结：`scripts/sim-gate/staged.py`；每个阶段证据不可覆盖，写 `manifest.sha256` 并在批次账本记录 `stage.json` 哈希；汇总重算全部文件/清单哈希，缺失、多余、篡改、未登记阶段均阻断。
- 绑定：阶段与批次候选完整 commit、工具版本、manifest 哈希、固定测试 APK（`sim_debug_apk_sha256`/`location_apk_sha256`）、固定正式 APK（`apk_sha256`/签名证书/`signature_verified`/`binding_digest`）一致；混提交/混构建/签名失败均阻断。
- 重测与重复采纳：仅失败或无效项可创建下一 attempt，保留全部历史失败记录与 `retest_of`；已 PASS 项再次执行或出现多个 PASS 均拒绝并阻断汇总。
- 暂停/续跑/锁/恢复：批次暂停与恢复需 identity 与 continuity 匹配，不匹配使未闭环阶段记为无效证据；每机锁与待恢复日志位于共享锁根，跨阶段/批次拒绝占用；链阶段 `pending-state.json` 记录待续，A2 按基线恢复；恢复失败、端口未释放或待恢复未清均阻断签收。
- 签收：仅末次汇总（`finalize` + `aggregate`）在 `Release` 模式、46 项全部 PASS、W/M/F 全覆盖、探针/固定构建/恢复/设备与证据完整且无任何阻断问题时 `release_eligible=true`；批次未完成保持 `IN_PROGRESS`/`BLOCKED_ENV` 且 `release_eligible=false`。


## 分项操作与报告契约

### 1. 入口与文件

| 文件 | 职责 |
| --- | --- |
| `scripts/run_v2_acceptance.ps1` | 分项验收入口：`Probe` / `CreateBatch` / `BuildBatch` / `RunItem`（仅单项）/ `PauseBatch` / `ResumeBatch` / `Finalize` / `Status` / `Legacy`；一次性完整 Release 套件执行与签收入口已移除 |
| `scripts/sim-gate/staged.py` | 分项批次与阶段核心：预声明 46 项计划、阶段不可覆盖证据与清单哈希、固定构建/签名/候选绑定、逐层校验与重测历史、重复采纳阻断、暂停/续跑连续性、共享每机锁与待恢复日志、只读探针、旧报告只读解析、同批次汇总签收 |
| `scripts/sim-gate/test_staged_acceptance.py` | 分项验收核心轻量单测（24 项，无设备/无 SDK 依赖） |
| `scripts/sim-gate/workspace.ps1` | 隔离工作区辅助：clean/commit 校验、外部新运行根、固定提交 clone、工具链快照、JSON/SHA-256 工具 |
| `scripts/sim-gate/manifest.json` | 强制清单（G01–G31 / S01–S06 / D01–D06 / R01–R03）、W/M/F 断言映射、三 Gate 判据、阈值、Release 批准基线及 `staged_acceptance`（端点策略、D04 每机阈值、D02 链阶段断言、端口） |
| `scripts/sim-gate/report.py` | 历史汇总与单 Gate 判定函数；`staged.py` 复用 `_evaluate_single_gate` 等既有断言/阈值判定，不改写原报告契约 |
| `scripts/sim-gate/release_audit.py` | Release APK 物理隔离审计：R01 静态隔离、R02 基线比较、R03 绑定与签名；分项批次中每项 R 独立调用并归档阶段 APK/审计 |
| `scripts/sim-gate/test_report.py` / `test_release_audit.py` | 无设备/无 SDK 依赖的轻量单测（原报告与审计契约保持） |
| `scripts/run_pre_device_gates.ps1` | L0 门禁；分项批次按 `-Gates <单个 Gxx>` 独立执行并归档单 Gate 报告（沿用既有隔离与性能/契约阈值） |
| `scripts/run_sim_pc.ps1` / `scripts/run_sim_device.ps1` | 单故事 / 单场景分项执行器；PC 支持 `-Commit` 固定提交；设备支持 `-DeviceRole A|B`（D04 单机）、`-ChainPhase A1|B|A2` 与 `-ChainDir`（D02 分时链）、`-EndpointRoleB`/`-AllowEmulatorB`、固定测试 APK、共享每机锁与待恢复日志；具体适配见 [SIM-DEVICE](v2-gates-reference.md) |

### 2. 模式与分项流程

批次模式固定为 `Release` 或 `Quick`；`Release` 为唯一可签收模式，`Quick`、历史 `Diagnostic` 与单场景聚焦始终 `release_eligible=false`。单次 `RunItem` 只接受一个 `-Item`，不提供一次性完整 Release 套件入口；D04 按 `-DeviceRole A|B` 分两台真机非重叠执行，D02 按 `-ChainPhase A1|B|A2` 分时执行同一业务链并同时保留双端业务证据（A1 先跑双端业务再存档链阶段）。

```powershell
# 1. 只读探针（不启动模拟器/不改设备/不占端口；真机现场或恢复不可用时如实 BLOCKED_ENV）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action Probe -Scope all -RuntimeDir <仓库外目录>

# 2. 创建预声明 46 项计划的批次根（要求 clean 完整 commit；--probe 可带入已通过探针文件）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action CreateBatch -BatchDir <仓库外批次根> -BatchMode Release -ProbeFile <probe.json>

# 3. 冻结固定测试 APK 与正式 APK/签名（写入 build-binding.json 并 fix-build）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action BuildBatch -BatchDir <批次根> -RuntimeDir <外部运行目录>

# 4. 逐项执行/归档（每次一个 Item；失败或无效项再次 RunItem 生成下一 attempt，保留历史；PASS 项拒绝重测）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item G01
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item S01
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D04 -DeviceRole A
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D04 -DeviceRole B
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase A1
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase B
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D02 -ChainPhase A2
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item R01
# D01/D02 双端业务需显式允许非真机 B（仅模拟器为可选项，仍受探针能力与阶段时硬件标记约束）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item D01 -EndpointRoleB emulator -AllowEmulatorB

# 5. 暂停/续跑（continuity 不匹配会使未闭环阶段失效并阻断）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action PauseBatch -BatchDir <批次根> -Reason "..."
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action ResumeBatch -BatchDir <批次根> -Continuity <json路径>

# 6. 收口/只读状态/旧报告只读解析
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action Finalize -BatchDir <批次根>
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action Status -BatchDir <批次根>
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action Legacy -LegacyRunDir <历史运行根>
```

- 探针、创建批次、阶段执行、暂停/续跑、收口与历史解析均不把失败、缺项或未完成批次写为通过；`Release` 且 46 项全部有效 PASS 前 `release_eligible=false`。
- 仅失败或证据无效项可单项重测并生成下一 attempt，历史失败与 `retest_of` 保留；已 PASS 项再次执行或出现多个 PASS 的采纳冲突直接阻断。各阶段端口（D：18663；S：15663/15661/15662/18661/18662；G：18543/15543）执行前独占空闲、执行后核验释放，未恢复按 `RESTORE_FAILED` 阻断。
- 旧运行根仅用 `Legacy` 只读追溯（历史 `acceptance.json`/`acceptance.md`/`run.json` 等），始终 `formal_batch=false`、`release_eligible=false`，不得拼接新批次；阈值、链边界与证据要求以「裁决与边界」及「批次、隔离、恢复与签收」为准。

### 3. 隔离与执行顺序

1. **探针与批次声明**：`Probe` 只读验证模拟器/真机现场/端口/旧证据根；`CreateBatch` 校验 clean 完整 commit、manifest 存在，在仓库外新目录建 `batch.json`、`events.jsonl`、`plans` 与预声明 46 项清单；探针文件哈希写入批次并在汇总核验。
2. **固定构建**：`BuildBatch` 在批次 `build/src` 隔离克隆候选 commit，构建/固定 `app-simDebug.apk`、`location-debug.apk` 与正式 `app-release.apk`，调用 `release_audit.py` 写 `build-binding.json`（测试 APK SHA-256、正式 APK SHA-256、签名验证、证书、`binding_digest`）并 `fix-build`；后续 D/R 阶段必须与固定绑定一致，混构建阻断。
3. **单项执行与不可覆盖归档**：`RunItem` 仅运行一个 Item（D04 单机 `-DeviceRole`、D02 链阶段 `-ChainPhase`/`-ChainDir`），产物写入 `stages/<stage_id>/` 的 `evidence/` 并封存 `manifest.sha256`、`stage.json`（批次账本记录其哈希）；禁止覆盖已有阶段目录。
4. **设备分时与共享状态**：D04 每机独立阶段部件、独立证据目录与 300 s 固定分母；单机阶段只连接当前角色，另一角色经批次持久身份/链状态核对；D02 链阶段共享仓库外 `chainRoot` 的真实业务数据、应用离线旧态、`pending-state.json` 待续记录与连续性摘要，A1/B 持久登记共享待恢复（仅同批次同链后续阶段可接续，其他批次与普通设备任务拒绝使用），A2 仅恢复并核验当前在线且已持锁的 A；B 经 `-Action RestoreChainRole` / `-RestoreOnly` 独立持锁恢复与核验，全部角色恢复完成后才可清除待恢复并封存 D02；每机共享锁根与待恢复日志阻断跨阶段/批次占用；设备/端口恢复失败返回 `RESTORE_FAILED`。
5. **暂停与续跑**：`PauseBatch` 记录批次身份与 continuity 摘要；`ResumeBatch` 核对身份/continuity，不匹配则将未闭环阶段标为 `INVALID_EVIDENCE` 并阻断；已封存阶段保留。
6. **只读汇总**：`Status` 不写文件；`Finalize` 标记批次结束后 `aggregate` 重算阶段清单/文件哈希、逐层断言、绑定、阈值、恢复、暂停与重复采纳，写 `reports/` 并给出判定；批次未完成时 `IN_PROGRESS` 且 `release_eligible=false`。
7. **独立性与历史边界**：独立取证、正式 APK 隔离审计、原 `report.py`/`release_audit.py` 判定与旧报告只读兼容不削弱；历史 Quick/Diagnostic/单场景/跨提交报告不能作为新批次阶段或拼接通过。

### 4. 退出码与判定优先级

| 退出码 | 判定 | 触发条件 |
| --- | --- | --- |
| `0` | `PASS` | 批次最终采纳全部通过且证据/绑定/恢复完整；仅 `Release` 可 `release_eligible=true` |
| `1` | `NEEDS_FIX` | 存在真实功能/构建/审计失败（Gate、故事、场景或 Release 审计失败） |
| `2` | `BLOCKED_ENV` / `IN_PROGRESS` | 环境/设备/探针/签名阻断，或批次尚未完成（缺项、待续、未收口） |
| `3` | `INVALID_EVIDENCE` | 缺项（已收口）、重复采纳、空断言、跳过非零、旧/未来证据、混提交、混构建、非独立报告、清单或哈希被篡改、暂停连续性不匹配 |
| `4` | `RESTORE_FAILED` | 任一设备恢复未完成、阶段端口未释放、待恢复未清或锁/恢复记录缺失 |

综合判定按严重度取最高：`RESTORE_FAILED > INVALID_EVIDENCE > BLOCKED_ENV > IN_PROGRESS > NEEDS_FIX > PASS`（命令行退出码按 0–4 映射，`IN_PROGRESS` 归入 2）。历史报告只读解析不产生正式批次结论。

### 5. 报告文件与字段

分项批次根结构：`batch.json`、`events.jsonl`、`probes/`、`stages/<stage_id>/{stage.json,evidence/,manifest.sha256}`、`locks/`、`reports/`。`Finalize` 后在 `<batch>/reports/` 生成：

- `batch-acceptance.md`：批次摘要（判定、批次状态、`release_eligible`、46 项与 W/M/F 计数、逐项采纳/历史失败保留、Gate 判据、设备/构建/探针绑定、恢复与问题）。
- `batch-acceptance.json`：机器判定主报告，含 `batch_id`、`candidate`、`mode`、`verdict`、`batch_status`、`exit_code`、`release_eligible`、`release_eligibility_reasons`、`counts`、`items`（含历史 attempt 与最终采纳）、`gates`、`device`、`build_binding`、`probe`、`restore`、`pause`、`approvals`、`issues`、`coverage`、`legacy_compatibility`、`evidence`、`integrity`。
- `batch-coverage.json`：W01–W12 / M01–M15 / F01–F21 需求状态、逐断言映射来源、G/S/D/R 数量、Gate 判据、设备身份、构建绑定与探针摘要。
- `batch-evidence.sha256`：对批次根内全部证据文件（含各阶段封存包、事件账本、锁/恢复记录、报告与覆盖文件；排除临时文件）逐文件 SHA-256 清单；`integrity.report_digest` 绑定 `batch-evidence.sha256 + batch-coverage.json`。
- 正式 APK 审计副本随各 R 阶段归档于 `stages/<Rxx>/evidence/release-audit.json` 与阶段内 APK；历史统一运行根的 `reports/acceptance.*`、`coverage.json`、`release-audit.json`、`evidence.sha256` 保留原样，只读兼容。

### 6. 三 Gate 判据（`manifest.json` → `gate_criteria`）

| Gate | 自动门禁 | 故事 | 设备场景 | Release 检查 | 断言 | 正式资格 |
| --- | --- | --- | --- | --- | --- | --- |
| `GATE-V2.0` | G01、G02、G19、G22、G25、G26、G29、G30 | S01、S04、S05 | — | — | 全部 W | 否 |
| `GATE-V2.1` | G03–G11、G20、G21、G29 | S01–S04 | D01–D03 | — | 全部 M | 否 |
| `GATE-V2.2-FIELD` | G01–G31 全套 | S01–S06 | D01–D06 | R01–R03 | 全部 W/M/F | **是** |

- `GATE-V2.0` / `GATE-V2.1` 在 `Quick` 模式下可据阶段证据给出 `PASS` 供研发判断，但 `signable = false`；只有 `Release` 批次全部 46 项最终采纳 `PASS` 且 `release_eligible = true` 时三 Gate 的 `signable` 才为 `true`。
- 验收强制清单固定为 `G01–G31`、`S01–S06`、`D01–D06`、`R01–R03` 及 manifest 中全部 W/M/F 断言；分项汇总对缺失、重复采纳、未知项、空断言、跳过/待处理项、旧/跨批次报告、commit/构建/签名不符一律判 `INVALID_EVIDENCE`。
- 主控台按 `batch-acceptance.json` / `batch-acceptance.md`、各阶段 `stage.json`/`manifest.sha256`、`batch-coverage.json`、`batch-evidence.sha256` 与候选提交、固定构建和交付物核对后登记 `GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 三项结果，无需人工逐项确认；合入前与历史旧报告不得替代正式批次。

### 7. Release APK 物理隔离审计（R01–R03）

- **R01 静态隔离与释放策略**：
  - `applicationId` 必须为 `com.orienteering.app`，且不得以 `.sim` 结尾；
  - 非 debuggable（Manifest 与 badging 双重检查）；
  - `usesCleartextTraffic=false`、存在 `networkSecurityConfig` 且 `base-config` 明确 `cleartextTrafficPermitted=false`（任何 `domain-config` 允许明文均失败）；内置 `capacitor.config.json` 必须 `server.androidScheme=https`、`cleartext` 非 true、`android.allowMixedContent` 非 true；
  - 拒绝测试类/资源/插件/附加权限/导出组件：按模式扫描 APK 条目（`assets/sim/**`、`**/SimInputBridge*`、`**/SimInputInstaller*`、`**/SimTrackServiceTest*`、`**/media-input.js`），扫描全部 `classes*.dex` 中的禁止类名（含 `com/orienteering/sim/location/`），拒绝基线外权限与基线外导出组件，要求 `assets/capacitor.plugins.json` 合法且无模拟插件。
- **R02 批准基线核对**：基线位于 `manifest.json` 的 `release.baseline`（批准权限集合、导出组件、Capacitor 插件、原生库、必需资产、允许/禁止资产模式）。可选 `--baseline <json>` 提供完整资产哈希基线做逐文件比较。差异按 `permissions:...`、`plugins:...`、`assets:...` 等键输出，仅 `allowed_differences` 明确列出的差异放行；`META-INF/*.SF/.RSA/.DSA/.EC/.MF` 等签名文件与 zip 时间戳属于噪声，不参与差异。
  - 基线导出组件为 `com.orienteering.app.MainActivity` 与 `androidx.profileinstaller.ProfileInstallReceiver`。后者来自传递依赖 `androidx.profileinstaller:profileinstaller:1.3.0` 的库清单，声明 `android:exported="true"`、受 `android.permission.DUMP` 权限保护并含 4 个 intent-filter，是合规 Release APK 的固定组成部分；基线外的导出组件仍由 R01/R02 拒绝，基线内组件缺失同样会在 R02 报 `BASELINE_DIFF`。
- **R03 提交、版本、工具链与签名绑定**：要求完整 40 位提交并与 `build-meta.json` 一致；绑定 `applicationId`、`versionCode`、`versionName`（与隔离克隆 `client/android/app/build.gradle` 交叉核对）、工具链版本、实际 APK 文件 SHA-256、签名证书 SHA-256 与 `binding_digest`。
  - `build-meta.json` 的 `signing_material_present` 为 false、缺少 `apksigner` 或 APK 未签名时，R03 为 `DIAGNOSTIC`，整体审计 `diagnostic_only=true`、`release_eligible=false`，不伪造通过；`Release` 模式出现该状态会以 `BLOCKED_ENV` 阻断。
  - 存在签名材料但 `apksigner verify` 明确不通过（`DOES NOT VERIFY`）时 R03 判 `FAIL`。
  - 正式签名材料通过环境变量 `KEYSTORE_PROPERTIES` / `KEYSTORE_FILE` / `KEYSTORE_PASSWORD` / `KEY_ALIAS` / `KEY_PASSWORD` 或仓库外属性文件提供；运行根与报告不保存任何密钥内容。

### 8. 轻量验证与维护

```powershell
# 新增/修改 PowerShell 脚本语法解析（0 错误）
powershell -NoProfile -Command "Get-ChildItem scripts -Recurse -Filter *.ps1 | ForEach-Object { $t=$null; $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$t,[ref]$e); if($e.Count){$_.FullName; $e | ForEach-Object Message} }"

# 分项核心、原报告与 Release 审计单测（隔离、无设备/无 SDK）
python -B -m unittest scripts/sim-gate/test_report.py scripts/sim-gate/test_release_audit.py scripts/sim-gate/test_staged_acceptance.py
# 轨迹覆盖分析单测
python -B scripts/sim-device/test_track_coverage.py
# 客户端类型检查
pnpm --dir client typecheck
```

- 修改 `staged.py` / `report.py` / `release_audit.py` 后必须重跑上述单测；修改场景脚本或 `device-scenarios.ts` 时运行客户端类型检查并按其轻量验证执行；探针与覆盖映射见本文「分项探针与覆盖映射」章节。
- 批次/运行根位于仓库外，按需清理但仍须按裁决保留原始历史运行目录、报告与未合并工作树；不得把 `reports/`、日志、链状态（含 `admin_password`）或密钥提交入库。失败时保留脱敏阶段证据、截图、trace、服务端/设备日志、电源、进程、轨迹、下载与恢复记录，便于独立检验复盘。
