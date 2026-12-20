# Orienteering — 校园定向越野制图与赛事系统

面向学校运动会定向越野比赛的系统：管理员在网页端基于高德在线地图选点制图，或使用**无高德图片制图**（上传 JPG/PNG 旧底图或成品图，全流程不加载高德、无需高德 Key）结合 **App 离线采点**生成高清可打印比赛地图与点标卡片；选手使用 Android App 扫码免注册参赛，按顺序拍照打卡，GPS 与本地 OCR 双重判分；管理员在 App 内完成草稿离线采点、现场监控、核时、仲裁与关赛，网页端提供只读历史榜单。v1.2 起，比赛地图增加正北参考网格、分段距离标注与路线分段表；App 提供纯离线定向指南针（赛前自检、锁定方向、全屏表盘），指南针不参与判分与上传。v1.3 起，新增无高德图片制图（旧底图/成品图）与 App 离线采点（断网本机留存、集合管理与联网幂等上传）。v2.0–v2.2 起，新增队员模式与轻量模式同场混排、网页「队员管理」（建档、编辑、停用、重置口令与 CSV 批量导入）与单人「个人战绩」页、历史详情全员参赛明细 / 参与模式筛选 / 赛后复用训练开关 / 一键清理本场过期原片、非草稿赛事「教练分析台」（正式赛 / 训练 / 对比轨迹热力叠图、IMAGE 像素配准精度、分段绕行系数、停顿热点与按需懒加载的分段回放）以及战报长图可选轨迹热力缩略图。

## 快速了解

- [项目图文介绍（3 分钟了解系统）](docs/SHOWCASE.md) — 从实时赛事指挥台、个人轨迹回放，到手机打卡与赛后分析。

## 使用指南

- [管理员使用指南](docs/user-guides/admin.md)
- [选手使用指南](docs/user-guides/player.md)
- [运动员立式海报与六页 A5 小册子](docs/user-guides/player-illustrated/guide-v2.html)
  （界面示意版，非真实截图）

## 项目文档

- [v1.8.1 更新说明](docs/releases/v1.8.1.md)
- [v1.8.0 更新说明](docs/releases/v1.8.0.md)
- [v1.7.1 更新说明](docs/releases/v1.7.1.md)
- [v1.7.0 更新说明](docs/releases/v1.7.0.md)
- [v1.5.0 更新说明](docs/releases/v1.5.0.md)
- [产品需求](docs/PRD.md)
- [技术方案与接口契约](docs/TECH_PLAN.md)
- [v2 自动化 Gate 清单与实测映射](docs/testing/v2-gates.md)
- [v2 设计与实现方案（历史与队员模式）](docs/design-proposals/history-and-member-mode.md)
- [运动员图解设计记录](docs/user-guides/player-illustrated/DESIGN-LOG.md)

## 授权与声明

- [MIT 许可证](LICENSE)
- [第三方资源说明](THIRD_PARTY_NOTICES.md)

## 环境要求

| 组件 | 要求 |
| --- | --- |
| 后端 | Python ≥ 3.10，[uv](https://docs.astral.sh/uv/) 管理依赖（`server/`） |
| 前端 | Node ≥ 20，pnpm ≥ 11（`client/`，Vite + React + TypeScript + Tailwind） |
| Android 打包 | Android SDK / Gradle（Capacitor，`client/android/`） |
| 地图 | **仅在线高德模式需要**高德开放平台双 Key：**Web服务** Key（后端静态底图）与 **Web端** Key + 安全密钥（前端选点），两者不可混用；**图片制图模式（旧底图/成品图）全程不加载高德，无需配置高德 Key** |

## 快速开始（开发模式）

```bash
# 1. 配置环境变量（.env 不提交）
cp .env.example .env   # 填写管理员密码等；仅在线高德模式需填写后端高德 Web 服务 Key
# 仅在线高德模式需在 client/.env.local 中填写前端 VITE_AMAP_JS_KEY 和 VITE_AMAP_SECURITY_CODE
# 图片制图模式（旧底图/成品图）全程不加载高德，无需配置上述高德 Key。
# 修改前端配置后，重启开发服务器或重新构建网页。

# 2. 后端：安装依赖、建库、启动（默认 8000）
cd server
uv sync
uv run alembic upgrade head
uv run uvicorn app.main:app --host 0.0.0.0 --port 8000

# 3. 前端（另开终端）：Web 制图端开发服务器（5173，/api 代理到 8000）
cd client
pnpm install
pnpm dev:web
```

- 代理目标可用 `VITE_API_PROXY_TARGET` 覆盖（默认 `http://127.0.0.1:8000`）。
- Android LAN 调试包：`pnpm android:build`（内部执行 `build:mobile` + `cap sync` + `assembleDebug`）。
- 演示形态（单端口）：`pnpm build:web` 输出 `client/dist-web`，由 FastAPI 在 `/` 直接托管，只需启动后端。

## 演示数据（scripts/seed_demo.py）

向**显式隔离**的数据库写入带 `【演示】` 前缀的可重复演示数据，用于室内演示、培训与验收预演。

**安全保证**：

- 必须显式传入 `--data-dir` 与 `--database-url`；SQLite 文件必须位于 `--data-dir` 之内。
- 拒绝在任何检出仓库内运行（含主目录与各 worktree）：`--data-dir` 与数据库文件沿路径逐级向上检查，只要自身或任一上级是检出仓库（含 `server/app/main.py`）或检出仓库的 `server/data` 即拒绝，避免演示赛事写入真实库。
- 写入中途异常时回滚数据库并清理本次已写出的文件，修正后可原参数重跑，无需删除整个目录。
- 只创建/删除名称以 `【演示】` 开头的赛事及其照片、产物文件；其他赛事与文件一律不触碰。
- 幂等：已存在演示赛事时直接跳过；`--reset` 仅清除演示赛事后重建。
- 全部照片与地图为本地合成占位内容（明显标注"演示占位"），不调用高德、不产生真实底图、无网络依赖。

```bash
# 在仓库根目录执行（使用 server 的 uv 环境）
uv run --project server python scripts/seed_demo.py \
  --data-dir <隔离目录>/data \
  --database-url sqlite:///<隔离目录>/data/app.db \
  --public-base-url http://<手机可达的服务器地址>:<端口>

# 仅清除演示数据后重建
uv run --project server python scripts/seed_demo.py ... --reset
```

写入内容（随机种子固定，符号与赛事码可复现）：

| 演示赛事 | 状态 | 内容 |
| --- | --- | --- |
| 【演示】百米定向·进行中 | PUBLISHED | 5 个点标，含占位三件产物与参赛二维码，可直接扫码加入 |
| 【演示】短距离冲刺·已结束 | ENDED | 6 个点标、8 条记录：VALID 已确认 / 锁榜 / 核时批准 / 同用时并列、INVALID 申诉驳回、弃权、DNF、强制关赛缺件 |
| 【演示】中距离·草稿 | DRAFT | 9 个点标，可用于制图编辑器演示 |

- 演示赛事 App 管理员 PIN 默认 `246810`（`--admin-pin` 可改）；网页登录口令由 `ADMIN_PASSWORD` 环境变量配置。
- `--public-base-url` 会写入参赛二维码，必须填手机实际可达的地址。
- 启动服务时把 `DATA_DIR`、`DATABASE_URL` 指向同一隔离目录即可读取演示数据；多任务并行时每个 worktree 使用独立目录与端口。
- 演示库由脚本直接建表（`Base.metadata.create_all`），**没有 `alembic_version`**，属一次性库：请勿对其执行 `uv run alembic upgrade head`（会因表已存在报错）；需要重建时删除整个隔离目录即可。

## LAN 演示运行（家庭宽带 PC 室内阶段）

1. 构建网页产物：`cd client && pnpm build:web`。
2. 在 `.env` 中配置 `PUBLIC_BASE_URL`（如 `http://192.168.1.23:8000`）可指定报名地址。留空时，发布二维码优先使用请求中的非回环主机名、域名或 IP。通过 `localhost` 或回环 IP 访问时，后端会尝试探测本机局域网 IPv4，探测失败则回退到请求主机。留空时沿用请求协议和端口。
3. 启动后端：`cd server && uv run uvicorn app.main:app --host 0.0.0.0 --port 8000`。
4. Windows 防火墙放行入站端口（管理员 PowerShell，演示后建议删除规则）：
   ```powershell
   netsh advfirewall firewall add rule name="Orienteering Demo 8000" dir=in action=allow protocol=TCP localport=8000
   ```
5. 手机安装 LAN 调试包（`assembleDebug`），与 PC 同一 Wi-Fi；扫赛事二维码或手输赛事码加入。调试包允许明文 HTTP 与室内模拟 GPS。
6. 管理员在 App 内用赛事 PIN 进入管理模式；网页端用 `ADMIN_PASSWORD` 登录制图与历史页面。

## Windows 一键部署（私人分发）

面向信任的朋友在本地 Windows 上一键运行：自动检测并安装缺失或版本不符的 Python、uv、Node.js、pnpm，安装项目依赖、初始化数据库、构建网页、启动服务并自动打开浏览器。重复运行会自动跳过已完成步骤，默认不覆盖既有 `.env` 与 `server/data`。

- **负责人生成私人包**（在本机仓库根执行）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/windows-deploy/build-private-package.ps1 -Zip
  ```
  脚本从本机 `.env` 读取真实高德配置写入输出包，**脚本与仓库本身不含任何密钥**；生成的包默认输出到 `%LOCALAPPDATA%\Orienteering\private-package`，可用 `-OutputDir` 指定，`-Zip` 额外打包并打印 SHA256。真实密钥只能进入本机生成的私人包或本机配置，禁止提交 Git、任务附件或公开源码包。
- **朋友使用**：解压后双击根目录 `启动.cmd`。首次运行需联网（下载运行时与依赖），可能弹出防火墙或权限提示，按提示允许即可；部署完成后自动打开浏览器访问 `http://127.0.0.1:8000/`。
- **不覆盖既有数据**：已存在的 `.env`、`client/.env.local`、`server/data`（数据库与照片）默认保留；已构建的 `client/dist-web` 默认复用，加 `-ForceRebuild` 可强制重建。关闭部署窗口即停止服务。
- **手机扫码**：在 Windows 防火墙放行服务端口，用同一 Wi-Fi 下的手机试扫报名二维码。若手机无法解析电脑名、地址仍是回环地址或多网卡、VPN 导致选错地址，请在 `.env` 中将 `PUBLIC_BASE_URL` 设为手机可访问的电脑地址（如 `http://192.168.1.23:8000`）并重启服务。同一已发布版本重试会保留原链接。尚无人报名时，可撤回后重新发布并试扫新二维码。
- **开源源码发布**：公开包不包含 `.env` 与 `client/.env.local`，高德配置保留 `.env.example` 占位，由使用者自行填写。

## 私人部署与源码发布验收

在可信局域网内私人使用，可用上面的 LAN 调试包和实际承载服务的 PC。真机实赛前关闭模拟 GPS。用少量选手完成一场小规模赛事，核对加入、起表、打卡、停表回执、上传、出分、关赛和锁定榜单。测项以实际部署为准。

发布源码前确认项目许可证及第三方素材的授权与声明。检查将要公开的文件，排除真实配置、密钥、签名材料、赛事库、照片、定位、验收截图和内部协作记录。已通过的 M5-1 重型回归与 50 人压测保留为验证证据。真实高德流程按私人部署是否使用高德决定是否补验。

### 可选公网 HTTPS 部署

如需从公网访问，由反向代理终结 TLS，将请求转发到仅监听本机端口的 uvicorn。配置固定可信的 HTTPS `PUBLIC_BASE_URL`、持久化的 `DATA_DIR` 与 `APP_SECRET_KEY`，并设置自己的 `ADMIN_PASSWORD`。用手机验证 HTTPS 联通、赛事二维码地址及实际使用的高德功能。

M5-1 已提供 Android release 配置，可在提供签名材料后用 `assembleRelease` 构建。签名材料可从仓库外的 `KEYSTORE_PROPERTIES` 或 `KEYSTORE_FILE`、`KEYSTORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD` 读取。release 包限制明文 HTTP、混合内容和模拟 GPS。源码发布验收无需构建或分发 release APK。

## 隐私清理（赛后默认 7 天内）

按 PRD §2：管理员清理**服务器原片、逐点定位及附带这些内容的导出副本**；选手与工作人员按同一时限清理本人设备上的赛事照片、缓存、下载及分享副本，管理员负责通知和核实。**保留**供只读历史使用的赛事与最终榜单摘要。

v2.0 起，网页历史详情提供「清理本场过期原片」（`purge-media`）与队员「个人轨迹管理」清理入口；若网页入口不可用，仍可按以下人工步骤执行（建议先在隔离副本演练）：

1. 确认赛事已 `ENDED`、仲裁与核时全部终结，并备份 `DATA_DIR`。
2. **优先使用网页入口**：在历史详情「赛后设置与数据清理」点「清理本场过期原片」，仅删除该场打卡原片与逐点定位，保留成就聚合字段、榜单、产物、合成底图、线上素材库 `media/map-library/` 与轨迹分段；需要删除某队员的全部连续轨迹时，到「队员管理」→「查看战绩」→「删除个人轨迹」。两项操作均幂等且不可恢复。
3. 无法使用网页入口时，停止服务或确认无写入后，删除该赛事的原片目录：`DATA_DIR/media/events/<赛事ID>/`，并删除数据库中的逐点定位与逐点对照快照（保留成绩聚合字段，榜单与历史不受影响）：
   ```sql
   DELETE FROM punch_attempts WHERE run_id IN (SELECT id FROM runs WHERE event_id = <赛事ID>);
   UPDATE runs SET result_detail = NULL WHERE event_id = <赛事ID>;
   ```
   注意不要删除 `DATA_DIR/media/map-library/`（线上底图库素材）或仍有其他赛事引用的合成底图。
4. 删除工作人员与管理员本地留存的含照片/定位的导出副本（仲裁导出、下载的原片、含轨迹热力的战报等）。比赛地图与点标卡片只含公开点位信息，可继续保留。
5. 通知选手与工作人员清理本机赛事照片、缓存、下载及分享副本，并逐一核实。
6. 演示环境的演示数据：`seed_demo.py --reset` 是“删除演示赛事后立即重建”，并非单纯清除；如只需彻底清除，直接删除 `--data-dir` 指向的整个隔离目录（含数据库、媒体与产物文件）即可。

## 测试

分层测试规范见 TECH_PLAN §6.3，重型操作错峰执行：

```bash
# 轻量（每个小功能收尾一次）
cd server && uv run pytest -m "not heavy"
cd client && pnpm test          # vitest 单元测试
pnpm typecheck

# 重型（大批调整后或合入前统一执行）
cd server && uv run pytest -m heavy
cd client && pnpm test:e2e --config tests/e2e/playwright.config.ts  # Playwright

# v2 真机回归前自动化门禁统一汇总（G01–G31，严格要求退出码 0 且强制 skipped == 0）
powershell -ExecutionPolicy Bypass -File scripts/run_pre_device_gates.ps1
# 聚焦排查可传 -Gates G27,G28,G31；报告输出到隔离根 pre-device-gates-report.md / .json

# v2 统一无人值守验收（同一干净候选提交；仅 Release 可签收）
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Mode Quick      # 全链路快速诊断
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Mode Release    # 正式放行
powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Mode Diagnostic -Scenario D05  # 聚焦排查
# 报告写到外部运行根 reports/：acceptance.md、acceptance.json、coverage.json、release-audit.json、evidence.sha256
```

- 统一门禁脚本会自动准备隔离运行根（默认 `%TEMP%\orienteering-pre-device-gates`），输出 commit、环境版本、逐 Gate 通过数 / 跳过数 / 耗时 / 性能阈值（含 G27 50 人混排并发、G28 90000 点分析 3 次采样 p95 < 1.5s 与 SQLite 原生内存探针）及失败步骤日志尾部。
- v2 GATE-V2.2-AUTO 的 G27 / G28 / G31 重型用例已随仓库提供：`server/tests/heavy/test_g27_mixed_concurrency.py`、`server/tests/heavy/test_g28_analysis_perf.py`、`client/tests/e2e/v2-pre-device-gates.spec.ts`；G31 使用隔离 `IMAGE` 演示赛事，无需高德 Key。
- 统一无人值守验收 `scripts/run_v2_acceptance.ps1` 在仓库外新建运行根，串联 L0 `G01–G31`（G27/G28 单独运行）、L1 SIM-PC `S01–S06`、L2 SIM-DEVICE 双真机 `D01–D06` 与 R Release APK 审计 `R01–R03`（applicationId、非调试、HTTPS/明文/混合内容、无测试桥/素材/附加权限/导出组件/调试入口、基线与签名/提交/版本/工具链绑定）；`Release` 模式要求强制项全部通过、失败与 `skipped = 0`、双机各锁屏 5 分钟（300s）且覆盖率/采样完整率 `≥95%`、`release_eligible = true`，无签名材料仅诊断并以 `BLOCKED_ENV` 阻断。退出码：`0 PASS / 1 NEEDS_FIX / 2 BLOCKED_ENV / 3 INVALID_EVIDENCE / 4 RESTORE_FAILED`。详见 `docs/testing/v2-simulation-acceptance.md`。
- 汇总判定与 Release 审计的轻量单测：`python -B -m unittest scripts/sim-gate/test_report.py scripts/sim-gate/test_release_audit.py`。

## 已知限制与待办

- `PUBLIC_BASE_URL` 留空时，手机可能无法访问请求主机或自动探测到的地址。多网卡、VPN 环境建议显式配置，公网部署须指定固定可信的 HTTPS 地址。
- 选手版路线旁及底表显示按 PDF 实际输出尺寸换算的纸面厘米（保留一位小数），工作人员版路线旁仍显示实际米数。
- 全屏指南针支持横屏双列布局，空间不足时可滚动查看表盘与操作按钮。
- 图片制图模式仅接收 JPG / PNG 底图（不支持直接上传 PDF），全程不加载高德、无需配置高德 Key；需先配齐全部点位圆心才可生成整套产物。
- App 离线采点集合仅保存在本机，不会自动联网上传；已上传集合为只读，如需修改需复制为新集合后编辑并重新上传。
- Playwright 的旧版高德选点与出图用例（`admin-flow.spec.ts`）缺少高德配置时会跳过；v2 G31 用例（`v2-pre-device-gates.spec.ts`）使用隔离 `IMAGE` 赛事，不依赖高德。
- 网页「清理本场过期原片」只覆盖服务器原片与逐点定位，个人轨迹清理只删除该队员的连续轨迹分段；已下载、转发或设备本地留存的副本仍需管理员人工清点回收。
- G17 / G18 的原生设备层已由 SIM-DEVICE 双真机场景自动覆盖（`D01`/`D06`/`D04` 锁屏驻留与 `D05` 受控强杀/重启），由 `scripts/run_v2_acceptance.ps1 -Mode Release` 统一汇总签收；不再设置人工功能点测或户外人工跑测，人工仅按需审查 UI 视觉风格。