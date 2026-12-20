# V2 双机聚焦诊断（R1）

- 诊断日期：2026-12-20（UTC+8）；任务基准 `15aeaa989231c529f0489bb7d1777390fd98aa3b`，含尚未合入 master 的独立验收工具提交。原始候选为 `81721d5a672a562cb2913676689c61cc8a5da11c`，两者不是同一候选；后续合入前须单独处理此依赖和 master 差异。
- 原始运行根（只读保留）：`C:/Users/Administrator/.codex/tmp/orienteering-sim/acceptance/20261220-123324-81721d5a-release`。下文原始相对路径均相对该目录；诊断不签收 Gate，不更改 Release 300 秒或各项阈值。

## 原始 D04：输入、录制与取证

- **事实**：`l2/device/scenarios/D04/result.json` 与 `coverage/` 显示 A 输入 299/300、有效样本 299/300、窗口 60/60；B 输入 300/300、有效样本 70/300、窗口 14/60、最大缺失 230.819 秒，F06 失败。`lock/` 的起止和每 30 秒采样记录同一 PID、锁屏、电池模拟未充电状态及设备时钟；这只能证明采样时的状态，并不证明每秒录制连续。
- **事实**：B 的 `coverage/B-native.ndjson` 首点 elapsedRealtime 为 679948488693468 ns，锁屏窗口从 679717670000000 ns 开始，间隔约 230.819 秒。`data/app.db` 的 `run_tracks`（只读查询）显示 B 首段 301 点，首尾设备时间 12:54:28.377–12:59:27.186，12:59:33.983 上传；下一段从 12:59:28.190 开始。脚本在锁屏结束才读取设备本地文件，故原始取证不能排除首段在快照前已上传并移除。
- **推测**：首段上传及本地清理可能导致快照缺失早期样本，而不一定代表真实录制中断。服务端点数和时间范围本身不能替代按原始路线、设备单调时钟及去重规则进行覆盖分析，也不能证明该次 F06 通过。需专项核查段生命周期与独立取证方案，不补数据或改写原报告。
- F05 原文“continuous recording”超出实际检查；本任务改为描述周期性进程检查及窗口结束时定位源状态，明确采样连续性由 F06 评估。未改变断言和阈值。

## 原始 D05：连接与取证

- **事实**：`l2/device/scenarios/D05/result.json` 记录强杀冷启和最近任务重开同场录制步骤已完成 F10、F12；首个定位点等待报告 `Target page, context or browser has been closed`，F11/F20 未完成。`evidence/A-runner-end/summary.json` 在 13:04:54 记录设备亮屏、应用轨迹活动文件和定位源文件；它是失败后的状态，不能确定页面何时或为何关闭。
- **证据缺口**：原始 `evidence/A-runner-end/logcat-tail.txt` 为 0 字节，且缺少页面关闭、浏览器断连与 PID 的对应时间线。不能据此断定产品崩溃、系统回收或驱动连接关闭的根因。
- 本任务在 D05 最近任务重开后记录页面 close/crash、浏览器 disconnected、进程 PID、页面状态和定位点阶段到 `d05-connection.json`；失败仍原样抛出，无无条件重连或断言跳过。

## 本轮串行 Quick 聚焦运行

- 运行根：`C:/Users/Administrator/.codex/tmp/orienteering-sim/device/v2-device-diagnostics-r1`；固定工具提交 `d5f214b`，先 D04 后 D05。A `8ef364e5`、B `ca3b0b06` 均在线；开始前未见 15663/18663 监听及 ADB forward。设备预检、包版本、权限、电源及网络配置见运行根 `device.json`、`preflight/` 和 `state-A.json` / `state-B.json`；各场景另有状态快照。仅操作隔离测试包，未清除正式包数据。
- D04 Quick：`scenarios/D04/result.json` 和 `lock/`、`coverage/` 记录双机 120 秒锁屏；A 输入 120/120、有效样本 120/120，B 输入 119/120、有效样本 119/120，双机均 24/24 窗口、最长间隔 1.006 秒，场景 PASS。此时长不能验证原始 300 秒长窗口缺失，也不能签收 Gate。
- D05 Quick：`scenarios/D05/result.json` 为 PASS（F10、F11、F12、F20）。`scenarios/D05/d05-connection.json` 的 UTC 时间换算为 UTC+8：14:05:46.794 重开、14:05:46.964 确认同场录制、14:05:47.032 开始首点定位、14:06:39.428 首点就绪、14:06:39.943 完成首点、14:06:40.032 开始第二点、14:07:40.720 第二点就绪、14:07:41.231 完成第二点。上述节点 PID 均为 14830，页面未关闭且浏览器连接存在。14:07:45 的 page-close 和 browser-disconnected 对应完成结算后代码主动关闭连接；本次未复现原始异常，不能确定原始关闭原因。
- `scenarios/D04/restore-*.json`、`scenarios/D05/restore-*.json` 和运行根 `restore-A.json`、`restore-B.json` / `restore-manifest.json` 均记录恢复成功、无待处理项；总 `device.json` 为 `restore_complete=true`、exit 0。结束后两机仍在线，未见 ADB forward 或指定端口监听。测试包的清理和设备设置恢复按运行根记录执行；原始运行目录保留。
- 日志改动在运行后补充了正常主动关闭标记及诊断写入异常保护，并细化 F05 为周期采样措辞；这两处收尾改动未重新跑真机，已做语法和轻量测试。诊断事件文件若不能写入会记录错误，不改变原场景失败。

## 后续建议与边界

1. 由主控台安排单独授权，核查 D04 已上传原生段的生命周期与独立、完整的取证方法；以固定分母和既定路线规则验证，不能把 Quick 或本次服务端点数当作 Release 通过。
2. 后续在同一正式候选上保留 D05 页面事件、进程及设备日志，复现后再区分产品、系统与连接层原因；原始空 logcat 限制根因判断，不据此修改产品或设备策略。
3. 本任务无产品代码修复、无验收规则或设备策略扩权。涉及外部阅读导航的后续收录与快照由主控台按授权安排。

## D04 取证修复方案（负责人已批准）

- 锁屏前及每 30 秒只读保留两机原生段快照；停表正常上传后，逐机依据同场 run ID、封存清单、段内容摘要及原生 boot/时间/坐标锚点核对服务端段。缺清单、摘要不符、段身份无法锚定时阻断，不虚构数据。
- 服务端 `start_elapsed_ms + elapsed_ms` 为近似设备单调毫秒，误差按最多 1.5ms 处理：量化点在窗口和 5 秒边界附近保守排除，路线匹配及最大间隔接近边界时不放宽判定；跨来源重复点保守去重。每机 300 秒分母和各正式阈值不变，取证来源变更已同步冻结方案。
- 新增覆盖正常补段、缺锚点、清单不符、摘要不符及时间边界的轻量测试；独立场景测试结果另见各次运行目录，不拼接正式 Gate。

## D04 修复后的串行单场景结果

- 测试固定提交 `dadd4da143d17f9de12fb85696adcf972fdf8022`。首次 D04 运行 `C:/Users/Administrator/.codex/tmp/orienteering-sim/device/v2-d04-evidence-r1` 在场景 A 基线采集阶段报告 `Incomplete or simulated baseline`，未启动场景；由于场景状态文件尚未创建，场景恢复报告为 `RESTORE_FAILED`。运行根最终恢复 A/B 均成功，随后独立读取双机基线成功；该失败记录原样保留。
- 重新运行 D04：`C:/Users/Administrator/.codex/tmp/orienteering-sim/device/v2-d04-evidence-r1-retry`，Release 单场景 `PASS`。A 与 B 各为样本 299/300、窗口 60/60、注入 299/300、最长缺失 1.006 秒；A/B 各核对两个上传段，分别补充 0 / 18 个服务端点。窗口快照及覆盖结果位于 `scenarios/D04/coverage/`，锁屏证明位于 `scenarios/D04/lock/`。场景与最终恢复均成功。
- 随后运行 D05：`C:/Users/Administrator/.codex/tmp/orienteering-sim/device/v2-d05-after-d04-r1`，Release 单场景 `PASS`，F10/F11/F12/F20 均通过；`scenarios/D05/d05-connection.json` 中的页面关闭发生在 `closing-after-settlement` 标记之后。场景与最终恢复均成功；两机在线、指定端口与 ADB forward 已释放。
- 两项结果分别来自独立运行，均 `release_eligible=false`；不代表完整 Release 或 Gate 已签收。D05 原始页面关闭没有复现，根因仍未确定。
