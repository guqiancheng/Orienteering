# V2 双真机零插拔全自动验收方案（定稿）

> 状态：按负责人「选项 A」裁决与 R3 审核意见完成减法收口定稿（**已对齐 `master` `7a3e261` 及 2026-12-26 放宽裁决，可交主控台按两任务串行立项派发**）
> 定稿日期：2026-12-26
> 基准主干：`master`（`7a3e261`：含 `9eec6b6` 放宽裁决、`9411128` 脚本/单测对齐与 `7a3e261` 现场登记）
> 关联文档：[V2 无人值守验收指南](../testing/v2-acceptance-guide.md)、[V2 门禁与用例索引](../testing/v2-gates-reference.md)

---

## 一、背景、最新基准与设计边界

### 1.1 现场硬件前提（双 USB 常驻）

两台测试真机已通过 USB 同时直连主机（2026-12-26 只读 `adb` 实测）：

| 角色 | 机型 | Model / Product | Android | 只读观测事实 |
| --- | --- | --- | --- | --- |
| A | 小米 17 Ultra | `25128PNA1C` / `nezha` | 17 | ADB 在线已授权（`device`）、当前 `showing=false`、`verifier_verify_adb_installs=0`、三包已装 |
| B | 小米 12 Ultra | `2203121C` / `thor` | 15 | ADB 在线已授权（`device`）、当前 `showing=false`、包验证未启用（`null`）、三包已装 |

> 注：`showing=false` 仅表示查询瞬间未显示锁屏界面，不单独作为“无安全锁”的充分证明；无安全锁前提由人工一次性关闭锁屏密码保证，运行期仍以系统锁屏策略回读与非安全滑屏复核为准。

### 1.2 最新主干基准（`9eec6b6` / `9411128` / `7a3e261`）与待补 Gap

主干已完成 2026-12-26 放宽裁决的规则与部分脚本同步：
- 正式 `D04` 锁屏窗口已放宽为 **120 秒 / 120 样本 / 24 窗**（每机独立 ≥114 样本、≥23 窗，覆盖率 ≥95%、注入率 ≥99%、最长缺失 ≤30 秒）；
- `scripts/sim-device/business_probe.ps1` 已取消 `other_role_offline` 强制物理拔插校验；
- 允许同应用业务代码、同构建测试 APK 下仅改动脚本/文档时跨提交复用既有 PASS 证据，允许符合条件的 Quick/分项报告经核实后补登记正式签收。

**距离「双 USB 常驻、一条命令全自动验收」仍存在 4 项核心 Gap（本方案精确补齐）**：
1. **缺少顶层分项自动编排器**：`scripts/run_v2_acceptance.ps1` 仍只有单次 `RunItem`，46 项及批次操作仍需逐条手工触发；
2. **`D02` 尚未直通且时序待校准**：`dual_online` 双机模式下 `D02` 仍需拆分链执行；`client/tests/e2e/sim-device/device-scenarios.ts` 中 `scenarioD02` 的 `goOnline(a.serial)` 位于 B 完成两次打卡与终点上传之前；
3. **`D04` 执行端与续跑机制未闭环**：`device-scenarios.ts` 中 `scenarioD04Staged` 仍硬编码 `const durationS = 300`（未对齐最新 120 秒正式标准）；`staged.py` 的 `add_stage_part` 尚缺部件级文件内容 SHA-256 清单与完整续跑状态机；`run_v2_acceptance.ps1` 仍从临时 `scratch` 回读 `device.json`；
4. **普通阶段受控恢复与设备守护未补齐**：`run_sim_device.ps1` 的 `-RestoreOnly` 强制依赖 `ChainDir`，无法覆盖普通设备阶段中断恢复；`power.ps1:110` 与 `restoration.ps1:301` 仍硬编码 `input swipe 600 2300 600 400 120`；`cdp.ts` 与 `Restore-SimAdbForwards` 尚未实现“仅回收本次创建转发”。

> 既有单测基线：`scripts/sim-gate/test_staged_acceptance.py` 当前为 **29 个 `test_*` 测试方法**（所有改动须保持既有 29 项全绿并按行为补齐新反例）。

### 1.3 第一版明确裁减项（保持架构精简）

第一版明确不纳入以下 7 项：
1. `-ConcurrentD04`（双机并发 D04，保持自动串行）；
2. `-SharedSrcDir`（共享源码树复用，保持各阶段独立源码副本与独立运行根）；
3. 跨批次自动恢复（Auto-Heal 仅限同批次受控恢复）；
4. 全局勿扰模式（DND）修改（沿用既有 `wakeup_for_keyguard_notification=0`）；
5. 无线 ADB 及 `hardware_serial`/`transport_serial` 全面拆分（仅保留只读 `ro.serialno` 交叉观测）；
6. 构建与 PC 门禁期间的设备常亮守护；
7. `-FinalizeOnStop`（手动提前封口继续沿用既有显式 `Finalize`）。

### 1.4 验收红线与现行裁决边界

1. 完整正式批次清单 46 项（`G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`）与全部 W01–W12 / M01–M15 / F01–F21 断言零删减，`failed == 0`、`skipped == 0`。
2. 严禁伪造业务响应、直接写业务 SQLite、篡改时钟、覆盖或删除历史失败 attempt、或将历史报告无验证地伪装为当前批次新阶段。
3. 保留完整 46 项 `RunAll` 路径的同时，**与最新 2026-12-26 裁决并存**：同业务代码、同构建测试 APK 且仅脚本/文档变化时，允许复用经核实的既有 PASS 证据；符合条件的 Quick 或独立分项报告经主控台核实后可补登记正式签收（单份 `DeviceFast` 报告本身仍永久 `release_eligible = false`）。
4. `D02`/`D03` 必须走真实飞行模式/Wi-Fi 断网与真实 LAN 通信，严禁 `adb reverse`。
5. `D04` 必须由两台不同真机各自完成 **120 秒**真实锁屏 + `battery unplug` 计量，固定 120 样本 / 24 窗，每机独立 ≥114 样本、≥23 窗、覆盖率 ≥95%、注入率 ≥99%、最长缺失 ≤30 秒，不平均、不补造、不拼接中断前后时间段；历史合规 300 秒报告保留原始测量事实，不裁剪、不修改历史分母。
6. 正式包 `com.orienteering.app` 数据与系统安全锁绝不触碰；Release APK 物理隔离审计（R01–R03）与签名绑定不放宽。
7. 保持不可覆盖阶段证据包、`manifest.sha256`、`stage.json` 哈希与 `batch-evidence.sha256` 全量核验；全链路统一判定优先级：`RESTORE_FAILED > INVALID_EVIDENCE > BLOCKED_ENV > IN_PROGRESS > NEEDS_FIX > PASS`。

---

## 二、核心架构设计

### 2.1 独立不可变批次模式：`dual_online` vs `staged_single`

将 `dual_online` 定义为创建批次时冻结且不可变的独立执行模式，写入 `batch.json` 的 `execution_profile` 并**纳入 `_batch_identity_digest` 与阶段绑定**：

| 校验层 | `dual_online`（全真机双 USB 常驻模式） | `staged_single`（既有分时兼容模式） |
| --- | --- | --- |
| **批次声明（不可变）** | 冻结 `execution_mode = "dual_online"`、`probe_mode = "dual_online"`、`d02_mode = "dual_direct"`、`d04_mode = "staged_serial"`、`contract_version = 3`；纳入 `_batch_identity_digest`，禁止暂停续跑期间篡改或模式切换 | 冻结 `execution_mode = "staged_single"`、`probe_mode = "staged_business"`、`d02_mode = "staged_chain"`、`d04_mode = "staged_serial"` |
| **旧契约兼容边界** | 新契约版本（`contract_version >= 3`）缺失必填 `execution_profile` 一律判 `INVALID_EVIDENCE`，严禁自动推断宽松默认值 | 历史旧契约批次按旧契约只读解释；`Legacy` 永远只读、不可签收 |
| **探针边界与冻结** | 只读双机快速探针（仅证明当前双 USB 环境具备运行前提，不宣称后端未监听时的完整业务 LAN 可达性）：校验两台在线真机非模拟器、A/B 身份互异且匹配 `device_specs`、正式包在位、电源/锁屏可读、电量 ≥25% 且无 `UPDATES STOPPED`、无 `adb reverse`、阶段端口空闲。**首次设备阶段开始后冻结批次探针**，禁止 `set_probe` 替换为异模式探针或无痕覆盖原摘要 | 沿用既有业务探针（遵循 `9411128` 免拔插裁决，不恢复强制物理离线限制） |
| **端点硬隔离** | **全部 `D01–D06` 仅允许 `real_device`**；`_validate_endpoint_policy`、`_validate_device_stage`、`aggregate_batch` 明确拒绝 `android_emulator`、`web_browser` 及旧 `D02` 分时链混入 | 保持既有端点策略 |
| **阶段实机复核** | 每次取得设备锁后重验设备 serial、只读 `ro.serialno`、角色、已装固定测试 APK SHA-256；后端启动后复用并增强 `run_sim_device.ps1` 既有真机 `curl <LAN>/health` 检查（记录所选 LAN 地址、设备角色、服务端实例标识与健康结果） | 同既有规则 |
| **汇总重验** | `aggregate_batch` 仅从已封存阶段文件重算并复核全部绑定，绝不盲信传入的 `PASS` 标记 | 同既有规则 |

> **证据脱敏与白名单规范**：受控隔离证据根按白名单保留必要绑定字段（角色、设备标识、型号、电源/锁屏/网络读数、时间戳与哈希）；公开摘要使用角色与脱敏标识；严禁将明文 `run_token`、`admin_password`、PIN、会话凭据或表单密钥写入任何阶段或批次证据包。

### 2.2 `D02` 双真机直通闭环：`dual_direct`

在 `dual_online` 模式下，`D02` 采用单阶段双真机直通（不改动既有 `staged_single` 下的 `A1→B→A2` 分时链）：

1. **修正 `device-scenarios.ts` 中 `scenarioD02` 的业务时序**：
   `A 断网证明 → A 离线起表与打卡（服务端核验未收到） → 物化 A 本地旧段（公开接口 + App 自身 run_token） → 记录 A 本地真实 attempt ID 与旧段摘要 → 裁判签发一次性取回码 → B 真实领用同身份续跑 → B 完成两次真实打卡、终点停表与新段上传 → 服务端核验 B 两条打卡与新段已入库 → A 执行 goOnline 回网 → 旧 run_token 请求返回 401 INVALID_TOKEN → 双通道停传观察 → 验证 M08/M09 账号与缓存隔离 → 外层 PowerShell 执行双机基线恢复`
2. **双通道停传三条件**：
   - 至少一个真实上传通道观察到会话失效（`401 INVALID_TOKEN` / `auth_failed`）；
   - 业务上传与轨迹上传两通道均处于停止发送旧态的状态（或存在共同停止机制的状态日志证据）；
   - 按客户端既有重试窗口完成回网后观察，确认观察期间数据库 `punch_attempts` 集合、`run_tracks` 段清单与旧段摘要完全无新增、无变更。
3. **两层分离的结构化证据与主机单调时序**：
   - **业务层证据（TypeScript 场景产出 `d02-direct-evidence.json`，脱敏）**：`identity`、`timeline`（**统一采用同一主机协调器单调时钟与有序事件序号**，严格校验 `a_offline < b_redeemed < b_uploaded < a_online < a_auth_failed`，设备自身时钟仅作附加观测）、`a_offline`、`b_takeover`、`a_reconnect`、`isolation`；
   - **恢复层证据（外层 PowerShell 恢复结束后产出 `device-run.json` 与分角色 `restore-A.json`/`restore-B.json`）**：记录双机保存/恢复/回读、锁释放与端口释放；
   - **最终审计层（`staged.py` `_validate_d02_stage`）**：联合复核业务证据与恢复证据后封存。

### 2.3 `D04` 自动串行（120 秒统一口径）、部件级封存与 9 级续跑决策表

第一版固定采用双 USB 常驻 + 自动串行（统一采用现行 120 秒标准，无需物理拔线）：

1. **统一执行时长与判定阈值（对齐 `9eec6b6` / `9411128`）**：
   - 同步修改 `device-scenarios.ts` 中 `scenarioD04Staged`（及核对双机同步路径），消除 `const durationS = 300` 硬编码，改为从已验证的批次/manifest 配置读取正式 **120 秒**（`expected_samples=120`、`required_samples=114`、`expected_windows=24`、`required_windows=23`、`coverage>=95%`、`injection>=99%`、`max_gap<=30s`），锁屏证明、覆盖分析、原始文件与结果摘要统一使用该实际时长；禁止运行中自由覆盖。
   - 历史合规的 300 秒报告保留原始测量事实与分母，不裁剪、不改写。
2. **部件级内容摘要绑定与去 `scratch` 依赖**：
   - 归档采用可识别的临时写入阶段与明确完成标记，中断时禁止覆盖已生成的正式证据文件；
   - `add_stage_part` 写入 `A` 或 `B` 部件时，立即逐文件计算全部证据文件 SHA-256，写出 `evidence/device-<role>/part-manifest.sha256`（清单本身不纳入自身逐文件哈希集合），并将清单自身摘要 `part_manifest_sha256`、文件哈希映射、部件结果状态、实际设备身份与恢复结果绑定至 `stage.json` 与批次账本；
   - 暂停、续跑、追加下一部件及最终 `complete_stage` 前强制重算核验已有部件；
   - 最终组装 D04 `device_endpoints` 与 `recovery` 一律从已归档目录（`stages/<stage_id>/evidence/device-{A,B}/device-run.json` 与 `stage.json`）读取，彻底解除对临时 `scratch` 目录的依赖（未完成恢复的原始基线与恢复日志除外，不得提前清理）。
3. **开放 `D04` 阶段 9 级优先级续跑决策表（闭环 R3-03）**：

| 优先级 | 当前开放 D04 阶段状态 | 确定性处理策略 |
| ---: | --- | --- |
| 1 | 仍有活跃执行者持锁 | 立即 `BLOCKED_ENV` 阻断重复运行 |
| 2 | A 或 B 任一角色存在待恢复（pending） | 优先进入受控恢复事务，禁止跳过恢复直接续跑 |
| 3 | 任一已登记部件摘要、身份或文件集合异常 | 判 `INVALID_EVIDENCE` 并关闭当前 attempt，不认可原部件 |
| 4 | 存在未完成的半归档文件或账本不一致 | 保留现场证据（禁止覆盖），关闭不完整 attempt |
| 5 | A 或 B 任一部件业务失败或恢复失败 | 保留失败记录并关闭该 attempt，待恢复完成后建新 attempt 重跑 |
| 6 | A、B 两部件均有效归档且非重叠 | 重验两份部件摘要后直接完成统一封存，不重复测量 |
| 7 | 仅 A 完整有效且不存在 B 遗留/失败/待恢复 | 跳过 A，仅执行 `D04-B` |
| 8 | 真正空白的新阶段 | 从 `D04-A` 开始执行 |
| 9 | D04 已完成 `PASS` | 拒绝重复执行 |

### 2.4 源码与运行隔离边界

- `<BatchDir>/build/src` 仅归 `BuildBatch` 专用，构建完成后冻结，不作为 `G`/`S`/`D` 可写运行树；
- `G01–G31`、`S01–S06`、`D01–D06` 保持各自独立源码副本与独立运行根；
- 复用经完整性校验的 `uv`/`pnpm` 离线下载缓存与固定测试 APK（复核并沿用 `preflight.ps1` 既有按安装状态与 APK SHA-256 跳过重装判定，仅对隔离测试包按规则 `pm clear`，严禁触碰正式包或待续 D02 链）。

### 2.5 普通阶段与链阶段的同批次受控恢复事务

严格禁止跨批次自动恢复，区分两类恢复入口：
- **D02 分时链恢复（沿用既有）**：`-RestoreOnly -DeviceRole <A|B> -ChainDir <dir>`；
- **普通设备阶段受控恢复（新增，覆盖 `D01`/`D02 直通`/`D03`/`D04`/`D05`/`D06`）**：`run_sim_device.ps1 -RestoreStage` / `run_v2_acceptance.ps1 -Action RestoreStage`，显式绑定 `BatchDir`、`StageId`、`Attempt`、`DeviceRole`、`BaselineDir` 与执行租约（`lease_id`、`pid`、`process_start_time`），不依赖 `ChainDir`。

**普通阶段受控恢复 10 步事务**：
`识别原执行租约 → OS 排他锁 + PID 与启动时间核实原进程已真实终止（绝不以超时或同 batch_id 推定，取得恢复锁后二次复核防竞态空档，兼容 PID 复用检查） → 校验批次/阶段/设备归属 → 核验基线文件摘要 → 取得受控恢复锁 → 逐角色执行 Restore-SimPair 并回读（保留非本次角色 pending） → 追加独立恢复事件 → 将原中断/失败的开放 attempt 关闭并保留历史 → 同步共享恢复日志与批次 pending → 释放锁，后续由 RunAll -Resume 建立新 attempt`。

**生命周期状态与正式评定结果分离**：
- 执行生命周期字段使用 `COMPLETED` / `INTERRUPTED` / `FAILED`；
- 正式评定结果沿用既有 6 级契约（`RESTORE_FAILED > INVALID_EVIDENCE > BLOCKED_ENV > IN_PROGRESS > NEEDS_FIX > PASS`），严禁未映射生命周期字符串直接进入 `aggregate_batch` 干扰退出码。

### 2.6 `RunAll` 编排器、`DeviceFast` 独立诊断与补登记并存

1. **入口与默认模式边界**：
   - `RunAll` 为新建全自动编排入口，默认 `dual_online`，顺序调用既有分项执行、归档、恢复与汇总能力，不恢复旧式整套直接签收；
   - 既有 `RunItem` 在旧参数下保持原有分时契约不变。
2. **正式批次状态机与复用/补登记边界**：
   - 失败、阻断或 `-FailFast` 早停：先完成资源与设备恢复及审计落盘，**保持批次未封口**，仅输出只读 `Status`；
   - 同提交、同构建、同清单下允许对未封口批次 `-Resume`；`-Only` 接收逗号分隔字符串（兼容 PS 5.1 `-File`），仅接受未完成或失败项，拒绝已 `PASS` 项；
   - 自动 `Finalize` 仅在 `Full + Release` 批次下经完整只读汇总预检（46 项全 PASS、零无效证据、零未跟踪阶段、零身份/探针/构建异常、零 pending、零未完成部件）后触发；手动提前封口沿用既有显式 `Finalize`（且不得使仍有 pending 的设备失去恢复入口，未完成/失败批次封口永不授予正式签收资格）；
   - **跨提交复用与补登记并存**：新候选可建新批次，但不作废符合 2026-12-26 裁决的历史合格证据（同应用业务代码、同构建测试 APK、仅脚本或文档变化）；符合条件的 Quick 或独立分项报告经主控台核实原始候选提交、业务代码一致性、同构建 APK 摘要、覆盖断言、设备身份与完整恢复记录后可补登记正式签收（原始证据不可修改，补登记独立留痕；工具本身仍保持严格批次绑定，不把补登记能力误述为 `staged.py` 自动放宽）。
3. **`Quick DeviceFast` 独立六项诊断**：
   - 运行 `D01–D06`（`D04` 为统一 120 秒窗口），输出独立诊断报告 `reports/device-fast-diagnostic.{json,md}` 与按 6 级优先级的退出码，硬编码 `release_eligible = false`，不弱化正式 `aggregate_batch` 46 项完整性检查。

### 2.7 最小设备守护、CDP 精确回收与电源/屏幕基线

1. **统一动态滑屏与屏幕/电源恢复顺序**：
   - 替换 `power.ps1:110` 与 `restoration.ps1:301` 硬编码滑屏为 `Invoke-SimSwipeUnlock`（仅在唤醒且非安全滑动锁屏下有限重试并回读，遇安全锁/未知弹窗阻断）；
   - 防休眠限定在设备阶段持锁并保存完整 `stay_on_while_plugged_in` 位掩码后执行；进入 `D04` 锁屏前显式置 `0` 关闭常亮影响，测量结束后精确恢复原位掩码；
   - 严格按顺序恢复：`业务完成 → 恢复电池真实供电 → 恢复网络与测试权限 → 恢复辅助设置 → 恢复原常亮位掩码 → 恢复原屏幕 awake 状态 → 最终回读`，并同步调整 `Restore-SimPowerState` 在原始基线为息屏时的成功判据（不因正确还原息屏而误报 `RESTORE_FAILED`）；若已改设备状态且最终恢复未完成，保持最高优先级 `RESTORE_FAILED`。
2. **真实电量门禁（≥25%）**：在 `battery unplug` 前读取，检测并阻断 `UPDATES STOPPED` 或未知读数；进入 `D04` 前复检；恢复时只核验真实供电状态，不要求电量百分比回退。
3. **CDP 精确归属回收**：
   - `cdp.ts` 建立每条 `adb forward` 后立即持久化 `(serial, local_port, remote_socket, pid, run_id)` 至本次运行的 `cdp-forwards.json`（按设备/端口独立登记，避免多设备互相覆盖）；
   - 结束清理与 `Restore-SimAdbForwards` 均仅按归属清单核对当前 `localabstract:webview_devtools_remote_<pid>` 后精确移除本次创建转发（已消失跳过、已被他用或归属不明则留诊断记录不误删），同步取消 `Restore-SimAdbForwards` 对非基线新增转发的无差别差集删除。
4. **异常矩阵**：沿用既有 `wakeup_for_keyguard_notification=0`（不改全局 DND）；保留 ADB 掉线分级（业务前有限重试、`unauthorized` 阻断、`D04` 计量中掉线失败、恢复中掉线 `RESTORE_FAILED`、不默认全局重启 `adb server`）与 MIUI/HyperOS 弹窗有限超时+脱敏诊断阻断。

---

## 三、两任务串行实施拆分与文件授权边界

严格**两任务串行**实施（任务 1 独立检验 PASS 并合入 `master` 后，任务 2 基于包含任务 1 的最新 `master` 建立独立 worktree 开展）：

| 文件 / 模块 | 任务 1（编排、契约、双机核心与基础观测） | 任务 2（设备守护、CDP 精确回收与恢复加固） |
| --- | --- | --- |
| `scripts/sim-gate/manifest.json` | 冻结 `execution_profiles`、`d02.dual_direct`、`min_battery_level`（保持最新 120s 正式阈值） | 原则上不改 |
| `scripts/sim-gate/staged.py` | 不可变 `execution_mode`（入 `_batch_identity_digest`）、`dual_online` 探针与冻结、`D02 dual_direct` 联合复核、`D04` 部件级 `part-manifest.sha256` 与 9 级续跑、普通阶段恢复事务与生命周期/评定分离、`DeviceFast` 独立诊断 | 仅在恢复事务需补字段时按明确授权修订 |
| `scripts/sim-gate/test_staged_acceptance.py` | 保持既有 29 项全绿，按行为参数化补齐核心反例（探针/模式/D02/D04 9 级续跑/120s/RestoreStage/DeviceFast/兼容） | 补齐设备守护、位掩码、电量、屏幕基线与 CDP 精确回收回归测试 |
| `client/tests/e2e/sim-device/device-scenarios.ts`（含 `device-runner.ts`） | `scenarioD02` 后移 `goOnline` + 双通道停传 + 脱敏业务证据；`scenarioD04Staged`（及同步路径核对）统一对齐 120s | 补充超时弹窗与设备异常诊断 |
| `scripts/sim-device/adb.ps1` | 补齐最小只读观测（`ro.serialno`、真实电量、`UPDATES STOPPED` 检测） | 补充动态滑屏与设备辅助加固 |
| `scripts/run_sim_device.ps1` | `D02 dual_direct` 归档、每阶段持锁重验与既有 LAN `/health` 增强、普通阶段 `-RestoreStage` 与租约 | 接入设备守护与精确转发回收接线 |
| `scripts/run_v2_acceptance.ps1` | `-Action RunAll`（`-Resume`/`-Profile`/`-Only`/`-FailFast`）、`-Scope dual-online`、`D04` 9 级续跑（去 `scratch` 依赖）、`-Action RestoreStage`、`DeviceFast` 独立报告 | 补充恢复与守护接线 |
| `scripts/sim-device/preflight.ps1`、`power.ps1`、`restoration.ps1` | 冻结最小只读输入与恢复结果契约 | 替换两处硬编码滑屏、设备阶段 `stay_on` 位掩码还原校验、电量 ≥25% 门禁与 `D04` 前复检、屏幕 `awake` 基线还原、`Restore-SimAdbForwards` 按归属精确回收 |
| `client/tests/e2e/sim-device/cdp.ts` | 保持原主体不变 | 持久化 `cdp-forwards.json` 并按 PID/socket 精确回收 |
| `docs/testing/v2-acceptance-guide.md`、`docs/testing/v2-gates-reference.md` | 同步主体验收契约、探针、D02/D04/RunAll、DeviceFast 与补登记边界 | 补充最终设备守护、CDP 与异常诊断操作规则 |

---

## 四、验证计划与单测覆盖行为

### 4.1 无设备单测覆盖（既有 29 项 + 行为参数化反例）

- **模式与探针**：合法 `dual_online` 放行；混入模拟器/浏览器/旧分时链阻断；角色互换/硬件身份相同/未知硬件身份阻断；提交/APK/签名/模式不一致阻断；暂停后篡改 `execution_profile` 阻断；新契约缺失必填模式判 `INVALID_EVIDENCE` 绝不降级；首次设备阶段开始后禁止 `set_probe` 异模式替换。
- **D02 与 D04（120s 统一口径 + 9 级续跑）**：`D02 dual_direct` 缺断言/时序倒置/缺结构化证据/A 回网后新增旧打卡或轨迹变化/任一角色恢复失败阻断；`D04` 120s 固定分母与阈值核验、历史 300s 报告保留原始事实；`D04` 部件归档后文件篡改阻断；A 有效且 B 无遗留时 `-Resume` 仅跑 B（不依赖 `scratch`）；A 有效但 B 失败/半归档/B 待恢复均按 9 级优先级处理不覆盖已有文件。
- **状态机、恢复与守护**：`DeviceFast` 6 项独立报告通过且 `release_eligible=false`；失败未封口同提交重测保留历史；已封口 `-Resume` 与已 `PASS` `-Only` 拒绝；其他批次/合法待续链/同批次活跃持锁（含 PID 复用校验）禁止自动恢复；普通非链阶段恢复中断后可安全续处理、关闭原失败 attempt 保留历史并建新 attempt；无关 CDP 转发不被误删；非零常亮位掩码在 D04 关闭后精确还原；原始息屏基线正确还原不误报失败；未知电量或 `UPDATES STOPPED` 阻断；历史批次与 `Legacy` 只读解析 100% 兼容。

### 4.2 轻量验证命令

```powershell
# PowerShell 语法解析（单引号防外层变量展开，错误返回非零退出码）
powershell -NoProfile -Command '
$errs = @()
Get-ChildItem scripts -Recurse -Filter *.ps1 | ForEach-Object {
    $t = $null; $e = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$t, [ref]$e)
    if ($e.Count) { $errs += ($_.FullName + ": " + (($e | ForEach-Object Message) -join "; ")) }
}
if ($errs.Count) { $errs | ForEach-Object { Write-Error $_ }; exit 1 }
Write-Host "PS1 syntax OK"
'

# 分项核心、报告、审计与轨迹覆盖单测（隔离、无设备/无 SDK）
python -B -m unittest scripts/sim-gate/test_report.py scripts/sim-gate/test_release_audit.py scripts/sim-gate/test_staged_acceptance.py
python -B scripts/sim-device/test_track_coverage.py
pnpm --dir client typecheck
```

### 4.3 双真机端到端验证

任务 1、任务 2 分别通过独立检验并合入 `master` 后，在仓库外隔离运行根执行双 USB 常驻 `RunAll -Profile DeviceFast` 验证零插拔跑通 `D01–D06`（含 D04 120s 实测与完整基线恢复）；正式 Gate 签收可走完整 46 项 `RunAll -BatchMode Release` 或按 2026-12-26 裁决经主控台核实复用/补登记。

---

## 五、已确认的裁决口径（C01–C08，随选项 A 一并定稿）

- **C01｜双真机探针模式**：批准 `dual_online` 独立全真机模式及只读快速探针；首次设备阶段开始后冻结探针，执行批次、阶段及汇总三层复核；既有业务探针遵循最新免拔插裁决，不恢复另一角色必须物理离线的限制。
- **C02｜D02 双真机直通**：批准 `dual_direct`，保留 A 真实失联、B 完成打卡及新段入库后 A 回网、旧会话失效、双通道停传三条件、账号隔离和双机恢复；业务与恢复证据分层生成，联合审计。
- **C03｜RunAll 自动编排**：批准新增 `RunAll`，默认 `dual_online`，保留原 `RunItem` 单项执行与旧分时契约；完整批次按 46 项条件及完整只读汇总预检后自动 `Finalize`，同时保留负责人已批准的历史合格证据补登记路径。
- **C04｜批次续跑及跨提交复用**：批准失败不自动封口，同候选、同构建下允许未封口批次重测；新候选可建新批次，对同业务代码、同构建测试 APK 且仅脚本或文档变化的情况允许按 2026-12-26 裁决复用已核实的合格证据并保留审计记录；第一版不设 `-FinalizeOnStop`。
- **C05｜D04 自动串行**：采用最新负责人批准的正式 **120 秒**窗口（固定 120 样本、24 窗，每机独立 ≥114 样本、≥23 窗，覆盖率 ≥95%、注入率 ≥99%、最长缺失 ≤30 秒）；保持自动串行、独立测量、部件级摘要封存与 9 级续跑决策表。
- **C06｜受控恢复**：批准普通设备阶段 `RestoreStage`，禁止跨批次自动恢复，禁止触碰活跃执行者及合法待续业务链；恢复失败及中断历史永久保留；已完整封存的 `D04-A` 部件仅在 B 尚无失败、待恢复或不完整归档时允许继续执行。
- **C07｜设备守护**：批准设备阶段持锁后的最小防休眠措施、真实电量门禁、动态滑屏及按序屏幕/电源基线恢复；暂缓全局 DND；原始位掩码精确还原；恢复失败维持最高阻断优先级。
- **C08｜Quick DeviceFast**：批准六项独立诊断报告及 120 秒实际执行；单份诊断报告不独立授予整个版本发布资格；符合 2026-12-26 裁决的 Quick 或独立分项合格报告经核实后可用于正式补登记，保留来源、覆盖范围及恢复证据。
