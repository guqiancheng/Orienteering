# Orienteering — 校园定向越野制图与赛事系统

面向学校运动会定向越野比赛的 MVP v1 系统：管理员在网页端基于高德在线地图选点制图、生成高清可打印比赛地图与点标卡片；选手使用 Android App 扫码免注册参赛，按顺序拍照打卡，GPS 与本地 OCR 双重判分；管理员在 App 内完成现场监控、核时、仲裁与关赛，网页端提供只读历史榜单。

- 产品需求：[docs/PRD.md](docs/PRD.md)
- 技术方案与接口契约：[docs/TECH_PLAN.md](docs/TECH_PLAN.md)
- 验收闸门与协作流程：[docs/PLAYBOOK.md](docs/PLAYBOOK.md)、[docs/TASKS.csv](docs/TASKS.csv)
- 多模型协作规范：[AGENTS.md](AGENTS.md)

## 环境要求

| 组件 | 要求 |
| --- | --- |
| 后端 | Python ≥ 3.10，[uv](https://docs.astral.sh/uv/) 管理依赖（`server/`） |
| 前端 | Node ≥ 20，pnpm ≥ 11（`client/`，Vite + React + TypeScript + Tailwind） |
| Android 打包 | Android SDK / Gradle（Capacitor，`client/android/`） |
| 地图 | 高德开放平台双 Key：**Web服务** Key（后端静态底图）与 **Web端** Key + 安全密钥（前端选点），两者不可混用 |

## 快速开始（开发模式）

```bash
# 1. 配置环境变量（.env 不提交）
cp .env.example .env   # 填入高德双 Key、ADMIN_PASSWORD 等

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
2. 配置 `.env`：`PUBLIC_BASE_URL=http://<PC 局域网 IP>:8000`（**当前实现留空不会自动探测局域网 IP**，二维码会变成根相对地址，手机无法使用，必须显式配置）。
3. 启动后端：`cd server && uv run uvicorn app.main:app --host 0.0.0.0 --port 8000`。
4. Windows 防火墙放行入站端口（管理员 PowerShell，演示后建议删除规则）：
   ```powershell
   netsh advfirewall firewall add rule name="Orienteering Demo 8000" dir=in action=allow protocol=TCP localport=8000
   ```
5. 手机安装 LAN 调试包（`assembleDebug`），与 PC 同一 Wi-Fi；扫赛事二维码或手输赛事码加入。调试包允许明文 HTTP 与室内模拟 GPS。
6. 管理员在 App 内用赛事 PIN 进入管理模式；网页端用 `ADMIN_PASSWORD` 登录制图与历史页面。

## 正式部署（公网 HTTPS）

正式比赛阶段要求（见 TECH_PLAN §7.1）：**独立公网 HTTPS 服务 + 持久化存储 + 正式签名 APK**，关闭制图 PC 后仍可独立办赛。正式包只允许固定可信 HTTPS，禁用明文 HTTP、混合内容与模拟 GPS；高德 JS 安全密钥经生产代理。

> **待核实（M5-1 在途）**：release 签名配置、`network_security_config`、release Manifest 合并验证与正式包构建命令以 M5-1 实际交付为准。本文撰写时 M5-1 尚未交付，以下内容仅为通用部署指引，不代表最终配置已完成。

通用部署要点（参考架构，非最终交付配置）：

1. **独立主机**：服务部署在常开的独立主机（云主机或校内服务器），`DATA_DIR` 落在持久化磁盘并纳入备份；制图 PC 只负责制图与印发，不承担比赛服务。
2. **环境变量**：`APP_SECRET_KEY` 必须配置强随机值并持久保存（重启/多进程复用同一值，否则选手令牌失效）；`ADMIN_PASSWORD` 改为强口令；`PUBLIC_BASE_URL` 配置固定可信 HTTPS 地址（如 `https://race.example.edu.cn`）。
3. **HTTPS 终结**：由反向代理（如 Nginx/Caddy）终结 TLS 并转发到 uvicorn 监听的本机端口；证书与续期由代理管理。uvicorn 只绑定 `127.0.0.1`，不对公网直接暴露。
4. **迁移与启动**：`uv run alembic upgrade head` 后启动服务；重启后核验历史赛事、令牌续传与后台核验恢复。
5. **正式包**：使用 M5-1 交付的 release 签名构建（待核实），安装前核对签名与网络安全配置。

**关闭制图 PC 后独立运行的验证方式**（Gate 5 人工验收口径）：

- [ ] 服务与数据完全位于独立主机，制图 PC 关机后服务进程不受影响。
- [ ] 手机断开与制图 PC 的局域网关联，仅经公网 HTTPS 访问 `PUBLIC_BASE_URL`。
- [ ] 用正式签名 APK 完成四人全场景赛：扫码报名 → 起表 → 顺序打卡 → 停表回执 → 补图上传 → 出分 → 确认/申诉/核时 → 关赛与锁定榜单。
- [ ] 重启独立主机服务后，已报名选手令牌仍可续传，历史榜单不变。
- [ ] 确认正式包无模拟 GPS 开关、拒绝明文 HTTP。

## 隐私清理（赛后默认 7 天内）

按 PRD §2：管理员清理**服务器原片、逐点定位及附带这些内容的导出副本**；选手与工作人员按同一时限清理本人设备上的赛事照片、缓存、下载及分享副本，管理员负责通知和核实。**保留**供只读历史使用的赛事与最终榜单摘要。

当前实现**没有一键清理接口**，按以下人工步骤执行（建议先在隔离副本演练）：

1. 确认赛事已 `ENDED`、仲裁与核时全部终结，并备份 `DATA_DIR`。
2. 停止服务或确认无写入后，删除该赛事的原片目录：`DATA_DIR/media/events/<赛事ID>/`。
3. 删除数据库中的逐点定位与逐点对照快照（保留成绩聚合字段，榜单与历史不受影响）：
   ```sql
   DELETE FROM punch_attempts WHERE run_id IN (SELECT id FROM runs WHERE event_id = <赛事ID>);
   UPDATE runs SET result_detail = NULL WHERE event_id = <赛事ID>;
   ```
4. 删除工作人员与管理员本地留存的含照片/定位的导出副本（仲裁导出、下载的原片等）。比赛地图与点标卡片只含公开点位信息，可继续保留。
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
cd client && pnpm test:e2e      # Playwright
```

## 已知限制与待办

- `PUBLIC_BASE_URL` 留空自动探测局域网 IP 的目标行为（TECH_PLAN §1.3）**尚未实现**，当前必须显式配置；是否补齐由负责人裁决。
- 正式签名包构建、HTTPS 网络配置与相关验证以 **M5-1** 实际交付为准（在途，待核实）。
- 隐私清理为人工步骤，暂无一键清理接口。