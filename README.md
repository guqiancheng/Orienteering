# Orienteering — 校园定向越野赛事系统

从地图制作、手机打卡到成绩仲裁和单场复盘，覆盖一场校园定向赛的完整流程。Web 管理端与 Capacitor Android 客户端共用 FastAPI 后端；支持在线高德（ONLINE）和图片制图（IMAGE）。

![赛事个人轨迹在线地图回放](docs/images/showcase/01-record-replay-online.png)

| 图片制图回放 | 教练分析台 |
| --- | --- |
| ![图片制图回放](docs/images/showcase/02-record-replay-image.png) | ![教练分析台](docs/images/showcase/03-coach-analysis.png) |
| **运动员趋势** | **制图台（图片制图）** |
| ![运动员趋势](docs/images/showcase/04-athlete-trends.png) | ![制图台图片制图编辑器](docs/images/showcase/08-image-course-editor.png) |

[查看完整图文介绍](docs/SHOWCASE.md) · [管理员指南](docs/user-guides/admin.md) · [选手指南](docs/user-guides/player.md) · [更新记录](CHANGELOG.md)

## 核心工程难点与量化指标

- **队员连续轨迹**：Android `TrackRecorderService` 前台定位服务将轨迹分段保存在本地，默认每 5 分钟或 500 点轮转。正式赛默认可在关赛后 72 小时内补传。轻量参赛不支持连续轨迹上传。
- **地图与轨迹对齐**：WGS-84 与 GCJ-02 坐标转换；图片制图（IMAGE）支持纯净底图（BASE_MAP）与成品图（FINISHED_MAP），采用 3 点相似变换或 4 点及以上仿射矩阵配准。
- **混排并发**：G27 R2（候选 `82fc8b3`）在 50 人混排、150 次打卡上传、25 条正式赛轨迹及关赛竞争场景中记录零错乱。结果仅适用于该测试场景。
- **分析性能**：G28 的 90,000 点三次采样 p95 为 1,160.91 ms（候选 `82fc8b3` R2 复测），SQLite 原生内存峰值 8.53 MB；机器与数据规模会影响结果。详见 [任务记录](docs/TASKS.csv) 和 [门禁索引](docs/testing/v2-gates-reference.md)。
- **契约与验收**：OpenAPI 与生成的 TypeScript 类型执行严格零漂移检查。V2 各阶段及对应 AUTO 门禁已有历史通过记录，含双真机验证。当前候选仍需按[验收指南](docs/testing/v2-acceptance-guide.md)在同一批次完成正式验收并获发布批准。Android 源码为 2.0.1，V2 正式 APK 尚未公开发布，详见[更新记录](CHANGELOG.md)。

## 系统架构

```mermaid
flowchart LR
  Web[Web 管理端与制图台] --> API[FastAPI]
  App[Capacitor Android] --> API
  App --> Local[TrackRecorderService 本地分段与续传]
  API --> DB[(SQLite WAL)]
  API --> Files[地图与媒体存储]
  API --> Align[坐标与像素配准引擎]
  Align --> Render[地图渲染与单场复盘]
  Files --> Render
  Render --> Web
```

## 快速启动

需要 Python 3.10+、uv、Node.js 20+ 与 pnpm 11+。首次运行先在仓库根目录复制配置文件，将 `ADMIN_PASSWORD` 占位值替换为自己的非空 Web 管理员口令，再分别启动两个终端。已有 `.env` 时跳过复制。

```bash
cp .env.example .env
cd server && uv sync && uv run alembic upgrade head && uv run uvicorn app.main:app --host 0.0.0.0 --port 8000
cd client && pnpm install && pnpm dev:web  # 另一个终端，从仓库根目录运行
```

<details>
<summary>环境配置、部署与开发说明</summary>

### 环境要求

| 组件 | 要求 |
| --- | --- |
| 后端 | Python ≥ 3.10，[uv](https://docs.astral.sh/uv/) 管理依赖（`server/`） |
| 前端 | Node ≥ 20，pnpm ≥ 11（`client/`，Vite + React + TypeScript + Tailwind） |
| Android 打包 | JDK 17 / Android SDK / Gradle 8.7（Capacitor，`client/android/`） |
| 地图 | **仅在线高德（ONLINE）需要**高德开放平台双 Key：**Web 服务** Key（后端静态底图）与 **Web 端** Key + 安全密钥（前端选点），两者不可混用；**图片制图（IMAGE，纯净底图/成品图）全程不加载高德，无需配置高德 Key** |

### 开发与构建补充说明

上方「快速启动」已完成最小前后端联调；补充配置如下：

- **高德配置**：后端和 Vite 均读取仓库根目录的 `.env`（不提交）。仅 ONLINE 需要后端 `AMAP_WEB_SERVICE_KEY` 与前端 `VITE_AMAP_JS_KEY`。本地开发可用 `VITE_AMAP_SECURITY_CODE`，生产构建忽略此项，需另行核实高德 JS API 代理及 `serviceHost` 接入。IMAGE 无需高德配置。后端配置变更后重启服务，前端变更后重启开发服务器或重新构建网页。
- **代理目标**：Web 开发服务器（默认 `5173`）将 `/api` 代理到后端，可用 `VITE_API_PROXY_TARGET` 覆盖（默认 `http://127.0.0.1:8000`）。
- **单端口演示形态**：`cd client && pnpm build:web` 输出 `client/dist-web`，由 FastAPI 在 `/` 直接托管，只需启动后端。
- **Android 双构建隔离**：默认调试包通过 `pnpm android:build` 构建；自动化测试与正式发布分别使用 `simDebug`（`com.orienteering.app.sim`，含独立测试桥，允许局域网明文 HTTP 与模拟 GPS）和 `release`（`com.orienteering.app`，禁用明文 HTTP、混合内容与模拟 GPS，由外部注入签名材料）。详见 [Android 壳工程说明](client/android/README.md)。

### 演示数据（scripts/seed_demo.py）

向**显式隔离**的数据库写入带 `【演示】` 前缀的可重复演示数据，用于室内演示、培训与验收预演。

**安全保证**：

- 必须显式传入 `--data-dir` 与 `--database-url`；SQLite 文件必须位于 `--data-dir` 之内。
- 拒绝在任何检出仓库内运行（含主目录与各 worktree）：`--data-dir` 与数据库文件沿路径逐级向上检查，只要自身或任一上级是检出仓库（含 `server/app/main.py`）或检出仓库的 `server/data` 即拒绝，避免演示赛事写入真实库。
- 写入中途异常时回滚数据库并清理本次已写出的文件，修正后可原参数重跑，无需删除整个目录。
- 只创建/删除名称以 `【演示】` 开头的赛事及其照片、产物文件；其他赛事与文件一律不触碰。
- 幂等：已存在演示赛事时直接跳过；`--reset` 仅清除演示赛事后重建。
- 全部照片与地图为本地合成占位内容（明显标注“演示占位”），不调用高德、不产生真实底图、无网络依赖。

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
| 【演示】中距离·草稿 | DRAFT | 9 个点标，可用于制图台编辑器演示 |

- 演示赛事 App 管理员 PIN 可通过 `--admin-pin` 配置；网页登录口令由 `ADMIN_PASSWORD` 环境变量配置。
- `--public-base-url` 会写入参赛二维码，必须填手机实际可达的地址。
- 启动服务时把 `DATA_DIR`、`DATABASE_URL` 指向同一隔离目录即可读取演示数据；多任务并行时每个 worktree 使用独立目录与端口。
- 演示库由脚本直接建表（`Base.metadata.create_all`），**没有 `alembic_version`**，属一次性库：请勿对其执行 `uv run alembic upgrade head`（会因表已存在报错）；需要重建时删除整个隔离目录即可。

### LAN 演示运行（家庭宽带 PC 室内阶段）

1. 构建单端口网页产物：`cd client && pnpm build:web`。
2. 在 `.env` 中配置 `PUBLIC_BASE_URL`（如 `http://192.168.1.23:8000`）指定报名地址；留空时优先使用请求中的非回环主机名/IP，通过回环地址访问时尝试探测本机局域网 IPv4。
3. 启动后端：`cd server && uv run uvicorn app.main:app --host 0.0.0.0 --port 8000`。
4. Windows 防火墙放行入站端口（管理员 PowerShell，演示后建议删除规则）：
   ```powershell
   netsh advfirewall firewall add rule name="Orienteering Demo 8000" dir=in action=allow protocol=TCP localport=8000
   ```
5. 手机安装调试包，与 PC 同一 Wi-Fi；扫赛事二维码或手输赛事码加入（轻量模式：免注册扫码参赛），或使用队员账号登录队员模式。
6. 管理员在 App 内用赛事 PIN 进入管理模式；网页端用 `ADMIN_PASSWORD` 登录制图台与历史页面。

### Windows 一键部署（私人分发）

面向信任的朋友在本地 Windows 上一键运行：自动检测并安装缺失或版本不符的 Python、uv、Node.js、pnpm，安装项目依赖、初始化数据库、构建网页、启动服务并自动打开浏览器。重复运行会自动跳过已完成步骤，默认不覆盖既有 `.env` 与 `server/data`。

- **负责人生成私人包**（在本机仓库根执行）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/windows-deploy/build-private-package.ps1 -Zip
  ```
  脚本从本机 `.env` 读取真实高德配置写入输出包，**脚本与仓库本身不含任何密钥**；生成的包默认输出到 `%LOCALAPPDATA%\Orienteering\private-package`，可用 `-OutputDir` 指定，`-Zip` 额外打包并打印 SHA256。真实密钥只能进入本机生成的私人包或本机配置，禁止提交 Git、任务附件或公开源码包。
- **朋友使用**：解压后双击根目录 `启动.cmd`。首次运行需联网（下载运行时与依赖），可能弹出防火墙或权限提示，按提示允许即可；部署完成后自动打开浏览器访问 `http://127.0.0.1:8000/`。
- **不覆盖既有数据**：私人部署脚本默认保留已有 `.env`、`client/.env.local` 和 `server/data`。脚本可从根目录 `.env` 生成 `client/.env.local`，但当前 Vite 的 `envDir` 指向仓库根目录，单改该副本不会更新网页配置。修改根目录配置后用 `-ForceRebuild` 重建网页，否则默认复用已有 `client/dist-web`。关闭部署窗口即停止服务。
- **手机扫码**：在 Windows 防火墙放行服务端口，用同一 Wi-Fi 下的手机试扫报名二维码。若手机无法解析电脑名、地址仍是回环地址或多网卡/VPN 导致选错地址，请在 `.env` 中将 `PUBLIC_BASE_URL` 设为手机可访问的电脑地址（如 `http://192.168.1.23:8000`）并重启服务。同一已发布版本重试会保留原链接。尚无人报名时，可撤回后重新发布并试扫新二维码。
- **开源源码发布**：公开包不包含 `.env` 与 `client/.env.local`，高德配置保留 `.env.example` 占位，由使用者自行填写。

### 私人部署与公网 HTTPS

- **局域网私人使用**：使用调试包与实际承载服务的 PC。真机实赛前关闭模拟 GPS，用少量选手核对加入、起表、打卡、已收到停表回执、上传、出分、关赛和锁定榜单。
- **公网 HTTPS 部署**：由反向代理终结 TLS，将请求转发到仅监听本机端口的 uvicorn。配置固定可信的 HTTPS `PUBLIC_BASE_URL`、持久化的 `DATA_DIR`、`APP_SECRET_KEY` 与 `ADMIN_PASSWORD`（完整项以 `server/app/config.py` 为准）。
- **Android 正式发布构建**：提供仓库外签名材料后执行 `assembleRelease`；支持通过 `KEYSTORE_PROPERTIES` 或环境变量 `KEYSTORE_FILE`、`KEYSTORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD` 注入。`release` 包与 `simDebug` 包严格隔离，禁用明文 HTTP、混合内容和模拟 GPS。
- **源码发布前检查**：确认许可证与第三方素材授权声明，排除真实配置、密钥、签名材料、赛事库、照片、定位、验收截图和内部协作记录。

### 隐私清理（赛后默认 7 天内）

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
4. 删除工作人员与管理员本地留存的含照片/定位的导出副本（仲裁导出、下载的原片、含轨迹热力的战报长图等）。比赛地图与点标卡片只含公开点位信息，可继续保留。
5. 通知选手与工作人员清理本机赛事照片、缓存、下载及分享副本，并逐一核实。
6. 演示环境的演示数据：`seed_demo.py --reset` 是“删除演示赛事后立即重建”，并非单纯清除；如只需彻底清除，直接删除 `--data-dir` 指向的整个隔离目录（含数据库、媒体与产物文件）即可。

</details>

## 文档与协作

- **产品与设计**：[图文展示](docs/SHOWCASE.md) · [产品需求](docs/PRD.md) · [技术方案](docs/TECH_PLAN.md) · [视觉设计](docs/DESIGN.md)
- **使用与工程**：[管理员指南](docs/user-guides/admin.md) · [选手指南](docs/user-guides/player.md) · [Android 壳工程说明](client/android/README.md) · [更新记录](CHANGELOG.md)
- **验收与协作**：[自动验收](docs/testing/v2-acceptance-guide.md) · [门禁与用例](docs/testing/v2-gates-reference.md) · [协作规则](AGENTS.md) · [协作手册](docs/PLAYBOOK.md) · [任务表](docs/TASKS.csv)
- **合规**：[许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
