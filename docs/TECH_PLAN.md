# Orienteering 技术实现方案（TECH_PLAN）

> 基准需求：[`docs/PRD.md`](./PRD.md)；协作与测试规范：[`AGENTS.md`](../AGENTS.md)。
> 本文以 MVP v1 编码实现为基线，并持续同步 v1.2–v1.8 与 v2.0–v2.2 已落地能力；v2 架构增补见 §4.9，v2.1 UI 与功能同步见 §4.10，不包含业务代码。

---

## 0. 关键结论速览

| 主题 | 决策 |
| --- | --- |
| 前端 | **单个** Vite + React 18 + TypeScript + Tailwind 工程 `client/`，构建开关 `VITE_TARGET=web|mobile` 选择路由树；mobile 产物用 Capacitor 打包成 Android APK |
| 后端 | Python 3.10+ / FastAPI / SQLAlchemy 2.0 + Alembic / SQLite（WAL，`busy_timeout=5000`，`foreign_keys=ON`）/ Pillow / RapidOCR（`rapidocr-onnxruntime`）/ httpx |
| 契约同步 | FastAPI 自动生成 OpenAPI → `openapi-typescript` 生成前端类型，**禁止手写 DTO 类型** |
| 坐标系 | 管理员点位按高德 **GCJ-02** 存储；手机原始 **WGS-84**（含选手打卡与 App 离线采点）原样存储，**只在后端**转换为 GCJ-02（打卡判分时或网页确认载入采集集合写入 `checkpoints` 时唯一一次转换） |
| 打印地图 | 在线高德模式由后端调用高德**静态地图 API**（选手图与布点图共用同一次底图响应）；v1.3 起支持 `IMAGE` 模式（纯净底图 `BASE_MAP`，旧称：旧底图 / 成品图 `FINISHED_MAP`），直接读取服务端校验并 EXIF 归一化的 JPG/PNG 底图，全流程不加载高德；Pillow 在 300 dpi 画布上叠加矢量图层 |
| 离线采点 | v1.3 起，App 管理员在草稿态（`DRAFT`）登录直接进入离线采点页；本地三态持久化（`local` / `uploading` / `uploaded`），不自动联网；同 `batch_id` 幂等上传重试、同 ID 异内容返 `409` |
| 顺序判定 | 赛事固化 `rule_version`；LEGACY 保留贪心通过链，RETAKE_V2 以首次确认判断顺序、独立采纳各点最早通过记录，保留全部尝试 |
| 报名与退出（v1.4） | 报名免填参赛号，单事务内分配 3 位纯数字顺序号；容量按当前占位（`REGISTERED/RUNNING/FINISHING`）计算。选手可自助退出候赛/重跑，离线仅清本机；高风险确认（退出/放弃/停表/确认成绩）统一长按 3 秒直接执行 |
| 离线指南针 | Android 原生 `NativeCompassPlugin`（`TYPE_ROTATION_VECTOR` 优先，加速度+磁场兜底）→ 单例传感器流 + 引用计数，桥接固定 **20 Hz**，JS 单侧 **1,500 ms** 看门狗；磁北为基准，有效非模拟定位才修正真北；纯离线，不参与判分 |
| 部署 | 私人使用可采用可信 LAN 和调试包。公网访问使用可信 HTTPS，release 签名构建按实际分发需要启用 |
| v2 增补 | 队员模式（`MEMBER`）与轻量模式（`LIGHTWEIGHT`）同榜混排、连续轨迹与个人复盘、赛后复用训练、`IMAGE` 像素配准与教练分析台；验收按同候选分项批次；详见 §4.9 |

---

## 1. 目录结构与技术栈

```text
Orienteering/
├─ AGENTS.md
├─ README.md                 快速开始 / 演示数据 / 部署 / 隐私清理说明
├─ tools/sim-location/       独立定位 App（仅自动化测试使用的可编排 test provider）
├─ docs/                      PRD.md / TECH_PLAN.md / PLAYBOOK.md / TASKS.csv / DESIGN.md / MASTER_CONSOLE_STATE.md
│  ├─ testing/                v2-acceptance-guide.md（分项验收裁决与操作）/ v2-gates-reference.md（G/S/D/R 与断言索引）
│  └─ user-guides/            管理员指南 admin.md、选手指南 player.md 与截图
├─ scripts/                   run_v2_acceptance.ps1（分项验收入口）/ run_pre_device_gates.ps1（G01–G31）/
│                             run_sim_pc.ps1 / run_sim_device.ps1 / sim-gate/（staged.py、manifest.json、report.py、
│                             release_audit.py）/ sim-device/ / sync_tasks_xlsx.py / seed_demo.py / simulate_runners.py /
│                             seed_demo_rich.py / generate_demo_maps.py / assets/demo_maps/（10 份离线演示底图）
├─ fixtures/
│  └─ geo_cases.json          TS 与 Python 共用的测距/坐标转换测试向量
├─ client/                    共享前端（Web 管理端 + Android App）
│  ├─ capacitor.config.ts
│  ├─ android/                cap add android 生成，提交到 git（不含 build 输出）
│  ├─ tailwind.config.ts      tactical / mobile 双端主题色板
│  ├─ vite.config.ts          envDir 指向仓库根，按 mode web|mobile 构建
│  ├─ src/
│  │  ├─ index.css            三套隔离主题 Token（.web-tactical / .mobile-outdoor / .mobile-night）
│  │  ├─ main.tsx             按 VITE_TARGET 懒加载 web/ 或 mobile/ 路由树
│  │  ├─ shared/
│  │  │  ├─ api/              client.ts（fetch 封装、鉴权头、错误映射）+ schema.d.ts（生成，勿手改）
│  │  │  ├─ geo/haversine.ts  前端实时总距离
│  │  │  ├─ codes/            点标符号生成 + 校验（与后端规则一致）
│  │  │  ├─ storage/          离线采点集合与只读参考图本地持久化
│  │  │  ├─ time.ts           排行榜 `姓名 (HH:MM)` 展示格式化
│  │  │  └─ ui/               按钮、卡片、对话框、HoldButton、ExitRunDialog 等基础组件
│  │  ├─ web/                 管理员制图网页
│  │  │  ├─ routes.tsx / paths.ts   网页路由表与路径常量
│  │  │  ├─ amap/             JS API 加载器、安全密钥配置（仅 ONLINE 模式加载）
│  │  │  ├─ course-editor/    高德在线选点 / 拖拽 / 插入 / 删除 / 实时距离
│  │  │  ├─ image-editor/     无高德图片制图编辑器（按 map_mode 懒加载）
│  │  │  ├─ map-studio/       制图台 Web-OCAD Lite（Paper.js 引擎、符号与 PNG/SVG/.omap 导出）
│  │  │  ├─ analysis/         教练分析台（热力网格、分段绕行、停顿热点与分段回放）
│  │  │  ├─ ui/               Web 动效原语与交互原语（SpotlightCard、MotionGrid、MetricTile、TacticalSelect、
│  │  │  │                     TimeRangeFilter、MonthGroupSection、CommandPalette、FormatTagBadge、Pagination 等）
│  │  │  └─ pages/            赛事列表/详情、历史、队员与战绩复盘、页面路由与管理员页面
│  │  └─ mobile/
│  │     ├─ routes.tsx / paths.ts   App 路由表与路径常量
│  │     ├─ native/           camera.ts、location.ts、files.ts、scanner.ts、compass.ts、batteryOptimization.ts（只封装原生能力）
│  │     ├─ components/       共享组件（含 BatteryOptimizationCard 电池优化引导卡）
│  │     ├─ compass/          指南针会话、表盘、锁定与转向提示、全屏表盘、页面状态矩阵
│  │     ├─ survey/           草稿采点二维码解析、写入流与幂等上传
│  │     ├─ race/             raceStore、uploadQueue、trackRecorder、trackSegments、trackUploadQueue、exitRun/exitNotifyQueue
│  │     ├─ session/          选手会话与队员登录会话持久化
│  │     ├─ training/         赛后复用训练 prepare / 计时 / 提交 / 清理状态
│  │     └─ pages/            加入、候赛、比赛、上传、结果、训练、管理员（PIN/离线采点/监控/仲裁/排行榜）、设置
│  └─ tests/                  unit/（vitest）、e2e/（playwright、sim-pc/、sim-device/，重型）
└─ server/
   ├─ pyproject.toml          uv 管理依赖（ruff 配置）
   ├─ alembic/versions/       0001–0009 增量迁移（0009_event_soft_delete_format_clone：赛事软删除、format_tag 与克隆来源）
   ├─ app/
   │  ├─ main.py              挂载路由、CORS、静态托管 client/dist-web
   │  ├─ config.py            环境变量（见 1.3）
   │  ├─ db.py / models.py / schemas.py
   │  ├─ api/                 __init__.py、admin_auth.py、admin_events.py、admin_artifacts.py、admin_image_course.py、
   │  │                       admin_map_library.py、admin_athletes.py、admin_analysis.py、admin_telemetry.py、
   │  │                       event_admin.py、event_views.py、run_views.py、player.py、media.py、athlete.py、tracks.py、training.py
   │  ├─ domain/              纯函数，无 IO：geo.py、codes.py、scoring.py、state.py、render_math.py
   │  ├─ services/            amap_client.py、render_map.py、render_geo_map.py、render_image_map.py、render_cards.py、
   │  │                       render_primitives.py、image_registration.py、poster.py、qr.py、ocr.py、storage.py、
   │  │                       tracks.py、training.py、verification.py、analysis.py、athlete_auth.py、athlete_history.py
   │  └─ assets/fonts/        打包字体（如 DejaVu Sans Bold），不依赖系统字体路径
   ├─ data/                   gitignore：app.db、media/、artifacts/（运行时数据目录）
   ├─ scripts/                spike_amap.py / spike_ocr.py（Gate 0 探针）/ seed_demo.py（读取 Settings 的全场景命令台演示数据）
   └─ tests/                  unit/、heavy/（含 sim_pc/）、fixtures/（实拍点标照片样本）
```

### 1.1 前端依赖

以下以 `client/package.json` 与 `client/pnpm-lock.yaml` 为准（包管理器 `pnpm@12.28.0`，Node ≥ 20）：

| 用途 | 选型 | 备注 |
| --- | --- | --- |
| 路由 / 状态 | `react-router-dom`、`zustand` | 轻量客户端路由与比赛状态持久化；未引入额外服务端缓存库，服务端数据由 `shared/api/client.ts` 的 fetch 封装按页面直接请求 |
| UI / 动效 | Tailwind CSS 3、`@radix-ui/react-dialog`、`lucide-react`、`framer-motion`、`clsx`、`tailwind-merge`、`tailwindcss-animate` | 共享组件在 `client/src/shared/ui/`，Web 动效原语在 `client/src/web/ui/`；不引入 Ant Design、MUI 等重型框架；触控目标 ≥ 48dp |
| 制图引擎 | `paper` | 仅制图台（Web-OCAD Lite）矢量画布与导出使用 |
| 地图 | `@amap/amap-jsapi-loader`（JS API 2.0） | 需要 **Web 端 Key + securityJsCode**（仅 ONLINE 模式加载） |
| 原生能力 | `@capacitor/core`、`@capacitor/android`、`@capacitor/camera`、`@capacitor/filesystem`、`@capacitor/preferences`、`@capacitor/app` + 自定义 `NativeGpsPlugin` / `NativeCompassPlugin` | 定位**不装** `@capacitor/geolocation`，直接用 Kotlin/Java 封装 Android 原生 `LocationManager`（不依赖 GMS），LAN 调试包附带室内模拟 GPS 开关；`@capacitor/local-notifications` 未安装，前台服务通知由原生代码直接发布 |
| 扫码 | 纯 JS 解码：`@zxing/browser` + `@zxing/library` | **不用依赖 Google Play 服务的 ML Kit 扫码**，国产手机常没有 GMS；同时保留手输赛事码 |
| 构建 / 检查 / 测试 | `vite`、`@vitejs/plugin-react`、`typescript`、`vitest`、`@playwright/test`、`oxlint`、`openapi-typescript` | `package.json` 声明 `openapi-typescript ^7.4.0`，`pnpm-lock.yaml` 锁定 **7.13.0**；类型检查 `pnpm typecheck`、静态检查 `pnpm lint` |

### 1.2 后端依赖

FastAPI、uvicorn、SQLAlchemy 2.0、Alembic、pydantic v2、httpx、Pillow、`rapidocr-onnxruntime`、`qrcode`、`python-multipart`、`itsdangerous`（签名令牌）。

### 1.3 配置（`.env`，不提交）

| 变量 | 作用 |
| --- | --- |
| `AMAP_WEB_SERVICE_KEY` | 后端调用静态地图 API（高德“Web服务”类型 Key）；仅 `ONLINE` 模式需要，`IMAGE` 模式不读取 |
| `VITE_AMAP_JS_KEY` / `VITE_AMAP_SECURITY_CODE` | 前端 JS API（高德“Web端”类型 Key，与 Web 服务 Key 分开配置，安全密钥仅供本地调试，正式版经生产代理）；仅 `ONLINE` 模式需要，`IMAGE` 模式不加载高德 |
| `ADMIN_PASSWORD` | 网页管理端登录口令（本地演示用单管理员） |
| `APP_SECRET_KEY` | 签名与派生密钥。本地演示可自动生成并持久化开发默认值，正式部署必须配置强随机值，供同一部署的重启或进程复用 |
| `REVIEW_WINDOW_SECONDS` | 查看与申诉窗口，正整数，默认 120 秒 |
| `PUBLIC_BASE_URL` | 手机可访问的服务器地址，例如 `http://192.168.1.23:8000`，写入赛事二维码。显式配置时始终优先且原样使用。留空时，发布二维码优先使用请求中的非回环主机名或域名；通过 `localhost` 或回环 IP 访问时，后端尝试探测本机局域网 IPv4，探测失败再回退请求主机；协议和端口沿用请求。多网卡、VPN 或公网部署应显式配置固定可信 HTTPS 地址 |
| `DATA_DIR` | 数据库、照片、产物的存储目录，默认 `server/data` |
| `DATABASE_URL` | SQLAlchemy 数据库连接串；留空时使用 `sqlite:///<DATA_DIR>/app.db`（隔离测试与历史环境可显式指定独立数据库） |
| `CORS_ORIGINS` | 逗号分隔的允许跨域来源列表；留空默认 `*`（本地演示与 LAN 调试），公网部署按需收紧为固定可信源 |
| `TRACK_UPLOAD_GRACE_HOURS` | 赛事结束（`events.ended_at`）后允许补传轨迹段的小时数，正整数，默认 `72`；逾期上传返回 `410 TRACK_WINDOW_CLOSED` |

### 1.4 本地运行形态

- 开发：`vite dev`（Web，5173）+ `uvicorn --host 0.0.0.0 --port 8000`。
- 演示：`vite build --mode web` 输出到 `client/dist-web`，由 FastAPI 在 `/` 托管，单端口 8000；LAN 调试包的服务器地址取自二维码，设置页可修改。
- 演示数据：四个工具分工不同——`scripts/seed_demo.py` 向显式隔离的 `DATA_DIR`/`DATABASE_URL` 写入 3 场可重复的【演示】基础赛事（拒绝仓库默认 `server/data`，只触碰【演示】前缀行，幂等，`--reset` 仅清演示数据）；`server/scripts/seed_demo.py` 读取 `Settings()` 写入 71 场 `[DEMO] ` 命令台全场景数据（含已删除草稿与队员，`--reset-demo` 仅删 `[DEMO] ` 赛事与 `DEMO_` 队员）；`scripts/seed_demo_rich.py` 追加 28 名演示队员、10 张线上底图库素材（离线读取 `scripts/assets/demo_maps/`）、图片赛事与轨迹训练数据（必须显式传仓库外目录，`--reset` 清【演示】赛事 / 队员 / 地图库）；`scripts/generate_demo_maps.py` 可联网从 AWS Terrarium 重新生成 10 份演示底图。用法与安全约定见[部署指南 · 演示数据](deployment.md#演示数据)。
- 私人部署可复用局域网 PC，数据目录使用持久化存储。公网访问使用可信 HTTPS，release 包只访问固定可信 HTTPS 服务。

---

## 2. 数据库表结构（SQLite）

约定：主键为整数自增；时间统一存 **UTC 毫秒整数**；坐标字段名带坐标系后缀；连接初始化必须开启 `PRAGMA journal_mode=WAL`、`PRAGMA busy_timeout=5000`、`PRAGMA foreign_keys=ON`。

### 2.1 `events` 赛事

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | int PK | |
| name | text | 赛事名称 |
| status | text | `DRAFT` / `PUBLISHED` / `ENDED` |
| join_code | text UNIQUE NULL | 6 位赛事码，发布时生成（字符集同样排除易混字符） |
| rule_version | varchar(16) | 固化 `LEGACY / RETAKE_V2`；0005 回填 LEGACY，仅新建赛事 API 写 RETAKE_V2 |
| gps_radius_m | int | GPS 容许误差半径，默认 25，允许范围 5–100 |
| admin_pin_hash | text | App 管理员 PIN（scrypt 哈希） |
| map_mode | text | `ONLINE` / `IMAGE`（v1.3 已落地无高德图片制图） |
| basemap_meta | json NULL | 仅 `ONLINE` 模式使用的出图参数：zoom、中心点、实际返回图幅宽高、每像素米数、bbox、dpi、比例尺分母 N；与 `IMAGE` 模式元数据解耦 |
| distance_style | json NULL | `IMAGE` 模式分段距离文字样式（字号、文字/描边色、描边宽、浅/深衬底）与选手版底表开关；变更递增 `course_revision` |
| total_distance_m | real NULL | 各路线段长度之和，独立于地图外接框边长 |
| course_revision | int DEFAULT 1 | 草稿中影响打印内容的编辑均递增，包括赛事标题、点位、符号、起终点，以及 `IMAGE` 模式的换图、改圆心、改距离样式、拖标签、载入采集集合 |
| artifact_revision | int NULL | 已登记的整套产物版本 |
| artifacts_meta | json NULL | 整套 `map_player` / `map_staff` / `cards` 的路径、状态与版本 |
| state_version | int DEFAULT 0 | 影响关赛预览的变动在同一事务内递增，见 §5.3 |
| max_runners | int DEFAULT 50 | 参赛容量 |
| deleted_at | bigint NULL | v2.1（迁移 `0009_event_soft_delete_format_clone`）：草稿软删除时间（UTC ms），非空时从正常列表、详情、历史与分析中隐藏；索引 `ix_events_deleted_at` |
| format_tag | varchar(32) NOT NULL DEFAULT `'STANDARD'` | v2.1（迁移 `0009`）：赛制分类标签，约束 `ck_events_format_tag` 仅允许 `STANDARD / MICRO / SCORE / NIGHT`；仅作展示与分类元数据，不参与计分或判卡 |
| cloned_from_event_id | int NULL FK → `events.id` | v2.1（迁移 `0009`）：克隆来源赛事自引用外键 `fk_events_cloned_from_event_id`，`ON DELETE SET NULL`；当前无物理删除入口 |
| created_at / published_at / ended_at | int | |

### 2.2 `checkpoints` 点位

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | int PK | |
| event_id | int FK | |
| kind | text | `START` / `CONTROL` / `FINISH`；起点和终点可选，只画在图上、计入总距离，不需要拍照 |
| seq | int | CONTROL 为 1..n；START 为 0；FINISH 为 n+1 |
| lng_gcj02 / lat_gcj02 | real | |
| code | text NULL | CONTROL 必填，2 位符号 |
| image_x / image_y | real NULL | `IMAGE` 模式归一化圆心坐标（`0..1`，对应 EXIF 归一化后的底图）；未标注前为 NULL，`ONLINE` 模式不写 |
| label_dx_mm / label_dy_mm | real DEFAULT 0 | `IMAGE` 模式分段距离标签的拖动避让偏移（印刷毫米） |
| survey_point_id | text NULL | 来源采集点的稳定 `client_point_id`，重载采集集合时用于保留已标圆心 |

约束：`UNIQUE(event_id, seq)`、`UNIQUE(event_id, code)`。

### 2.3 `runs` 选手参赛记录

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id / event_id | int PK / int FK | |
| player_name / bib | text | 姓名 / 参赛号（v1.4 起由服务端自动分配 3 位纯数字顺序号，至少 3 位，按赛事内已有严格数字参赛号最大值 +1），`UNIQUE(event_id, bib)`；旧赛事的 `A01` 等非纯数字历史参赛号保持原值，不参与纯数字序列解析，参赛号永不回收 |
| join_request_id | text | 本机首次报名生成并持久化，`UNIQUE(event_id, join_request_id)` |
| device_id | text | 安装 UUID；v1.4 起仅记录最近领用/报名设备，不再用于同赛事同机互斥限制，支持同一设备退出或换人后多轮参赛 |
| token_hash | text | 持久化令牌摘要用于快速查验。本机以持久化的 `run_token` 续传，换机走接管流程 |
| token_version | int DEFAULT 1 | 接管码成功领用时在同事务递增并更新 `token_hash` |
| phase | text | `REGISTERED / RUNNING / FINISHING / SUBMITTED / CLOSED` |
| outcome | text NULL | `VALID / INVALID / ABANDONED / DNF / INCOMPLETE_UPLOAD` |
| appeal_state | text | `NONE / CONFIRMED / APPEALED / ACCEPTED / REJECTED / AUTO_LOCKED` |
| appeal_reason / resolve_note | text NULL | 申诉理由 / 仲裁说明 |
| started_at_device / finished_at_device | int NULL | 墙钟，仅用于展示 |
| started_boot_id / finished_boot_id | text NULL | 起止开机标识 |
| started_elapsed_ms / finished_elapsed_ms | int NULL | 起止单调时钟读数 |
| duration_ms | int NULL | 单调时钟计算出的基础用时（见 §4.4） |
| server_started_at / last_contact_at | int NULL | 服务端收到开始上报及最近有效联系的时间 |
| clock_anomaly | bool | 是否存在需核时的开机周期或单调时间异常 |
| clock_review_state | text | `NONE / PENDING / APPROVED / REJECTED` |
| approved_duration_ms | int NULL | 人工核准用时 |
| clock_review_note / clock_reviewed_by | text NULL | 核时说明 / 操作人标识 |
| upload_state | text | `NONE / FINISHING / UPLOADING / VERIFYING / READY` |
| finish_type | text NULL | 停表回执确认的结束类型，`FINISHED / ABANDONED` |
| expected_attempt_ids | json NULL | 停表时冻结的尝试 ID 清单 |
| finish_received_at | int NULL | 服务端收到停表回执的时间 |
| incomplete_upload_reason | text NULL | 强制关赛时记录缺件及处置原因 |
| result_ready_at | int NULL | 首次出分的服务端时间，用于计算查看与申诉窗口 |
| registration_cancelled_at | int NULL | v1.4（Alembic `0006_run_registration_cancelled_at`）：选手未起表退出候赛取消的时间（UTC ms）。该记录保留 `phase=CLOSED`、`outcome=NULL`，参赛号不回收，不占容量、不计入关赛未完成名单、不阻塞关赛 |
| result_detail | json NULL | 逐点判定快照，含判分采用的尝试、最后一次重拍记录；新规则另含首次到访 first_attempt |

选手令牌由 `HMAC-SHA256(APP_SECRET_KEY, f"run:{event_id}:{run_id}:{token_version}")` 确定性派生。首次报名响应丢失时，同一 `join_request_id` 和同一报名内容仅在 `token_version == 1` 时返回完全相同的原令牌。领用接管码后 `token_version > 1`，旧报名键重发返回 `409 TOKEN_REISSUED`，见 §5.2。

容量占位口径（v1.4）：仅 `phase IN ('REGISTERED','RUNNING','FINISHING')`，或 `upload_state='VERIFYING'` 且 `phase NOT IN ('SUBMITTED','CLOSED')` 的记录占用名额。`SUBMITTED`、全部 `CLOSED`（含候赛取消、弃权/退出关闭、关赛收口）均不占位。报名容量检查、幂等重放、参赛号生成与记录插入在同一 SQLite `BEGIN IMMEDIATE` 短写事务内完成（先取写锁再 `expire_all()` 重读），防止并发报名或退出/领用竞争造成重复编号或超员。

### 2.4 `punch_attempts` 拍照打卡尝试（记录只追加，证据按核验流程更新）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | int PK | |
| run_id | int FK | |
| client_attempt_id | text | App 生成的 UUID，用作幂等键，`UNIQUE(run_id, client_attempt_id)` |
| seq | int | 对应点位序号 |
| attempt_seq | int | 按参赛记录单调递增，表级约束 `UNIQUE(run_id, attempt_seq)` |
| captured_at_device | int | 墙钟，用于展示 |
| captured_boot_id / captured_elapsed_ms | text / int | 点位开机标识与单调时钟读数 |
| lng_wgs84 / lat_wgs84 / accuracy_m | real NULL | 定位失败时为空，此时只依赖 OCR |
| gps_fix_age_ms / gps_provider | int NULL / text NULL | 确认照片时采集的定位年龄和提供者 |
| lng_gcj02 / lat_gcj02 / distance_m | real NULL | 后端换算并计算 |
| gps_pass | bool | |
| photo_path | text | 存储层稳定对象键 |
| content_sha256 | text | 服务端计算的上传文件摘要 |
| ocr_status | text | `SKIPPED_GPS_PASS / PENDING / DONE / FAILED` |
| ocr_raw | json NULL | 原始识别结果（文本、置信度） |
| ocr_code | text NULL | 规范化后命中的符号 |
| ocr_pass | bool | |

### 2.5 `takeover_codes` 换机接管码

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | int PK | |
| event_id | int FK | 关联 `events.id` |
| run_id | int FK | 关联同一赛事下的 `runs.id` |
| request_id | text | 管理员签发请求的幂等键，`UNIQUE(run_id, request_id)` |
| code_hash | text UNIQUE | 6 位短效取回码的带密钥摘要 |
| expires_at | int | 过期时间 |
| consumed_at | int NULL | 单次领用时间 |
| created_at | int | 签发时间 |

六位码按签发请求确定性派生，保持前导零，并将派生与查验摘要使用不同的 HMAC 用途标识。重试可重算未过期、未消费的原码，无须保存明文。码摘要冲突时签发返回 `409` 并要求使用新 `request_id`，不得覆盖原码。匿名领用须限流。

### 2.6 `base_images` 图片制图底图（v1.3）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id / event_id | int PK / int FK UNIQUE | 每场 `IMAGE` 赛事绑定一张当前底图，与 `events.basemap_meta` 解耦 |
| storage_key / original_filename | text / text | 存储层稳定对象键 / 原始文件名 |
| mime_type | text | 仅允许 `image/jpeg` / `image/png` |
| render_mode | text | `BASE_MAP`（纯净底图，旧称：旧底图，系统绘圈/号/线）/ `FINISHED_MAP`（成品图，保留原图仅叠分段距离） |
| size_bytes / content_sha256 | int / text | 文件字节数与 SHA-256 摘要 |
| width_px / height_px | int | EXIF 方向归一化后的像素宽高，与 `checkpoints.image_x/y` 对应 |
| exif_orientation / created_at | int / int | 原始 EXIF 方向值（1..8）与上传时间 |

### 2.7 `survey_collections` 与 `survey_points` 离线采集集合（v1.3）

- **`survey_collections`**：`id`、`event_id`、`batch_id`（`UNIQUE(event_id, batch_id)`）、`name`（可选，≤ 100 字符）、`content_sha256`（规范化载荷摘要，用于幂等去重与冲突检测）、`point_count`、`device_id`、`created_at`。记录在 App 上传成功并确认回执后创建，服务端存在即表示已上传/只读。
- **`survey_points`**：`id`、`collection_id`、`client_point_id`（`UNIQUE(collection_id, client_point_id)`，重采/重传保持稳定）、`seq`（`UNIQUE(collection_id, seq)`）、`lng_wgs84` / `lat_wgs84`（原样保存 WGS-84）、`accuracy_m`、`captured_at_device`、`note`。

> P2 预留逐点统计与自动轨迹配准（`survey_tracks`）。迁移 MySQL 时 UTC 毫秒整数映射为 `BIGINT`，媒体保持稳定对象键并通过存储接口读写。

---

## 3. 核心状态机

### 3.1 赛事 `events.status`

```mermaid
stateDiagram-v2
  [*] --> DRAFT: 创建赛事
  DRAFT --> DRAFT: 编辑点位与参数 / 生成产物
  DRAFT --> PUBLISHED: 发布（当前版本整套产物齐全）
  PUBLISHED --> DRAFT: 撤回发布（仅限无选手加入）
  PUBLISHED --> ENDED: 管理员结束比赛
  ENDED --> [*]
```

- 只有 `DRAFT` 允许修改点位和符号；发布后锁定，因为地图和点标卡片已经打印。
- 进入 `ENDED` 后，所有选手端写接口返回 `410 EVENT_ENDED`。

### 3.2 选手参赛 `runs.phase`、`upload_state` 与 `outcome`

```mermaid
stateDiagram-v2
  [*] --> REGISTERED: 加入
  REGISTERED --> RUNNING: 开始上报入库
  REGISTERED --> FINISHING: 起点离线，停表回执补交起表信息
  RUNNING --> FINISHING: 停表回执入库
  REGISTERED --> SUBMITTED: 空清单弃权
  RUNNING --> SUBMITTED: 空清单弃权
  FINISHING --> SUBMITTED: 收齐并出分
  SUBMITTED --> CLOSED: 可确认的成绩主动确认、仲裁或核时终结、关赛
  REGISTERED --> CLOSED: 关赛标记 DNF
  RUNNING --> CLOSED: 关赛标记 DNF
  FINISHING --> CLOSED: 强制关赛时仅处置尚有缺件的记录
  REGISTERED --> CLOSED: 候赛退出 CANCEL_REGISTRATION（写 registration_cancelled_at）
  REGISTERED --> CLOSED: 退出/重跑 ABANDON（outcome=ABANDONED）
  RUNNING --> CLOSED: 退出/重跑 ABANDON（outcome=ABANDONED）
  FINISHING --> CLOSED: 退出/重跑 ABANDON（outcome=ABANDONED）
```

- `upload_state` 从 `NONE` 进入 `FINISHING`（停表回执入库）、`UPLOADING`（开始收到照片）、`VERIFYING`（全部收齐）、`READY`（出分）。空清单只允许用于未拍任何点直接弃权，在回执事务中直接写 `phase=SUBMITTED`、`upload_state=READY`、`outcome=ABANDONED` 与 `result_ready_at`。最后一件到齐时直接进入 `VERIFYING`。
- 成功完成按判定写入 `VALID` 或 `INVALID`，主动放弃且完成收件写入 `ABANDONED`。只有关赛时的 `REGISTERED / RUNNING` 记为 `DNF`。强制关赛时，已停表但缺件记为 `INCOMPLETE_UPLOAD`，保留回执和原因。存在 `upload_state=VERIFYING` 或 `pending_reruns > 0` 时，正常和强制关赛均返回 `409 VERIFICATION_IN_PROGRESS`。关赛后后台任务不得写回成绩或仲裁证据。
- **v1.4 退出转换（`domain/state.py::apply_exit`）**：`CANCEL_REGISTRATION` 仅关闭服务端尚未见起表且 `started_boot_id IS NULL` 的 `REGISTERED` 记录，写 `registration_cancelled_at`、`phase=CLOSED`、`outcome=NULL`；迟到的起表上报不得把已取消记录降级或覆盖。`ABANDON` 关闭 `REGISTERED / RUNNING / FINISHING`，写 `outcome=ABANDONED`、`finish_type=ABANDONED`、`upload_state=READY`、`duration_ms=NULL` 与 `result_ready_at`（若空），使在途核验直接失效且不阻塞关赛。`SUBMITTED` 与 `CLOSED` 记录保持原结果并幂等返回，不递增 `state_version`；退出与最后一张照片上传、后台核验写回通过 `BEGIN IMMEDIATE` 串行；核验/补跑写回事务内复核记录未被退出关闭（`CLOSED` 丢弃写回，保持证据原样），已删除/关闭记录不重开。
- 选手端写请求收到 `410 EVENT_ENDED` 后停止重试并保留本地凭据。

### 3.3 申诉、核时与关赛

```mermaid
stateDiagram-v2
  [*] --> NONE
  NONE --> CONFIRMED: 选手主动确认，须无待核时
  NONE --> APPEALED: 选手申诉，仅限普通判分 INVALID
  APPEALED --> ACCEPTED: 管理员判有效
  NONE --> REJECTED: 核时最终驳回
  ACCEPTED --> REJECTED: 仲裁后核时最终驳回
  APPEALED --> REJECTED: 管理员驳回或按强制关赛确认处置
  NONE --> AUTO_LOCKED: 关赛超时锁定
```

- `ABANDONED / DNF` 及核时最终驳回均不进入普通成绩申诉。`VALID + clock_anomaly=true` 直接进入 `clock_review_state=PENDING`，无需 `APPEALED` 前态。仲裁将无效改为有效且有时钟异常时也进入待核时，并保留 `phase=SUBMITTED`，直到核时完成。
- 待核时的选手结果页显示“等待管理员核时”，不展示未核准排名用时。确认请求返回 `409 CLOCK_REVIEW_PENDING`。核时批准在同一事务写 `clock_review_state=APPROVED` 和 `approved_duration_ms`，保留 `outcome=VALID`。申诉仍为 `NONE` 时允许选手确认，已经过申诉仲裁的记录结束核时后关闭。
- 核时最终驳回同事务写 `clock_review_state=REJECTED`、`outcome=INVALID`、`phase=CLOSED`、`appeal_state=REJECTED` 及 `clock_review_note`，移出榜单。
- 榜单仅纳入 `outcome=VALID AND clock_review_state IN ('NONE', 'APPROVED')` 的记录，按 `approved_duration_ms ?? duration_ms` 升序，同用时并列，关赛后锁定。v1.4 起 `LeaderboardEntry` 增加 `started_at_device` 与 `server_started_at`（可空，兼容历史记录）；展示层统一由 `shared/time.ts::formatLeaderboardName` 生成 `姓名 (HH:MM)`（Asia/Shanghai 固定 UTC+8，缺失或非法设备起表时间显示 `姓名 (开始时间未知)`），用于区分同名选手，不把时间拼接进存储/导出用的 `player_name`。
- 正常关赛须等缺件、核验、补跑 OCR、待核时及待申诉清零。查看与申诉窗口从 `result_ready_at` 起计 `REVIEW_WINDOW_SECONDS`（默认 120 秒）。强制关赛根据预览名单确认每类处置，仍有待核时记录须显式确认统一驳回移出榜单，并按 §5.3 执行同一核时驳回状态转换。v1.4 起 `registration_cancelled_at IS NOT NULL` 的候赛取消记录在关赛预览与关赛事务中整体跳过：不占位、不计入未收到停表回执等未完成名单、不阻塞正常关赛；离线退出未达服务器的遗留 `REGISTERED/RUNNING/FINISHING` 记录仍按强制关赛规则收口。

---

## 4. 关键模块设计

### 4.1 坐标转换与距离（`server/app/domain/geo.py`，前端只有 `haversine.ts`）

- `wgs84_to_gcj02(lng, lat)`：国测局标准偏移公式；中国境外坐标原样返回。
- `gcj02_to_wgs84(lng, lat)`：迭代反解，误差 < 0.5 m（只用于导出和调试）。
- `haversine_m(a, b)`：地球半径 6,371,008.8 m。
- **判定口径**：`distance_m = haversine(wgs84_to_gcj02(选手原始坐标), 点位GCJ02)`。
- 前端总距离直接用 GCJ-02 点算 Haversine（局部偏移近似平移，对距离影响 < 0.1%），后端保存时再算一次权威值。
- `fixtures/geo_cases.json` 由两端测试共同读取，保证 TS 与 Python 结果一致。

### 4.2 高清带比例尺出图（`domain/render_math.py` + `services/render_map.py`）

- **M0-3 R2 实测**。高德 API 缩放档 `z=1..17`，请求 `size` 最大 `1024×1024`。`scale=1 -> wm_z = z + 1`，`scale=2 -> wm_z = min(z + 2, 18)`。`z=17` 时 `scale=2` 的像素密度封顶，相比同档 `scale=1` 地理边长翻倍。自动选档使用 `scale=2` 且 `z<=16`。
- 使用实测投影对含可选起终点的点集求外接框，四周各留 12% 后扩为正方形，最小覆盖 150 m。以实际返回图幅及 `wm_z` 推导像素覆盖范围，选可完整包含外框的最高档。路线总长按有序路线段求和，外接框边长单独用于选档与比例尺。
- 个人 Key 以 3 QPS 限流，遇限流退避。选手图与布点图复用同一次底图响应。A4 竖版 300 dpi，地图区 180 mm 见方，底图以 LANCZOS 缩放，叠画直接在输出分辨率绘制。
- 默认套印紫 `#A626A4`，打卡圆直径 6 mm、线宽 0.5 mm，序号置圈外避开连线，连线在圆周截断。可选起点 `△` 边长 7 mm、终点 `◎` 内外圈 5 / 7 mm。编辑器在相邻点容许圆重叠时提醒。
- 按 `156543.03392 × cos(纬度) / 2^wm_z` 与实测图幅、输出缩放计算比例尺。在 `[10, 20, 25, 50, 100, 200, 250, 500, 1000]` m 中选接近图幅宽度 1/5 的长度，标注 `1:N`。保留底图原有高德标识与审图号，印发前核实校园分发及打印授权。
- `map_player` 含标题、北向箭头、路线长度、点数和比例尺；`map_staff` 另含序号及符号、点位表和“工作人员专用”标记。双图各提供 PNG / PDF。`cards` 提供 A4 PDF，见 §4.3。
- **正北参考网格**：在底图之上、路线之下绘制半透明浅蓝灰细线（0.2 mm），只在地图区内，底部 10 mm 留给高德标识与审图号。间距从 `25/50/100/200/250/500/1000/2000/2500/5000` m 中选使印刷幅面约 8 格的一档，并在地图下方统计行标注“正北参考网格 N m”。
- **分段距离与底表**：选手版沿相邻点位连线放置分段直线距离标注（3.0 mm 字高，2.6 mm 偏移，短于 12 mm 或与已有元素冲突时跳过），并在图下输出 4 列 × 8 行的路线分段表；工作人员图改为点位表。选手版路线旁及底表显示按 PDF 实际输出尺寸换算的纸面厘米（保留一位小数），工作人员版路线旁仍显示实际米数。
- **指北箭头**：13 mm 箭头配浅色圆角衬底（不透明度约 215），自动选择不压住线路、标注和底部的角落，箭头与“北”字指向图幅正北。线的端点截断、序号避让和分段标注均复用 `render_math` 的几何函数。
- 每次 render 先读取 `course_revision` 和对应内容快照，分别写入本次生成的独立路径。仅当三件全成功时，在短事务用 `WHERE course_revision = :rev` 原子登记 `artifact_revision`、`artifacts_meta` 与 `basemap_meta`。版本变更时回报冲突，旧请求的文件不能覆盖新版的文件。publish 在同一事务强校验 `artifact_revision == course_revision` 且三件齐全。
- 校准使用高德静态图 markers，比例误差 <= 1.5 px、角点总误差 <= 3.0 px，按实测投影校准偏差。Gate 0 对校准图 100% 实印尺量。
- **图片制图模式（`map_mode=IMAGE`，v1.3）**：仅接收 JPG/PNG，服务端校验真实格式、执行 EXIF 方向归一化并限制最大解码像素；全流程不请求高德。出图前强校验全部点位已配齐归一化圆心（`image_x/image_y`），未配齐即拦截出图。`BASE_MAP` 在底图上绘制点圈、圈外序号与连线；`FINISHED_MAP` 保留原图并按 `distance_style`（字号、文字/描边色、描边宽度、浅/深衬底）与 `label_dx_mm/label_dy_mm` 拖动偏移叠加分段距离字样。选手版按最终 PDF 实际输出尺寸显示纸面厘米（1 位小数），底部分段表由独立开关控制；工作人员版显示实地米数并固定印点标卡 2 位符号与布点对照表；`cards.pdf` 与现有打卡/OCR 流程完全复用。换图、改圆心、改距离样式、拖标签、载入采集集合均在同事务递增 `course_revision` 并纳入快照，沿用 `artifact_revision == course_revision` 防误发布校验。

### 4.3 点标符号与卡片拼版（`domain/codes.py`、`shared/codes/`、`services/render_cards.py`）

- **符号格式**：1 个字母 + 1 个数字，顺序随机（如 `A7` / `3K`），同一赛事内不重复。
- **字符集**（已排除 `0 O 1 I L 2 Z 5 S 6 9 8 B Q W M`）：
  - 数字：`3 4 7`（3 个）。
  - 字母：`A C D E F G H J K N P R T U V X Y`（17 个）。
  - 共 17 × 3 × 2 = **102 种组合**，消除 `Q/O/0` 与倒置 `W/M` 歧义，远超单场 30 个点上限。
- **生成与校验**：前端按 PRD 生成；后端在 `PUT course` 时按同一规则校验（格式、字符集、唯一性），**后端是唯一可信来源**。
- **OCR 友好的不变量**：符号必定是“1 字母 + 1 数字”。卡面只印一个 2 位符号和右上角赛事名，不印点位编号或纯数字序号，因此不会与符号混淆。
- **卡片版式**：A4 竖版，每页 2 张（A5 横向），带裁切线。
  - 符号使用打包的粗体无衬线字体，字高约 60 mm，四周留白不占满卡面，纯黑白高对比。
  - 底部 8 mm 粗黑横线，配小字“此边朝下”，用于防倒贴。
  - 右上角极小的赛事名；不印 `No.k` 等点位序号，卡面不放其他字母数字组合。
  - 输出 `cards.pdf`（300 dpi）。
- **赛事二维码**：`join_qr.png`，内容为 `{PUBLIC_BASE_URL}/join?code=XXXXXX`。App 扫码后解析出服务器地址和赛事码；浏览器打开时显示“请用 App 扫码”的提示页。

### 4.4 判分、收件与按需 OCR（`services/ocr.py` + `domain/scoring.py`）

1. 先通过 `POST /runs/{id}/finish-intent` 接收停表回执，在短事务冻结不含重复 ID 的 `expected_attempt_ids`、持久化请求 `type` 为 `finish_type`、保存起止快照并写 `finish_received_at`，秒级入库防 DNF。重发须逐项匹配 `finish_type`、`expected_attempt_ids` 和起止快照。同内容返回原回执及当前缺件，内容变更返回 `409`。空清单弃权在回执事务内同步出分，见 §3.2。
2. `PUT /runs/{id}/attempts/{client_attempt_id}` 只接受清单中的 ID。服务端通过存储接口写临时文件并计算 `content_sha256`，进程内协调同一 ID 的写入。已有 ID 须比较文件摘要和全部打卡元数据，包括 `seq / attempt_seq / captured_* / lng / lat`、精度、定位年龄及提供者。同内容重发成功，异内容或序号冲突返回 `409`。
3. 临时文件原子 rename 到本次上传的稳定对象键后，短事务写入 `punch_attempts`，并发关赛后拒绝提交。最后一件在该事务置 `upload_state=VERIFYING`，提交后由进程内单写协调的有界执行器取件。主流程收齐后按 `finish_type` 分流，`ABANDONED` 直接判弃权，`FINISHED` 执行 `score_run`。启动时扫描 `runs.upload_state=VERIFYING` 及 `punch_attempts.ocr_status=PENDING` 两类未完任务。后者按所属 run 区分主核验与已 `READY` 记录的仲裁补跑，避免给同一尝试重复排队。清理孤儿临时文件及无引用的残留文件。核验和补跑写回均须在写事务内复查 `events.status=PUBLISHED`，关赛后禁止更新成绩或 `punch_attempts` 仲裁证据。
4. 先算 `gps_pass`。GPS 通过默认置 `SKIPPED_GPS_PASS`，结果文案“GPS 已通过，未执行 OCR”。GPS 未通过置 `PENDING` 并执行 OCR，成功记录 `DONE`（含未识别到匹配项），执行失败置 `FAILED`。管理员补跑时先入库置 `PENDING` 再排队，排队和执行中均保持该状态。M3-1 提供主核验与补跑共用的调度入口，M4-1 通过该入口提交补跑任务。有界队列满时保留持久化待处理状态，空出容量后继续取件。推理使用单实例与有界任务队列，在 SQLite 写事务之外执行。
5. OCR 沿用 R2 验证口径。按 EXIF 校正方向、长边压缩至 <= 1,280 px，执行 BGR 通道转换。对 102 字符集做规范化精确匹配，处理 `NO\d+` 等标签粘连。正向未命中时尝试 90° / 270° / 180°。经验置信度门槛为 0.50，后续实拍校准。
6. v1.4 退出并发：主核验与补跑 OCR 写回均在 `BEGIN IMMEDIATE` 事务内复查 `events.status=PUBLISHED` 且记录未被退出关闭；已 `phase=CLOSED` 的记录保持既有证据与结果，不重开、不写回成绩，`VERIFYING` 陈旧状态不会阻塞关赛（占位查询同时排除 `SUBMITTED/CLOSED`）。启动恢复只扫描仍未关闭且处于 `FINISHING / VERIFYING` 的记录。

**纯函数 `score_run`**

- 起、点、终的 `boot_id` 全一致时，校验每次尝试的 `started_elapsed_ms <= captured_elapsed_ms <= finished_elapsed_ms`。时间合格且 GPS 或 OCR 至少一项通过的尝试才可采纳。用时取 `finished_elapsed_ms - started_elapsed_ms`，单调时间连续时墙钟跳变不影响计时。
- 跨开机周期或单调时间异常时标记 `clock_anomaly=true`，跨周期尝试仍按 `attempt_seq` 检查顺序，异常用时留待人工核时，不用墙钟直接排名。
- `LEGACY` 按 `1..n` 构造贪心链。每个点取在上一采纳尝试之后最早通过的 `attempt_seq`，同一开机周期内单调读数也必须保持顺序。全部点有采纳尝试才为 `VALID`。失败原因包括照片清单收齐后发现的漏点 `MISSING`、未通过 `NOT_PASSED`、错序 `OUT_OF_ORDER`。弃权的用时由主流程直接置空。
- `RETAKE_V2` 用每点最小 `attempt_seq`（首次确认拍摄）固定到访顺序，要求随点位序号递增，并保持同开机周期单调时间顺序。核验独立取该点最早通过 GPS 或 OCR 且处于起止窗口内的尝试。补拍通过不会移动后续点位记录：`1→2→3(未通过)→4→补拍3(通过)→5` 有效，第 4 点可采用原记录；`1→3→2`、漏点不能靠补拍修复。某点全部核验不通过仍为 `INVALID`，保留申诉流程。
- 每点返回 `adopted_attempt`（判分采用）、`latest_attempt`（该点最大尝试序号）；新规则另存 `first_attempt`（首次到访）。结果与管理员仲裁页展示首次顺序及补拍采纳关系。旧快照无此字段时按原记录展示，不重算历史。
- 赛事持久化 `events.rule_version VARCHAR(16) NOT NULL`，值域 `LEGACY / RETAKE_V2`；新增 Alembic `0005_event_rule_version`，数据库及 ORM 默认 LEGACY，所有已有赛事包括草稿回填 LEGACY。只有建赛 API 显式写 RETAKE_V2，更新、发布、撤回和客户端均不能修改版本。后台主核验读取赛事版本传入 `score_run`；已 READY 的重新核验直接返回，仲裁补跑 OCR 仅更新证据，不自动重算或改写既有 `result_detail` 和成绩。
- `EventDetailResponse / EventByCodeResponse / JoinRunResponse / StartRunResponse / RunResultResponse / RunReviewResponse / RedeemTakeoverResponse` 增加可选只读 `rule_version`，缺失按 LEGACY；`ControlResultItem` 加可选 `first_attempt`。请求契约和上传清单保持不变，旧客户端忽略未知字段仍可完成新赛事。按 §6.2.1/§6.3 在隔离副本导出 OpenAPI，以 pnpm 锁定的 openapi-typescript 7.13.0 生成 schema.d.ts 并核对零漂移。

### 4.5 Android 本地持久化、相机恢复与续传（`mobile/native/`、`mobile/race/`）

- 原生插件同步暴露 `SystemClock.elapsedRealtime()` 和同一开机周期内稳定的 `bootId`。本机点击开始、确认照片、停表时记录开机标识、单调读数与墙钟。原生模拟 GPS 仅在调试构建可用。起表后静默上报 `POST /runs/{id}/start`，离线时由停表回执补交起表时间。
- `raceStore` 持久化赛事和参赛记录、`join_request_id`、`run_token`、起止快照、当前视图、已解锁点位、尝试与上传队列。相机拉起前先落盘 `pendingCapture(runId, seq, attemptId, attemptSeq)`。注册 Capacitor `App.addListener('appRestoredResult', ...)` 处理冷启动相机恢复，按尝试 ID 把图片落盘到 `Directory.Data` 并恢复待确认页。
- 相机参数 `quality: 70`、`width: 1280`、`correctOrientation: true`。点击“确认”时采定位，记坐标、`accuracy`、`fix_age_ms` / `provider`（传输并存为 `gps_fix_age_ms` / `gps_provider`），无有效定位可留空走 OCR。照片与记录均成功落盘后才清除 `pendingCapture` 并解锁下一点。相机取消、相机权限被拒或磁盘满停留在当前点。
- 在已解锁点位间可前后切换，重拍追加记录。RETAKE_V2 在返回已拍点时持久化 `retakeReturnSeq`，补拍确认后恢复该位置（旧数据缺失时回到最前可拍点），保留后续记录与解锁进度；取消或相机回收保持该返回位置，停表后拒绝拍摄与确认。旧本地数据缺规则标识按 LEGACY 保持原导航。新提示统一为“比赛中可返回已拍过的点位补拍，停表后不能补拍。”定位异常或无定位允许确认并继续，界面明确待核验及赛后照片/申诉处理；仅已确认拍摄才能解锁下一点。补拍不停表，耗时计入起止单调时间差。每个点至少有一次尝试方可“比赛完成”，任一时刻均可确认弃权。
- 停表先保存冻结快照并显示“本机已停表”。先重试停表意图，取得回执后显示“服务器已收件”并按服务器缺件列表上传。队列重启后续传，网络失败指数退避，最长间隔 30 秒。`410 EVENT_ENDED` 停传并保留本地凭据，`409` 作为契约冲突处理。
- 默认通过本机持久化 `run_token` 恢复。换机由管理员签发一次性短效接管二维码和 6 位取回码。扫码提取码值或手输码值后走同一选手领用接口，领用时轮换旧令牌。“旧手机未上传照片无法靠换 token 恢复”应在接管界面提示。媒体访问与双包配置见 §5 和 §7.1。

### 4.6 离线定向指南针（`NativeCompassPlugin` + `mobile/compass/`）

- **原生采集**：`client/android/.../NativeCompassPlugin.java` 优先 `TYPE_ROTATION_VECTOR`，缺失时降级 `TYPE_ACCELEROMETER + TYPE_MAGNETIC_FIELD`，不使用 `TYPE_GAME_ROTATION_VECTOR`。统一按 `SENSOR_DELAY_GAME` 采样，桥接固定 **20 Hz** 推送；不再按页面在 12/24 Hz 间切换。原生侧只保留降级双流守卫，不承担前端看门狗职责。
- **前端看门狗**：JS 单侧 **1,500 ms** 新鲜度看门狗。每收到一帧合格读数重新计时；超时未收到新帧或从未收到首帧时立即撤回方向判断，页面显示“读数已过期或暂不可用，方向判断已暂停”，不得继续显示对准结果。
- **单一传感器流**：`mobile/native/compass.ts` 用全局单例 + 引用计数管理同一条原生流。首个会话启动，最后一个会话释放才停止；路由切换、全屏与内联卡片共享同一流，不允许因页面切换重启或改变速率。应用进入后台时原生强制停流并清除亮屏标记，回前台只有仍然需要读数的页面才重新启动。`generation` 用于拒绝旧流的迟到帧。
- **可靠性与姿态**：一帧可用于锁定需同时满足：朝向有效、未过期（1,500 ms 内）、精度为高或中、倾角不超过 60°。倾斜过大、精度低/不可靠、读数过期、启动失败、无传感器分别给出文案；`unavailable`、`failed`、`tilt`、`stale`、`calibrate` 的提示优先级固定，磁北提示仅在无其他异常时出现。
- **北向基准**：内部始终以磁北保存朝向与锁定目标。取得有效、非 `mock`、在有效期内的定位后，按该点磁偏角换算真北并标注“真北（已离线修正）”；无定位、`mock` 定位或定位过期时回到磁北并标注“磁北（与地图正北可能存在偏差）”。锁定目标存磁北角度，切换北向基准不改变物理指向。
- **锁定与转向**：仅在读数可靠时允许锁定；解锁始终允许。锁定后按最短角差给出“向右转 N° / 向左转 N°”，绝对值 ≤10° 显示“方向对准”；读数不可靠、倾角过大或过期时暂停判断并保留目标，恢复后继续。确认打卡成功、手动切换点位、停表、换人或主动解锁会清除锁定；重拍、取消拍摄、收起卡片、关闭全屏保留锁定。
- **页面状态矩阵**：未报名、未起表、已停表、待确认照片、照片恢复失败时隐藏卡片并停止传感器；相机拉起期间保留占位区域并暂停传感器，避免页面跳动；停表/弃权确认弹窗打开或相机占用时暂停交互；正常打卡期间内联显示，可切换为收起条或全屏。保持亮屏与传感器会话同生命周期，收起或进入后台自动关闭。
- **赛前自检**：候赛页“赛前指南针自检与校准”默认收起且不启动传感器；展开后显示表盘、磁北/真北、精度等级与“画 8 字校准、取下磁吸壳”提示。
- **无障碍与显示**：表盘为 `role="img"` 并提供当前朝向文本；锁定状态、警告和转向提示使用状态文本与颜色双重表达；全屏覆盖层为模态对话框，支持 Android 返回键和 Escape 关闭，关闭后焦点回到“放大”按钮。
- **横屏布局**：全屏指南针支持横屏双列布局，空间不足时可滚动查看表盘与操作按钮。横竖切换保留锁角（已于 GATE-V1.2 完成户外真机验收）。

### 4.7 App 离线采点与无高德图片编辑器（v1.3，`mobile/survey/`、`shared/storage/`、`web/image-editor/`）

- **草稿分流与离线继续**：App 管理员通过「数字赛事 ID / 赛事码 + PIN」或扫描网页草稿采点二维码登录。草稿态（`DRAFT`）赛事登录后直接进入离线采点页（`/admin/events/:eventId/survey`）；若本机已有草稿采点会话（含会话过期或断网），登录页提供「离线继续采点」入口。
- **采集集合与本机持久化**：顶部一行折叠式「采集集合」切换/新建列表；单集合上限 `SURVEY_MAX_POINTS = 64`，备注上限 500 字符。支持可选只读参考图（复制保存在 `Directory.Data/survey-reference/`，仅本机对照，不上传）。点位列表在 UI 上按 `seq` 倒序显示（新采在前），未上传集合每张点位卡片底部横排「重采 / 备注 / 删除」按钮；存储与上传载荷仍保持正序 `seq` 与稳定 `client_point_id`。
- **离线三态与幂等上传**：集合全程本地持久化、不自动联网，严格区分 `local`（未上传·本机保存）/ `uploading`（上传中）/ `uploaded`（已上传·只读）三态。无网、地址错误或 401 登录过期时均保留全部本机数据；手动联网上传沿用同一 `batch_id` 实现幂等重试（服务端同内容返回 200 去重，同 `batch_id` 异内容返回 `409`）。上传成功收到回执后锁定为只读，如需修改须点击「复制为新集合」（生成新 `batch_id`）。
- **无高德图片编辑器**：`EventCoursePage` 按 `map_mode` 条件懒加载高德编辑器或图片编辑器，图片模式全程 0 条高德请求。网页端在同草稿内下拉选择已上传采集集合并点击「确认载入」才写入正式 `checkpoints`（服务端唯一一次 WGS-84 → GCJ-02 转换，保留同 `survey_point_id` 已标圆心并提示复核）。工具栏统一面板等宽排列；未载入点位、尚有缺项与全部配齐三态清晰区分；画布按已保存样式预览分段距离标签并支持拖动避让。「分段距离样式」表单分上下两块：文字样式点击「保存距离样式」保存，底表开关勾选即自动保存，两条路径互不覆盖。

### 4.8 自助退出/重跑、自动顺序号与长按防误触（v1.4，`mobile/race/exitRun.ts`、`mobile/pages/exitFlow.ts`、`shared/ui`）

- **报名与身份**：`JoinRunRequest` 仅接收 `{player_name, device_id, join_request_id}`，响应 `JoinRunResponse` 返回服务端生成的 `bib`（3 位纯数字顺序号，重名允许）；客户端只提交姓名，不用旧本地会话来推断新记录的身份。`RedeemTakeoverResponse` 返回服务端记录的真实 `player_name / bib / n / run_token`，客户端 `settingsFlow.ts::buildRedeemedSession` 直接采用；跨机领用时若本机无同赛事会话，赛事名按响应 `event_id` 回退显示为“赛事 #id”，姓名与参赛号仍取服务端真实值。领用不再检查目标设备是否已有其他活跃记录。
- **统一退出清理顺序（`exitCurrentRun`）**：①冻结：停止并停掉全部上传队列、递增 `sessionGeneration` 使在途异步回调失效；②需要通知服务器时（未处于“已停表 + 已收到回执 + 上传队列 complete”终态，即候赛退出或停表未收齐）且在线并持有 run token，短超时尽力调用 `POST /runs/{id}/exit`，网络错误/超时/410/服务端拒绝均不阻塞本机退出；③先收集本机全部照片路径并写入独立持久化键 `orienteering.player.pending_cleanup.v1`；④清理 `raceStore`、`PlayerSession` 与 `join_request`（禁止 `Preferences.clear()` 或清空整个 `Directory.Data`），存储异常原样上报供重试；⑤逐张删除照片，全部成功后移除 `pending_cleanup`；⑥路由替换到空白 `/join`。
- **崩溃恢复**：应用启动时在读取业务状态前执行 `resumePendingCleanup`；若发现 `pending_cleanup` 记录，先再次清理会话/状态并删除记录中的照片，全部成功才移除该键；清理失败保留记录并在下次启动重试，不展示旧选手记录。
- **退出意图与警告分级**：`exitFlow.ts` 纯函数根据本地状态判定：未起表且无本地照片的候赛记录（`CANCEL_REGISTRATION`），或已停表 + 已收到服务端回执 + 上传队列 `complete`（不发送退出通知，仅清本机）为常规确认；其余（存在未上传照片、未收到回执或上传未收齐）为红色边框强警告，明确“永久删除且无法找回”，`eventEnded` 不豁免强警告。离线时在两档弹窗追加黄色提示“当前无网络，退出后仅清空本机记录，不阻塞退出”。`getExitIntent` 依据 `startSnapshot/localStopped` 选择 `CANCEL_REGISTRATION` 或 `ABANDON`。
- **入口与文案**：候赛页“退出候赛 / 更换选手”、上传页与结果页“重跑或退出比赛”（强警告时“放弃上传并退出”）、设置页“退出本机记录”（强警告时“放弃并退出本机记录”）。设置页领用时若本机已有参赛记录，先弹“本机已有参赛记录”清理确认，长按 3 秒清空本机后继续领用（且失败可重试清理）。
- **长按 3 秒交互（`shared/ui/HoldButton` + `hold-controller.ts`）**：最终确认统一按住满 3 秒直接执行：退出/放弃弹窗最终确认、比赛页“完成打卡并停表”“放弃比赛”、结果页“确认成绩”。仅主指针主按键可触发；应用局部 `touch-action`/`user-select` 防止滚动与选择干扰；`pointerup / pointercancel / pointerleave或移出按钮边界 / lostpointercapture / blur / visibilitychange(hidden) / 第二指针按下 / disabled / resetKey 变化 / Escape` 立即取消且不续算；长按期间用单调时钟判定完成与整秒倒计时（3/2/1），不依赖定时器提前触发；按钮保留普通键盘 Space/Enter 长按路径，并屏蔽 contextmenu 与普通 click。确认起表、确认打卡、提交申诉仍为普通点击。已知限制：长按对 TalkBack/开关控制的用户不友好，无单击旁路，需他人协助完成；详见 `docs/DESIGN.md`。
- **退出确认弹窗**：共享 `ExitRunDialog` 组件，使用 Radix Dialog（焦点约束、Escape/遮罩关闭仅在非 busy 时允许），`initialFocusCancel` 默认聚焦取消/留在此页；常规档中性边框、强警告档 4px 红框 + 红色警告框；弹窗内容依次为标题、说明、警告（强档）、离线提示（如有）、后续影响说明（退出后本机无法再查看本次结果或发起新申诉，已提交申诉与待核时仍由管理员处理）、隐私说明（“本机当前无其他选手的个人参赛记录与照片。”）。清理失败关闭弹窗页内展示“重试清理”，并递增 `resetKey` 解锁长按按钮避免卡死。
- **页面接线**：`RacePage`、`UploadPage`、`ResultPage`、`SettingsPage`、`LobbyPage` 使用 `useExitFlow`；`routes.tsx` 注册退出导航器并在启动时执行残留清理；`JoinPage` 报名表单移除参赛号输入并提示自动分配 3 位顺序号；排行榜与历史页使用共享 `formatLeaderboardName` 展示 `姓名 (HH:MM)` / `姓名 (开始时间未知)`。

### 4.9 v2 架构增补摘要（v1.5–v1.8、v2.0–v2.2）

> 本节汇总 v1.5 之后已落地的结构性增补，v1–v1.4 的坐标、出图、判分与收件设计继续有效；迁移 `0007`（线上底图库与点位坐标绑定）、`0008`（队员、参与模式、训练与轨迹契约）与 `0009`（赛事软删除、赛制标签与克隆来源，见 §4.10）均为增量迁移。

- **前端分层与视觉主题（v1.5–v1.8）**：`client/src/index.css` 定义 `.web-tactical` / `.mobile-outdoor` / `.mobile-night` 三套隔离主题，`client/tailwind.config.ts` 暴露 `tactical` / `mobile` 色板；Web 动效原语位于 `client/src/web/ui/`，共享控件位于 `client/src/shared/ui/`；制图台（`client/src/web/map-studio/`，Paper.js 矢量引擎与 `exporters.ts`）导出 PNG、SVG 与 `.omap`；实时遥测由只读接口 `GET /api/v1/admin/events/{event_id}/telemetry/summary` 与 `/feed` 提供，不新增写路径。
- **线上底图库与底图绑定（v1.7，迁移 0007）**：`map_library_assets` 存储纯净底图/成品图素材；赛事底图仍由 `base_images` 绑定单张当前底图，从底图库导入时复制到赛事；图片点位通过 `survey_point_id` 与 `checkpoints` 绑定真实 GCJ-02 坐标，出图与发布前强制校验全部点位已绑定且已标圆心。
- **队员与参与模式（v2.0–v2.1，迁移 0008）**：`athletes` 保存队员编号、姓名、组别、口令哈希、启用状态与会话版本；`runs.entry_mode` 为 `MEMBER`（绑定 `athlete_id`）或 `LIGHTWEIGHT`（匿名临时报名），同榜混排并冻结 `group_name_snapshot`；队员登录使用独立队员令牌，与网页管理员、赛事管理员、选手、训练上传凭证隔离，并实施规范化编号 + IP 双维度限流。
- **轨迹采集、上传与复盘（v2.0–v2.2）**：原生前台服务 `TrackRecorderService` 与 `NativeGpsPlugin` 负责连续定位、分段与 6 小时自停；`run_tracks` 统一承载 `RACE` 与 `TRAINING` 归属的轨迹段（含 `owner_type`、`boot_id`、段序与断档标记），补传窗口由 `TRACK_UPLOAD_GRACE_HOURS`（默认 72 小时）控制；服务端执行 gzip 载荷边界校验，`services/analysis.py` 聚合热力网格、分段绕行系数、停顿热点与按需分段回放；`services/poster.py` 支持战报热力缩略图。
- **赛后复用训练（v2.2）**：`events.allow_post_event_training` 在 `ENDED` 赛事开放「赛后复用训练」，`training_runs` 独立保存训练记录与两步幂等提交，固定窗口约束且与正式赛物理隔离，不写入正式榜单、不占参赛名额、不改正式赛事 `state_version`。
- **IMAGE 像素配准（v2.2，`services/image_registration.py`）**：控制点为同时具备归一化圆心（乘以 `BaseImage` 实际像素宽高得到像素平面）与 GCJ-02 坐标的点位，投影到局部东/北米平面后拟合 2×3 矩阵；不足 3 点或近共线等不可用情形返回 `DEGRADED`（仅展示底图与点位，不叠轨迹）；恰 3 点拟合 4 参数相似变换（同时尝试正向与反射，取残差更小者，兼容北向朝上的非正方形底图）；4 点及以上拟合 6 参数仿射变换并做秩、条件数与覆盖率检查，输出残差 RMS 与每像素米数供教练分析台与复盘叠图。
- **在线/图片链路隔离与测试边界**：`ONLINE` 与 `IMAGE` 赛事创建后固定 `map_mode`，图片制图全流程不加载高德；统计与导出（CSV BOM、公式前缀中和、战报 PNG）保持只读；自动化验收按同一候选与固定构建的 46 项分项批次签收（见 §6.3 与 [验收指南](./testing/v2-acceptance-guide.md)）。

### 4.10 v2.1 UI 与功能升级（文档同步基线）

> 本节对应 v2.1 UI / 交互升级波次已合入的实现（`5c6a09e` 及之前的非文档提交），仅记录事实与契约边界，不改变 §3 状态机与既有验收口径。

- **迁移 `0009_event_soft_delete_format_clone`**：`down_revision = 0008_v2_contracts_and_member_mode`。通过 SQLite `batch_alter_table("events")` 增加：① 可空 `deleted_at BIGINT` 与索引 `ix_events_deleted_at`；② 非空 `format_tag VARCHAR(32) DEFAULT 'STANDARD'`，检查约束 `ck_events_format_tag`（`format_tag IN ('STANDARD','MICRO','SCORE','NIGHT')`）；③ 可空自引用外键 `cloned_from_event_id → events.id`（`fk_events_cloned_from_event_id`，`ON DELETE SET NULL`）。升级与降级后执行 `PRAGMA foreign_key_check`，有违例即抛错阻断；降级按相反顺序移除索引、外键、检查约束与三列。
- **软删除与恢复语义**：`DELETE /api/v1/admin/events/{id}` 仅对活跃 `DRAFT` 执行，写入 `deleted_at` 并返回 `DeleteEventResponse(deleted=True, event_id)`，不删除点位、底图、产物或关联行；`GET /admin/events?deleted_only=true` 仅返回已软删除草稿（忽略 `status`），默认列表过滤 `deleted_at IS NULL`；`_get_event` 默认排除已删除赛事，因此详情、编辑、路线、发布、历史、分析、选手报名与训练复用均不可见已删除草稿；`POST /admin/events/{id}/restore` 仅允许恢复已软删除的 `DRAFT`（未删除或非草稿返回 `409`），清空 `deleted_at`；当前**不提供彻底删除接口**。统计 `_event_status_counts` 同步区分活跃与已删除数量。
- **一键克隆与摩擦度体检**：`POST /admin/events/{id}/clone` 以任一未删除赛事为源创建新 `DRAFT`：复制 `rule_version / gps_radius_m / admin_pin_hash / map_mode / format_tag / basemap_meta / distance_style / total_distance_m / max_runners / allow_post_event_training`，名称截断后追加「（副本）」，`cloned_from_event_id` 指向源赛事，`course_revision=1`、`artifact_revision=None`、`artifacts_meta=None`、`state_version=0`，不复制 `join_code / published_at / ended_at / photo_purged_at`；复制全部点位（含 `image_x/image_y`、标签偏移、`survey_point_id`，但 `bound_survey_point_id=None`）与源 `BaseImage` 元数据（共享 `storage_key`）。`GET /admin/events/{id}/checkpoint-friction` 仅对存在 `cloned_from_event_id` 的赛事返回源赛事各 CONTROL 的只读聚合：`total_attempts`、`gps_fail_rate`、`retake_count`、`missing_rate`、`appeal_count`、`level`（`OK / WARNING / HIGH`）与 `advice`；非克隆赛事返回空列表。级别阈值为 HIGH（`missing_rate ≥ 0.25` 或 `gps_fail_rate ≥ 0.4` 或 `appeal_count ≥ 3`）、WARNING（`missing_rate ≥ 0.15` 或 `gps_fail_rate ≥ 0.25` 或 `appeal_count ≥ 2`），建议文案基于上次 GPS 失败率、缺卡率与重拍次数生成，仅作提示不改路线数据。
- **路线态势预览接口**：`GET /admin/events/{id}/route-preview-map?basemap_only=` 仅支持 `ONLINE` 且至少 1 个带坐标点位的赛事（否则 `404 PREVIEW_UNAVAILABLE / PREVIEW_EMPTY`），未配置 `AMAP_WEB_SERVICE_KEY` 返回 `503 AMAP_KEY_MISSING`；按 `course_revision` 在 `DATA_DIR/.tmp/preview_cache/` 缓存底图与叠线 PNG，`basemap_only=true` 额外通过响应头 `X-Map-Center-Lng / X-Map-Center-Lat / X-Map-Wm-Zoom / X-Map-Width / X-Map-Height` 暴露 Web 墨卡托对齐参数，供教练分析热力叠图对齐；响应为 `image/png` 且 `Cache-Control: private, max-age=300`。
- **既有接口契约变更**：`POST /admin/events` 请求新增可选 `format_tag`（默认 `STANDARD`，非法值 `422`）；`PATCH /admin/events/{id}` 允许修改草稿 `format_tag`（不改 `course_revision`）；`GET /admin/events/{id}/history` 响应新增 `per_run_splits` 逐选手分段行（仅聚合未删除赛事）；`GET /admin/events/{id}/analysis` 新增可选 `start_at / end_at`（UTC ms，闭区间，`start_at > end_at` 返回 `422`）并纳入分析范围与缓存键；`DELETE /admin/athletes/{id}/tracks` 新增必填请求头 `X-Admin-Password`，与 `ADMIN_PASSWORD` 恒定时间比较，缺失或不匹配返回 `403 ADMIN_PASSWORD_INVALID`（“管理员密码错误或未填写，已取消删除轨迹”）；`GET /admin/athletes/leaderboard` 新增（见下）；选手报名、训练复用、教练分析、排行榜与历史统计统一过滤 `events.deleted_at IS NULL`，已软删除草稿不可见。上述路由均已纳入 `test_openapi_contract.py` 冻结清单并由 `openapi-typescript` 生成 `schema.d.ts`。
- **新增 5 条网页管理员路由**（均挂载于 `/api/v1`，Bearer 网页管理员鉴权，已纳入 OpenAPI 契约冻结清单）：
  1. `POST /admin/events/{id}/restore`（`restoreAdminEvent`）— 恢复已软删除草稿，返回 `EventDetailResponse`。
  2. `POST /admin/events/{id}/clone`（`cloneAdminEvent`，`201`）— 克隆未删除赛事为新草稿，返回 `EventDetailResponse`。
  3. `GET /admin/events/{id}/checkpoint-friction`（`getEventCheckpointFriction`）— 克隆源检查点摩擦度只读聚合，返回 `CheckpointFrictionResponse`。
  4. `GET /admin/events/{id}/route-preview-map`（`getEventRoutePreviewMap`）— 在线赛事路线态势预览 PNG（带缓存与对齐响应头）。
  5. `GET /admin/athletes/leaderboard`（`getAdminAthletesLeaderboard`）— 赛季积分榜、荣誉勋章与战术风格画像，查询参数 `start_at`、`end_at`（UTC ms，闭区间，倒置返回 `422`）、`group_name`；积分规则第 1–7 名依次 10/8/6/5/4/3/2 分、其余有效完赛 1 分，仅统计未删除赛事的有效正式赛与训练记录；有效正式赛 ≥ 3 场才输出勋章与战术风格。
- **前端生成导出（无后端下载接口）**：历史详情的「导出分段 CSV」与教练分析台的「导出 GPX」均在浏览器内由前端生成并触发下载——分段 CSV 为 UTF-8 BOM、中和公式注入前缀，列为 `run_id,bib,player_name,rank,leg_index,from_seq,to_seq,duration_ms`；GPX 为标准 GPX 1.1（`http://www.topografix.com/GPX/1/1`，WGS-84，按分段保留 `trkseg` 断档）。二者不新增后端导出路由，也不修改既有导出权限。
- **Web 交互与响应式（v2.1）**：`client/src/web/ui/` 新增 `TacticalSelect`、`TimeRangeFilter`、`MonthGroupSection`、`CommandPalette`、`FormatTagBadge`、`Pagination`（`usePagination` + `PaginationBar`，默认每页 10 条 + 显示全部 / 恢复分页，纯前端分页）；`AdminLayout` 顶栏三栏居中导航 + 主题拨杆（`role="switch"`、`aria-checked`，持久化 `orienteering.web-theme`）+ `overflow-x-clip`；`TacticalCanvasField` 新增 `trails` 与 `blueprint` 变体；`RoutePreview` 支持「完整适应 / 铺满视口」及 Pointer Events 拖动平移；制图台 `< 1024px` 切换移动触控布局（底部工具坞、符号抽屉、双指缩放平移与单指绘制），侧栏分隔条支持拖拽调宽（280–560 px）；教练分析台热力叠图在 `ONLINE` 赛事按 `route-preview-map` 的高德静态底图与 Web 墨卡托参数对齐，失败时回退等距示意。App 端新增 `BatteryOptimizationCard`（`mobile/components/` + `batteryOptimizationPrompt.ts` + `native/batteryOptimization.ts` + `NativeBatteryPromptPlugin.java`），在选手中心与训练库按电池优化检测结果展示，仅跳转系统设置并在回前台时重检，不申请系统豁免权限、不自动改系统设置。

---

## 5. REST API 契约（前缀 `/api/v1`）

- `M1-1` 在 `server/app/api/__init__.py` 聚合模块化 router，所有下列完整路径只注册一次，并为占位方法提供带类型的请求、响应和明确的未实现响应（`501`）。`M2–M4` 在原模块替换同路径 handler，禁止重复挂载。Web 跳转入口 `/join?code=...` 见 §4.3。
- 错误体为 `{ "code": "EVENT_ENDED", "message": "...", "details": {} }`。凭据缺失或无效 `401`，角色或赛事作用域不符 `403`，资源不存在 `404`，状态、版本或幂等冲突 `409`，有效身份对已关赛记录执行写操作 `410 EVENT_ENDED`，参数或字段校验错误 `422`。下表另列具体边界。
- 管理员 Bearer 由网页登录获得（12 h），赛事管理员 Bearer 由本赛事 PIN 换取（输错 5 次锁 5 分钟），选手 Bearer 限本人的参赛记录。照片、布点图、卡片通过鉴权接口按角色及赛事读取，不公开存储路径。结果出分前选手端接口不返回点位坐标和符号，结果只供本人看对照。管理员可看本赛事仲裁原图与位置，网页历史仅含聚合榜单。赛后默认 7 天内管理员清理服务器原片、逐点定位及相关导出，选手与工作人员清理本机赛事副本，管理员通知并核实。

### 5.1 网页管理员

`admin_auth.py` 负责登录。`admin_events.py` 负责赛事列表、创建、详情、编辑、删除及赛程编辑。`admin_artifacts.py` 负责出图、发布、撤回发布及产物下载。`event_admin.py` 注册网页历史接口，使用网页管理员权限。早期占位 handler 的替换历史见 `docs/TASKS.csv` 与 Git 提交记录。

| 方法 | 路径 | 允许状态与行为 |
| --- | --- | --- |
| POST | `/admin/login` | `{password}` → `{token}` |
| GET | `/admin/events?status=&deleted_only=` | 管理列表及 `registered_count / registration_cancelled_count / occupied_count / finished_count / valid_count` 统计（v1.4 增加候赛取消与当前占位；`occupied_count` 按当前占位口径）。v2.1：默认只列 `deleted_at IS NULL` 赛事；`deleted_only=true` 仅列已软删除草稿（忽略 `status`）；`counts` 为 `active_total / published / draft / ended / deleted` |
| POST | `/admin/events` | `{name, gps_radius_m, admin_pin, map_mode?, max_runners?, format_tag?}` → 新建草稿；v2.1 `format_tag` 默认 `STANDARD`（`STANDARD / MICRO / SCORE / NIGHT`），非法值 `422` |
| GET / PATCH / DELETE | `/admin/events/{id}` | 修改和删除限 DRAFT，打印内容变更递增 `course_revision`。v2.1：已软删除赛事默认不可见（404）；PATCH 可改 `format_tag`（不改 `course_revision`）；DELETE 为软删除，写入 `deleted_at` 并返回 `DeleteEventResponse`，不物理移除点位/底图/产物 |
| POST | `/admin/events/{id}/restore` | v2.1。仅恢复已软删除的 DRAFT，清空 `deleted_at` 并返回 `EventDetailResponse`；未删除或非草稿返回 `409` |
| POST | `/admin/events/{id}/clone` | v2.1。以未删除赛事为源克隆新草稿（`201`，返回 `EventDetailResponse`），复制设置、`format_tag`、底图绑定、点位与检查点，名称追加「（副本）」并记录 `cloned_from_event_id`；不复制报名、成绩、产物、赛事码与发布状态 |
| GET | `/admin/events/{id}/checkpoint-friction` | v2.1。克隆草稿的源检查点摩擦度只读聚合（`CheckpointFrictionResponse`），非克隆赛事返回空 `items`；仅提示不修改路线 |
| GET | `/admin/events/{id}/route-preview-map?basemap_only=` | v2.1。仅 ONLINE 赛事且至少 1 个带坐标点位；返回按 `course_revision` 缓存的高德静态路线预览 PNG（`404 PREVIEW_UNAVAILABLE / PREVIEW_EMPTY`、缺 Key `503 AMAP_KEY_MISSING`）；`basemap_only=true` 额外返回 `X-Map-Center-Lng / X-Map-Center-Lat / X-Map-Wm-Zoom / X-Map-Width / X-Map-Height` 响应头 |
| GET | `/admin/athletes/leaderboard?start_at=&end_at=&group_name=` | v2.1。赛季积分榜、荣誉勋章与战术风格画像（`AthleteLeaderboardResponse`）；`start_at / end_at` 为 UTC ms 闭区间，倒置返回 `422`；仅统计未删除赛事的有效正式赛与训练；有效正式赛 ≥ 3 场才输出勋章与战术风格 |
| GET | `/admin/events/{id}/analysis?scope=&start_at=&end_at=` | 教练分析聚合（热力、配准、绕行、停顿与预览）；v2.1 新增可选 `start_at / end_at`（UTC ms 闭区间，倒置 `422`）并纳入范围过滤与缓存键 |
| DELETE | `/admin/athletes/{id}/tracks` | 删除该队员全部 RACE 与 TRAINING 连续轨迹分段，成绩/名次/原片/赛事记录保持不变；v2.1 必填请求头 `X-Admin-Password` 与 `ADMIN_PASSWORD` 恒定时间比较，缺失或错误返回 `403 ADMIN_PASSWORD_INVALID` |
| PUT | `/admin/events/{id}/course` | 限 DRAFT。校验 `{start?, controls:[{lng,lat,code}], finish?}`，返回 `total_distance_m` 与 `course_revision` |
| POST | `/admin/events/{id}/base-image` | 限 DRAFT（v1.3）。上传/替换 JPG 或 PNG 底图或切换 `render_mode`（`BASE_MAP`/`FINISHED_MAP`），校验真实格式与 EXIF 归一化，切为 `IMAGE` 模式并递增 `course_revision` |
| PUT | `/admin/events/{id}/course/image-markers` | 限 DRAFT 且 `IMAGE` 模式（v1.3）。保存点位归一化圆心 `image_x/image_y` 与标签偏移 `label_dx_mm/label_dy_mm`，递增 `course_revision` |
| PUT | `/admin/events/{id}/distance-style` | 限 DRAFT 且 `IMAGE` 模式（v1.3）。保存分段距离文字样式或选手版底表开关，递增 `course_revision` |
| POST | `/admin/events/{id}/course/load-survey` | 限 DRAFT（v1.3）。确认载入已上传采集集合写入 `checkpoints`（服务端唯一一次 WGS-84 → GCJ-02 转换），保留同 `survey_point_id` 已标圆心并递增 `course_revision` |
| POST | `/admin/events/{id}/render` | 限 DRAFT。渲染整套三件并按版本原子登记，返回 `artifact_revision`、产物下载地址、`basemap_meta`（`ONLINE`）或图片元数据（`IMAGE`，未配齐圆心拦截）。课程版本变更返 `409` |
| POST | `/admin/events/{id}/publish` | DRAFT 且 `artifact_revision == course_revision`、三件齐全才发布，生成 `join_code` 和二维码。同一已发布版本重试返回原发布结果 |
| POST | `/admin/events/{id}/unpublish` | 仅从 PUBLISHED 撤回到 DRAFT，且尚无报名 |
| GET | `/admin/events/{id}/artifacts/{name}` | 下载 `map_player.png/pdf`、`map_staff.png/pdf`、`cards.pdf`、`join_qr.png`。工作人员图及卡片限本赛事授权管理人员 |
| GET | `/admin/events/{id}/history` | 已结束赛事的最终排行榜摘要，返回 `registered_count / registration_cancelled_count / occupied_count / finished_count / valid_count`、`leaderboard`（条目含 `started_at_device`、`server_started_at`）与 v2.1 新增的 `per_run_splits`（逐选手分段矩阵行，仅聚合未删除赛事）。网页历史列表使用 `/admin/events?status=ENDED`（v2.1 起默认排除已软删除草稿）；分段 CSV 与 GPX 1.1 由前端生成，无后端下载路由 |

### 5.2 App 选手

| 方法 | 路径 | 允许状态、重试与错误 |
| --- | --- | --- |
| GET | `/events/by-code/{join_code}` | 返回 `{event_id, name, status, control_count}` |
| POST | `/events/{id}/runs` | `{player_name, device_id, join_request_id}` → `{run_id, run_token, n, bib, rule_version}`（v1.4 移除请求中的 `bib`，服务端自动分配 3 位纯数字顺序号，重名不拦截）。在单条 `BEGIN IMMEDIATE` 事务内检查 PUBLISHED、参赛控制点数、当前占位数低于 `max_runners`（默认 50）并按赛事内严格数字参赛号最大值 +1 生成 `bib` 后插入；不再检查同机活跃记录。对已有高熵 `join_request_id`：先于容量检查按幂等重放，`token_version != 1` 返回 `409 TOKEN_REISSUED`，内容相同且版本为 1 时按 §2.3 派生并返回完全相同的原令牌与**原参赛号**；内容不符返回 `409 JOIN_CONFLICT`；满员返回 `409 EVENT_FULL`。 |
| POST | `/runs/{id}/start` | `{started_at_device, started_boot_id, started_elapsed_ms}`，REGISTERED → RUNNING。相同起表快照重试成功（含随后由停表回执补录的快照），不一致或不允许的状态返 `409` |
| POST | `/runs/{id}/finish-intent` | 首次请求限 REGISTERED/RUNNING，提交 `{type: FINISHED\|ABANDONED, started_at_device, started_boot_id, started_elapsed_ms, finished_at_device, finished_boot_id, finished_elapsed_ms, expected_attempt_ids}`。在回执短事务持久化 `finish_type`、清单及起止快照，返回 `finish_received_at`、`upload_state` 和 `missing`。清单出现重复 ID，或 FINISHED 的清单为空或少于 `n`，返回 `422`。ABANDONED 且清单为空时同事务同步置 `phase=SUBMITTED`、`upload_state=READY`、`outcome=ABANDONED`。PUBLISHED 下原请求可重发，`finish_type`、清单、起止快照相同则返回原回执及当前缺件，任一变化或与已入库起表快照不符返 `409` |
| PUT | `/runs/{id}/attempts/{client_attempt_id}` | 首次上传限 FINISHING 且 ID 在冻结清单。multipart 含 `seq, attempt_seq, captured_at_device, captured_boot_id, captured_elapsed_ms, lng, lat, accuracy, gps_fix_age_ms, gps_provider, photo`。同内容重传返回 `200`（含收齐后重传），ID 不在清单、未有回执、内容冲突或记录已关闭返 `409` |
| POST | `/runs/{id}/exit` | v1.4。选手 Bearer 提交 `{intent: CANCEL_REGISTRATION \| ABANDON}`。单事务（`BEGIN IMMEDIATE`）校验令牌与 PUBLISHED，按 §3.2 `apply_exit` 关闭记录并递增 `state_version`，返回 `{run_id, phase, outcome, appeal_state}`。结果按幂等重试：重复调用或记录已 `SUBMITTED/CLOSED` 时返回当前存储状态且不递增版本；意图与当前阶段不适用时保持不变并返回当前状态。赛事已结束返回 `410 EVENT_ENDED`（选手端仍会清空本机） |
| GET | `/runs/{id}/result` | 核验完成后返回 outcome、核时状态与逐点对照（含采用尝试、最后重拍和 OCR 状态）。有可展示用时的记录返回 `duration_ms`、`approved_duration_ms`（如有）。`clock_review_state=PENDING` 时显示“等待管理员核时”，不返回未核准排名用时。核时已驳回时展示最终裁决，未出分时返回收件进度 |
| POST | `/runs/{id}/confirm` | `clock_review_state=PENDING` 时返回 `409 CLOCK_REVIEW_PENDING`。否则 SUBMITTED 且申诉为 NONE 时置 CONFIRMED 并关闭参赛记录。同操作重试成功，互斥状态冲突返 `409` |
| POST | `/runs/{id}/appeal` | SUBMITTED 且 `outcome=INVALID`、`appeal_state=NONE` 的普通判分记录才可提交 `{reason}`。核时驳回为最终裁决。相同申诉重试成功，与主动确认或已冻结状态冲突返 `409` |
| GET | `/runs/{id}/attempts/{attempt_id}/photo` | 本人结果对照或本赛事管理员仲裁可读，按清理时限保留 |
| POST | `/takeover/redeem` | 匿名限流，凭扫码或手输的 `{code, device_id}` 领用。单事务校验码未过期、未消费、赛事 PUBLISHED、参赛记录仍活跃（v1.4 起不再限制目标设备已有其他活跃记录，支持同设备多轮与换回）。递增 `runs.token_version`、更新 `token_hash` 与 `device_id`、写入 `consumed_at`，原子吊销旧令牌，返回 `{event_id, run_id, run_token, n, player_name, bib, rule_version}`（真实姓名与参赛号由服务端记录返回）。已消费返 `409 TAKEOVER_CODE_CONSUMED`，过期返 `410 TAKEOVER_CODE_EXPIRED` |

### 5.3 App 赛事管理员

`event_admin.py` 统一注册本节接口及 §5.2 的匿名接管领用接口。

| 方法 | 路径 | 允许状态、重试与错误 |
| --- | --- | --- |
| POST | `/events/{id}/admin-session` | `{pin}` → `{admin_token}` |
| GET | `/events/{id}/monitor` | 每 5 秒轮询。返回 `state_version`、统计 `counts`（`registered` 累计报名、`registration_cancelled` 候赛取消、`occupied` 当前占位、`started_reported`、`finishing_missing`、`verifying`、`ready`、`pending_clock_reviews`、`pending_appeals`）与可证实记录卡片（含最后联系时间、服务器记录、已上传张数等） |
| GET | `/events/{id}/appeals` | 待处理申诉列表 |
| GET | `/runs/{id}/review` | 本赛事管理员可查看仲裁对照 |
| POST | `/runs/{id}/appeal/resolve` | PUBLISHED 且 APPEALED 时处理 `{decision: ACCEPT\|REJECT, note}`。相同裁决重试成功，冲突返 `409` |
| POST | `/runs/{id}/attempts/{attempt_id}/run-ocr` | PUBLISHED，限本赛事管理员对 `upload_state=READY` 的尝试发起。短事务置 `ocr_status=PENDING` 后排队，返回 `202`。同尝试已有待完成补跑则复用，未就绪返 `409`。补跑更新仲裁证据，成绩变更走仲裁。启动恢复及写回状态复核见 §4.4 |
| GET | `/events/{id}/clock-reviews` | 本赛事 `clock_review_state=PENDING` 的有效成绩列表 |
| POST | `/runs/{id}/clock-review` | PUBLISHED，限 `outcome=VALID` 且 `clock_review_state=PENDING`。APPROVED 须提供 `approved_duration_ms`，同事务写核准值及 `clock_review_state=APPROVED`，保留 VALID。REJECTED 须提供 `clock_review_note`，同事务置 `clock_review_state=REJECTED`、`outcome=INVALID`、`phase=CLOSED`、`appeal_state=REJECTED` 并写说明。核时记录操作人。同裁决重试成功，冲突返 `409` |
| POST | `/events/{id}/runs/{run_id}/takeover-code` | 赛事管理员 Bearer 携带 `request_id` 签发，限 PUBLISHED 下本赛事活跃参赛记录。返回 6 位取回码 `code`、接管二维码载荷 `qr_payload` 与 `expires_at`。相同 `request_id` 复用未过期且未消费的原码，已消费或过期的签发请求键返回 `409`，重新签发须使用新请求键。二维码携带与手输相同的码值，最终由 `POST /takeover/redeem` 领用 |
| GET | `/events/{id}/end-preview` | PUBLISHED，返回未上报停表、停表缺件、核验中、待核时、待申诉、还在查看申诉窗口的分类名单及计数，并在同一快照返回 `state_version` 和 `pending_reruns`（READY 记录下 `ocr_status=PENDING` 的仲裁补跑数，含排队与执行中）。v1.4 起候赛取消记录被整体跳过，不计入任一名单且不阻塞关赛 |
| POST | `/events/{id}/end` | PUBLISHED，提交 `expected_state_version`、正常/强制模式及每类受影响名单的处置确认。单事务先复查 `upload_state=VERIFYING` 和 `pending_reruns > 0`，任一成立即返回 `409 VERIFICATION_IN_PROGRESS`，提示稍候数秒，后台处理完成后刷新预览。再核对版本、名单、模式条件和处置确认，冲突返 `409`。强制关赛有待核时名单时必须显式提交 `reject_pending_clock_reviews: true`，否则返 `409`。原子写各记录最终结果、赛事 ENDED 和 `ended_at`，已结束返 `410 EVENT_ENDED`；v1.4 起候赛取消记录在关赛事务中保持原状、不参与 DNF/锁定/计数处置 |
| GET | `/events/{id}/leaderboard` | 按 §3.3 的成绩与核时状态筛选，按 `approved_duration_ms ?? duration_ms` 升序（同用时并列）。ENDED 后返回锁定榜单。v1.4 起每条 `LeaderboardEntry` 含可空 `started_at_device` / `server_started_at`，前端据此展示 `姓名 (HH:MM)` 或 `姓名 (开始时间未知)` |
| POST | `/events/{id}/survey-collections` | 限 DRAFT（v1.3）。App 管理员上传离线采集集合（WGS-84 点位与 `batch_id`）；同 `batch_id` 同内容幂等返回 `200` 去重，异内容返 `409` |
| GET | `/events/{id}/survey-collections` | 限草稿/网页或赛事管理员（v1.3）。查询该赛事已上传的采集集合列表 |
| GET | `/events/{id}/survey-collections/{collection_id}` | 限网页或赛事管理员（v1.3）。查询单个已上传采集集合及点位明细 |
| GET | `/events/{id}/base-image` | 限网页或赛事管理员（v1.3）。鉴权读取已上传的归一化底图原图，供图片编辑器展示 |

`state_version` 在所有影响关赛预览的写事务内递增，包括新报名、上报开始、停表回执、收件进度及核验出分、选手确认和申诉、仲裁、核时、退出（候赛取消 `CANCEL_REGISTRATION`、放弃 `ABANDON`）及补跑 OCR 进入和退出 `PENDING`。同内容重试或已关闭记录的幂等退出无状态变化，版本保持原值。

正常关赛在同一事务复查缺件、待核时、待申诉和查看申诉窗口。强制关赛按预览逐类确认，保留缺件回执与原因，未处理申诉按确认处置维持原判。已显式确认的待核时名单在关赛事务内统一写 `clock_review_state=REJECTED`、`outcome=INVALID`、`phase=CLOSED`、`appeal_state=REJECTED` 和驳回说明，移出榜单。关赛冻结剩余 `appeal_state=NONE` 的记录为 `AUTO_LOCKED`。

## 6. 里程碑、契约同步与测试计划

> 历史里程碑（M0–M5）与早期任务接管明细已归档在 Git 历史与 [`docs/TASKS.csv`](TASKS.csv)；Gate 0–5 历史清单见 [PLAYBOOK.md](PLAYBOOK.md)，当前版本任务与实际分工以 master 任务表和 [AGENTS.md](../AGENTS.md) 为准。

### 6.2.1 统一契约同步（API-SYNC）

**默认自闭环与 API-SYNC 适用条件（v2.1+ 负责人裁决）**。串行推进且无并行契约写冲突的后端路由任务，主控台派发定稿范围时默认将 `server/app/api/__init__.py`（如需挂载新 router）、`server/tests/unit/test_openapi_contract.py`（仅本任务新增/改动路由的冻结清单与断言）及隔离环境用锁定 `openapi-typescript` 自动再生成的 `client/src/shared/api/schema.d.ts`（严禁手改）一并纳入该任务授权，实现单任务自闭环开发、独立检验与合入，不再另立 `API-SYNC`。仅当多个并行后端任务同时新增/改动路由或 OpenAPI Schema 存在共享文件写冲突时（或在途既有批次如 `API-SYNC-3`），才在派发前预先规划并按本节固定组合流程串行同步。

**触发与责任**。已合入的 M2-1 纳入首批。M2-2、M3-1A 等接口任务按原授权独立完成业务和局部验证。M3-1A 保留本任务 501 用例的顺序接管权，其他业务任务不得代改共享测试或生成类型。已实现接口应移除自己的占位响应，未实现接口保留 501。业务侧如发现冻结的请求、响应、鉴权或路径需要变更，先报负责人裁定。

**按交付批次串行同步**。主控台在 API 变更合入前，固定当前 master、拟合入业务任务的基准和交付提交。首个就绪批次用 `API-SYNC-1`，不强制等齐两条业务线。后续批次（含 M4-1）如仍需同步，按同一规则另登记独立任务 ID、路径和分支，不复用闭环任务。正式派发遵守开发名额、负责人指令和独立检验要求。M2-4 不依赖此步骤。

1. 同步分支从记录的 master 基准创建。只在隔离副本中按拟合入顺序整合固定业务变更，不在同步分支提交业务文件或引入业务分支历史。若含 M3-1A，先纳入其测试改动，再更新其余已实现接口断言；未纳入时，不提前修改该任务用例。记录各输入提交和组合顺序，冲突交主控台核对。
2. 在副本中从 FastAPI 的 OpenAPI 输出生成临时 JSON，在 client 用锁定依赖执行 `pnpm exec openapi-typescript <JSON路径> -o <临时类型文件>`。仅将生成结果和剩余 501 测试改动作为同步任务差异，禁止手改类型、删除负例或弱化校验。共享测试若与业务修改同文件，须从同步分支基准单独制作增量，验证按顺序应用后与副本一致。
3. 在组合副本运行契约测试、前端类型检查，并将重新生成结果与候选 `schema.d.ts` 仅统一换行后比对，要求零漂移。检查完整路径、无重复挂载、已实现接口不再声明 501、占位接口仍声明 501，保留 422 等错误边界。记录命令、结果和输入版本。业务分支单测与组合验证分别报告，不能以计划同步代替通过。
4. 各任务分别独立检验、提交报告。检验模型复核固定组合和各自范围；若共享断言尚未同步，先完成组合验证再作相关 PASS 判断。主控台用最终报告提交复核组合，输入业务内容或目标契约变化须重新验证受影响部分。任一阻断、冲突或实际漂移未解决，不得合入该批。
5. 当前消息须明确批准该批每个任务及对应报告。预检确认按业务在前、同步在后的顺序可无冲突串行合入，再按常规逐项收口。批次中途异常立即暂停并报告现场，整批完成前不得宣称契约已同步或通过相关 Gate。

### 6.3 分层测试计划

**轻量测试（每个小功能收尾时跑一次，数秒内完成）**

| 位置 | 内容 |
| --- | --- |
| `server/tests/unit/test_geo.py` | 已知向量的正反转换误差 < 0.5 m；Haversine 对照基准值；境外坐标原样返回；共用 `fixtures/geo_cases.json` |
| `test_codes.py` | 格式（1 字母 + 1 数字）、字符集、唯一性；n = 30 时可生成；非法符号被拒绝 |
| `test_render_math.py` | 150 m / 400 m / 4 km 三档外接框的 zoom 选择；经纬度 ↔ 像素往返；比例尺取整；截断后的线段端点落在圆周上 |
| `test_scoring.py` | **复杂场景**：GPS 合格且跳过 OCR → 通过；GPS 漂移但 OCR 合格 → 通过；两者都失败 → 无效；漏点；1→3→2 后补拍 → 无效；跑到后面再回头重拍、原尝试仍有效 → 有效；同开机周期墙钟跳变与跨开机周期核时 |
| `test_state.py` | 确认后不能再申诉；只有 INVALID 能申诉；裁决结果；关赛区分 DNF 和 INCOMPLETE_UPLOAD，NONE 转 AUTO_LOCKED；核准用时排序及并列名次；v1.4 退出转换（未起表候赛取消、已起表/停表弃权关闭、SUBMITTED/CLOSED 幂等保持、迟到起表不降级） |
| `test_receipts.py` / `test_event_admin.py`（v1.4 增补） | 自动顺序号严格纯数字递增与重名允许、退出/领用/上传/核验竞争下终态不被覆盖、`VERIFYING` 已关闭不占位不阻塞关赛、候赛取消跳过关赛预览/事务；`HoldButton.test.ts`、`client/tests/unit/exit/exitFlow.test.ts`、`client/tests/unit/race/exitRun.test.ts` 覆盖长按取消矩阵、两档警告/意图判定、清理顺序与 `pending_cleanup` 恢复 |
| `test_artifact_revision.py` / `test_receipts.py` | 并发版本过期时拒绝回写和发布，停表类型与清单变更拒绝、零照片弃权同步出分、重复回执不改清单、不匹配的上传不覆盖原件 |
| `test_ocr_match.py` | 用伪造的 OCR 输出测试规范化与命中规则（不加载模型） |
| `client/tests/unit` | `haversine.ts`（共用 fixture）、`codes`、`raceStore` 导航与追加重拍规则、`uploadQueue` 的缺件补传、幂等重试、409 冲突与 410 停传（mock fetch） |
| `client/src/mobile/native/compass.test.ts` / `client/src/mobile/compass/*.test.ts` | 角度归一与最短角差、锁角跨 0°/359°、±10° 对准、1,500 ms 过期撤回、低精度/倾角暂停、单例引用计数与迟到帧隔离、全屏/收起/相机状态矩阵；Java 侧 `CompassMathTest` 覆盖原生纯计算 |
| `test_event_admin.py` | 核时批准和最终驳回、确认限制和榜单筛选、接管签发及领用、核验与补跑 OCR 拒关、强制关赛待核时名单确认 |
| `test_openapi_contract.py` | 检查完整路径、无重复挂载、请求和响应类型可生成 |
| 界面快照 | 只为本次改动的那一个页面，用 Playwright 加 mock API 截一张图 |

命令：`uv run pytest -m "not heavy"`、`pnpm test`（只运行 vitest 单元测试）。

静态检查：`uv run ruff check .`（server 目录，规则集 E/F/W/I/UP/B/SIM，历史存量豁免见 `server/pyproject.toml` 的 `per-file-ignores`）、`pnpm lint`（client 目录，oxlint correctness 规则）、`pnpm typecheck`（client 目录，TypeScript 类型检查）。

**重型测试（大批量调整后或合并前统一跑一次）**

| 内容 | 命令 |
| --- | --- |
| 真实调用高德出图（需 Key 和网络）、实拍点标正负例回归（覆盖倒置、斜拍、阴影） | `uv run pytest -m heavy` |
| API 端到端：建赛、发布、选手报名、停表回执和续传、按需 OCR、申诉、仲裁、核时、关赛与排行榜 | `uv run pytest tests/heavy/test_e2e_flow.py` |
| 网页端到端（Playwright）：登录 → 选点 → 出图 → 下载 | `pnpm test:e2e --config tests/e2e/playwright.config.ts` |
| 并发回归及 50 人仿真压测 | 验证 finish-intent / end、confirm / appeal、重复上传、后台核验和关赛竞争 |
| Android 双包、双机自动化验收与 release 审计 | `assembleDebug` + `scripts/run_sim_device.ps1` 双真机 `D01–D06`；分发 release 包由 `scripts/run_v2_acceptance.ps1` 的 `BuildBatch` 在隔离克隆中固定构建，`RunItem` 逐项调用 `scripts/sim-gate/release_audit.py` 隔离审计 |

**明确不写的测试**：按钮文案、DTO 字段赋值、纯样式渲染、对第三方库行为的重复验证。

**自动化验收与设备替代（v2 及后续，全无人值守）**

- 永久取消人工功能点测和户外人工跑测，人工仅按需审查 UI 视觉风格；`GATE-V2.0`、`GATE-V2.1`、`GATE-V2.2-FIELD` 保持原 ID，均按自动化证据签收，不再进行人工真机实地回归。
- 裁决与边界、逐断言覆盖映射、分项批次操作与报告契约见 [v2-acceptance-guide.md](./testing/v2-acceptance-guide.md)；G01–G31 细则与 S01–S06 / D01–D06 场景命令映射见 [v2-gates-reference.md](./testing/v2-gates-reference.md)。
- 分项批次入口 `scripts/run_v2_acceptance.ps1`：`Probe`（只读探针）→ `CreateBatch`（仓库外新批次根，预声明 46 项 `G01–G31` / `S01–S06` / `D01–D06` / `R01–R03`）→ `BuildBatch`（在隔离克隆中固定测试 APK、正式 APK 与签名绑定，并调用 `release_audit.py`）→ 逐项 `RunItem`（一次仅一个 `-Item`；失败或证据无效项可单项重测并保留历史，已 PASS 项拒绝重测）→ `PauseBatch` / `ResumeBatch`（连续性校验）→ `Finalize` / `Status`（同批次汇总与只读状态）；旧运行根仅 `Legacy` 只读解析且始终 `release_eligible = false`。批次模式固定为 `Release`（唯一可签收）或 `Quick`（研发诊断，不可签收）；`D04` 按 `-DeviceRole A|B` 分两台真机非重叠分时执行，`D02` 按 `-ChainPhase A1|B|A2` 分时执行同一业务链并保留双端业务证据。
- 正式放行要求同一候选提交、同一批次与固定构建下 46 项最终采纳全部通过，`failed = 0`、`skipped = 0`，全部 W/M/F 断言覆盖；`D04` 每机固定 300 秒分母（采样 ≥285/300、5 秒窗 ≥57/60、覆盖率与采样完整率 ≥95%、注入完整率 ≥99%、最长缺失 ≤30 秒）；`R01–R03` 冻结正式 APK 隔离审计、签名与构建绑定（applicationId、非调试、HTTPS/明文/混合内容策略、无测试桥/素材/附加权限/导出组件/调试入口）。
- 退出码：`0 PASS`、`1 NEEDS_FIX`、`2 BLOCKED_ENV` / `IN_PROGRESS`、`3 INVALID_EVIDENCE`、`4 RESTORE_FAILED`（按严重度取最高）。批次根位于仓库外；`Finalize` 在 `<batch>/reports/` 写出 `batch-acceptance.md`、`batch-acceptance.json`、`batch-coverage.json`、`batch-evidence.sha256`，历史统一运行根的旧报告只读兼容且不可拼接为新批次。
- 轻量验证：`python -B -m unittest scripts/sim-gate/test_report.py scripts/sim-gate/test_release_audit.py scripts/sim-gate/test_staged_acceptance.py`；正式放行仍按授权规则单独批准与发布，无签名材料时 `Release` 批次审计仅诊断并阻断签收。

---

## 7. 风险与避坑清单

### 7.1 Android、网络与正式赛

| 阶段 | 构建与网络 |
| --- | --- |
| 家庭宽带 PC 室内演示 | `assembleDebug` 生成 LAN 调试包。允许局域网明文 HTTP、`server.androidScheme: 'http'`、`cleartext`、调试 CORS 及模拟 GPS。Windows 演示步骤包含端口 8000 的入站放行。 |
| 可选 release 构建 | `assembleRelease` 生成正式签名包。只允许固定可信 HTTPS，禁用明文 HTTP、混合内容与模拟 GPS。M5-1 覆盖现有 Android 主构建的明文网络设置；`scripts/run_v2_acceptance.ps1` 的 `BuildBatch` 在隔离克隆中设置 `CAP_RELEASE=1` 构建，`RunItem` 逐项执行 `R01–R03` 并由 `scripts/sim-gate/release_audit.py` 复核 release 合并后的 Manifest、网络安全配置、批准基线、签名与报告绑定。高德 JS 安全密钥经生产代理。采用独立公网部署时，核对手机联通和数据持久化。 |

两包均使用原生 `LocationManager` 和纯 JS 扫码，覆盖无 GMS 设备。相机回收、拒权与磁盘写入故障遵循 §4.5，定位缺失由 OCR 补判。媒体鉴权、清理与令牌接管见 §5。源码发布验收由 `scripts/run_v2_acceptance.ps1` 分项批次全无人值守完成（`BuildBatch` 固定构建 + 逐项 `RunItem` 执行自动门禁、PC 故事、双真机场景与 Release APK 审计 + `Finalize` 同批次汇总签收），不再安排人工功能点测或户外人工跑测；物理镜头、户外卫星条件及续航边界不另设人工闸门。

私人部署、可选公网 HTTPS、release 签名和隐私清理见 [README.md](../README.md)。

### 7.2 地图与识别

| 风险 | 对策 |
| --- | --- |
| 静态图 API **只有标准样式、没有卫星图** | v1 打印使用标准样式；卫星图只用于网页选点时参考（见 §8 已确认决策记录） |
| 高德 Key 类型配错（Web 端 Key 与 Web服务 Key 不能混用） | 1.3 节已区分；M0 两个 Key 都要实测 |
| 小场地底图放大后发虚 | 叠加图层在 300 dpi 直接绘制，保证圈、线、字清晰；底图发虚不影响相对位置 |
| OCR 误识 | 字符集规避易混字符 + 多角度旋转重试 + GPS 二选一兜底 + 人工申诉 |
| 选手版地图分段距离单位 | 选手版路线旁及底表显示按 PDF 实际输出尺寸换算的纸面厘米（保留一位小数），工作人员版路线旁仍显示实际米数（已于 GATE-V1.2 完成 100% 实际大小实印尺量验收） |

### 7.3 指南针与传感器

| 风险 | 对策 |
| --- | --- |
| 无磁力计、磁吸壳或金属环境导致读数失真 | 优先旋转矢量；低精度/不可靠时提示取下磁吸壳并画 8 字校准；持续不可靠时暂停锁定；无传感器提示改用实体指北针 |
| 页面切换或全屏导致重复启动、速率争抢 | 全局单例传感器流 + 引用计数，固定 20 Hz；最后释放才停流；旧 generation 的迟到帧丢弃 |
| 后台、相机或弹窗期间读数过期仍显示对准 | 原生后台强制停流；JS 单侧 1,500 ms 看门狗撤回；不可靠时转向提示暂停，不以颜色单独表达 |
| 磁北与纸面图正北偏差 | 仅用有效非模拟定位修正真北并标注；定位失效回到磁北并提示偏差；锁定目标按磁北存储 |
| 全屏指南针横屏布局 | 全屏指南针支持横屏双列布局，空间不足时可滚动查看表盘与操作按钮（已于 GATE-V1.2 完成真机横竖屏与锁角验收） |

### 7.4 计时与并发

| 风险 | 对策 |
| --- | --- |
| 手机时钟不准 | 同开机周期取单调时钟差，跨开机周期进入待核时；墙钟仅用于展示 |
| 50 人同时上传 | 先秒级写停表回执，后收照片。短写事务和有界后台任务隔离，执行 50 人仿真压测 |
| 离线退出遗留占位与并发核验 | 本机退出永远不阻塞，服务端尽力通知；联网时 `POST /runs/{id}/exit` 与上传/核验写回通过 `BEGIN IMMEDIATE` 串行并检查终态，已关闭记录不被写回覆盖，遗留记录由管理员关赛预览与强制关赛按未完赛/未完传收口；候赛取消单独标记并从占位与关赛名单剔除 |
| 长按 3 秒的可达性与误触 | 仅主指针、局部 `touch-action`、失焦/切后台/移出即取消，普通点击无效；已知无法兼容 TalkBack/开关控制的单击辅助操作，由现场工作人员或他人协助完成，确认为产品已接受的边界 |

---

## 8. 已确认决策记录（已同步至 PRD）

1. **打印底图样式**：v1 打印统一采用高德标准平面图；卫星图留待后续版本扩展。
2. **字符集**：在原排除名单之外一并排除 `Q`、`W`、`M`（总排除 `0 O 1 I L 2 Z 5 S 6 9 8 B Q W M`，剩余 102 种组合）。
3. **序号位置**：统一放在圆圈外侧（IOF 惯例），删除冗余的 `number_position` 切换配置。
4. **重拍存储（2026-12-15 更新）**：全部尝试保留。赛事版本固定：既有 LEGACY 维持贪心核验链；新建 RETAKE_V2 拆分首次到访顺序与最早通过证据，补拍恢复原进程，历史结果不自动改判。
5. **布点工作图**：保留带符号标注与点位表的 `map_staff` 工作人员布点对照图。
6. **结束比赛时的未处理申诉**。正常关赛先处理，强制关赛由管理员确认后维持原判。
7. **定位实现**：直接封装 Android 原生 `LocationManager`，不依赖谷歌服务；室内开发阶段借助家庭 Wi-Fi 局域网与开发版模拟 GPS 开关调通。
8. **指南针速率**：取消按页面在 12/24 Hz 间切换，所有页面统一固定 **20 Hz** 桥接推送；原生始终按 `SENSOR_DELAY_GAME` 采样。
9. **指南针看门狗**：合并原生与 JS 双看门狗为 JS 单侧 **1,500 ms** 新鲜度看门狗；原生只保留降级双流守卫。
10. **指南针会话**：全局单例传感器流 + 引用计数，首个会话启动、最后一个释放停止；后台强制停流，回前台仅由仍需要读数的页面恢复。
11. **比赛地图参考增强**：正北参考网格、分段距离标注、路线分段表与指北箭头衬底作为 v1.2 增补；选手版路线旁及底表显示按 PDF 实际输出尺寸换算的纸面厘米（保留一位小数），工作人员版路线旁仍显示实际米数。
12. **无高德图片制图与 App 离线采点（v1.3）**：图片模式仅接收 JPG/PNG 并与高德 `basemap_meta` 解耦，全流程不加载高德；App 离线采点仅存 WGS-84，网页确认载入采集集合时由服务端唯一一次转换为 GCJ-02；集合本地三态持久化与同 `batch_id` 幂等上传，已上传只读需复制编辑；纯净底图/成品图共用标圆心拦截出图流程，分段距离文字样式与选手版底表开关独立保存、互不覆盖。
13. **自动顺序号、自助退出与长按确认（v1.4）**：报名免填参赛号，服务端在 `BEGIN IMMEDIATE` 事务内分配 3 位纯数字顺序号且重名不拦截；容量只按当前占位（`REGISTERED/RUNNING/FINISHING` 与未关闭的 `VERIFYING`）计算，候赛取消与全部 `CLOSED` 不占位；同一设备可退出候赛后换人报名或重跑，离线退出只清本机；`CANCEL_REGISTRATION` 仅限未起表候赛，`ABANDON` 关闭未提交记录并置 `ABANDONED`，已提交结果保持；高风险最终确认统一长按 3 秒直接执行且无单击旁路，已知无障碍限制被接受；排行榜展示层以 `姓名 (HH:MM)`（Asia/Shanghai，缺失为 `开始时间未知`）区分同名，存储的 `player_name` 不改写。
