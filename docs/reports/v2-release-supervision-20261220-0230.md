# v2.0.0 发布闭环监督报告（夜间无人值守）

- 生成时间：2026-12-20 02:30（UTC+8）
- 执行角色：主控台（负责人睡前授权的夜间监督会话）
- 主目录：`D:\Learning _projects\Orienteering`（master，收尾 HEAD 见文末）
- 依据：`AGENTS.md`、`docs/testing/v2-sim-plan.md`、`docs/testing/v2-simulation-acceptance.md`、负责人睡眠前放行指令

## 一、最终结论

**未通过。v2.0.0 未发布，未改版本号、未构建对外 Release、未推送 GitHub Release。**

- 最新一轮正式 Release 验收（候选 `997e1ac`）已达 `GATE-V2.0` PASS、`GATE-V2.1` PASS、R01–R03 PASS、恢复 `complete=true`，**唯一阻断项是 `GATE-V2.2-FIELD` 的 D04（双机锁屏 300 秒覆盖率）**。
- D04 阻断根因确认为**设备侧系统冻结策略**：小米 17 Ultra（A，`8ef364e5`）在息屏瞬间被 MIUI Greeze 冻结，独立定位源 `com.orienteering.sim.location` 注入 0/300（120 秒诊断同样 0/120），SIM 包原生录迹 0 样本；小米 12 Ultra（B，`ca3b0b06`）在 120 秒锁屏下已能达标（注入 119/120、采样 119/120、窗口 24/24、最大间隔 1.005s），但 300 秒窗口内出现 230.75s 断档（70/300）。
- 该阻断需要负责人在设备上手动把 `com.orienteering.app.sim` 与 `com.orienteering.sim.location` 两个测试包的省电策略设为「无限制」（两台手机都需设置）。按 `AGENTS.md` 铁律与 `REMINDER-SIM-BATTERY`，驱动侧不得用脚本绕过系统冻结策略或伪造证据，因此今夜按「如实阻断」收口，未继续消耗第三轮完整验收。
- 已用满的修复轮次：**2 轮**（未达 3 轮上限，停止原因是确认设备策略阻断而非轮次耗尽）。

## 二、每轮验收记录

| 序号 | 运行根（`%USERPROFILE%\.codex\tmp\orienteering-sim\acceptance\`） | 候选提交 | 模式 | 结论 | 失败项 |
| --- | --- | --- | --- | --- | --- |
| 1 | `20261220-004138-a8bb6a22-release` | `a8bb6a22` | Release | INVALID_EVIDENCE（exit 3） | D02（设备 A 首个「保存地址」点击前息屏锁屏，截屏全黑、点击 25s 超时）；D04（设备 A 240s 锁屏探针时已 Awake、keyguard showing=false，`Missing lock, battery or clock proof: A/240`） |
| 2 | `20261220-011846-380d4421-release` | `380d4421` | Release | BLOCKED_ENV（exit 2） | L2 预检单次 `KEYCODE_WAKEUP` 后仅等 800ms 即判 `DEVICE_ASLEEP`，设备 A 实际需数秒恢复；整体未跑场景 |
| 3 | `20261220-013607-997e1ac1-release` | `997e1ac1` | Release | INVALID_EVIDENCE（exit 3） | D01/D02/D03/D05/D06 PASS；D04 F04/F05 PASS（双机 300s 锁屏、22 次 lock 探针无断档），F06 覆盖率失败：A 注入 0/300、采样 0/300（定位源被息屏冻结），B 采样 70/300、最大断档 230.75s；锁屏结束解除锁屏偶发失败使该场景判无效证据 |
| 4 | `20261220-021218-b924dfbb-diagnostic` | `b924dfbb` | Diagnostic（仅 D04，120s） | NEEDS_FIX（exit 1，不计签收） | 验证修复有效：解除锁屏重试后流程走完并落地覆盖率；B PASS（注入 99.17%、窗口 24/24、最大间隔 1.005s），A 仍 0/120（息屏冻结） |

### 本轮修复提交（master，均已推送前提交）

| 提交 | 内容 | 验证 |
| --- | --- | --- |
| `997e1ac` | `scripts/sim-device/preflight.ps1` 亮屏改为 10s 限时轮询并补 `wm dismiss-keyguard`；`client/tests/e2e/sim-device/device-scenarios.ts` 新增 `ensureScreenAwake`，每场景首个 UI 动作前确认亮屏解除无安全锁锁屏 | sim-gate 38 项、sim-device 18 项单测通过；`pnpm lint` 0 error；`pnpm typecheck` 通过 |
| `b924dfb` | `wakeAndUnlockNonSecure` 改为最多 3 轮「唤醒→上滑→`wm dismiss-keyguard`」并逐轮回读 `mWakefulness`/`showing` | 同上；诊断 D04 验证解除锁屏不再误判 |

两项改动只涉及仿真驱动与预检健壮性：未改产品代码、共享契约、验收阈值、任务表，也未放宽任何冻结项。

## 三、三项 Gate 最终登记状态

| Gate | 任务表登记 | 最新证据 | 说明 |
| --- | --- | --- | --- |
| GATE-V2.0 | 待验收 | `997e1ac` 运行判 PASS | G01–G31 31/31、S01–S06 6/6、W01–W12 12/12，failed/skipped/missing 均为 0；因整轮 verdict 非 PASS，`signable=false`，未做任务表签收 |
| GATE-V2.1 | 待验收 | `997e1ac` 运行判 PASS | 对应 D01–D03 与 M01–M15 全过（15/15）；同样因整轮未 PASS 未签收 |
| GATE-V2.2-FIELD | 待验收 | FAIL | 仅 D04 未过（F06 覆盖率），另 F04/F05 已通过；`release_eligible=false` |

> 未签收理由：任务表签收要求「同一候选提交上完整 Release 模式强制项全部通过且 failed=0、skipped=0」，本夜四轮均未满足整轮 PASS，故三项 Gate 保持「待验收」，不做部分签收。

## 四、v2.0.0 发布结果

- 版本号：**未修改**（`client/android/app/build.gradle` 仍为 `versionCode 1` / `versionName 1.0`）。
- GitHub Release：**未创建**；master 推送状态见文末。
- 正式 APK：**未产出对外包**。本轮运行的签名 Release APK 仅作审计证据（如 `997e1ac` 运行 `release/src/client/android/app/build/outputs/apk/release/app-release.apk`，SHA-256 `b881a7fc6669bef7f557ce0cb155e2a3aca717dd37d1b82ff6e332454e2f5de1`，签名证书 `b778c8b3999b4c7531483dc888a53a3692d5aa5aa50ab63bc6dbab55cff937e6`，与发布密钥库一致），不作为发布物。
- 相关提交：`997e1ac`、`b924dfb`（均为仿真驱动/预检健壮性修复）。

## 五、未完成与遗留事项、明日建议

1. **设备省电策略（阻断项）**：在两台手机上把 `com.orienteering.app.sim` 与 `com.orienteering.sim.location` 的省电策略都设为「无限制」，并用 `adb shell dumpsys deviceidle whitelist` 复核；A 机此前只覆盖了 sim 包，B 机未设置。完成后在 clean master 上重跑一次完整 Release 验收（约 35 分钟）。
2. **D04 B 机 300s 断档待观察**：诊断证明 B 在 120s 达标，300s 窗口出现 230.75s 断档，需在设备策略修正后确认是否消失；若仍复现，需排查锁屏期间分段轮转与留存清理是否影响 `coverage_B` 的取证口径（属取证口径问题，须先在 `docs/testing/v2-sim-device.md` 记录再改）。
3. **A 机息屏冻结**：即使 sim 包已设「无限制」，独立定位源仍会在息屏瞬间被冻结（`20261220-013607` 实测 A 注入 0/300），因此定位源包的省电策略必须单独设置。
4. **设备 A 电源状态异常**：夜间多次出现「唤醒后数秒又自动息屏」（`mLastSleepReason=power_button`/`application`），并曾导致预检 `DEVICE_ASLEEP` 误判；现已有 10s 轮询与场景前亮屏兜底，仍建议白天复核 A 机电源键与熄屏策略。
5. **待裁决事项（未落库）**：D04 是否允许在「双机省电策略已人工设为无限制」的前提下作为正式验收的前置条件写入 `AGENTS.md` 与任务表描述；以及 B 机 300s 断档若确认属取证口径问题，是否按取证修复（不改阈值）处理。
6. **待清理清单**：`docs/MASTER_CONSOLE_STATE.md` 既有的 7 项快速合入残留（worktree/分支/收件箱）未清理；本夜未新增待清理项。三份失败运行根的全部证据保留在 `%USERPROFILE%\.codex\tmp\orienteering-sim\acceptance\` 下，供白天复核。
7. **任务表**：`docs/TASKS.csv` 三项 Gate 仍为「待验收」，本轮未做任何状态变更，`docs/TASKS.xlsx` 无需同步。
