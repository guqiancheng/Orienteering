# 部署与运行指南

第一次只想看看界面？先按[源码启动](#源码启动)打开网页，再看[第一次举办比赛](getting-started.md)。手机参赛还需要安装与服务端匹配的 Android 应用。

| 用途 | 建议方式 | 访问入口 |
| --- | --- | --- |
| 在本机体验或开发 | FastAPI 和 Vite 分开启动 | 电脑浏览器默认 5173 |
| 在电脑上演示整套网页 | 构建 Web 后由 FastAPI 托管 | 默认 8000 |
| 同一局域网调试 | 手机访问电脑后端，使用兼容调试包 | 电脑局域网地址与后端端口 |
| 受信任的 Windows 私人分发 | 使用专用包自带启动器 | 默认自动打开网页 |
| 对外提供服务 | HTTPS 反向代理、持久化数据、匹配的客户端 | 固定 HTTPS 地址 |

## 环境要求

- 后端使用 Python 3.10+ 和 uv，依赖定义见 [pyproject.toml](../server/pyproject.toml)。
- Web 使用 Node.js 和 pnpm。[package.json](../client/package.json) 声明 Node ≥20、pnpm ≥11，指定 pnpm 12.28.0。优先采用已有测试记录的 Node 24.9.0 与 pnpm 12.28.0，最低版本声明不保证任意组合兼容。
- 仅构建 Android 时另备 JDK 17、Android SDK 34 与工程 Gradle Wrapper 8.7。见 [Android 壳工程](../client/android/README.md)。
- 首次安装依赖通常需要联网。先确认可执行 `uv --version`、`node --version` 和 `pnpm --version`。

## 源码启动

下面针对全新本地空库。已有赛事先看[备份与升级](#备份与升级)。每个终端从仓库根目录开始，选择一种 Shell 即可。

### Windows PowerShell

先准备配置，已有文件会保留。

```powershell
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
notepad .env
```

把 `ADMIN_PASSWORD` 改成自己的非空口令，保存并关闭编辑器。核对数据目录和数据库指向本次环境。

终端一逐行执行，出现错误请停下排查。

```powershell
Set-Location server
uv sync
uv run alembic upgrade head
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

终端二执行以下命令。

```powershell
Set-Location client
pnpm install
pnpm dev:web --host 127.0.0.1
```

### Bash

```bash
test -e .env || cp .env.example .env
```

编辑根目录 `.env`，设置非空 `ADMIN_PASSWORD`，核对数据库与数据目录。终端一执行以下命令。

```bash
cd server && uv sync && uv run alembic upgrade head &&
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

终端二执行以下命令。

```bash
cd client && pnpm install && pnpm dev:web --host 127.0.0.1
```

### 判断启动结果

1. 访问 `http://127.0.0.1:8000/health`，应收到后端健康响应。
2. 打开 Vite 输出的地址，默认 `http://127.0.0.1:5173`。用刚才设置的网页口令登录，确认进入赛事列表。空列表正常。
3. 选择新建赛事、图片底图模式，在右侧暂存一张本地底图后创建草稿，应直达一体化布点编辑页；未暂存底图时进入赛事详情，可在底图素材面板再导入。图片制图无需申请地图 Key。
4. 停止开发服务时，在两个终端分别按 Ctrl+C。比赛期间不要关闭服务。

Vite 把 `/api` 和 `/health` 转到 `http://127.0.0.1:8000`。后端改端口时，在启动前端的终端先设置进程环境变量，例如 PowerShell 用 `$env:VITE_API_PROXY_TARGET='http://127.0.0.1:8100'`，Bash 用 `export VITE_API_PROXY_TARGET=http://127.0.0.1:8100`。多实例还要分开前端端口、`DATA_DIR` 和 `DATABASE_URL`。

## 配置与凭据

后端从[配置模块](../server/app/config.py)读取根目录 `.env`，已有进程环境变量优先。修改后重启后端。配置文件、真实口令和签名材料不得提交或随公开包分发。

| 配置 | 用途 |
| --- | --- |
| `AMAP_WEB_SERVICE_KEY` | 高德「Web服务」类型 Key，仅 `ONLINE` 模式由后端拉取静态底图使用；`IMAGE` 模式不读取。网页选点使用 `VITE_AMAP_JS_KEY`，两者不可混用 |
| `ADMIN_PASSWORD` | Web 管理员口令，空值无法登录，请替换示例占位值 |
| `APP_SECRET_KEY` | 对外部署应持久保存的服务密钥，本地未指定时使用数据目录中的开发密钥文件 |
| `REVIEW_WINDOW_SECONDS` | 查看与申诉窗口，正整数，默认 120 秒 |
| `DATA_DIR` | 默认 `server/data`，相对路径以仓库根为基准，保存媒体与运行数据 |
| `DATABASE_URL` | 默认使用数据目录下的 `app.db`。显式指定时迁移、启动和备份都要指向同一个库 |
| `PUBLIC_BASE_URL` | 手机实际可访问的服务根地址，用于报名链接。正式部署固定为可信 HTTPS 地址 |
| `CORS_ORIGINS` | 逗号分隔的允许跨域来源列表；留空默认 `*`，公网部署按需收紧为固定可信源 |
| `TRACK_UPLOAD_GRACE_HOURS` | 正式赛关赛后的队员轨迹补传窗口，默认 72 小时 |

上表为后端常用配置，完整变量清单与说明见 [TECH_PLAN.md](TECH_PLAN.md) §1.3。

App 管理员登录用赛事 ID 或赛事码加该场 PIN。网页允许 4–32 个字符，App 要求 **4–8 位数字**。队员使用管理员发放的编号和口令，报名二维码或赛事码用于加入比赛。详见[角色与凭据](user-guides/admin.md#1-角色与凭据)。

### 地图模式

- **IMAGE**：上传有使用授权的图片，选择纯净底图或成品图。制图不加载高德，无需 Key。真实赛事出图前必须完成圆心与坐标绑定。
- **ONLINE**：后端静态底图使用 `AMAP_WEB_SERVICE_KEY`，网页选点使用 `VITE_AMAP_JS_KEY`，两种 Key 不可混用。开发时可设置 `VITE_AMAP_SECURITY_CODE`。
- [Vite 配置](../client/vite.config.ts)将 `envDir` 指向仓库根目录。把上述变量放入根目录 `.env`。单改 `client/.env.local` 无效。修改后重启 Vite 或重新构建网页。
- [地图加载器](../client/src/web/amap/loader.ts)在生产构建中忽略开发安全密钥。使用 ONLINE 前须核实高德 JS API 代理和 `serviceHost` 的实际接入。仅配置网站 HTTPS 不能证明地图代理已接通。不要把服务端密钥写入前端变量。

## 演示数据

仓库提供四个演示 / 素材工具，用途、数据前缀与安全边界各不相同，请勿混用：

| 工具 | 写入内容 | 配置来源与隔离要求 |
| --- | --- | --- |
| [scripts/seed_demo.py](../scripts/seed_demo.py) | 3 场带「【演示】」前缀的基础演示赛事（百米定向进行中、短距离冲刺已结束、中距离草稿），合成占位图片 | 必须显式传 `--data-dir` 与 `--database-url`；SQLite 文件须位于 `--data-dir` 内，路径逐级向上检查，命中仓库或 `server/data`（含主目录与各 worktree）即拒绝；`--reset` 仅清除「【演示】」前缀赛事及关联文件 |
| [server/scripts/seed_demo.py](../server/scripts/seed_demo.py) | Web 命令台全场景演示：共 71 场赛事（1 场今日已发布、50 场已结束、14 场活跃草稿、6 场已软删除草稿）、18 名队员（3 组，含 1 名停用边界队员）、10 场精装样板已结束赛事（多选手成绩、点位、高摩擦打卡、轨迹与 4 场赛后训练）及 40 场轻量已结束赛事 | 通过 `Settings()` 读取仓库根 `.env` / 进程环境中的 `DATABASE_URL` 与 `DATA_DIR`，**不提供仓库外路径强校验**；只创建 / 删除 `[DEMO] ` 前缀赛事及 `DEMO_` 前缀队员；`--reset-demo` 会先删除既有 `[DEMO] ` 赛事（含其关联行）与 `DEMO_` 队员再重建，仅可在指向隔离演示库的配置下使用 |
| [scripts/seed_demo_rich.py](../scripts/seed_demo_rich.py) | 丰富全场景数据：复用 `scripts/seed_demo.py` 基础演示，追加 28 名演示队员（`M001` 等编号，默认口令 `demo1234`）、10 张「【演示】」线上底图库素材（读取已提交的 `scripts/assets/demo_maps/` 离线复用，不联网）、图片赛事、采集集合、轨迹热力与课后训练 | 必须显式传仓库外 `--data-dir`、`--database-url` 与 `--public-base-url`；`--reset` 清除已有「【演示】」赛事、演示队员与演示地图库后重建；`--admin-pin` 默认 `246810` |
| [scripts/generate_demo_maps.py](../scripts/generate_demo_maps.py) | 重新生成 `scripts/assets/demo_maps/` 下 10 份 IOF 风格地形演示底图（6 份纯净底图 + 4 份含示范路线成品图） | 需联网从公开 AWS Terrarium 高程瓦片渲染；日常演示无需运行，仓库已提交 10 份离线 PNG 可直接复用。来源与署名见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) |

以下为 `scripts/seed_demo.py` 的用法示例（没有预置比赛也可先用[空库体验路线](getting-started.md#a-先看看系统)或自行创建草稿）：

```bash
uv run --project server python scripts/seed_demo.py --data-dir /tmp/orienteering-demo/data --database-url sqlite:////tmp/orienteering-demo/data/app.db --public-base-url http://127.0.0.1:8100
```

```powershell
uv run --project server python scripts/seed_demo.py --data-dir "$env:TEMP\orienteering-demo\data" --database-url "sqlite:///$($env:TEMP -replace '\\','/')/orienteering-demo/data/app.db" --public-base-url http://127.0.0.1:8100
```

- 示例仅适用于本机。实际选用全新、独占、仓库外的目录和端口。SQLite 文件必须位于 `--data-dir` 下。不得使用主仓库、其他 worktree 或其数据目录。手机报名时替换成手机可达的地址。
- `scripts/seed_demo.py` 以固定随机种子生成三场带「【演示】」前缀的赛事：百米定向为进行中，含报名二维码与占位物料；短距离冲刺为已结束，含 6 个点标、8 条不同成绩状态的记录；中距离为草稿，含 9 个点标。图片均为合成占位素材，不请求真实高德底图。
- `--admin-pin` 指定演示赛事 PIN，未指定时默认 `246810`（合成演示默认值，非真实赛事凭据）；网页仍用 `ADMIN_PASSWORD`。启动时将 `DATA_DIR`、`DATABASE_URL` 和服务端口指向同一隔离环境。
- `scripts/seed_demo.py` 设计为已有演示赛事时跳过，写入异常时回滚并清理本次文件。`--reset` 会删除演示赛事及关联文件后重建，不是清空。不要在含真实数据的库上使用。
- `scripts/seed_demo.py` 与 `scripts/seed_demo_rich.py` 通过 `Base.metadata.create_all` 建表，没有 Alembic 版本记录，**不要对这种库执行 `alembic upgrade head`**；`server/scripts/seed_demo.py` 使用配置指向的既有数据库连接，需先在该隔离库执行 `alembic upgrade head` 建好表结构，且务必确认 `.env` / 环境变量指向隔离演示库后再运行。彻底清理前，先停止实例并确认整个隔离目录仅有可丢弃数据。

## 单端口托管与局域网

在已完成依赖安装及正常数据库迁移的环境，从 `client/` 执行 `pnpm build:web`。产物位于 `client/dist-web`。重启后端，直接打开 `http://127.0.0.1:8000/`，无需另开 Vite。

局域网调试时，在 `server/` 执行以下命令，替代原来仅监听回环地址的进程。

```bash
uv run uvicorn app.main:app --host 0.0.0.0 --port 8000
```

1. 在可信网络内让手机与电脑连接同一 Wi-Fi。手机填写电脑实际地址，例如 `http://192.168.1.23:8000`，不要填 `localhost`、`0.0.0.0` 或前端开发端口。
2. 在根目录 `.env` 设置相同的 `PUBLIC_BASE_URL` 并重启后端。留空时优先取请求中的非回环主机，回环访问时尝试探测局域网 IPv4。多网卡、VPN 或主机名解析可能导致地址选错。
3. 如防火墙拦截，仅在确有需要时用管理员 PowerShell 为专用网络临时放行。结束后移除本次新增的规则。

```powershell
New-NetFirewallRule -Name OrienteeringDemo8000 -DisplayName 'Orienteering Demo 8000' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8000 -Profile Private -RemoteAddress LocalSubnet
# 演示结束后执行
Remove-NetFirewallRule -Name OrienteeringDemo8000
```

同一已发布版本重试可能沿用旧报名链接。尚无人报名时可撤回后重新发布，核对新二维码。已有报名时先保留比赛，检查 App 服务器地址和赛事码，避免破坏现有记录。

## Android 客户端

先核对[更新记录](../CHANGELOG.md)的服务端与客户端版本。历史 v1.8.1 调试包不能假定与 V2 源码兼容。按本指南基准，V2 尚无正式公开 APK。

| 构建 | 适用范围 |
| --- | --- |
| `debug` | 在 Windows 的 `client/` 执行 `pnpm android:build` 同步并构建默认调试包，适合局域网 HTTP 调试。实际活动前关闭模拟 GPS |
| `simDebug` | 独立包名 `com.orienteering.app.sim`，带测试桥，仅用于隔离自动化，不能作为参赛包 |
| `release` | `com.orienteering.app`，禁用明文 HTTP、混合内容和模拟 GPS。需 HTTPS、外部签名和正式发布授权 |

自行构建前按 [Android README](../client/android/README.md)准备 SDK 和依赖，换机或更新依赖后先运行 `pnpm android:sync`。正式构建的 `assembleRelease` 需要仓库外 `KEYSTORE_PROPERTIES` 或 `KEYSTORE_FILE`、`KEYSTORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD`。不要将签名材料打入源码包。

从可信渠道取得匹配构建，核对版本、安装说明及公布的 SHA-256 后，在 Android 设备上打开 APK 按系统提示安装。签名不兼容时先保护未上传记录，不要直接卸载。打开「设置 → 服务器地址」，按[选手指南](user-guides/player.md#2-服务器地址)连接，按功能授予相机、定位等权限。

## Windows 私人部署包

仅供受信任对象。制包者在仓库根目录运行以下命令前，先检查输出目录。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/windows-deploy/build-private-package.ps1 -Zip
```

- [制包脚本](../scripts/windows-deploy/build-private-package.ps1)默认输出到 `%LOCALAPPDATA%\Orienteering\private-package`。**已有输出目录会被删除并重建**。指定 `-OutputDir` 时只能使用专用可丢弃目录，切勿指向仓库或数据目录。
- 私人包可能带有本机根目录 `.env` 中的真实高德配置。`-Zip` 生成压缩包并打印 SHA-256。禁止上传私人包至公开发布页、任务附件或源码仓库。
- 接收者解压后双击 `启动.cmd`。首次需联网获取缺失的 Python、uv、Node、pnpm 和项目依赖。[部署脚本](../scripts/windows-deploy/deploy.ps1)初始化数据库、构建网页、启动服务并打开浏览器。保持窗口开启，关闭窗口会停止服务。
- 重复运行默认保留已有 `.env`、`client/.env.local` 和 `server/data`，并优先复用 `client/dist-web`。脚本可能生成 `client/.env.local` 副本。网页变量仍应修改根目录配置，再从包根目录执行 `powershell -ExecutionPolicy Bypass -File scripts/windows-deploy/deploy.ps1 -ForceRebuild`。
- 公开源码包只能提供 [.env.example](../.env.example) 等占位配置。分发前核对许可证与[第三方声明](../THIRD_PARTY_NOTICES.md)，排除真实配置、签名、赛事库、照片、位置、内部运行资料与验收截图。

## 公网 HTTPS

由反向代理终结 TLS，转发网页和 API 至仅监听本机的 uvicorn。设置固定的 HTTPS `PUBLIC_BASE_URL`、持久化 `DATA_DIR`、稳定的 `APP_SECRET_KEY` 和非默认 `ADMIN_PASSWORD`。限制数据库、备份与配置的读取权限，避免将数据目录作为静态站点发布。

通过外部地址核对健康响应、网页登录、手机连接和报名地址。使用在线地图时单独核实地图代理。该部署说明不代表已有正式 V2 安装包或当前候选已获放行。

## 备份与升级

1. 避开进行中的赛事，确认待上传记录和仲裁状态。记录服务端提交、客户端版本、实际数据库路径及配置来源。
2. 停止写入并关闭所有访问数据库的进程。备份完整 `DATA_DIR`、外置数据库及配套文件、配置和密钥。SQLite 使用 WAL，不要在写入时只复制 `app.db`。备份与公开文件分开保管。
3. 先在独立目录、数据库和端口恢复副本，确认记录与媒体可读。核对目标版本变更、签名、迁移要求和客户端兼容性。
4. 对正常迁移管理的数据库，在目标版本 `server/` 执行 `uv sync` 和 `uv run alembic upgrade head`，在 `client/` 安装依赖并重建网页。确认启动时指向同一套数据。当前 Alembic head 为 `0009_event_soft_delete_format_clone`（`down_revision = 0008_v2_contracts_and_member_mode`），升级会通过 SQLite `batch_alter_table` 为 `events` 增加可空 `deleted_at`（并建索引 `ix_events_deleted_at`）、非空 `format_tag`（默认 `'STANDARD'`，约束 `ck_events_format_tag` 仅允许 `STANDARD / MICRO / SCORE / NIGHT`）与可空自引用外键 `cloned_from_event_id`（`ON DELETE SET NULL`），并在升级与降级后执行 `PRAGMA foreign_key_check` 校验；升级前按第 2 步完整备份，已有赛事会自动获得 `STANDARD` 标签且 `deleted_at` 为空。
5. 核对健康响应、登录、历史榜单与地图。升级异常时停止服务，保留现场，恢复相匹配的旧版本、配置、数据库及媒体备份。不要直接用旧程序写入迁移后的库。

## 隐私与不可恢复操作

默认赛后 7 天内由管理员组织清理原片、逐点定位及含这些资料的导出副本，通知并核实工作人员、选手设备上的照片、缓存、下载与分享副本。备份也受同一保留期限约束。

- 确认赛事已结束、核时及申诉处理完成，再按[管理员清理步骤](user-guides/admin.md#13-赛后清理)操作。网页历史详情的「清理本场过期原片」处理该场原片和逐点定位，保留成绩摘要、榜单、物料、合成底图、地图素材库与连续轨迹。
- 需要清除某队员连续轨迹时，在队员管理查看战绩并选择删除个人轨迹，并在弹窗中输入管理员密码（网页管理端登录口令）二次校验（`X-Admin-Password`）。注意跨场范围。两种清理均不可恢复，先核对对象。选手另见[赛后清理](user-guides/player.md#9-赛后清理)。
- 网页不可用时先停写并备份，在隔离副本核对目标赛事 ID、关联参赛记录和媒体引用。人工维护仅限该场 `media/events/<赛事ID>/` 原片、对应 `punch_attempts` 与 `runs.result_detail` 逐点快照。保留汇总字段，勿误删 `media/map-library/` 或共享底图。无法确认范围时先恢复网页入口。
- 清理后复核历史榜单。回收含原片、位置或轨迹热力信息的导出文件。仅含公开点位的比赛地图和点标卡可保留。

## 常见问题

| 现象 | 先检查 |
| --- | --- |
| 网页能打开但登录失败 | 检查后端健康响应、Vite 代理目标、进程环境中的 `ADMIN_PASSWORD`，修改后重启 |
| 页面仍显示旧配置 | 核对根目录 `.env`、Vite 重启及 `dist-web` 重建情况 |
| 手机连不上 | 核对实际服务端口、Wi-Fi 隔离、防火墙、客户端是否要求 HTTPS |
| 地图无法发布 | 核对点位圆心、坐标绑定以及路线和产物版本 |
| 照片已收齐但没有轨迹 | 核对队员模式、轨迹上传状态、关赛时间和分析范围 |
| 迁移提示表已存在 | 先核对是否使用了演示库或指错数据库，不要删表重试 |
