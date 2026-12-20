# V2 统一无人值守功能验收（SIM-GATE）

> **2026-12-20 负责人裁决，待实现**：正式验收按同一候选、同一正式批次逐项执行并独立验证，不再要求完整 Release 套件或失败后整套重跑；双端业务一端可用非真机，两台不同真机可分时完成锁屏与跨真机接管。生效设计与边界见 [分时验收改造方案](v2-staged-acceptance-plan.md)；现有执行器与汇总器尚未支持，改造并独立检验通过前不得以分阶段结果正式签收。下文双机同时在线及单次运行描述现有实现或历史记录，冲突时裁决以新方案为准。

> 配套冻结方案：[v2-sim-plan.md](v2-sim-plan.md)（§SIM-PC、§SIM-DEVICE、§SIM-GATE）、[v2-sim-pc.md](v2-sim-pc.md)、[v2-sim-device.md](v2-sim-device.md) 与 [v2-gates.md](v2-gates.md)。本文件描述落地后的统一入口、证据契约与放行判定。更新日期：2026-12-19。

## 1. 目标与口径

`GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 均已改为**全无人值守自动化 Gate**，永久取消人工功能点测和户外人工跑测；人工仅可按需审查 UI 视觉风格。正式放行必须满足：

- 在**同一候选提交**（干净工作树、完整 40 位 commit SHA）上运行 `Release` 模式完整套件：L0 `G01–G31`、L1 SIM-PC `S01–S06`、L2 SIM-DEVICE `D01–D06`、R Release APK 审计 `R01–R03`。
- 强制项全部通过，`failed = 0`、`skipped = 0`，无 `pending` / `todo`、无缺项、无重复、无空断言；报告新鲜且 commit 一致。
- 两台不同真机各自真实锁屏 5 分钟（`D04` Release 300s），窗口覆盖率与采样完整率均 `≥95%`，注入完整率 `≥99%`，最长缺失 `≤30s`。
- D04 按冻结方案使用原生快照与经身份锚点、摘要和封存清单核对的已上传段；服务端毫秒时间误差按保守规则处理，证据不全阻断。
- `GATE-V2.2-FIELD` 需要 `release_eligible = true`。`release_eligible` 仅在 `Release` 模式、总判定 `PASS`、恢复完成、三 Gate 与全部强制项通过、Release APK 审计 `PASS` 且签名验证成功时为 `true`；`Quick` / `Diagnostic` 模式始终为 `false`。
- 只模拟真实用法和自然异常，不做穷举或乱打；硬件输入桥仅存在于独立测试构建，Release 不得含测试桥、素材、附加权限、导出组件或调试入口。

## 2. 入口与文件

| 文件 | 职责 |
| --- | --- |
| `scripts/run_v2_acceptance.ps1` | 统一入口：预检 → 隔离克隆 → L0 / L1 / L2 / R → 恢复核对 → 汇总报告 |
| `scripts/sim-gate/workspace.ps1` | 隔离工作区辅助：clean/commit 校验、外部新运行根、固定提交 clone、工具链快照、JSON/SHA-256 工具 |
| `scripts/sim-gate/manifest.json` | 强制清单（G01–G31 / S01–S06 / D01–D06 / R01–R03）、W/M/F 断言映射、三 Gate 判据、阈值与 Release 批准基线 |
| `scripts/sim-gate/report.py` | 汇总各层报告、严格校验证据、计算 `coverage.json`、三 Gate 判定与退出码，写出 `reports/` |
| `scripts/sim-gate/release_audit.py` | Release APK 物理隔离审计：R01 静态隔离、R02 基线比较、R03 绑定与签名 |
| `scripts/sim-gate/test_report.py` / `test_release_audit.py` | 无设备/无 SDK 依赖的轻量单测 |
| `scripts/run_pre_device_gates.ps1` | L0 门禁；新增 `-RepoRoot` 隔离兼容、G17/G18 自动分层说明与报告元数据（`kind`、`schema_version`、`runtime_dir`、`report_dir`） |
| `scripts/run_sim_pc.ps1` / `scripts/run_sim_device.ps1` | 既有 L1 / L2 执行器；仅补充标准退出码/报告包络（`pc-run.json`、`schema_version`、`completed_at`），不改写核心场景逻辑 |

## 3. 模式

| 模式 | L0 | L1 | L2 | R | 可签收 |
| --- | --- | --- | --- | --- | --- |
| `Quick`（默认） | G01–G31（G27/G28 单独运行） | S01–S06 | D01–D06（`Quick`，D04 120s） | 构建并审计，无签名材料时仅诊断 | 否 |
| `Release` | G01–G31（G27/G28 单独运行） | S01–S06 | D01–D06（`Release`，D04 300s） | 正式构建、签名验证与完整绑定 | **是** |
| `Diagnostic` | 跳过 | 跳过 | `-Scenario D05`（可逗号分隔多个）`Quick` 聚焦 | 跳过 | 否 |

```powershell
# 快速全链路诊断（不签收）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Mode Quick

# 正式放行（唯一可签收模式）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Mode Release

# 真机聚焦排查（示例：D05）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Mode Diagnostic -Scenario D05

# 可选：指定外部运行根/工具/SDK
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Mode Quick -RuntimeDir C:\sim-run -JavaHome C:\jdk -AndroidHome C:\Android\Sdk
```

## 4. 隔离与执行顺序

1. **预检**：工作树 clean、完整 40 位 commit、`manifest.json` 存在、`python` / `node` / `pnpm` / JDK / Android SDK 可用；缺失记入 `precheck.blockers` 并以 `BLOCKED_ENV` 收口。
2. **隔离**：运行根必须是仓库外新目录（默认 `%USERPROFILE%\.codex\tmp\orienteering-sim\acceptance\<时间戳>-<短提交>-<模式>`），创建 `logs/`、`reports/`、`l0/`、`l1/`、`l2/`、`release/`；从固定提交 `git clone --local --no-hardlinks --no-checkout` 出 `candidate/` 与 `release/src/` 独立克隆，校验 clone HEAD 等于候选 commit。
3. **L0**：在 `candidate/` 隔离克隆中执行 `run_pre_device_gates.ps1 -RepoRoot <candidate>`。三段独立运行避免争资源：`base`（除 G27/G28 外的 29 项）、`g27`（单独）、`g28`（单独），各自写入 `l0/{base,g27,g28}/pre-device-gates-report.json`；主工作树不产生构建产物。
4. **L1**：`run_sim_pc.ps1` 在 `l1/pc` 新建外部运行根，内部自行 clone 固定提交、构建 Web/Mobile 并运行 S01–S06，输出 `pc.json` 与运行包络 `pc-run.json`。
5. **L2**：`run_sim_device.ps1` 在 `l2/device` 运行双机（Quick 120s / Release 300s；Diagnostic 为选定场景 Quick），输出 `device.json` 与场景级 `result.json`、恢复证据；任一恢复失败触发 `RESTORE_FAILED` 并停止后续阶段。
6. **R**：在 `release/src` 干净克隆中设置 `CAP_RELEASE=1`，依次执行 `pnpm --dir client install --frozen-lockfile --prefer-offline`、`build:mobile`、`cap sync android`、`gradlew.bat assembleRelease --offline`；生成 `release/build-meta.json`（不含任何密钥值，仅记录签名材料是否存在）后调用 `release_audit.py` 写出 `release/release-audit.json`。
7. **恢复与完整性复核**：读取 `device.json` 的 `restore_complete`、逐场景 `restore_ok`/`restore_blockers` 和恢复日志；`report.py` 校验所有文件新鲜度、commit、断言集合、阈值与哈希，写出 `reports/` 下 5 个交付文件。

## 5. 退出码与判定优先级

| 退出码 | 判定 | 触发条件 |
| --- | --- | --- |
| `0` | `PASS` | 所有应执行检查通过且证据完整 |
| `1` | `NEEDS_FIX` | 存在真实功能/构建/审计失败（Gate 失败、故事/场景失败、APK 策略或构建失败） |
| `2` | `BLOCKED_ENV` | 预检缺工具/脏树、设备或环境阻断、Release 模式缺少可验证签名材料（仅诊断） |
| `3` | `INVALID_EVIDENCE` | 缺项、重复、空断言、跳过非零、旧报告/未来报告、commit 不符、时长不足、单设备、报告与证据不一致、绑定/哈希被篡改 |
| `4` | `RESTORE_FAILED` | 任一设备恢复未完成 |

综合判定按严重度取最高：`4 > 3 > 2 > 1 > 0`。`Diagnostic` 模式仅由所选 L2 场景决定退出码，不因未运行 L0/L1/R 判为无效证据。

## 6. 报告文件与字段

运行完成后在 `<runtime>/reports/` 生成：

- `acceptance.md`：人工阅读摘要（三 Gate、数量、耗时、G27–G29、故事/场景、D04 双机指标、APK 审计、告警、恢复与证据摘要）。
- `acceptance.json`：机器判定主报告，含 `verdict`、`exit_code`、`release_eligible`、`gates`、`sections`（l0/l1/l2/release）、`counts`、`duration_s`、`metrics`（G27/G28/G29、设备身份、D04 指标与阈值）、`release`（APK、签名、绑定摘要、基线）、`restore`、`warnings`、`issues`、`evidence`、`integrity`。
- `coverage.json`：W01–W12 / M01–M15 / F01–F21 映射矩阵（覆盖场景、断言来源与通过状态）、G27/G28/G29、设备身份与 D04 指标、三 Gate 与 Release 摘要。
- `release-audit.json`：Release APK 审计完整报告副本（R01–R03、差异清单、签名与绑定）。
- `evidence.sha256`：对运行根内全部证据文件（含各层报告、日志、`run.json`、`reports/coverage.json`、`reports/release-audit.json`，排除自引用）逐文件 SHA-256 清单。
- `acceptance.json` 的 `integrity.report_digest` 为 `evidence.sha256 + coverage.json + release-audit.json` 的 SHA-256，绑定报告摘要；Release 审计自身也提供 `binding_digest`（完整提交、版本、工具链、APK SHA-256、签名证书）。

## 7. 三 Gate 判据（`manifest.json` → `gate_criteria`）

| Gate | 自动门禁 | 故事 | 设备场景 | Release 检查 | 断言 | 正式资格 |
| --- | --- | --- | --- | --- | --- | --- |
| `GATE-V2.0` | G01、G02、G19、G22、G25、G26、G29、G30 | S01、S04、S05 | — | — | 全部 W | 否 |
| `GATE-V2.1` | G03–G11、G20、G21、G29 | S01–S04 | D01–D03 | — | 全部 M | 否 |
| `GATE-V2.2-FIELD` | G01–G31 全套 | S01–S06 | D01–D06 | R01–R03 | 全部 W/M/F | **是** |

- `GATE-V2.0` / `GATE-V2.1` 在 `Quick` 模式下可据证据给出 `PASS` 供研发判断，但 `signable = false`；只有 `Release` 全量 `PASS` 且 `release_eligible = true` 时三 Gate 的 `signable` 才为 `true`。
- 验收强制清单固定为 `G01–G31`、`S01–S06`、`D01–D06`、`R01–R03` 及 manifest 中全部 W/M/F 断言；`report.py` 对缺失、重复、未知项、空断言、跳过/待处理项、旧报告、commit 不符一律判 `INVALID_EVIDENCE`。
- 主控台按 `acceptance.json` / `acceptance.md`、`release-audit.json`、`evidence.sha256` 与候选提交、交付物核对后登记 `GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 三项结果，无需人工逐项确认。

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

# 汇总判定与 Release 审计单测（隔离、无设备/无 SDK）
python -B -m unittest scripts/sim-gate/test_report.py scripts/sim-gate/test_release_audit.py
```

- 修改 `report.py` / `release_audit.py` 后必须重跑上述单测；修改场景脚本或 `device-actor.ts` 时按既有 L1/L2 轻量验证执行。
- 验收运行根位于仓库外，按需清理；不得把 `reports/`、日志或密钥提交入库。失败时保留截图、trace、脱敏请求、服务端/设备日志、电源、进程、轨迹、下载与恢复证据，便于独立检验复盘。
