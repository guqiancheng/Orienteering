# V2 双真机零插拔全自动验收方案（R2 修订草案）

> 状态：R2 修订完成，待 R2 独立复核与负责人书面裁决（**方案文档，不构成实施授权或验收口径变更**）
> 修订日期：2026-12-26（采纳 R1 独立审核全部 7 项阻断项 B01–B07 与 9 项建议 T01–T09）
> 基准主干：`master`（`a9d3e44` 及之后）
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

### 1.2 现状问题精确核查（经 R1 源码对照校准）

1. **分时拆链与探针约束导致频繁人工插拔**：
   - `scripts/sim-device/business_probe.ps1` 的 `Test-OtherRoleOffline` 在业务探针 `A1`/`B`/`A2` 阶段强制要求另一角色离线；
   - 正式 `D02` 需依次运行 `dual` + `A1` + `B` + `A2` + `RestoreChainRole B`，与业务探针叠加导致多轮插拔与手工切换。
2. **缺少顶层分项自动编排器**：
   - `scripts/run_v2_acceptance.ps1` 仅提供单次 `RunItem`，46 项（`G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`）及 `Probe` / `CreateBatch` / `BuildBatch` / `Finalize` 需人工逐条触发。
3. **`D02` 现有双机路径存在时序与结构化证据缺口**：
   - `client/tests/e2e/sim-device/device-scenarios.ts` 已有双机 `scenarioD02`，但其中 `goOnline(a.serial)` 位于 B 完成两次打卡与终点上传之前，尚未满足“B 完成新段上传并在服务端核验后，A 才回网触发旧凭证失效与停传”的严格时序，且缺少面向 `dual_direct` 汇总器复核的完整结构化证据。
4. **设备无人值守细节缺口**：
   - `scripts/sim-device/power.ps1:110` 与 `scripts/sim-device/restoration.ps1:301` 仍硬编码 `input swipe 600 2300 600 400 120`，未统一复用 `adb.ps1` 的动态分辨率 `Invoke-SimSwipeUnlock`；
   - 缺少开跑前与 `D04` 前真实电量门禁及 `stay_on_while_plugged_in` 完整位掩码还原校验。
5. **既有单测基线**：固定提交中的 `scripts/sim-gate/test_staged_acceptance.py` 包含 **29 个 `test_*` 测试方法**（所有新改动须保持 29 项全绿并新增契约反例测试）。

### 1.3 第一版明确裁减项（非零插拔必需，暂不纳入）

为控制风险、保持审计链清晰，**第一版明确移除以下 6 项**：
1. `-ConcurrentD04`（双机并发 D04，避免与现有分时标准证据及 `D04_OVERLAP` 契约冲突）；
2. `-SharedSrcDir`（共享源码树复用，避免 `.gitignore` 忽略目录污染导致的漏报风险，保持各阶段独立源码副本与独立运行根）；
3. 跨批次自动恢复（Auto-Heal 仅限同批次受控恢复，严禁越权触碰其他批次或合法待续链）；
4. 全局勿扰模式（DND）修改（沿用现有 `wakeup_for_keyguard_notification=0` 机制）；
5. 无线 ADB 及 `hardware_serial`/`transport_serial` 全面拆分（双 USB 固定现场下第一版仅补充只读 `ro.serialno` 交叉观测，不引入无线传输）；
6. 构建与 PC 门禁期间的设备常亮守护（防休眠严格限定在设备阶段持锁并保存基线之后）。

### 1.4 不可退让的 6 条验收红线

1. 强制清单 46 项（`G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`）与全部 W01–W12 / M01–M15 / F01–F21 断言零删减，`failed == 0`、`skipped == 0`。
2. 严禁伪造业务响应、直接写业务 SQLite、篡改时钟、跨提交/跨批次拼接报告、覆盖或删除历史失败 attempt。
3. `D02`/`D03` 必须走真实飞行模式/Wi-Fi 断网与真实 LAN 通信，严禁 `adb reverse`。
4. `D04` 必须由两台不同真机各自完成 300 秒真实锁屏 + `battery unplug` 计量与独立阈值（≥285/300 样本、≥57/60 窗、≥95%、≥99%、≤30 s），不平均不补造。
5. 正式包 `com.orienteering.app` 数据与系统安全锁绝不触碰；Release APK 物理隔离审计（R01–R03）与签名绑定不放宽。
6. 保持不可覆盖阶段证据包、`manifest.sha256`、`stage.json` 哈希与 `batch-evidence.sha256` 全量核验。

---

## 二、R2 核心架构设计

### 2.1 独立不可变批次模式：`dual_online` vs `staged_single`（闭环 B01）

不再仅在 `probe.json` 附带可选字段，而是将 `dual_online` 定义为**创建批次时冻结且不可变的批次执行模式**（`batch.json` 记录 `execution_profile`）：

| 校验层 | `dual_online`（全真机双 USB 常驻模式） | `staged_single`（既有单线分时兼容模式） |
| --- | --- | --- |
| **批次声明（不可变）** | 冻结 `execution_mode = "dual_online"`、`probe_mode = "dual_online"`、`d02_mode = "dual_direct"`、`d04_mode = "staged_serial"`、`contract_version`；同一批次禁止切换模式 | 冻结 `execution_mode = "staged_single"`、`probe_mode = "staged_business"`、`d02_mode = "staged_chain"`、`d04_mode = "staged_serial"` |
| **提交与构建绑定** | 候选 40 位 SHA、manifest 哈希、工具版本、`BuildBatch` 产出的固定 APK SHA-256 与签名绑定一致 | 同既有规则 |
| **探针定位与边界** | 只读双机快速探针（仅证明当前双 USB 环境具备运行前提，**不宣称后端未监听时的完整业务 LAN 可达性**）：枚举两台在线真机、校验非模拟器硬件标记、A/B 身份互异且匹配 `device_specs`、正式包在位、电源/锁屏可读、电量 ≥25% 且无 `UPDATES STOPPED`、无 `adb reverse`、阶段端口空闲；保存原始快照及哈希 | 维持既有 `business_feasibility` 强校验，绝不放宽 |
| **端点硬隔离** | **全部 `D01–D06` 仅允许 `real_device`**；在 `_validate_endpoint_policy`、`_validate_device_stage`、`aggregate_batch` 中**明确拒绝** `android_emulator`、`web_browser` 及旧 `D02` 分时链混入 | 保持既有端点策略 |
| **阶段实机复核** | 每次取得设备锁后重新识别实际在线端点，核对设备 serial、只读 `ro.serialno`、角色、已装固定测试 APK SHA-256 与批次声明一致；后端启动后实测真机 `curl <LAN>/health` 验证真实 LAN 可达 | 同既有规则 |
| **汇总重验** | `aggregate_batch` 仅从已封存阶段文件重算并复核全部绑定，绝不盲信传入的 `PASS` 标记 | 同既有规则 |

### 2.2 `D02` 双真机直通闭环：`dual_direct`（闭环 B02）

在 `dual_online` 模式下，`D02` 改为单阶段双真机直通（不改动既有 `staged_single` 下的 `A1→B→A2` 分时链）：

1. **修正 `device-scenarios.ts` 中 `scenarioD02` 的业务时序**：
   - 调整后的严格顺序：
     `A 断网证明 → A 离线起表与打卡（服务端核验未收到） → 物化 A 本地旧段（公开接口 + App 自身 run_token） → 记录 A 本地真实 attempt ID 与旧段摘要 → 裁判签发一次性取回码 → B 真实领用同身份续跑 → B 完成两次真实打卡、终点停表与新段上传 → 服务端核验 B 两条打卡与新段已入库 → A 执行 goOnline 回网 → 旧 run_token 请求返回 401 INVALID_TOKEN → 验证 A 业务上传与轨迹上传双通道均停传且未写入新数据 → 验证返主页保留/主动注销/本人历史可见/异账号隔离（M08/M09） → 双机基线恢复`
   - 相比旧 `scenarioD02`：将 `goOnline(a.serial)` 明确后移至 **B 完成打卡、停表、新段上传并经 DB 核验之后**，真实证明“B 接管并上传新段全过程 A 始终失联，A 持旧态回网后旧凭证失效并停传”。
2. **双通道停传证明**：
   - 明确验证 A 回网后：业务上传队列与轨迹上传队列任一触发 `auth_failed` 后另一通道亦不得再向服务端写入旧打卡或新轨迹段（通过对比 A 回网前后数据库 `punch_attempts` 记录集合、`run_tracks` 段清单与旧段摘要完全不变，以及 A 端状态日志共同证明）。
3. **独立结构化证据契约（供 `staged.py` `_validate_d02_stage` 的 `dual_direct` 路径复核）**：
   - `result.json`（及随阶段封存的 `d02-direct-evidence.json`）必须包含脱敏后的结构化字段（**严禁保存明文 token/密码/PIN**）：
     - `identity`：`event_id`、`run_id`、A/B 角色与设备 serial/型号、选手身份/组别/模式；
     - `timeline`：单调递增时间戳序列，严格满足 `a_offline_at < b_redeemed_at < b_uploaded_at < a_online_at < a_auth_failed_at`；
     - `a_offline`：断网证明（`airplane=1`、无 `wlan0` IP、`activeNetwork=none`、`curl` 失败、零 `adb reverse`）、离线起表、A 旧本地 `attempt_ids`、旧段 `segment_key` 与 `content_sha256`；
     - `b_takeover`：一次性码领用确认、B 真实持久化 `attempt_ids`（2 条）、B 新段 `segment_key`（不同设备前缀）与 `content_sha256`；
     - `a_reconnect`：回网证明、旧凭证 `401 INVALID_TOKEN` 观测、双通道停传核验、回网前后 DB `punch_attempts` 与 `run_tracks` 集合不变证明；
     - `isolation`：`M08`/`M09` 账号缓存与异账号零泄露检查记录；
     - `recovery`：A、B 各自基线保存、恢复、回读、锁释放与端口释放记录。

### 2.3 `D04` 自动串行（闭环 B03）

- **第一版固定采用双 USB 常驻 + 自动串行**，彻底移除 `-ConcurrentD04`：
  `D04-A（300s 真实锁屏计量） → A 基线恢复与回读 → A 阶段部件封存 → 端口释放核验 → D04-B（300s 真实锁屏计量） → B 基线恢复与回读 → B 阶段部件封存 → 端口释放核验 → D04 阶段封存`
- 两台手机全程保持 USB 连接、无需物理拔线；完全复用既有 `scenarioD04Staged` 与 4 份标准顶层证据（`lock-proof.json`、`native-snapshot.ndjson`、`injection.ndjson`、`server-segments.json`）及 `coverage_A`/`coverage_B`，100% 满足既有 `non_overlapping` 与所有冻结阈值。

### 2.4 源码与运行隔离边界（闭环 B04）

- **第一版移除 `-SharedSrcDir`**，严格维护隔离边界：
  - `<BatchDir>/build/src` 仅归 `BuildBatch` 专用，产出固定 APK 与签名绑定后即冻结，不作为 `G`/`S`/`D` 可写运行树；
  - `G01–G31`、`S01–S06`、`D01–D06` 均维持各自独立源码副本与独立运行根（独立 DB、`DATA_DIR`、日志、报告、浏览器/WebView 用户目录与端口）；
  - 允许复用经过完整性校验的离线下载缓存（`uv` / `pnpm` store 缓存）以及 `BuildBatch` 产出的固定测试 APK（复核并沿用 `preflight.ps1` 既有按安装状态与 APK SHA-256 跳过重装的判定，且仅对隔离测试包按规则 `pm clear`，严禁触碰正式包或待续 D02 链）。

### 2.5 受控恢复事务与审计保护（闭环 B05）

取消“跨批次自动恢复”，将启动前恢复检查收紧为**只读识别 + 同批次受控恢复**：

| 检测到的现场状态 | 处理策略 |
| --- | --- |
| 无 `pending`，目标设备无锁 | 正常继续 |
| 存在其他有效执行锁 | 立即 `BLOCKED_ENV` 阻断，绝不触碰设备 |
| 同批次合法 `D02` 分时待续 | 仅允许原链继续，禁止提前恢复 |
| 其他批次合法待续或待恢复 | 立即阻断，**严禁跨批次自动恢复** |
| **同批次**已确认中断、无其他持锁者、设备硬件身份与基线文件完整一致 | 允许在显式同批次 `-Resume` 下执行受控逐角色恢复（保留非本次角色的 pending） |
| 基线缺失、身份不符、日志损坏 | 立即 `RESTORE_FAILED` 阻断并保留原始现场 |

**审计不可篡改铁律**：即使后续同批次受控恢复成功，也仅追加恢复事件并将环境恢复至可运行态；**原阶段曾产生的 `RESTORE_FAILED` 历史 attempt 永久保留，不得追溯改写为 PASS**，受影响项须按规则新建下一 attempt 重测。

### 2.6 `RunAll` 编排器状态机与 `Quick` 诊断分离（闭环 B06）

`RunAll` 定位为**既有分项工具的顶层顺序调度器**（不恢复旧式“一次整套直接签收”机制），严格遵守以下状态机：

```text
OPEN（批次创建，未封口）
 ├─ 执行中断 ──────────────▶ PAUSED / IN_PROGRESS（保持未封口，可同提交 -Resume）
 ├─ 存在可重测失败项 ───────▶ OPEN（不自动 Finalize；输出只读 Status，可同提交重测）
 ├─ 存在恢复失败/pending ───▶ RESTORE_FAILED 阻断（保持未封口，先完成受控恢复再重测）
 ├─ 全部 46 项 PASS 且零 pending ─▶ 自动 Finalize（仅 Full + Release，产出正式签收报告）
 └─ 显式 -FinalizeOnStop ──▶ 终态封口（封口后禁止 begin_stage / -Resume）
```

具体规则：
1. **默认失败不封口**：`RunAll` 在任意项失败、阻断或 `-FailFast` 早停时，先完成当前阶段资源与设备恢复及审计落盘，**不调用 `finalize_batch`**，仅输出只读 `Status`，确保同提交、同构建下可直接 `-Resume` 重测未通过项。
2. **`-Resume` 边界**：仅限同提交、同构建、同清单且未封口的批次（环境/网络/设备恢复后重测）；**一旦源码修复产生新 commit、构建/签名绑定变更或清单契约变更，必须新建批次**。
3. **`-Only` 边界**：支持 PowerShell 5.1 `-File` 规范的逗号分隔字符串（如 `-Only "D04,D05"`），仅允许执行未完成项或失败项；若包含已 `PASS` 项，直接报错拒绝（遵守不可重复采纳规则）。
4. **`Quick` / `DeviceFast` 独立诊断路径**：
   - `DeviceFast`（`-BatchMode Quick -Profile DeviceFast`）仅运行 `D01,D02,D03,D05,D06` + `D04`（120s 诊断窗口）；
   - `staged.py` 为 `Quick` 模式的 `D04` 提供独立诊断阈值校验（120s / 120 样本 / 24 窗，按同等比例核验），同时硬编码 `release_eligible = false`，**严禁 `Quick` 阶段或证据进入 `Release` 批次**。

### 2.7 最小设备守护与运行期异常边界（闭环 B07 + T02–T05）

1. **统一动态滑屏解锁**：将 `power.ps1:110` 与 `restoration.ps1:301` 两处硬编码滑屏替换为 `adb.ps1` 的 `Invoke-SimSwipeUnlock`；仅在设备已唤醒且确实处于非安全滑动锁屏时有限次数重试并回读；遇安全认证界面、未知锁屏态或系统弹窗立即 `BLOCKED_ENV` 阻断，不改安全锁、不盲点坐标。
2. **设备阶段防休眠**：仅在设备阶段取得设备锁并保存基线后按需设置 `stay_on_while_plugged_in`（保存原位掩码值）；进入 `D04` 锁屏窗口前必须先还原/关闭常亮再执行 `battery unplug` + `KEYCODE_SLEEP`；`Restore-SimDeviceState` 还原原位掩码并回读核验（不一致报 `RESTORE_FAILED`）。构建与 PC 门禁期间不触碰设备设置。
3. **真实电量门禁（≥25%）**：在 `battery unplug` 之前读取真实电量，若检测到 `UPDATES STOPPED` 或电量解析失败/未知直接阻断；进入 `D04` 前复检；恢复时只核验真实供电状态一致，不要求自然消耗后的电量百分比等于运行前。
4. **维持现有通知唤醒控制，暂缓全局 DND**：继续使用 `preflight.ps1` / `restoration.ps1` 既有的 `wakeup_for_keyguard_notification=0` 管理与回读还原，第一版不修改全局 `zen_mode` / `set_dnd`。
5. **异常与资源隔离矩阵（T02–T05）**：
   - **真实 LAN 可达性**：区分 Stage 0 基础同网段/端口空闲预检与后端启动后的真机 `curl <LAN>/health` 实测；严禁关闭系统防火墙或使用 `adb reverse`。
   - **ADB 掉线分级**：业务动作前短暂枚举异常允许有限重试；`unauthorized` 直接阻断；`D04` 计量中掉线直接判当前测量失败（禁止重连拼接）；恢复中掉线保留 pending 报 `RESTORE_FAILED`；不默认全局重启 `adb server`。
   - **WebView CDP 转发**：按 PID 与本次运行记录所建 `adb forward`，退出时仅精确移除本次创建的转发，保留设备原有无关转发。
   - **MIUI/HyperOS 弹窗**：设置有限超时，超时后采集脱敏诊断与明确阻断码，不做未知弹窗盲点。

---

## 三、文件改动清单（精准范围）

| 序号 | 文件 | 改造内容 |
| --- | --- | --- |
| 1 | `scripts/sim-gate/manifest.json` | 新增 `staged_acceptance.execution_profiles`（`dual_online` / `staged_single`）、`d02.dual_direct`、`quick_d04` 诊断阈值、`min_battery_level: 25`（全字段向后兼容，不改任何正式断言与阈值） |
| 2 | `scripts/sim-gate/staged.py` | 1) 不可变 `execution_mode` 批次声明与跨层绑定；<br>2) `dual_online` 只读探针与全真机端点强约束（拒模拟器/浏览器/旧链混入）；<br>3) `D02 dual_direct` 时序、双通道停传、结构化证据与双机恢复校验；<br>4) `Quick` 120s 独立诊断校验（永久不可签收）；<br>5) 保持现有 29 项单测与历史批次 / `Legacy` 100% 兼容 |
| 3 | `scripts/sim-gate/test_staged_acceptance.py` | 保持既有 29 项测试全绿，新增 N01–N20 共 20 项边界与反例测试（见 §4.2） |
| 4 | `client/tests/e2e/sim-device/device-scenarios.ts`（按需含 `device-runner.ts`） | 调整 `scenarioD02` 中 `goOnline(a.serial)` 至 B 完成打卡/停表/新段入库核验之后；输出脱敏结构化直通证据 `d02-direct-evidence.json` 与双通道停传证明 |
| 5 | `scripts/sim-device/adb.ps1` | 采集只读 `ro.serialno` 与真实电量（含 `UPDATES STOPPED` 检测）；保留既有返回字段兼容 |
| 6 | `scripts/sim-device/preflight.ps1`、`power.ps1`、`restoration.ps1` | 替换 `power.ps1:110` 与 `restoration.ps1:301` 硬编码滑屏为 `Invoke-SimSwipeUnlock`；新增设备阶段 `stay_on_while_plugged_in` 位掩码保存/还原校验；新增真实电量 ≥25% 门禁与 `D04` 前复检；不修改全局 DND |
| 7 | `scripts/run_sim_device.ps1` | 适配 `D02` `dual_direct` 归档、每阶段持锁后端点与固定 APK 复核、同批次受控恢复检查、精确回收本次 CDP 转发 |
| 8 | `scripts/run_v2_acceptance.ps1` | 新增 `-Action RunAll`（含 `-Resume`、`-Profile Full|DeviceFast`、`-Only`、`-FailFast`、`-FinalizeOnStop`）、`-Scope dual-online` 快速探针、D04 自动串行调度与同批次受控恢复预检 |
| 9 | `docs/testing/v2-acceptance-guide.md`、`docs/testing/v2-gates-reference.md` | 同步修订 `dual_online` 探针、`D02 dual_direct` 证据映射、`D04` 自动串行、`RunAll` 状态机与 `Quick` 诊断边界 |

> 性能与耗时说明：全量与 `DeviceFast` 各阶段实际耗时以双真机完整实测分布为准，方案不预设无实测依据的耗时承诺；任何提速均不得缩短 300s 冻结窗口或省略恢复校验。

---

## 四、实施拆分与验证计划

### 4.1 推荐两任务串行拆分（避免共享脚本写冲突）

1. **任务 1（编排、契约与双机核心）**：`manifest.json`、`staged.py`、`test_staged_acceptance.py`、`device-scenarios.ts`（按需 `device-runner.ts`）、`run_sim_device.ps1`、`run_v2_acceptance.ps1` 及两份验收文档。完成不可变 `dual_online` 模式、快速只读探针、`D02 dual_direct` 时序与结构化证据、`D04` 自动串行、`RunAll` 状态机、`Quick` 120s 诊断及 29+20 项单测。
2. **任务 2（设备守护与恢复加固，任务 1 合入后串行执行）**：`adb.ps1`、`preflight.ps1`、`power.ps1`、`restoration.ps1` 与同批次受控恢复细节。完成硬编码滑屏统一替换、电量门禁、`stay_on_while_plugged_in` 位掩码还原校验、CDP 精确回收与弹窗/掉线诊断加固。

### 4.2 新增无设备单测矩阵（N01–N20，叠加既有 29 项）

- **探针与模式绑定**：N01 合法 `dual_online` 快速探针与批次放行；N02 混入模拟器阻断；N03 混入浏览器端阻断；N04 混入旧 D02 分时链阻断；N05 探针与实际设备角色互换阻断；N06 两端硬件身份相同阻断；N07 探针候选提交不一致阻断；N08 固定 APK 摘要变化阻断。
- **场景证据与恢复**：N09 `D02 dual_direct` 缺断言或时序倒置/缺结构化证据阻断；N10 `D02` 任一角色恢复失败阻断；N11 `D04` 缺任一角色 4 份独立标准文件阻断；N12 `D04` 时间重叠或任一设备低于正式阈值阻断。
- **状态机与兼容**：N13 `Quick` 120s 诊断可跑通且 `release_eligible=false`；N14 `Quick` 证据混入 `Release` 阻断；N15 失败未封口批次同提交重测保留历史；N16 已封口批次 `-Resume` 阻断；N17 已 `PASS` 项 `-Only`/重复采纳阻断；N18 检测到其他批次或合法待续 D02 禁止自动恢复；N19 受控恢复成功后原 `RESTORE_FAILED` 历史 attempt 必须保留；N20 历史分时批次与 `Legacy` 只读解析 100% 兼容。

### 4.3 轻量验证命令（修正 PowerShell 引号防提前展开）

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

### 4.4 双真机验证与正式放行路径

1. 两个任务分别独立检验 `PASS` 并获批合入 `master` 后，先在仓库外隔离目录执行一次 `DeviceFast`（`Quick` 120s）实测验证双 USB 零插拔跑通 `D01–D06` 与完整基线恢复；
2. 正式 Gate 签收仍须在同一 clean 候选提交、同一 `Release` 批次、固定构建与签名下跑通全部 46 项（含 `D04` 两机各 300s 真实测量）并经独立汇总 `PASS` + `release_eligible=true`。

---

## 五、待负责人书面裁决清单（C01–C08）

| 编号 | 裁决事项 | R2 建议 |
| --- | --- | --- |
| C01 | 允许 `dual_online` 独立全真机批次使用快速只读探针，替代原 4 次插拔的业务可行性探针链（`staged_single` 保持原规则） | 批准（限定全真机不可变模式） |
| C02 | 允许 `D02 dual_direct` 替代 `dual + A1/B/A2 + RestoreChainRole` 作为 `dual_online` 正式路径（须落实 B 完成后 A 再回网时序、结构化证据与双机恢复） | 批准 |
| C03 | 批准新增 `RunAll` 自动编排入口（仅顺序调用既有分项执行、归档、恢复与汇总能力，不恢复旧式整套直接签收；保留单项执行、失败重测与中断续跑；仅 46 项全部合格且零 pending 后自动 `Finalize`） | 批准 |
| C04 | 明确正式批次失败时不自动 `Finalize`（保持未封口可同提交重测），源码新提交必须新建批次 | 批准 |
| C05 | `D04` 保持自动串行，本轮不引入并发重叠窗口 | 批准（第一版删除 `-ConcurrentD04`） |
| C06 | 禁止跨批次自动恢复历史设备现场，仅允许同批次受控恢复且永久保留历史失败 attempt | 批准（第一版取消跨批次 Auto-Heal） |
| C07 | 第一版暂缓全局 DND，防休眠仅限定设备阶段持锁后执行并还原原位掩码 | 批准 |
| C08 | 将 `Quick` 120s 独立诊断路径接入 `RunAll -Profile DeviceFast`，永久不可签收且禁止混入 `Release` | 批准 |
