# V2 双真机零插拔全自动验收方案（R3 修订草案）

> 状态：R3 修订完成，待 R3 独立复核与负责人书面裁决（**方案文档，不构成实施授权或验收口径变更**）
> 修订日期：2026-12-26（闭环 R2 独立审核全部 4 项阻断 R2-01–R2-04 与 7 项建议 T01–T07）
> 基准主干：`master`（`5d9e17d` 及之后）
> 关联文档：[V2 无人值守验收指南](../testing/v2-acceptance-guide.md)、[V2 门禁与用例索引](../testing/v2-gates-reference.md)

---

## 一、背景、现状核实与设计边界

### 1.1 现场硬件前提（双 USB 常驻）

当前主机已具备两台真机同时 USB 直连条件（2026-12-26 只读 `adb` 实测）：

| 角色 | 机型 | Model / Product | Android | 只读观测事实 |
| --- | --- | --- | --- | --- |
| A | 小米 17 Ultra | `25128PNA1C` / `nezha` | 17 | ADB 在线已授权（`device`）、当前 `showing=false`、`verifier_verify_adb_installs=0`、三包已装 |
| B | 小米 12 Ultra | `2203121C` / `thor` | 15 | ADB 在线已授权（`device`）、当前 `showing=false`、包验证未启用（`null`）、三包已装 |

> 注：`showing=false` 仅表示查询瞬间未显示锁屏界面，不单独作为“无安全锁”的充分证明；无安全锁前提由人工一次性关闭锁屏密码保证，运行期仍以系统锁屏策略回读与非安全滑屏复核为准。

### 1.2 现状问题精确核查（经 R1/R2 源码对照校准）

1. **分时拆链与探针约束导致频繁人工插拔**：`scripts/sim-device/business_probe.ps1` 的 `Test-OtherRoleOffline` 强制另一角色离线；正式 `D02` 需依次运行 `dual` + `A1` + `B` + `A2` + `RestoreChainRole B`。
2. **缺少顶层分项自动编排器**：`scripts/run_v2_acceptance.ps1` 仅提供单次 `RunItem`，46 项及批次操作全靠手工逐条触发。
3. **`D02` 现有双机路径存在时序与证据缺口**：`client/tests/e2e/sim-device/device-scenarios.ts` 中 `scenarioD02` 的 `goOnline(a.serial)` 位于 B 完成两次打卡与终点上传之前，且缺少面向 `dual_direct` 汇总器复核的完整结构化证据。
4. **`D04` 部件完整性与 `Quick` 串行时长缺口**：`staged.py` 的 `add_stage_part` 尚未为单个部件生成文件内容 SHA-256 清单，且 `run_v2_acceptance.ps1` 最终仍从 `scratch` 读取 `device.json`；`device-scenarios.ts` 的 `scenarioD04Staged` 固定 `durationS = 300`，未按 `Quick` 诊断模式区分 120 秒。
5. **普通设备阶段缺少同批次受控恢复入口**：`run_sim_device.ps1` 的 `-RestoreOnly` 绑定 `ChainDir`，无法直接覆盖 `D01`/`D02 直通`/`D03`/`D04`/`D05`/`D06` 的中断恢复。
6. **设备守护与 CDP 精确回收缺口**：`power.ps1:110` 与 `restoration.ps1:301` 仍硬编码 `input swipe 600 2300 600 400 120`；`cdp.ts` 与 `Restore-SimAdbForwards` 尚未建立“仅回收本次创建转发”的归属机制。
7. **既有单测基线**：`scripts/sim-gate/test_staged_acceptance.py` 现有 **29 个 `test_*` 测试方法**。

### 1.3 第一版明确裁减项（非零插拔必需，保持移除）

第一版明确不纳入以下 7 项：
1. `-ConcurrentD04`（双机并发 D04）；
2. `-SharedSrcDir`（共享源码树复用）；
3. 跨批次自动恢复（Auto-Heal）；
4. 全局勿扰模式（DND）修改；
5. 无线 ADB 及 `hardware_serial`/`transport_serial` 全面拆分（仅保留只读 `ro.serialno` 观测与交叉核对）；
6. 构建与 PC 门禁期间的设备常亮守护；
7. `-FinalizeOnStop`（继续沿用已有显式 `Finalize` 操作，避免与待恢复态冲突）。

### 1.4 不可退让的 6 条验收红线

1. 强制清单 46 项（`G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`）与全部 W01–W12 / M01–M15 / F01–F21 断言零删减，`failed == 0`、`skipped == 0`。
2. 严禁伪造业务响应、直接写业务 SQLite、篡改时钟、跨提交/跨批次拼接报告、覆盖或删除历史失败 attempt。
3. `D02`/`D03` 必须走真实飞行模式/Wi-Fi 断网与真实 LAN 通信，严禁 `adb reverse`。
4. `D04` 正式验收必须由两台不同真机各自完成 300 秒真实锁屏 + `battery unplug` 计量与独立阈值（≥285/300 样本、≥57/60 窗、≥95%、≥99%、≤30 s），不平均、不补造、不拼接中断前后的时间段。
5. 正式包 `com.orienteering.app` 数据与系统安全锁绝不触碰；Release APK 物理隔离审计（R01–R03）与签名绑定不放宽。
6. 保持不可覆盖阶段证据包、`manifest.sha256`、`stage.json` 哈希与 `batch-evidence.sha256` 全量核验；全链路统一判定优先级 `RESTORE_FAILED > INVALID_EVIDENCE > BLOCKED_ENV > IN_PROGRESS > NEEDS_FIX > PASS`。

---

## 二、R3 核心架构设计

### 2.1 独立不可变批次模式：`dual_online` vs `staged_single`

将 `dual_online` 定义为创建批次时冻结且不可变的独立执行模式，写入 `batch.json` 的 `execution_profile` 并**纳入 `_batch_identity_digest` 与阶段绑定**：

| 校验层 | `dual_online`（全真机双 USB 常驻模式） | `staged_single`（既有单线分时兼容模式） |
| --- | --- | --- |
| **批次声明（不可变）** | 冻结 `execution_mode = "dual_online"`、`probe_mode = "dual_online"`、`d02_mode = "dual_direct"`、`d04_mode = "staged_serial"`、`contract_version = 3`；纳入 `_batch_identity_digest`，禁止暂停续跑期间篡改或模式切换 | 冻结 `execution_mode = "staged_single"`、`probe_mode = "staged_business"`、`d02_mode = "staged_chain"`、`d04_mode = "staged_serial"` |
| **旧契约兼容边界** | 新契约版本（`contract_version >= 3`）缺失必填 `execution_profile` 一律判 `INVALID_EVIDENCE`，严禁自动推断宽松默认值 | 历史旧契约批次缺少 `execution_profile` 时按旧契约只读解释；`Legacy` 永远只读、不可签收 |
| **探针边界与冻结** | 只读双机快速探针（仅证明当前双 USB 环境具备运行前提，不宣称后端未监听时的完整业务 LAN 可达性）：校验两台在线真机非模拟器、A/B 身份互异且匹配 `device_specs`、正式包在位、电源/锁屏可读、电量 ≥25% 且无 `UPDATES STOPPED`、无 `adb reverse`、阶段端口空闲。**首次设备阶段开始后冻结批次探针**，禁止 `set_probe` 替换为异模式探针或无痕覆盖原摘要 | 维持既有 `business_feasibility` 强校验，绝不放宽 |
| **端点硬隔离** | **全部 `D01–D06` 仅允许 `real_device`**；`_validate_endpoint_policy`、`_validate_device_stage`、`aggregate_batch` 明确拒绝 `android_emulator`、`web_browser` 及旧 `D02` 分时链混入 | 保持既有端点策略 |
| **阶段实机复核** | 每次取得设备锁后重验设备 serial、只读 `ro.serialno`、角色、已装固定测试 APK SHA-256；后端启动后**复用并增强 `run_sim_device.ps1` 既有真机 `curl <LAN>/health` 检查**（记录所选 LAN 地址、设备角色、服务端实例标识与健康结果） | 同既有规则 |
| **汇总重验** | `aggregate_batch` 仅从已封存阶段文件重算并复核全部绑定，绝不盲信传入的 `PASS` 标记 | 同既有规则 |

> **证据脱敏与白名单规范**：原始诊断快照仅在受控隔离证据根按白名单保留必要绑定字段（角色、设备标识、型号、电源/锁屏/网络读数、时间戳与哈希）；公开摘要使用角色与脱敏标识；**严禁将明文 `run_token`、`admin_password`、PIN、会话凭据或表单密钥写入任何阶段或批次证据包**。

### 2.2 `D02` 双真机直通闭环：`dual_direct`

在 `dual_online` 模式下，`D02` 采用单阶段双真机直通（不改动既有 `staged_single` 下的 `A1→B→A2` 分时链）：

1. **修正 `device-scenarios.ts` 中 `scenarioD02` 的业务时序**：
   `A 断网证明 → A 离线起表与打卡（服务端核验未收到） → 物化 A 本地旧段（公开接口 + App 自身 run_token） → 记录 A 本地真实 attempt ID 与旧段摘要 → 裁判签发一次性取回码 → B 真实领用同身份续跑 → B 完成两次真实打卡、终点停表与新段上传 → 服务端核验 B 两条打卡与新段已入库 → A 执行 goOnline 回网 → 旧 run_token 请求返回 401 INVALID_TOKEN → 双通道停传观察 → 验证 M08/M09 账号与缓存隔离 → 外层 PowerShell 执行双机基线恢复`
2. **双通道停传三条件**：
   - 至少一个真实上传通道观察到会话失效（`401 INVALID_TOKEN` / `auth_failed`）；
   - 业务上传与轨迹上传两通道均处于停止发送旧态的状态（或存在共同停止机制的明确状态日志证据）；
   - 按客户端既有重试窗口完成回网后观察，确认观察期间数据库 `punch_attempts` 集合、`run_tracks` 段清单与旧段摘要完全无新增、无变更。
3. **两层分离的结构化证据与时钟口径**：
   - **业务层证据（TypeScript 场景产出 `d02-direct-evidence.json`，脱敏）**：
     - `identity`（`event_id`、`run_id`、A/B 角色与设备标识、选手身份/组别/模式）；
     - `timeline`（**统一使用同一主机协调器的单调时钟与有序事件序号**，严格校验 `a_offline < b_redeemed < b_uploaded < a_online < a_auth_failed`；设备自身时钟仅作附加观测）；
     - `a_offline`（断网证明、离线起表、A 旧本地 `attempt_ids`、旧段 `segment_key` 与 `content_sha256`）；
     - `b_takeover`（一次性码领用确认、B 真实持久化 `attempt_ids`、B 新段 `segment_key` 与 `content_sha256`）；
     - `a_reconnect`（回网证明、401 观测、双通道停传状态与观察窗口前后 DB 不变核验）；
     - `isolation`（M08/M09 账号隔离检查）。
   - **恢复层证据（外层 PowerShell 恢复结束后产出 `device-run.json` 与分角色 `restore-A.json`/`restore-B.json`）**：记录双机保存/恢复/回读、锁释放与端口释放；最终由 `staged.py` `_validate_d02_stage` 联合复核业务证据与恢复证据后封存，无需由 TypeScript 提前生成恢复字段。

### 2.3 `D04` 自动串行、部件级完整性封存与中断续跑（闭环 R2-01）

第一版固定采用双 USB 常驻 + 自动串行（无需物理拔线），并补齐部件级完整性与续跑闭环：

1. **部件级内容摘要绑定（修复 `add_stage_part` 缺口）**：
   - `add_stage_part` 写入 `A` 或 `B` 部件时，立即对部件全部证据文件逐文件计算 SHA-256，生成部件清单 `evidence/device-<role>/part-manifest.sha256` 并将 `part_manifest_sha256`、文件哈希映射、部件状态（`PASS`/`FAIL`/`INVALID`）、设备身份与恢复结果绑定写入 `stage.json` 与批次账本；
   - 暂停、续跑、追加 `B` 部件以及最终 `complete_stage` 封存前，**强制重算并复核已有部件全部文件 SHA-256**；任何文件缺失、新增或内容变化直接判 `INVALID_EVIDENCE` 阻断，不认可原部件。
2. **彻底解除对临时目录 `scratch` 的依赖**：
   - 最终 `complete_stage` 组装 D04 的 `device_endpoints` 与 `recovery` 元数据时，**一律从已归档的不可覆盖阶段证据目录（`stages/<stage_id>/evidence/device-{A,B}/device-run.json` 与 `stage.json` 部件元数据）读取**，严禁再从临时 `$scratch/device-{A,B}` 回读；`scratch` 明确定位为可丢弃的临时执行目录。
3. **`RunAll -Resume` 对开放 `D04` 阶段的 6 种确定性转换**：

| 当前开放 D04 阶段状态 | 确定性处理策略 |
| --- | --- |
| 尚无有效部件 | 从 `D04-A` 开始执行 |
| `A` 部件已归档、文件 SHA-256/身份/恢复全部通过且无篡改 | 跳过 `A`，仅执行 `D04-B` |
| `A` 部件存在但文件摘要/身份校验不一致 | 判 `INVALID_EVIDENCE` 阻断并关闭当前 attempt，不认可原部件 |
| `A` 部件业务失败或恢复失败 | 保留并关闭该失败 attempt；待受控恢复完成后新建下一 attempt 重跑 |
| `A`/`B` 均已有效归档但未执行最终 `complete_stage` | 重算核验两份部件摘要与非重叠时间窗后直接完成封存，不重复测量 |
| `D04` 已完成 `PASS` | 拒绝重复执行 |

### 2.4 源码与运行隔离边界

- `<BatchDir>/build/src` 仅归 `BuildBatch` 专用，产出固定 APK 与签名绑定后冻结，不作为 `G`/`S`/`D` 可写运行树；
- `G01–G31`、`S01–S06`、`D01–D06` 均维持各自独立源码副本与独立运行根；
- 复用经完整性校验的 `uv`/`pnpm` 官方离线下载缓存与批次固定测试 APK（复核并沿用 `preflight.ps1` 既有按安装状态与 APK SHA-256 跳过重装判定，仅对隔离测试包按规则 `pm clear`，严禁触碰正式包或待续 D02 链）。

### 2.5 普通阶段与链阶段的同批次受控恢复事务（闭环 R2-03）

严格禁止跨批次自动恢复，并将同批次受控恢复拆分为两个明确入口：

1. **两类恢复入口**：
   - **D02 分时链恢复（沿用既有）**：`-RestoreOnly -DeviceRole <A|B> -ChainDir <dir>`，保持原有链状态与连续性校验。
   - **普通设备阶段受控恢复（新增，覆盖 `D01`/`D02 直通`/`D03`/`D04`/`D05`/`D06`）**：`run_sim_device.ps1 -RestoreStage` / `run_v2_acceptance.ps1 -Action RestoreStage`，入参显式绑定 `BatchDir`、`StageId`、`Attempt`、`DeviceRole`、`BaselineDir` 与执行租约（`lease_id`、`pid`、`process_start_time`），**不依赖 `ChainDir`**。
2. **启动前状态矩阵**：
   - 无 `pending` 且设备无锁 → 正常继续；
   - 存在其他有效执行锁（含同批次活跃进程持锁） → `BLOCKED_ENV` 阻断，不触碰设备；
   - 同批次合法 `D02` 分时待续 → 仅允许原链继续；
   - 正常已封存 `D04-A` 等待 `D04-B` 的开放阶段 → 按 §2.3 续跑 `B`，不视为中断失败；
   - 其他批次待续或待恢复 → 立即阻断，禁止跨批次自动恢复；
   - 同批次普通阶段确认中断且归属/基线完整 → 允许经受控恢复事务清理现场。
3. **普通阶段受控恢复 10 步事务**：
   `识别原执行租约（lease_id/pid/process_start_time） → 核实原执行进程已真实终止（OS 排他锁 + PID 与启动时间核验，绝不以超时或同 batch_id 推定已终止） → 校验批次/阶段/设备归属 → 核验基线文件摘要 → 取得受控恢复锁 → 逐角色执行 Restore-SimPair 并回读校验（保留非本次角色的 pending） → 追加独立恢复事件 → 将原中断/失败的开放 attempt 以 FAILED/INTERRUPTED 终态关闭并保留历史证据 → 同步共享恢复日志与批次 pending → 释放锁，后续由 RunAll -Resume 创建下一 attempt`
   - **审计不可篡改铁律**：恢复事件独立追加，绝不修改已封存阶段文件，绝不将原 `RESTORE_FAILED` 历史 attempt 改写为 `PASS`。

### 2.6 `RunAll` 编排器状态机与 `Quick DeviceFast` 独立诊断（闭环 R2-02）

1. **入口与默认模式边界**：
   - `RunAll` 为新建全自动批次入口，默认使用 `dual_online`；
   - **既有 `RunItem` 在旧参数下保持原有分时契约不变**，不在未显式指定时自动改变历史命令行为。
2. **正式批次状态机（无 `-FinalizeOnStop`）**：
   - 任意项失败、阻断或 `-FailFast` 早停：先完成当前资源/设备恢复与审计落盘，**保持批次未封口**，仅输出只读 `Status`；
   - 同提交环境/恢复修复后，允许对未封口批次执行 `-Resume`；**源码新提交、构建/签名或清单契约变化必须新建批次**；
   - `-Only` 接收逗号分隔字符串（兼容 PS 5.1 `-File`，如 `-Only "D04,D05"`），仅允许未完成项或失败项，遇已 `PASS` 项立即拒绝；
   - **自动 `Finalize` 门禁**：仅在 `Full + Release` 批次下，先执行一次完整只读汇总预检，确认 46 项全部 `PASS` 且零无效证据、零未跟踪阶段、零身份/探针/构建异常、零待恢复日志与零未完成部件后，方自动调用 `Finalize`；手动提前封口继续使用既有显式 `-Action Finalize`。
3. **`Quick DeviceFast` 实际 120 秒执行与独立六项诊断结果**：
   - **同步修改 `device-scenarios.ts` 的 `scenarioD04Staged`**：将当前固定 `const durationS = 300` 改为由不可变批次模式决定——`Release` 固定 `300`，`Quick` 固定 `120`（严禁运行中自由覆盖正式 300 秒窗口）；锁屏证明、覆盖分析、原始文件与结果摘要统一使用该实际时长；
   - **独立诊断报告与完成语义**：`DeviceFast` 只运行 6 个 D 场景，不调用要求 46 项完整的正式封口判据，而是写出独立的 `reports/device-fast-diagnostic.{json,md}`（汇报 6 项通过/失败/恢复状态及按统一优先级的退出码），硬编码 `release_eligible = false`，禁止 `Quick` 证据混入 `Release` 批次：

| 指标 | 正式 `Release` | 诊断 `Quick DeviceFast` |
| --- | ---: | ---: |
| 单机锁屏时长 | 300 秒 | 120 秒 |
| 固定样本分母 / 最低有效样本 | 300 / 285 | 120 / 114 |
| 固定 5s 窗分母 / 最低有效窗 | 60 / 57 | 24 / 23 |
| 最低注入率 / 最长缺失 | ≥99% / ≤30 秒 | ≥99% / ≤30 秒 |
| 必需项目清单 | 全部 46 项 | 6 个设备场景（D01–D06） |
| 正式签收资格 | 按完整契约判定 | 永久为 `false` |

### 2.7 最小设备守护、CDP 精确回收与运行期异常边界

1. **统一动态滑屏与屏幕基线**：替换 `power.ps1:110` 与 `restoration.ps1:301` 硬编码滑屏为 `Invoke-SimSwipeUnlock`；仅在设备已唤醒且处于非安全滑动锁屏时有限重试并回读，遇安全认证或系统弹窗立即阻断；明确恢复后统一回到保存的原始屏幕 awake 状态（如原为息屏则还原息屏，原为亮屏则保持亮屏），若已改设备状态且最终恢复未完成，保持最高优先级 `RESTORE_FAILED`。
2. **设备阶段防休眠（位掩码精确还原）**：仅在设备阶段持锁并保存基线后按需设置 `stay_on_while_plugged_in`；进入 `D04` 锁屏窗口前，若当前或原始常亮位掩码非零，**显式置 `0` 关闭对锁屏计量的影响**，再执行 `battery unplug` + `KEYCODE_SLEEP`；`Restore-SimDeviceState` 严格按原始位掩码还原并回读校验。
3. **真实电量门禁（≥25%）**：在 `battery unplug` 前读取，检测并阻断 `UPDATES STOPPED` 或未知电量；进入 `D04` 前复检；恢复时只核验真实供电状态，不要求电量百分比回退。
4. **通知唤醒与异常矩阵**：继续使用既有 `wakeup_for_keyguard_notification=0` 机制（不改全局 DND）；保留 ADB 掉线分级矩阵（业务前短暂重试、`unauthorized` 阻断、`D04` 计量中掉线直接失败、恢复中掉线报 `RESTORE_FAILED`、不默认全局重启 `adb server`）与 MIUI/HyperOS 弹窗有限超时+脱敏诊断阻断。
5. **CDP 转发精确归属回收**：`cdp.ts` 创建每条 `adb forward` 时将 `(serial, local_port, remote_socket, pid, run_id)` 持久化至本次运行目录的 `cdp-forwards.json`；结束清理与 `Restore-SimAdbForwards` 均仅校验归属并精确移除本次运行创建的转发（核对当前仍指向同一 `localabstract:webview_devtools_remote_<pid>`），绝不误删同一设备上其他调试工具新增的无关转发。

---

## 三、两任务串行文件边界与实施拆分（闭环 R2-04）

严格采用**两任务串行**实施（任务 1 独立检验 PASS 并合入 `master` 后，任务 2 基于包含任务 1 的最新 `master` 建立独立 worktree 开展），消除前置依赖缺口与未授权扩权风险：

| 文件 / 模块 | 任务 1：编排、契约、双机核心与基础观测 | 任务 2：设备守护、CDP 精确回收与恢复加固 |
| --- | --- | --- |
| `scripts/sim-gate/manifest.json` | 冻结 `execution_profiles`、`d02.dual_direct`、`quick_d04`、`min_battery_level` | 原则上不改 |
| `scripts/sim-gate/staged.py` | 不可变 `execution_mode`（入 `_batch_identity_digest`）、`dual_online` 探针与冻结、`D02 dual_direct` 联合复核、`D04` 部件级 SHA-256 清单与续跑、普通阶段恢复事务与 attempt 关闭、`Quick` 独立诊断 | 仅在恢复事务需补字段时按明确授权修订 |
| `scripts/sim-gate/test_staged_acceptance.py` | 保持既有 29 项全绿，新增契约/状态机/反例测试（覆盖 N01–N31） | 补充设备守护、位掩码、电量与 CDP 精确回收回归测试（覆盖 N32–N34） |
| `client/tests/e2e/sim-device/device-scenarios.ts`（含按需 `device-runner.ts`） | `scenarioD02` 后移 `goOnline` + 双通道停传 + 脱敏业务证据；`scenarioD04Staged` 按不可变模式区分 300s/120s | 按需补充设备行为与超时诊断 |
| `scripts/sim-device/adb.ps1` | 补齐最小只读观测接口（`ro.serialno`、真实电量与 `UPDATES STOPPED` 检测），保证任务 1 独立可测 | 补充动态滑屏与设备辅助加固 |
| `scripts/run_sim_device.ps1` | `D02 dual_direct` 归档、每阶段持锁重验与 LAN 探测增强、普通阶段 `-RestoreStage` 入口与执行租约 | 接入任务 2 的守护与精确转发回收细节 |
| `scripts/run_v2_acceptance.ps1` | `-Action RunAll`（`-Resume`/`-Profile`/`-Only`/`-FailFast`）、`-Scope dual-online`、`D04` 部件续跑（脱敏读归档，不依赖 `scratch`）、`-Action RestoreStage`、`DeviceFast` 独立报告 | 按需补充恢复与守护接线 |
| `scripts/sim-device/preflight.ps1`、`power.ps1`、`restoration.ps1` | 冻结最小只读输入/恢复结果契约（不提前扩改设备守护） | 统一替换两处硬编码滑屏、设备阶段 `stay_on` 位掩码还原校验、电量 ≥25% 门禁与 `D04` 前复检、屏幕基线还原、精确转发回收 |
| `client/tests/e2e/sim-device/cdp.ts` | 保持原主体不变 | 持久化 `cdp-forwards.json` 归属清单并按 PID/socket 精确回收 |
| `docs/testing/v2-acceptance-guide.md`、`docs/testing/v2-gates-reference.md` | 同步主体验收契约、探针、D02/D04/RunAll 与 Quick 边界 | 补充最终设备守护与异常诊断操作规则 |

---

## 四、验证计划与单测覆盖矩阵

### 4.1 无设备单测覆盖行为矩阵（既有 29 项 + 覆盖 N01–N34 关键行为）

按行为参数化组织（不以机械用例数充指标），至少覆盖：
- **模式与探针（N01–N08、N21–N23）**：合法 `dual_online` 放行；混入模拟器/浏览器/旧分时链阻断；角色互换/硬件身份相同/未知硬件身份阻断；提交/APK/签名/模式不一致阻断；暂停后篡改 `execution_profile` 阻断；新契约缺失必填模式判 `INVALID_EVIDENCE` 绝不降级；首个设备阶段开始后禁止 `set_probe` 异模式替换。
- **D02 与 D04 证据（N09–N12、N24–N27）**：`D02 dual_direct` 缺断言/时序倒置/缺结构化证据/A 回网后新增旧打卡或轨迹变化/任一角色恢复失败阻断；`D04` 缺 4 份标准顶层文件/时间重叠/低于阈值阻断；`D04-A` 部件归档后原始文件被改阻断；`D04-A` 有效中断 `-Resume` 仅跑 `B`（不依赖 `scratch`）；`D04-A` 失败中断保留失败并建新 attempt。
- **状态机、Quick 与恢复（N13–N20、N28–N34）**：`Quick` 120s 实际串行时长与 6 项独立诊断报告通过且 `release_eligible=false`；`Quick` 仍跑 300s 或混入 `Release` 阻断；失败未封口同提交重测保留历史；已封口 `-Resume` 与已 `PASS` `-Only` 拒绝；其他批次/合法待续链/同批次活跃持锁均禁止自动恢复；普通非链阶段受控恢复关闭原失败 attempt 保留历史并允许新建下一 attempt；无关 CDP 转发不被误删；非零常亮位掩码在 D04 关闭后精确还原；未知电量或 `UPDATES STOPPED` 阻断；历史批次与 `Legacy` 只读解析 100% 兼容。

### 4.2 轻量验证命令

```powershell
# PowerShell 语法解析（单引号防外层变量展开，有错误返回非零退出码）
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

### 4.3 双真机实测与正式放行路径

1. 任务 1、任务 2 分别通过独立检验并合入 `master` 后，在仓库外隔离运行根执行一次 `DeviceFast`（`Quick` 120s）验证双 USB 零插拔跑通 `D01–D06` 与完整基线恢复；
2. 正式 Gate 签收仍须在同一 clean 候选提交、同一 `Release` 批次、固定构建与签名下跑通全部 46 项（含 `D04` 两机各 300s 真实测量）并经独立汇总 `PASS` + `release_eligible=true`。

---

## 五、待负责人书面裁决清单（C01–C08）

| 编号 | 裁决事项（含 R2 审核补充条款） | 建议 |
| --- | --- | --- |
| C01 | 允许 `dual_online` 独立不可变全真机批次使用快速只读探针（首个设备阶段开始后冻结，三层复核），替代原 4 次插拔的业务可行性探针链；`staged_single` 保持原规则不放宽 | 批准 |
| C02 | 允许 `D02 dual_direct` 作为 `dual_online` 正式路径（须满足 B 完成打卡/停表/新段入库核验后 A 再回网、双通道停传三条件、脱敏结构化业务证据与双机基线恢复） | 批准 |
| C03 | 批准新增 `RunAll` 自动编排入口（仅顺序调用既有分项执行、归档、恢复与汇总能力，不恢复旧式整套直接签收）；新建 `RunAll` 批次默认 `dual_online`，既有 `RunItem` 在旧参数下保持原分时契约；仅 46 项全 PASS 且经完整只读预检无异常后自动 `Finalize` | 批准 |
| C04 | 正式批次失败/早停时不自动 `Finalize`（保持未封口可同提交重测）；源码新提交/构建或契约变化必须新建批次；第一版不设 `-FinalizeOnStop`，手动提前封口沿用显式 `Finalize` | 批准 |
| C05 | `D04` 保持自动串行与 300 秒正式阈值不变，不引入并发重叠窗口；补齐部件级 SHA-256 封存与脱 `scratch` 归档 | 批准 |
| C06 | 禁止跨批次自动恢复；仅允许同批次无活跃持锁的受控恢复（含普通阶段 `-RestoreStage`），原中断/失败 attempt 关闭并永久保留历史后建新 attempt；已完整封存的 `D04-A` 部件允许续跑 `B` | 批准 |
| C07 | 第一版暂缓全局 DND；防休眠限定设备阶段持锁后设置并还原原位掩码（`D04` 锁屏前显式关闭常亮影响）；明确屏幕基线还原与 `RESTORE_FAILED` 最高优先级 | 批准 |
| C08 | 将 `Quick` 120 秒（含 `scenarioD04Staged` 实际 120 秒执行）独立诊断路径接入 `RunAll -Profile DeviceFast`，输出独立 6 项诊断报告，永久 `release_eligible=false` 且禁止混入 `Release` | 批准 |
