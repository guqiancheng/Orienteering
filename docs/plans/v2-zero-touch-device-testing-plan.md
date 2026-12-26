# V2 双真机零插拔全自动验收方案（草案）

> 状态：待独立审核与负责人裁决（**方案文档，不构成实施授权或验收口径变更**）
> 制定日期：2026-12-26
> 基准主干：`master`（`ed6707d` 及之后）
> 关联文档：[V2 无人值守验收指南](../testing/v2-acceptance-guide.md)、[V2 门禁与用例索引](../testing/v2-gates-reference.md)

---

## 一、背景、现状痛点与硬件前提

### 1.1 现场硬件前提（已实测就绪）

当前主机已具备双真机 USB 同时直连条件（2026-12-26 只读 `adb` 实测确认）：

| 角色 | 机型 | USB Serial | Model / Product | Android | 实测状态 |
| --- | --- | --- | --- | --- | --- |
| A | 小米 17 Ultra | `8ef364e5` | `25128PNA1C` / `nezha` | 17 | `device`（已授权）、无安全锁（`showing=false`）、`verifier_verify_adb_installs=0`、三包已装 |
| B | 小米 12 Ultra | `ca3b0b06` | `2203121C` / `thor` | 15 | `device`（已授权）、无安全锁（`showing=false`）、包验证未启用（`null`）、三包已装 |

### 1.2 现状痛点（为何当前被迫反复人工插拔与敲命令）

现有 `V2-STAGED-ACCEPTANCE`（`ed6707d` 合入）最初围绕「主机一次只能插一台手机」设计，在双机 USB 常驻条件下暴露出 5 类阻断全自动化的结构性问题：

1. **反向写死“另一台必须离线”的硬校验**：
   - `scripts/sim-device/business_probe.ps1` 的 `Test-OtherRoleOffline` 在跑 `A1`/`B`/`A2` 时强制要求另一角色真机离线，双机同时在线反而报 `BLOCKED_ENV`。
   - `scripts/sim-gate/staged.py` 的 `_validate_d04_stage` 写死 `D04_OVERLAP` 阻断重叠窗口，不支持双机并发选项。
2. **业务探针与正式 `D02` 重复拆链导致 8–10 次物理插拔**：
   - 仅跑通真机业务探针（`A1→B→A2→RestoreB`）+ 正式 `D02`（`dual` + `A1→B→A2→RestoreChainRole B`）+ `D04`（`A` + `B`），至少需要 8–10 次人工插拔和数十条手工命令。
3. **缺少顶层无人值守编排入口**：
   - `scripts/run_v2_acceptance.ps1` 仅支持单次 `RunItem`，46 项（`G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`）加上 `Probe` / `CreateBatch` / `BuildBatch` / `Finalize` 全部依赖人工或外层逐条触发。
4. **重复克隆与重复安装依赖开销大**：
   - `run_v2_acceptance.ps1` 每个 `Gxx` 都单独 `git clone`（共 31 次）；`run_sim_device.ps1` 每个 `Dxx` 都单独 `git clone` + `uv sync` + `pnpm install`（即使已传 `-ApkSim/-ApkLocation`）。既拉长总耗时，也增加中途手机休眠/状态漂移概率。
5. **真机无人值守守护与自愈不完整**：
   - 长时间运行间隙无 `stay_on_while_plugged_in` 防休眠守护，无勿扰模式（DND）防弹窗/亮屏保护，无最低电量门禁；
   - `scripts/sim-device/power.ps1` 与 `scripts/sim-device/restoration.ps1` 仍硬编码 `input swipe 600 2300 600 400 120`，未统一复用 `adb.ps1` 的动态分辨率 `Invoke-SimSwipeUnlock`；
   - 异常中断遗留 `pending-restore.json` 时缺少启动前自动安全自愈路径。

### 1.3 设计目标与不可退让的红线

**目标**：两台真机 USB 常驻连接后，**一条命令 0 人工插拔、0 弹窗点击、0 手动解锁**跑完全部 46 项正式验收并自动 `Finalize`；支持中断续跑（`-Resume`）、定向复测与日常快速真机回归（`DeviceFast`）。

**不可退让的 6 条红线**：
1. 强制清单 46 项（`G01–G31`、`S01–S06`、`D01–D06`、`R01–R03`）与全部 W01–W12 / M01–M15 / F01–F21 断言**零删减、零降级**，`failed == 0`、`skipped == 0`。
2. 禁止伪造业务响应、直接写业务 SQLite、篡改系统时钟、跨提交/跨批次拼接报告、删除历史失败 attempt。
3. `D02`/`D03` 必须继续使用真实飞行模式/Wi-Fi 断网（`cmd connectivity airplane-mode enable; svc wifi disable; svc data disable`）与真实 LAN 通信，严禁 `adb reverse`。
4. `D04` 必须继续由两台**不同真实手机**各自完成 300 秒真实锁屏 + `dumpsys battery unplug` 计量，各自固定 300 样本 / 60 窗分母，各机独立达标（≥285 样本、≥57 窗、覆盖率 ≥95%、注入率 ≥99%、最长缺失 ≤30 s），不平均、不补造。
5. 正式包 `com.orienteering.app` 数据与系统安全锁绝不修改；Release APK 物理隔离审计（R01–R03）与签名绑定不放宽。
6. 每个阶段保持不可覆盖证据目录、`manifest.sha256`、`stage.json` 哈希与批次全量 `batch-evidence.sha256` 校验。

---

## 二、五层全自动化架构设计

### 2.1 第一层：设备连接与身份解耦（双 USB 常驻为主，兼顾扩展）

1. **物理连接模式**：
   - **默认模式 `dual_online`（双 USB 常驻，推荐）**：A、B 两台真机同时 USB 直连主机（双 USB 口或独立供电 USB 3.0 Hub）。`D02`/`D03` 切飞行模式断 Wi-Fi 时 USB ADB 与 WebView CDP（`adb forward tcp:<port> localabstract:webview_devtools_remote_<pid>`）全程不中断；`D04` 通过 `dumpsys battery unplug` 软件模拟拔电无需物理拔线；测试间隙自动补电。
   - **兼容兜底模式 `staged_single`**：保留既有单机分时流程，仅在显式指定分时参数或单线环境时使用，不破坏历史批次只读解析与旧模式契约。
2. **身份与传输解耦（`scripts/sim-device/adb.ps1`）**：
   - 区分 **`hardware_serial`（`getprop ro.serialno`）** 与 **`transport_serial`（ADB `-s` 传输标识，如 USB 序列号或可选无线 `ip:port`）**；
   - `staged.py` 的设备注册、A/B 去重、证据绑定统一校验 `hardware_serial`（同时保留 `serial` 字段向后兼容，USB 模式下两者一致）；
   - `adb.ps1` 在 `Get-SimDeviceInventory` 中一并采集 `ro.serialno`、`battery.level`、`power`/`keyguard` 状态。

### 2.2 第二层：探针模型升级（`dual_online` 快速自动探针）

当前 `staged.py` 强制要求 `real_device` 具备 `evidence_kind=business_feasibility`（必须手工跑完 4 次插拔的 `business_probe.ps1` 链）。该设计原本是为了验证“单线轮插 + 模拟器替代 B”的可行性。

**改造方案**：
- 在 `manifest.json` 的 `staged_acceptance` 中显式区分两种探针模式：
  1. **`dual_online`（双真机常驻自动探针，默认）**：
     - 适用前提：批次内所有 `D01–D06` 均由两台真实设备执行，**不使用任何 `android_emulator` 或 `web_browser` 替代端**。
     - 执行方式：`run_v2_acceptance.ps1 -Action Probe -Scope dual-online`（约 10 秒全自动只读检查，零插拔、零改设备）：
       - 核验 A、B 两台真机同时在线、`endpoint_type == real_device`、`is_emulator == false`、`hardware_serial` 互不相同；
       - 核验两机均已安装正式包 `com.orienteering.app`、电源/锁屏状态可读、电量 ≥ 25%、无 `adb reverse`、均处于无安全锁可唤醒态、LAN 同网段可达、阶段端口（18663/15663/18543/15543）全部空闲；
       - 生成带 `candidate_commit`、`probe_mode = "dual_online"` 的 `probe.json`（状态 `PASS`），绑定至批次 `batch.json`。
     - 严格边界：若批次中任何阶段试图使用 `android_emulator` 或 `staged_single` 分时链，`staged.py` **仍强制要求**对应 `business_feasibility` 实测探针证据，绝不放行。
  2. **`staged_business`（保留既有机制）**：仅当使用模拟器替代 B 或单线分时验收时启用，规则完全不变。

### 2.3 第三层：真机场景执行重构（消除人工拆链）

| 场景 | 旧模式（单线分时） | 新模式（`dual_online` 双 USB 常驻） | 断言与证据变化 |
| --- | --- | --- | --- |
| `D01` | 真机 A + 模拟器/真机 B | 双真机 A + B 直接同赛 | 不变（`F01 F02 M03 M04 M05`），全程真机 |
| `D02` | `dual` + `A1` + 拔线 + `B` + 拔线 + `A2` + 拔线 + `RestoreChainRole B` | **`dual_direct` 一次双真机直通闭环**：A 断网起表打卡 → 物化旧段 → 裁判签码 → B 真实接管续跑上传 → A 回网旧 token 401 停传 → 账号缓存隔离 → 双机一次基线恢复 | 不变（`M08 M09 M12 M13 M14`）；`staged.py` 新增 `dual_direct` 校验路径（要求 A/B 两台不同真机 + 完整 5 断言 + 双机恢复），同时兼容旧 `A1→B→A2` 分时链 |
| `D03` | 单机/双机 | 常驻 A 机（USB）自动执行四阶段断网与补传 | 不变（`F07 F08 F09 F21 M10 M11`） |
| `D05` | 单机/双机 | 常驻 A 机（USB）自动执行强杀/划掉重开 | 不变（`F10 F11 F12 F20`） |
| `D06` | 单机/双机 | 常驻 A 机（USB）自动执行纸图训练与权限撤回恢复 | 不变（`F03 F13 F14 F15 F16 F17`） |
| `D04` | 手工跑 `A` → 拔线 → 手工跑 `B` | **默认自动串行**：编排器自动跑完 `D04-A`（300s + 恢复）后无停顿自动跑 `D04-B`（300s + 恢复）并封存（~11 min，100% 满足 `non_overlapping`）。<br>**可选 `-ConcurrentD04`**：复用 `device-scenarios.ts` 既有双机同步 `scenarioD04`，两机同时各自独立 300s 窗口/独立证据文件/独立 300 样本与 60 窗分母（不平均，~5.5 min） | 不变（`F04 F05 F06`）；每机独立 `lock-proof.json`、`native-snapshot.ndjson`、`injection.ndjson`、`server-segments.json`、`coverage_A`/`coverage_B` |

### 2.4 第四层：真机无人值守守护与异常自愈（Auto-Heal）

在 `preflight.ps1`、`power.ps1`、`restoration.ps1` 中补齐 5 项全自动稳定化措施（均遵守「运行前保存原值 → `finally` 还原并回读验证」原则）：

1. **防休眠守护（Keep-Awake）**：
   - `Save-SimDeviceState` 保存原 `stay_on_while_plugged_in`（已有记录，补齐还原校验）；
   - 非 `D04` 锁屏窗口期间设 `svc power stayon usb`（或 `true`），防止构建/PC 门禁耗时期间手机自动息屏；
   - 进入 `D04` 锁屏前临时关闭 `stayon` 再执行 `battery unplug` + `KEYCODE_SLEEP`；`Restore-SimDeviceState` 还原为原值。
2. **统一自适应滑动解锁**：
   - 移除 `power.ps1` 与 `restoration.ps1` 中的硬编码 `input swipe 600 2300 600 400 120`，统一调用 `adb.ps1` 的 `Invoke-SimSwipeUnlock`（按 `wm size` 动态计算起止坐标），适配小米 17 Ultra 与小米 12 Ultra 不同分辨率。
3. **勿扰模式保护（DND）**：
   - `Save-SimDeviceState` 记录 `settings get global zen_mode` 原值；
   - 预检开启 `cmd notification set_dnd alarms`（仅允许闹钟，屏蔽微信/短信/系统通知横幅遮挡 WebView CDP 元素或点亮锁屏）；
   - `Restore-SimDeviceState` 按原值还原（`off` / `priority` / `alarms` / `none`）并回读核验。
4. **最低电量门禁**：
   - 预检校验两机 `battery.level >= 25`（可在 `manifest.json` 配置），不足则提前以 `BLOCKED_ENV` 提示充电，避免 `D04` 300s 拔电仿真中途低电弹窗或关机。
5. **异常中断自动自愈（Auto-Heal）**：
   - 编排器启动 Stage 0 时，若检测到共享锁根或 `pending-restore.json` 存在未完成恢复记录且目标设备在线：
     - 自动调用 `Restore-SimPair` 执行基线恢复，并核验端口、mock provider、网络、电池、权限、ssru VIP、DND 全部回读一致；
     - 自愈成功且无残留挂起后，才进入正常批次；若设备离线或自愈核验不通过，保持退出码 `4`（`RESTORE_FAILED`）硬阻断。

### 2.5 第五层：一键全自动编排器（`RunAll`）与提速复用

在 `scripts/run_v2_acceptance.ps1` 新增 `-Action RunAll`，**底层仍严格逐项调用 `staged.py` 的 `begin`/`add-part`/`complete`/`aggregate`**，保留不可覆盖阶段包与单项重测优势：

```powershell
# 1. 全量正式验收（46 项 + 双真机零插拔，一条命令跑完并 Finalize）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 `
  -Action RunAll -BatchDir <仓库外批次根> -BatchMode Release

# 2. 中途中断或失败修复后：自动跳过已 PASS 项，仅重测失败/未完成项并自动 Finalize
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 `
  -Action RunAll -BatchDir <已有批次根> -Resume

# 3. 日常开发快速真机回归（仅 D01-D06，D04 用 Quick 120s，约 4-5 分钟，release_eligible=false）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 `
  -Action RunAll -BatchDir <临时批次根> -BatchMode Quick -Profile DeviceFast

# 4. 定向复测指定项（同批次内自动建下一 attempt，保留历史失败）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 `
  -Action RunAll -BatchDir <已有批次根> -Only D04,D05
```

**执行流水线（Fail-Fast 排序）**：
1. **Stage 0 · 自愈与双机探针（~10s）**：检查 Git clean、签名材料、历史待恢复自愈、执行 `dual_online` 只读探针。
2. **Stage 1 · `CreateBatch` + `BuildBatch`（~2–3 min）**：一次性隔离克隆候选 commit 至 `<BatchDir>/build/src`，完成 `uv sync --frozen`、`pnpm install --frozen-lockfile --prefer-offline`，构建并锁定 `app-simDebug.apk`、`location-debug.apk`、`app-release.apk` 与签名绑定。
3. **Stage 2 · `R01 → R03`（~10s）**：最快验证正式包隔离与签名，失败立即暴露（支持 `-FailFast` 早停）。
4. **Stage 3 · `G01 → G31`（~3 min）**：复用 Stage 1 固定源码树（消除 31 次重复 `git clone`），每项独立 `RuntimeDir` / `ReportDir` 隔离执行。
5. **Stage 4 · `S01 → S06`（~2.5 min）**：逐故事隔离运行并复核端口释放。
6. **Stage 5 · `D01 → D02 → D03 → D05 → D06 → D04`（~8–14 min，零插拔）**：
   - `run_sim_device.ps1` 支持 `-SharedSrcDir <BatchDir>/build/src`：消除每个 D 场景重复 `git clone`、`uv sync`、`pnpm install`；
   - **共享源码树防污染门禁**：每个 Gate/场景执行前后自动校验 `<SharedSrcDir>` 的 `git rev-parse HEAD == commit` 且 `git status --porcelain` 为空（并排除允许的构建输出路径或将 `src` 保持 clean）；一旦发现被测试过程写入污染，直接判 `INVALID_EVIDENCE` 阻断；
   - 测试 APK 首次安装校验后，后续场景核对设备已装 SHA-256 与固定构建一致则跳过重装，仅 `pm clear` 复位数据；
   - `D04` 放最后执行，确保前面快速场景先给反馈。
7. **Stage 6 · 自动 `Finalize`（~5s）**：仅当 `Profile == Full` 时自动封口汇总（未全部 PASS 时 `Finalize` 如实输出 `NEEDS_FIX`/`BLOCKED_ENV`/`RESTORE_FAILED` 且 `release_eligible=false`，绝不伪造通过）。

---

## 三、改动范围与文件清单

| 序号 | 文件 | 改造要点 | 兼容性与风险控制 |
| --- | --- | --- | --- |
| 1 | `scripts/sim-device/adb.ps1` | 采集 `ro.serialno`（`HardwareSerial`）与电量；保持 `Serial` 向后兼容；复用 `Invoke-SimSwipeUnlock` | 只读采集，不改既有返回字段名 |
| 2 | `scripts/sim-device/preflight.ps1` | 电量 ≥ 25% 门禁、`stayon` 防休眠设置、DND 勿扰设置、统一自适应滑屏解锁 | 仅受托管运行（`$managed`）修改，独立只读诊断零写入 |
| 3 | `scripts/sim-device/power.ps1`、`scripts/sim-device/restoration.ps1` | 替换硬编码 `600 2300` 滑屏；`Save/Restore-SimDeviceState` 增加 `stayon` 与 `zen_mode`（DND）保存、还原与回读校验 | 原值未知/还原失败按 `RESTORE_FAILED` 阻断 |
| 4 | `scripts/run_sim_device.ps1` | 新增 `-SharedSrcDir`（附前后 clean/HEAD 校验）；支持 `D02` 双真机直通与 `D04` 双机同步可选模式 | 不传 `-SharedSrcDir` 时行为与现网完全一致 |
| 5 | `scripts/sim-gate/manifest.json` | 补充 `staged_acceptance.probe_modes`、`d02.dual_direct`、`d04.execution_modes`、`min_battery_level: 25` | 全部新增字段带向后兼容默认值，不改任何断言与阈值 |
| 6 | `scripts/sim-gate/staged.py` | 1) 支持 `dual_online` 探针校验（严格限定全真机批次，非真机/分时仍要求 `business_feasibility`）；<br>2) 支持 `D02` `dual_direct` 校验（两台不同真机 + 5 断言 + 双机恢复）；<br>3) 支持 `D04` 串行（默认）及显式 `dual_concurrent` 并行（仍校验不同真机、各自独立文件与独立 300 样本/60 窗分母）；<br>4) 支持 `hardware_serial` 去重 | 历史批次与 `Legacy` 只读解析 100% 兼容 |
| 7 | `scripts/run_v2_acceptance.ps1` | 新增 `-Action RunAll`（含 `-Resume`、`-Profile Full|DeviceFast`、`-Only`、`-FailFast`、`-ConcurrentD04`）、启动前 Auto-Heal 自愈、复用批次固定源码树 | 原有 `Probe`/`CreateBatch`/`BuildBatch`/`RunItem`/`Finalize`/`Status`/`Legacy` 全部保留 |
| 8 | `scripts/sim-gate/test_staged_acceptance.py`、`docs/testing/v2-acceptance-guide.md` | 补齐新模式边界/防伪造单测（如 `dual_online` 探针下混入模拟器必阻断、`D02 dual_direct` 同 serial 必阻断、`D04` 缺独立证据必阻断、共享源码树脏污必阻断）；同步验收指南 | 隔离轻量单测无设备依赖 |

---

## 四、实施顺序与验证标准

### 4.1 推荐最小实施顺序（可拆为 1 个或 2 个受控任务）

1. **阶段 A（核心框架与单测）**：改造 `manifest.json`、`staged.py`、`adb.ps1`、`preflight.ps1`、`power.ps1`、`restoration.ps1`、`run_sim_device.ps1`、`run_v2_acceptance.ps1`，补全 `test_staged_acceptance.py` 单测并跑通全部无设备轻量单测与 PowerShell 语法解析检查。
2. **阶段 B（双真机实测验证）**：在独立隔离运行根执行一次 `DeviceFast`（Quick）验证 0 人工插拔跑通 `D01–D06` + 基线恢复自检，再由负责人决定是否触发正式 `Release` 全量批次。

### 4.2 轻量验证命令

```powershell
# PowerShell 语法零错误
powershell -NoProfile -Command "Get-ChildItem scripts -Recurse -Filter *.ps1 | ForEach-Object { $t=$null; $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$t,[ref]$e); if($e.Count){$_.FullName; $e | ForEach-Object Message} }"

# 分项核心、报告、审计与轨迹覆盖单测
python -B -m unittest scripts/sim-gate/test_report.py scripts/sim-gate/test_release_audit.py scripts/sim-gate/test_staged_acceptance.py
python -B scripts/sim-device/test_track_coverage.py
```

---

## 五、待负责人裁决事项

1. **是否批准将 `dual_online`（双 USB 常驻零插拔）升格为正式验收默认模式**，并同步保留旧分时单机模式作兼容兜底？
2. **`D04` 双机 300 秒锁屏默认策略**：选 **自动串行**（默认，~11 分钟，不触动 `non_overlapping` 规则，保留 `-ConcurrentD04` 可选），还是直接默认 **双机并行**（~5.5 分钟，两机各自独立 300s 计量与独立阈值）？
3. **实施组织方式**：按单任务一次性在独立 worktree 落地并走独立检验，还是拆分为「编排与审计层」+「设备守护层」两步推进？
