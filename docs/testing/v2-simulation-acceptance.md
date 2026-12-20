# V2 统一无人值守功能验收（SIM-GATE）

> **2026-12-20 负责人裁决**：正式验收在同一候选、同一正式批次逐项执行并独立验证，不再要求完整 Release 套件或失败后整套重跑；双端业务一端可用非真机，两台不同真机可分时完成锁屏与跨真机接管。裁决见 [分时验收改造方案](v2-staged-acceptance-plan.md)，实现、探针与断言映射见 [分项验收探针与覆盖映射](v2-staged-acceptance-probe.md)。R3 已独立检验 PASS，实际正式批次仍须满足全部证据与恢复条件；双机同时在线及单次运行仅为历史记录。

> 配套冻结方案：[v2-sim-plan.md](v2-sim-plan.md)（§SIM-PC、§SIM-DEVICE、§SIM-GATE）、[v2-sim-pc.md](v2-sim-pc.md)、[v2-sim-device.md](v2-sim-device.md) 与 [v2-gates.md](v2-gates.md)。本文件描述分项验收统一入口、证据契约与放行判定。更新日期：2026-12-20。

## 1. 目标与口径

`GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 均已改为**全无人值守自动化 Gate**，永久取消人工功能点测和户外人工跑测；人工仅可按需审查 UI 视觉风格。正式放行必须满足：

- 在同一**候选完整 commit**（干净工作树、完整 40 位 commit SHA）、同一正式批次与固定测试构建/正式 APK 下，逐项独立执行、独立验证、独立归档并在同批次汇总：`G01–G31`、`S01–S06`、`D01–D06`、`R01–R03` 共 46 项；不启动或要求一次完整 Release 套件。
- 最终采纳项全部通过，`failed = 0`、`skipped = 0`，无缺项、无重复采纳、无空断言；失败或证据无效项仅在同批次同候选同固定构建下单项重测，历史失败保留不删除；有效通过项保持保留。
- 两台不同真机分时执行 D04，各自独立真实锁屏 300 秒（`Release`）、固定 300 样本与 60 窗分母，每机采样 `≥285`、窗口 `≥57`、覆盖率 `≥95%`、注入 `≥99%`、最长缺失 `≤30s`，不平均不补造。
- D04 按冻结方案使用每机独立锁屏/电源/进程/原生快照/注入/服务端段证据；D02 另以同一业务链分时 `A1→B→A` 由两台不同真机完成跨真机接管；双端业务允许一端显式标记真实非真机（优先模拟器，最多一端），不得冒充真机或伪造业务响应。
- `GATE-V2.2-FIELD` 需要 `release_eligible = true`。`release_eligible` 仅在 `Release` 模式、批次全部 46 项有效 `PASS`、W/M/F 全覆盖、探针/固定构建/每机恢复/证据完整性均通过、批次未暂停且无阻断 issue 时为 `true`；`Quick` 模式、未完成批次、旧报告或任何非正式诊断始终为 `false`。
- 只模拟真实用法和自然异常，不做穷举或乱打；硬件输入桥仅存在于独立测试构建，Release 不得含测试桥、素材、附加权限、导出组件或调试入口。

## 2. 入口与文件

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
| `scripts/run_sim_pc.ps1` / `scripts/run_sim_device.ps1` | 单故事 / 单场景分项执行器；PC 支持 `-Commit` 固定提交；设备支持 `-DeviceRole A|B`（D04 单机）、`-ChainPhase A1|B|A2` 与 `-ChainDir`（D02 分时链）、`-EndpointRoleB`/`-AllowEmulatorB`、固定测试 APK、共享每机锁与待恢复日志；具体适配见 [SIM-DEVICE](v2-sim-device.md) |

## 3. 模式与分项流程

批次模式固定为 `Release` 或 `Quick`；`Release` 为唯一可签收模式，`Quick`、历史 `Diagnostic` 与单场景聚焦始终 `release_eligible=false`。单次 `RunItem` 只接受一个 `-Item`，完整 Release 套件命令已移除；D04 必须按 `-DeviceRole A|B` 分两台真机非重叠执行，D02 必须按 `-ChainPhase A1|B|A2` 分时执行同一业务链并同时保留双端业务证据（A1 调用先跑双端业务再存档链阶段）。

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
- 仅失败或证据无效项可单项重测并生成下一 attempt；历史失败与 `retest_of` 保留；已 PASS 项或出现多个 PASS 的采纳冲突直接阻断。
- 各阶段端口（D：18663；S：15663/15661/15662/18661/18662；G：18543/15543）执行前要求独占空闲，执行后核验监听已释放；未恢复按 `RESTORE_FAILED` 阻断。
- 旧运行根（历史 `acceptance.json`/`acceptance.md`/`run.json` 等）仅用 `Legacy` 只读追溯，始终 `formal_batch=false`、`release_eligible=false`；不得拼接新批次。

## 4. 隔离与执行顺序

1. **探针与批次声明**：`Probe` 只读验证模拟器/真机现场/端口/旧证据根；`CreateBatch` 校验 clean 完整 commit、manifest 存在，在仓库外新目录建 `batch.json`、`events.jsonl`、`plans` 与预声明 46 项清单；探针文件哈希写入批次并在汇总核验。
2. **固定构建**：`BuildBatch` 在批次 `build/src` 隔离克隆候选 commit，构建/固定 `app-simDebug.apk`、`location-debug.apk` 与正式 `app-release.apk`，调用 `release_audit.py` 写 `build-binding.json`（测试 APK SHA-256、正式 APK SHA-256、签名验证、证书、`binding_digest`）并 `fix-build`；后续 D/R 阶段必须与固定绑定一致，混构建阻断。
3. **单项执行与不可覆盖归档**：`RunItem` 仅运行一个 Item（D04 单机 `-DeviceRole`、D02 链阶段 `-ChainPhase`/`-ChainDir`），产物写入 `stages/<stage_id>/` 的 `evidence/` 并封存 `manifest.sha256`、`stage.json`（批次账本记录其哈希）；禁止覆盖已有阶段目录。
4. **设备分时与共享状态**：D04 每机独立阶段部件、独立证据目录与 300s 固定分母；单机阶段只连接当前角色，另一角色经批次持久身份/链状态核对；D02 链阶段共享仓库外 `chainRoot` 的真实业务数据、应用离线旧态、`pending-state.json` 待续记录与连续性摘要，A1/B 持久登记共享待恢复（仅同批次同链后续阶段可接续，其他批次与普通设备任务拒绝使用），A2 仅恢复并核验当前在线且已持锁的 A；B 经 `-Action RestoreChainRole` / `-RestoreOnly` 独立持锁恢复与核验，全部角色恢复完成后才可清除待恢复并封存 D02；每机共享锁根与待恢复日志阻断跨阶段/批次占用；设备/端口恢复失败返回 `RESTORE_FAILED`。
5. **暂停与续跑**：`PauseBatch` 记录批次身份与 continuity 摘要；`ResumeBatch` 核对身份/continuity，不匹配则将未闭环阶段标为 `INVALID_EVIDENCE` 并阻断；已封存阶段保留。
6. **只读汇总**：`Status` 不写文件；`Finalize` 标记批次结束后 `aggregate` 重算阶段清单/文件哈希、逐层断言、绑定、阈值、恢复、暂停与重复采纳，写 `reports/` 并给出判定；批次未完成时 `IN_PROGRESS` 且 `release_eligible=false`。
7. **独立性与历史边界**：独立取证、正式 APK 隔离审计、原 `report.py`/`release_audit.py` 判定与旧报告只读兼容不削弱；历史 Quick/Diagnostic/单场景/跨提交报告不能作为新批次阶段或拼接通过。

## 5. 退出码与判定优先级

| 退出码 | 判定 | 触发条件 |
| --- | --- | --- |
| `0` | `PASS` | 批次最终采纳全部通过且证据/绑定/恢复完整；仅 `Release` 可 `release_eligible=true` |
| `1` | `NEEDS_FIX` | 存在真实功能/构建/审计失败（Gate、故事、场景或 Release 审计失败） |
| `2` | `BLOCKED_ENV` / `IN_PROGRESS` | 环境/设备/探针/签名阻断，或批次尚未完成（缺项、待续、未收口） |
| `3` | `INVALID_EVIDENCE` | 缺项（已收口）、重复采纳、空断言、跳过非零、旧/未来证据、混提交、混构建、非独立报告、清单或哈希被篡改、暂停连续性不匹配 |
| `4` | `RESTORE_FAILED` | 任一设备恢复未完成、阶段端口未释放、待恢复未清或锁/恢复记录缺失 |

综合判定按严重度取最高：`RESTORE_FAILED > INVALID_EVIDENCE > BLOCKED_ENV > IN_PROGRESS > NEEDS_FIX > PASS`（命令行退出码按 0–4 映射，`IN_PROGRESS` 归入 2）。历史报告只读解析不产生正式批次结论。

## 6. 报告文件与字段

分项批次根结构：`batch.json`、`events.jsonl`、`probes/`、`stages/<stage_id>/{stage.json,evidence/,manifest.sha256}`、`locks/`、`reports/`。`Finalize` 后在 `<batch>/reports/` 生成：

- `batch-acceptance.md`：批次摘要（判定、批次状态、`release_eligible`、46 项与 W/M/F 计数、逐项采纳/历史失败保留、Gate 判据、设备/构建/探针绑定、恢复与问题）。
- `batch-acceptance.json`：机器判定主报告，含 `batch_id`、`candidate`、`mode`、`verdict`、`batch_status`、`exit_code`、`release_eligible`、`release_eligibility_reasons`、`counts`、`items`（含历史 attempt 与最终采纳）、`gates`、`device`、`build_binding`、`probe`、`restore`、`pause`、`approvals`、`issues`、`coverage`、`legacy_compatibility`、`evidence`、`integrity`。
- `batch-coverage.json`：W01–W12 / M01–M15 / F01–F21 需求状态、逐断言映射来源、G/S/D/R 数量、Gate 判据、设备身份、构建绑定与探针摘要。
- `batch-evidence.sha256`：对批次根内全部证据文件（含各阶段封存包、事件账本、锁/恢复记录、报告与覆盖文件；排除临时文件）逐文件 SHA-256 清单；`integrity.report_digest` 绑定 `batch-evidence.sha256 + batch-coverage.json`。
- 正式 APK 审计副本随各 R 阶段归档于 `stages/<Rxx>/evidence/release-audit.json` 与阶段内 APK；历史统一运行根的 `reports/acceptance.*`、`coverage.json`、`release-audit.json`、`evidence.sha256` 保留原样，只读兼容。

## 7. 三 Gate 判据（`manifest.json` → `gate_criteria`）

| Gate | 自动门禁 | 故事 | 设备场景 | Release 检查 | 断言 | 正式资格 |
| --- | --- | --- | --- | --- | --- | --- |
| `GATE-V2.0` | G01、G02、G19、G22、G25、G26、G29、G30 | S01、S04、S05 | — | — | 全部 W | 否 |
| `GATE-V2.1` | G03–G11、G20、G21、G29 | S01–S04 | D01–D03 | — | 全部 M | 否 |
| `GATE-V2.2-FIELD` | G01–G31 全套 | S01–S06 | D01–D06 | R01–R03 | 全部 W/M/F | **是** |

- `GATE-V2.0` / `GATE-V2.1` 在 `Quick` 模式下可据阶段证据给出 `PASS` 供研发判断，但 `signable = false`；只有 `Release` 批次全部 46 项最终采纳 `PASS` 且 `release_eligible = true` 时三 Gate 的 `signable` 才为 `true`。
- 验收强制清单固定为 `G01–G31`、`S01–S06`、`D01–D06`、`R01–R03` 及 manifest 中全部 W/M/F 断言；分项汇总对缺失、重复采纳、未知项、空断言、跳过/待处理项、旧/跨批次报告、commit/构建/签名不符一律判 `INVALID_EVIDENCE`。
- 主控台按 `batch-acceptance.json` / `batch-acceptance.md`、各阶段 `stage.json`/`manifest.sha256`、`batch-coverage.json`、`batch-evidence.sha256` 与候选提交、固定构建和交付物核对后登记 `GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 三项结果，无需人工逐项确认；合入前与历史旧报告不得替代正式批次。

## 8. Release APK 物理隔离审计（R01–R03）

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

## 9. 轻量验证与维护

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

- 修改 `staged.py` / `report.py` / `release_audit.py` 后必须重跑上述单测；修改场景脚本或 `device-scenarios.ts` 时运行客户端类型检查并按其轻量验证执行；探针与覆盖映射见 [v2-staged-acceptance-probe.md](v2-staged-acceptance-probe.md)。
- 批次/运行根位于仓库外，按需清理但仍须按裁决保留原始历史运行目录、报告与未合并工作树；不得把 `reports/`、日志、链状态（含 `admin_password`）或密钥提交入库。失败时保留脱敏阶段证据、截图、trace、服务端/设备日志、电源、进程、轨迹、下载与恢复记录，便于独立检验复盘。
