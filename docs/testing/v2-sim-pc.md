# V2 PC 无人值守仿真（SIM-PC）

本文件描述冻结方案 `docs/testing/v2-sim-plan.md` §L1 的 PC 全栈仿真落地：两个浏览器（Web 管理端 + 移动端 Web 构建）在真实 FastAPI 服务、真实 SQLite 数据目录与真实产物文件上完成 S01–S06 六个故事。所有断言由独立 Python 证据脚本对下载字节、数据库与公开 API 响应复核，不以 UI 文本自证。

> **2026-12-20 分项验收同步（独立工作树 R1 实现，未合入 master）**：正式验收不再一次执行全部故事，而由 `scripts/run_v2_acceptance.ps1 -Action RunItem -Item Sxx` 以固定候选 `-Commit` 逐故事执行、校验并归档到同批次阶段包（`evidence/pc.json`、`evidence/pc-run.json`、`evidence/Sxx/{checks.json,tests.json,...}`）；仅本故事结果进入该阶段，失败/证据无效项可单项重测并保留历史。`run_sim_pc.ps1 -Scenario S01,S04` 仍仅作独立聚焦诊断，不构成批次正式通过；详见 [v2-simulation-acceptance.md](v2-simulation-acceptance.md) 与 [v2-staged-acceptance-probe.md](v2-staged-acceptance-probe.md)。

## 架构与隔离

| 组件 | 说明 |
| --- | --- |
| `server/tests/heavy/sim_pc/coordinator.py` | 每个故事独立新建 `data` 目录、随机 `APP_SECRET_KEY`、独立端口（后端 18661，S02 异服 18662）并运行 `alembic upgrade head`；执行 Playwright 并汇总 `pc.json`。不桩任何业务路由。 |
| `client/tests/e2e/sim-pc/playwright.config.ts` | 单 worker、零重试、无跳过；`tests.json`/`checks.json`/附件全部写入外部 `SIM_DIR`，不污染工作树。 |
| `observations.ts` | 强制启动 `dist-web`(15661) 与 `dist-mobile`(15662) 预览服务并代理 `/api` 到 18661；封装 `verify`（证据脚本）、`fixture`（输入夹具）与 `done`（断言编号清单）。 |
| `browser-device.ts` | 角色浏览器会话（独立 Chromium 与 BrowserContext、可带虚拟摄像头 Y4M 文件）、真实文件选择器拍照、3 秒长按、以及仅用于纸质图训练的虚拟 `NativeGps` 传感器输入桥。 |
| `actors.ts` | 真实页面动作：Web 管理员登录、赛事管理员 PIN 登录、队员登录/注销、扫码/输入赛事码报名、起表、确认成绩、提交申诉、返回队员主页、切换服务器、领用取回码。 |
| `scenario-data.ts` | 通过公开 API 准备合法前置条件（开放赛事、异服赛事、地图素材库对照）与会话/文件读取工具。 |
| `server/tests/heavy/sim_pc/fixtures.py` | 只生成输入：BOM CSV、PIL 控制点符号照片（A7/T4/模糊）、实际二维码 PNG→Y4M 视频。 |
| `server/tests/heavy/sim_pc/evidence.py` | 只读证据：直接读取故事数据库（`mode=ro` + `query_only`）与下载文件，独立核对结果、分段、清理、PNG 解码像素、统计口径。 |

端口与运行时：15661（Web 预览）/15662（移动端预览）/18661（主后端）/18662（S02 异服后端，仅 `S02` 启动）。每个故事使用全新数据目录；证据与截图、轨迹、日志仅存于外部 `SIM_DIR`。

### 硬件输入与前置条件边界

- **扫码**：从发布页读取实际 `join-qr-image` 字节 → `fixtures.py qr` 转成 Y4M → Chromium `--use-file-for-fake-video-capture` 虚拟摄像头 → 页面真实解码（断言输入框等于赛事码）。
- **照片打卡**：真实 `input[type=file]` 选择由 `fixtures.py photo` 生成的照片；判分完全由服务端 RapidOCR 与定位规则完成（S01 使用编辑器首存自动分配的点标码生成对应照片）。
- **训练传感器**：`S06` 的成员浏览器会话通过 `addInitScript` 注入虚拟 `NativeGps`（提供 `lat/lng/accuracy/provider` 读数与空轨迹探针结果），仅作为 PC 没有真机传感器的硬件输入替代；不修改令牌、业务 Store、提交载荷或 `is_mock_location` 标记。明确 mock 配置另起无传感器会话验证被生产构建拒绝（服务端记录 no-fix 与 `is_mock_location=false`，未采购任何伪造）。
- **API 前置条件**：仅用于在被测动作之前建立合法状态（如 S04 的跨开机核时、自然偏移、缺件选手、S02 异服对照记录、S06 双段训练轨迹与分段上传）。浏览器 Web 构建无原生前台轨迹服务，S03/S04 的轨迹段通过公开轨迹接口以各演员 UI 实际领用的 run_token 上传；不替代任何 UI 验收动作。
- **不伪造**：没有业务路由桩、没有改包、没有改令牌/结果/封存文件。S04 将 `REVIEW_WINDOW_SECONDS` 设为真实的 1 秒服务端配置，使正常关赛在仿真时间窗内可达。

## 故事与映射

| 故事 | 断言 | 主要动作 | 独立核对 |
| --- | --- | --- | --- |
| S01 社团混排 | W01 M01 M02 M03 M04 M06 | 错误口令重试；BOM CSV 导入（空格/重复/坏口令/空组）；新建 IMAGE 赛事并凭素材库导入；图片编辑器落点绑定真实坐标、保存、出图、发布；两台虚拟摄像头设备真实扫码；队员与轻量独立报名、OCR 打卡、确认；裁判错 PIN 后重试并正常关赛；同榜徽章与历史页；选手请求日志零地图产物 | `s01`：赛事已结束、产物文件就绪、导入仅 3 人、同场 2 记录模式/分组快照/3 位号码/双点通过 |
| S02 隔离与退赛 | M07 M08 M09 M10 M11 F08 | 未关赛返主页再继续确认；轻量无效成绩返主页仍可申诉；另一队员未确认即注销重登无操作权；本人重登历史可见；异账号 0 条；切换异服只看到异服自己的记录并切换恢复；线上完成记录退出不发 `/exit`；轻量断网长按退赛、冷开仍为已弃权、回网自动补传 | `s02`：4 条记录状态（已确认/无效未确认/已弃权/有效保留）、仅 1 条 ABANDONED |
| S03 失联取回 | M12 M13 | 成员本地起表后断网打卡；服务端预存 A 轨迹段；裁判页面签发一次性码；新设备设置页领用进入候赛、起表续跑、OCR 打卡确认；旧凭证 401 停传；B 新段追加 | `s03`：run_id/姓名/组别/模式保持、单条记录、旧段摘要不变、两段不同 boot、旧本地 attempt 未迁移、分段 UPLOADED |
| S04 核验申诉核时 | W01 W02 W03 W04 M15 | 真实 UI 模糊原片→重拍；模糊原片无效→提交申诉；跨开机核时；自然 GPS 偏移 OCR 兜底；缺件记录；裁判查看 TrackReferenceCard 段数/点数/断档且判分摘要不变；关赛被待办阻断；驳回申诉、批准核时；正常关赛；Web 历史双模式筛选 | `s04`：5 人结果/申诉/核时/缺件、`history.json` 点位与分段统计按 DB 重算逐项一致 |
| S05 下载与清理 | W05–W12 | 真实下载 CSV（BOM、引号逗号、公式前缀）、战报长图；清理原片；下载字节与客户端解析 | `before/after/downloads/png`：8 张原片与坐标清空、地图/素材/产物/其他赛事不变、CSV 解析与 PNG 尺寸像素 |
| S06 纸图训练与分析 | F13 F14 F16–F20 | 教练关开训练复用并持久化；成员准备、精度下降未通过、返点补打、顺序打卡、停表、断网自动回传、有效结果与历史；零地图/相机/OCR/原片；明确 mock 配置被拒；教练分析台正式赛/训练/对比切换、已知控制点投影、按需加载双段轨迹（含 1 处断档）、播放/暂停/重置、切换清空 | `s06`：训练有效与补打序列、mock 记录无效且无坐标、正式榜/人数/容量/state_version/媒体哈希不变 |

## 证据目录

每次运行在外部 `SIM_DIR` 写出：`pc.json`（总览）、`<故事>/tests.json`、`<故事>/checks.json`、`<故事>/history.json`、`s06-before.json`/`s06-after.json`、`*.log`、`artifacts/`（失败截图与 trace）与数据库 `data/app.db`。

## 命令

```powershell
# 分项批次正式调用（推荐：固定候选提交、单故事独立执行/归档；由 run_v2_acceptance.ps1 独占阶段）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action RunItem -BatchDir <批次根> -Item S01

# 独立聚焦诊断（非批次、非正式签收；-Commit 可指定完整候选 SHA 并在隔离 clone 中检出）
pwsh -File scripts/run_sim_pc.ps1 -Scenario S01 -Commit <完整SHA>   # 单故事
pwsh -File scripts/run_sim_pc.ps1 -Scenario S01,S04                 # 子集诊断

# 仅安装 Windows PowerShell 5.1 时改用：
powershell -ExecutionPolicy Bypass -File scripts/run_sim_pc.ps1 -Scenario S01 -Commit <完整SHA>
powershell -ExecutionPolicy Bypass -File scripts/run_sim_pc.ps1 -Scenario S01,S04

# 轻量工具自检
server/.venv/Scripts/python.exe -m pytest server/tests/heavy/sim_pc/test_sim_pc.py -q
```

退出码：0 所选故事 PASS；1 存在 NEEDS_FIX；2 克隆/构建失败；3 证据不完整或环境错误。`PC` 独立结果为本地仿真诊断，始终 `release_eligible=false`，不能替代批次分项汇总与 Release 正式放行；阶段端口（15661/15662/18661/18662 及探针核验 15663）须按阶段独占并在执行后核验释放。

## 已知边界

- 浏览器 Web 构建没有原生前台定位/轨迹探针与系统相机，因此轨迹分段上传与传感器读数在 PC 以公开接口/虚拟传感器桥提供输入；真实原生录迹、锁屏与权限行为由 SIM-DEVICE 覆盖。
- PC 场景时长约 2.5 分钟（全部 6 个故事），单独故事 6–42 秒。
- 测试照片依赖服务端 RapidOCR 对渲染字形（A7/T4）的识别；模糊图作为失败原片。
