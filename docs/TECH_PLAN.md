# Orienteering MVP v1 技术实现方案（TECH_PLAN）

> 基准需求：[`docs/PRD.md`](./PRD.md)；协作与测试规范：[`AGENTS.md`](../AGENTS.md)。
> 本文已完成多模型交叉评审与全部决策拍板，作为 MVP v1 编码实现的唯一技术基准，不包含业务代码。

---

## 0. 关键结论速览

| 主题 | 决策 |
| --- | --- |
| 前端 | **单个** Vite + React 18 + TypeScript + Tailwind 工程 `client/`，构建开关 `VITE_TARGET=web|mobile` 选择路由树；mobile 产物用 Capacitor 打包成 Android APK |
| 后端 | Python 3.10+ / FastAPI / SQLAlchemy 2.0 + Alembic / SQLite（WAL）/ Pillow / RapidOCR（`rapidocr-onnxruntime`）/ httpx |
| 契约同步 | FastAPI 自动生成 OpenAPI → `openapi-typescript` 生成前端类型，**禁止手写 DTO 类型** |
| 坐标系 | 管理员点位按高德 **GCJ-02** 存储；手机原始 **WGS-84** 原样存储，**只在后端**转换为 GCJ-02 后再算距离 |
| 打印地图 | 后端调用高德**静态地图 API**，**单次请求**即可覆盖所有赛事规模（见 4.2），Pillow 在 300 dpi 画布上叠加矢量图层 |
| 顺序判定 | 保留所有拍照尝试（UI 表现为“覆盖”），后端用“时间递增贪心链”判定严格顺序，防止“先跑后补拍”作弊 |
| 本地演示 | FastAPI 同端口托管 Web 管理端静态文件；手机通过**局域网 IP** 访问；二维码内嵌服务器地址 |

---

## 1. 目录结构与技术栈

```text
Orienteering/
├─ AGENTS.md
├─ docs/                      PRD.md / TECH_PLAN.md
├─ fixtures/
│  └─ geo_cases.json          TS 与 Python 共用的测距/坐标转换测试向量
├─ client/                    共享前端（Web 管理端 + Android App）
│  ├─ capacitor.config.ts
│  ├─ android/                cap add android 生成，提交到 git（不含 build 输出）
│  ├─ vite.config.ts
│  ├─ src/
│  │  ├─ main.tsx             按 VITE_TARGET 懒加载 web/ 或 mobile/ 路由树
│  │  ├─ shared/
│  │  │  ├─ api/              client.ts（fetch 封装、鉴权头、错误映射）+ schema.d.ts（生成，勿手改）
│  │  │  ├─ geo/haversine.ts  前端实时总距离
│  │  │  ├─ codes/            点标符号生成 + 校验（与后端规则一致）
│  │  │  └─ ui/               按钮、卡片、对话框、长按按钮等基础组件
│  │  ├─ web/                 管理员制图网页
│  │  │  ├─ amap/             JS API 加载器、安全密钥配置
│  │  │  ├─ course-editor/    选点 / 拖拽 / 插入 / 删除 / 实时距离
│  │  │  └─ pages/            赛事列表、赛事详情（产物与发布）、历史复盘
│  │  └─ mobile/
│  │     ├─ native/           camera.ts、location.ts、files.ts、scanner.ts（只封装原生能力）
│  │     ├─ race/             raceStore（状态 + 持久化）、uploadQueue（集中上传 + 重试）
│  │     └─ pages/            加入、候赛、比赛、上传、结果、管理员（PIN/监控/仲裁/排行榜）、设置
│  └─ tests/                  unit/（vitest）、e2e/（playwright，重型）
└─ server/
   ├─ pyproject.toml          uv 管理依赖
   ├─ alembic/
   ├─ app/
   │  ├─ main.py              挂载路由、CORS、静态托管 client/dist-web
   │  ├─ config.py            环境变量（见 1.3）
   │  ├─ db.py / models.py / schemas.py
   │  ├─ api/                 admin_auth.py、admin_events.py、player.py、event_admin.py、media.py
   │  ├─ domain/              纯函数，无 IO：geo.py、codes.py、scoring.py、state.py、render_math.py
   │  ├─ services/            amap_client.py、render_map.py、render_cards.py、qr.py、ocr.py、storage.py
   │  └─ assets/fonts/        打包字体（如 DejaVu Sans Bold），不依赖系统字体路径
   ├─ data/                   gitignore：app.db、media/、artifacts/
   └─ tests/                  unit/、heavy/、fixtures/（实拍点标照片样本）
```

### 1.1 前端依赖

| 用途 | 选型 | 备注 |
| --- | --- | --- |
| 路由 / 数据 | React Router、TanStack Query、Zustand | Zustand 存比赛状态，配合持久化中间件 |
| UI | Tailwind + shadcn/ui（Radix） | 视觉与交互按 `.agents/skills/ui-ux-pro-max/` 检查；移动端触控目标 ≥ 48dp |
| 地图 | `@amap/amap-jsapi-loader`（JS API 2.0） | 需要 **Web 端 Key + securityJsCode** |
| 原生能力 | `@capacitor/camera`、`@capacitor/filesystem`、`@capacitor/preferences` + 自定义 `NativeGpsPlugin` | 定位**不装** `@capacitor/geolocation`，直接用约 60–80 行 Kotlin/Java 封装 Android 原生 `LocationManager`（不依赖 GMS），开发版附带室内模拟 GPS 开关 |
| 扫码 | 纯 JS 解码（如 `@zxing/browser`） | **不用依赖 Google Play 服务的 ML Kit 扫码**，国产手机常没有 GMS；同时保留手输赛事码 |

### 1.2 后端依赖

FastAPI、uvicorn、SQLAlchemy 2.0、Alembic、pydantic v2、httpx、Pillow、`rapidocr-onnxruntime`、`qrcode`、`python-multipart`、`itsdangerous`（签名令牌）。

### 1.3 配置（`.env`，不提交）

| 变量 | 作用 |
| --- | --- |
| `AMAP_WEB_SERVICE_KEY` | 后端调用静态地图 API（高德“Web服务”类型 Key） |
| `VITE_AMAP_JS_KEY` / `VITE_AMAP_SECURITY_CODE` | 前端 JS API（高德“Web端”类型 Key，与上面是两个不同的 Key） |
| `ADMIN_PASSWORD` | 网页管理端登录口令（本地演示用单管理员） |
| `PUBLIC_BASE_URL` | 手机可访问的服务器地址，例如 `http://192.168.1.23:8000`，写进赛事二维码；留空时自动探测本机局域网 IP |
| `DATA_DIR` | 数据库、照片、产物的存储目录，默认 `server/data` |

### 1.4 本地运行形态

- 开发：`vite dev`（Web，5173）+ `uvicorn --host 0.0.0.0 --port 8000`。
- 演示：`vite build --mode web` 输出到 `client/dist-web`，由 FastAPI 在 `/` 托管，单端口 8000；APK 的服务器地址取自二维码，设置页可手动改。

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
| gps_radius_m | int | GPS 容许误差半径，默认 25，允许范围 5–100 |
| admin_pin_hash | text | App 管理员 PIN（scrypt 哈希） |
| map_mode | text | `ONLINE`（v1）/ `IMAGE`（v2 预留） |
| basemap_meta | json NULL | 出图参数：zoom、中心点、实际返回图幅宽高、每像素米数、bbox、dpi、比例尺分母 N |
| total_distance_m | real NULL | 后端权威计算值 |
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

约束：`UNIQUE(event_id, seq)`、`UNIQUE(event_id, code)`。

### 2.3 `runs` 选手参赛记录

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | int PK | |
| event_id | int FK | |
| player_name / bib | text | 姓名 / 参赛号，`UNIQUE(event_id, bib)` |
| device_id | text | App 安装时生成的 UUID，同一设备重装或清缓存后可凭此重新取回参赛记录 |
| token_hash | text | 选手令牌哈希（令牌只在加入时返回一次） |
| phase | text | `REGISTERED` / `RUNNING` / `SUBMITTED` / `CLOSED` |
| outcome | text NULL | `VALID` / `INVALID` / `ABANDONED` / `DNF` |
| appeal_state | text | `NONE` / `CONFIRMED` / `APPEALED` / `ACCEPTED` / `REJECTED` |
| appeal_reason / resolve_note | text NULL | |
| started_at_device / finished_at_device | int NULL | 设备时钟 |
| duration_ms | int NULL | `finished_at_device - started_at_device`，同一设备时钟相减，抵消时钟偏差 |
| server_started_at / server_finished_at | int NULL | 服务器收到请求的时间，只用于异常提示（偏差 > 2 分钟时在管理员端标黄） |
| result_detail | json NULL | 判定快照：每个点选中的尝试、是否通过、原因 |

### 2.4 `punch_attempts` 拍照打卡尝试（只追加）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | int PK | |
| run_id | int FK | |
| client_attempt_id | text | App 生成的 UUID，用作幂等键，`UNIQUE(run_id, client_attempt_id)` |
| seq | int | 对应点位序号 |
| captured_at_device | int | |
| lng_wgs84 / lat_wgs84 / accuracy_m | real NULL | 定位失败时为空，此时只依赖 OCR |
| lng_gcj02 / lat_gcj02 / distance_m | real NULL | 后端换算并计算 |
| gps_pass | bool | |
| photo_path | text | 存储层相对路径 |
| ocr_raw | json NULL | 原始识别结果（文本、置信度） |
| ocr_code | text NULL | 规范化后命中的符号 |
| ocr_pass | bool | |

> v2 预留：`events.map_mode = IMAGE` 时再新增 `base_images`（静态图 + 配准参数）和 `survey_tracks`（实地采点轨迹）两张表，v1 不建。

---

## 3. 核心状态机

### 3.1 赛事 `events.status`

```mermaid
stateDiagram-v2
  [*] --> DRAFT: 创建赛事
  DRAFT --> DRAFT: 编辑点位与参数 / 生成产物
  DRAFT --> PUBLISHED: 发布（要求产物已生成）
  PUBLISHED --> DRAFT: 撤回发布（仅限无选手加入）
  PUBLISHED --> ENDED: 管理员结束比赛
  ENDED --> [*]
```

- 只有 `DRAFT` 允许修改点位和符号；发布后锁定，因为地图和点标卡片已经打印。
- 进入 `ENDED` 后，所有选手端写接口返回 `410 EVENT_ENDED`。

### 3.2 选手参赛 `runs.phase` 与 `outcome`

```mermaid
stateDiagram-v2
  [*] --> REGISTERED: 扫码加入
  REGISTERED --> RUNNING: 开始比赛（后台静默上报）
  REGISTERED --> SUBMITTED: 起点离线出发后，完赛/弃权一并补交 started_at_device 并上传判定
  RUNNING --> SUBMITTED: 完成或弃权，且照片全部上传，后端完成判定
  SUBMITTED --> CLOSED: 确认无误 / 申诉裁决 / 赛事结束
  REGISTERED --> CLOSED: 赛事结束，记为 DNF
  RUNNING --> CLOSED: 赛事结束，记为 DNF
```

| 触发 | outcome |
| --- | --- |
| 完成比赛 + 判定通过 | `VALID` |
| 完成比赛 + 判定未通过 | `INVALID` |
| 长按放弃 | `ABANDONED`（同样上传已拍照片，便于复盘） |
| 赛事结束时仍是 REGISTERED / RUNNING | `DNF` |

### 3.3 申诉 `runs.appeal_state`

```mermaid
stateDiagram-v2
  [*] --> NONE
  NONE --> CONFIRMED: 选手确认无误，不可逆
  NONE --> APPEALED: 选手申诉，仅限 INVALID
  APPEALED --> ACCEPTED: 管理员判有效，outcome 改为 VALID
  APPEALED --> REJECTED: 管理员驳回
  NONE --> CONFIRMED: 赛事结束时自动锁定
  APPEALED --> REJECTED: 赛事结束时仍未处理
```

- `VALID` / `ABANDONED` 只能确认，不能申诉。
- 结束比赛前先调用预览接口，列出“未完赛人数 / 未处理申诉”，管理员二次确认后才执行。
- 排行榜：`outcome = VALID`，按 `duration_ms` 升序；用时相同则并列同名次。

---

## 4. 关键模块设计

### 4.1 坐标转换与距离（`server/app/domain/geo.py`，前端只有 `haversine.ts`）

- `wgs84_to_gcj02(lng, lat)`：国测局标准偏移公式；中国境外坐标原样返回。
- `gcj02_to_wgs84(lng, lat)`：迭代反解，误差 < 0.5 m（只用于导出和调试）。
- `haversine_m(a, b)`：地球半径 6371008.8 m。
- **判定口径**：`distance_m = haversine(wgs84_to_gcj02(选手原始坐标), 点位GCJ02)`。
- 前端总距离直接用 GCJ-02 点算 Haversine（局部偏移近似平移，对距离影响 < 0.1%），后端保存时再算一次权威值。
- `fixtures/geo_cases.json` 由两端测试共同读取，保证 TS 与 Python 结果一致。

### 4.2 高清带比例尺出图（`domain/render_math.py` + `services/render_map.py`）

**已核实的高德静态地图 API 限制**：`zoom` 取值 1–17；`size` 最大 `1024*1024`；`scale=2` 时返回双倍像素的高清图，覆盖的地理范围不变。

**出图流程：**

1. 在 Web 墨卡托坐标中，把所有点（含可选的起终点）投影成 zoom 17 的像素坐标，求外接框；四周各留 12% 边距后扩成正方形，最小边长对应 150 m。
2. 选取 `z = 17 - ceil(log2(边长px₁₇ / 1024))`，让正方形在 zoom z 下边长 ≤ 1024。估算（纬度 30° 附近）：z17 约覆盖 1.06 km，z16 约 2.1 km，z15 约 4.2 km。**校园三类赛事都能一次请求完成，不需要拼接**。
3. 以正方形中心为 `location`、`size=边长*边长`、`scale=2` 请求底图，拿到最大 2048×2048 的图片。
4. 输出画布：A4 竖版，300 dpi（2480×3508）；地图区为 180 mm 见方（2126 px）。底图用 LANCZOS 缩放进地图区；**所有叠加图层都在输出分辨率上直接绘制**，所以小场地即使底图被放大，圈、线、字仍然清晰。
5. 叠加图层（颜色采用定向越野套印紫 `#A626A4`，可配置）：
   - 打卡点：空心圆直径 6 mm、线宽 0.5 mm；**序号统一放在圆圈外侧**（IOF 惯例，自动避开出入连线角度，避免遮挡点位地物）。
   - 连线：按顺序连接，**两端在圆周处截断**，不压住圆心。
   - 起点 `△`（边长 7 mm）、终点 `◎`（内圈 5 mm / 外圈 7 mm），两者都可选。
   - 比例尺：按 M0 校准后的实际返回图幅宽高与 `zoom` 计算每像素米数（标准基线 `156543.03392 × cos(纬度) / 2^z / scale_factor`，若 M0 实测 `zoom=17, scale=2` 存在范围边界差异则将自动缩放上限锁定为 `z ≤ 16` 或按校准系数换算），再换算到输出像素；在 `[10, 20, 25, 50, 100, 200, 250, 500, 1000] m` 中选最接近地图宽度 1/5 的整数长度，并标注 `1:N`。
   - 标题、北向箭头、总距离 / 点数、页脚 **“底图 © 高德地图”**（署名必须保留）。
6. 一次生成两套地图：
   - `map_player.png/pdf`：选手用图，**不含符号**。
   - `map_staff.png/pdf`：布点工作图，每个圈旁边标注“序号 + 符号”，并附点位表（序号 / 符号 / 坐标），水印“工作人员专用”。这是 PRD 产物 2 中“供工作人员放置的打印图片”的落地形式。
7. 产物写入 `data/artifacts/{event_id}/`，`basemap_meta` 落库，便于复现和复盘。

> 校准：M0 阶段用静态图 API 的 `markers` 参数在计算出的外接框四角打点，确认像素位置误差 ≤ 2 px，以此验证投影公式和 `scale=2` 的范围假设。

### 4.3 点标符号与卡片拼版（`domain/codes.py`、`shared/codes/`、`services/render_cards.py`）

- **符号格式**：1 个字母 + 1 个数字，顺序随机（如 `A7` / `3K`），同一赛事内不重复。
- **字符集**（已排除 `0 O 1 I L 2 Z 5 S 6 9 8 B Q W M`）：
  - 数字：`3 4 7`（3 个）。
  - 字母：`A C D E F G H J K N P R T U V X Y`（17 个）。
  - 共 17 × 3 × 2 = **102 种组合**，彻底消除 `Q/O/0` 与倒置 `W/M` 歧义，远超单场 30 个点上限。
- **生成与校验**：前端按 PRD 生成；后端在 `PUT course` 时按同一规则校验（格式、字符集、唯一性），**后端是唯一可信来源**。
- **OCR 友好的不变量**：符号必定是“1 字母 + 1 数字”。卡片上的小号点位编号（如 `No.3`）、两位纯数字序号都不可能与符号混淆。
- **卡片版式**：A4 竖版，每页 2 张（A5 横向），带裁切线。
  - 符号使用打包的粗体无衬线字体，字高约 90 mm，纯黑白高对比。
  - 底部 8 mm 粗黑横线，配小字“此边朝下”，用于防倒贴。
  - 左上角小号 `No.k`，右上角极小的赛事名；卡面不放其他字母数字组合。
  - 输出 `cards.pdf`（300 dpi）。
- **赛事二维码**：`join_qr.png`，内容为 `{PUBLIC_BASE_URL}/join?code=XXXXXX`。App 扫码后解析出服务器地址和赛事码；浏览器打开时显示“请用 App 扫码”的提示页。

### 4.4 RapidOCR 识别与校验（`services/ocr.py` + `domain/scoring.py`）

**识别流程（每张照片）：**

1. 按 EXIF 校正方向，长边缩放到 ≤ 1280。
2. 先算 `gps_pass`。运行 RapidOCR（开启方向分类）：
   - 对每段文本转大写、去除非字母数字，先做整段精确匹配；若未命中，剔除点位标签前缀（如 `NO\d+`）后再按独立词边界匹配标准 2 位符号（兼容背景杂字粘连）。
   - **分级省算力策略**：仅当 `gps_pass == False` 且正向未命中时，才依次尝试旋转 90° / 270° / 180°（命中即停）；若 `gps_pass == True` 则最多跑 1 次正向快速 OCR 记录参考值、跳过多角度旋转，可将 50 人并发时的服务端 OCR 耗时压低 70%–80%。
3. 结果写入 `ocr_raw` / `ocr_code` / `ocr_pass`。

**运行与事务隔离方式：**

- 进程启动时加载**单个** OCR 实例，用 `threading.Lock` 串行推理，在线程池中执行，不阻塞事件循环。
- **严禁在持有 SQLite 写事务期间执行 OCR**：上传接口必须拆分为“先落盘照片与释放 DB 连接 → 线程池跑 OCR → 开启短写事务入库 `punch_attempts`”，避免高并发上传出现 `database is locked`。

**判定算法（纯函数 `score_run`）：**

```text
输入：点位 1..n（GCJ-02 + 符号）、全部尝试、容许半径 R、结束类型
1. 对每个尝试：gps_pass = (distance_m ≤ R)；pass = gps_pass OR ocr_pass
2. 顺序贪心链：prev_t = started_at_device
   for k in 1..n:
     在 seq = k 且 pass = true、captured_at_device > prev_t 的尝试中，选时间最早的一条
     找不到 → 第 k 点失败（原因：MISSING / NOT_PASSED / OUT_OF_ORDER）
     找到   → 记为 chosen，prev_t = 该尝试的时间
3. outcome：
     弃权 → ABANDONED
     n 个点全部 chosen → VALID，否则 → INVALID
4. duration_ms = finished_at_device - started_at_device（弃权时为空）
```

**为什么保留全部尝试与 UI 提醒：**

- 合法场景：在当前点拍糊立刻重拍，或跑到 5 号点才发现 3 号照片拍糊了并回到 3 号重拍（此时 3 号最初若 GPS 已通过，贪心链仍然成立，成绩有效）。
- 作弊/错序场景：按 1→3→2 的顺序跑，再回头补拍 2 号。2 号唯一通过的尝试晚于 3 号，贪心链断开，成绩无效。这正好符合“错序即无效”的规则。
- **界面提示**：打卡拍照页需给出轻提示“离开点标前请确认照片清晰，离开后回头重拍可能导致顺序校验失败”。

### 4.5 App 本地持久化与集中上传重试（`mobile/race/`）

**比赛状态（Zustand，经 `@capacitor/preferences` 持久化；每次变更立即落盘，App 被杀后可恢复）：**

```text
{ server, eventId, runId, runToken, n, startedAt, finishedAt?, endType?,
  viewSeq, maxUnlocked,
  attempts: [{ id(uuid), seq, capturedAt, lng, lat, accuracy, photoFile, uploaded }] }
```

**导航规则（对应 PRD“上一个 / 下一个”）：**

- `maxUnlocked = min(n, 已有尝试的最大 seq + 1)`；`viewSeq` 只能在 `[1, maxUnlocked]` 范围内移动。
- 在当前目标点（`viewSeq == maxUnlocked`）拍照确认后，自动前进到下一点。
- 回到前面的点重拍：**追加**一条尝试，界面只显示最新照片。
- 所有 `1..n` 都至少有一条尝试时，“比赛完成”按钮才可点；“放弃比赛”任何时候都可以长按触发。

**拍照与定位：**

- 点击“开始比赛”时**立即本地记录 `startedAt` 并进入比赛页**，同时后台静默调用 `/start`（不因起点网络波动阻塞出发）。
- 开赛后立即启动 `NativeGpsPlugin` 监听（`LocationManager` 优先 `GPS_PROVIDER`，辅以 `NETWORK_PROVIDER` 兜底室内调试）；开发/测试版在设置页提供**“室内模拟 GPS 开关”**，方便台式机室内桌前完整联调所有校验分支（正式构建关闭）。
- 拍照时取最近一次定位（时间 ≤ 10 s 且精度最好的一条）；定位失败时坐标留空，不阻塞拍照。
- 相机参数：`quality: 70`、`width: 1280`、`correctOrientation: true`。照片从缓存目录复制到 `Directory.Data`，防止系统清理缓存后丢失。

**集中上传（点击完成或确认弃权后）：**

1. 逐条串行调用 `PUT /runs/{id}/attempts/{client_attempt_id}`（multipart，单次请求超时设为 30 s），该接口幂等，服务器已有则直接返回 200。
2. 失败按 1 → 2 → 4 → … 秒退避重试，最长间隔 30 s；进度显示“已上传 k / m”；App 重启后自动继续。
3. 全部成功后调用 `POST /finish`，请求体带上 `started_at_device`（防起点离线未上报）与全部 `attempt_ids`；如果返回 `409 { missing: [...] }`，补传缺失的尝试后重试。
4. 停表时间在点击那一刻就已确定，上传耗时不影响成绩。

---

## 5. REST API 契约（前缀 `/api/v1`）

**统一约定：**

- 错误体：`{ "code": "EVENT_ENDED", "message": "...", "details": {} }`。
- 鉴权方式（均为 Bearer）：
  - **管理员令牌**：网页登录获得，有效期 12 h。
  - **赛事管理员令牌**：App 端凭 PIN 换取，限定单个赛事；PIN 输错 5 次锁定 5 分钟。
  - **选手令牌**：加入赛事时返回，限定单个参赛记录。
- **防作弊**：比赛结束判定前，选手端接口**绝不返回点位坐标和符号**。

### 5.1 网页管理端

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/admin/login` | `{password}` → `{token}` |
| GET | `/admin/events?status=` | 列表 + 统计（参赛 / 完赛 / 有效人数） |
| POST | `/admin/events` | `{name, gps_radius_m, admin_pin}` → 新建草稿 |
| GET / PATCH / DELETE | `/admin/events/{id}` | 修改和删除仅限 DRAFT |
| PUT | `/admin/events/{id}/course` | `{start?, controls:[{lng,lat,code}], finish?}` → 校验并返回 `total_distance_m` |
| POST | `/admin/events/{id}/render` | 生成选手图、布点图、卡片 → 返回产物 URL + `basemap_meta` |
| POST | `/admin/events/{id}/publish` / `unpublish` | 发布时生成 `join_code` + 二维码 |
| GET | `/admin/events/{id}/artifacts/{name}` | `map_player.png/pdf`、`map_staff.png/pdf`、`cards.pdf`、`join_qr.png` |
| GET | `/admin/events/{id}/history` | 复盘：排行榜、完赛率、每个点的 GPS / OCR 通过率与平均偏差 |

### 5.2 选手端（App）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/events/by-code/{join_code}` | → `{event_id, name, status, control_count}` |
| POST | `/events/{id}/runs` | `{player_name, bib, device_id}` → `{run_id, run_token, n}`；同一设备在 `REGISTERED` 态重入允许更正姓名/参赛号，`RUNNING` 后返回原记录；参赛号被他人占用返回 409 |
| POST | `/runs/{id}/start` | `{started_at_device}` → phase 变为 RUNNING（幂等，若已 RUNNING 则直接返回 200） |
| PUT | `/runs/{id}/attempts/{client_attempt_id}` | multipart：`seq, captured_at_device, lng, lat, accuracy, photo` → 幂等；先落盘释放 DB 再触发 OCR |
| POST | `/runs/{id}/finish` | `{type: FINISHED\|ABANDONED, started_at_device, finished_at_device, attempt_ids}` → 判定结果，或 `409 {missing}` |
| GET | `/runs/{id}/result` | 用时、outcome、逐点对照（标准符号 / 实拍照片 URL / 偏差 / OCR 值 / 是否通过） |
| POST | `/runs/{id}/confirm` | 确认无误，appeal_state 变为 CONFIRMED，phase 变为 CLOSED |
| POST | `/runs/{id}/appeal` | `{reason}`，仅限 INVALID |
| GET | `/runs/{id}/attempts/{attempt_id}/photo` | 需选手令牌或赛事管理员令牌 |

### 5.3 App 管理员模式

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/events/{id}/admin-session` | `{pin}` → `{admin_token}` |
| GET | `/events/{id}/monitor` | 各状态人数 + 选手明细（App 端每 5 s 轮询，v1 不用 WebSocket） |
| GET | `/events/{id}/appeals` | 待处理申诉列表 |
| GET | `/runs/{id}/review` | 同屏对比所需的全部数据 |
| POST | `/runs/{id}/appeal/resolve` | `{decision: ACCEPT\|REJECT, note}` |
| GET | `/events/{id}/end-preview` | `{unfinished, pending_appeals}` |
| POST | `/events/{id}/end` | 执行 DNF 标记、锁定申诉、写入 ended_at |
| GET | `/events/{id}/leaderboard` | 最终排行榜 |

---

## 6. 里程碑、模型分工与测试计划

### 6.1 里程碑（约 9–10 个工作日）

| 阶段 | 工期 | 交付内容 | 退出标准 |
| --- | --- | --- | --- |
| **M0 技术验证** | 0.5–1 d | 检查工具链（Node 20+、pnpm、uv、JDK 17、Android SDK）；Capacitor 空壳 APK + `NativeGpsPlugin`（`LocationManager`）在**真实手机**上验证拍照、纯 GPS 定位、家庭 Wi-Fi 连台式机 HTTP；高德静态图 `zoom`/`scale=2` 范围校准；RapidOCR 识别 10 张实拍卡片 | 四项全部跑通（室内验证可辅以模拟 GPS），确认无阻塞 |
| **M1 骨架与核心计算** | 1.5 d | 仓库结构、FastAPI + Alembic + 表结构、`geo` / `codes` / `render_math` / `scoring` / `state` 纯函数及测试、OpenAPI → TS 类型生成脚本 | 轻量单测全绿 |
| **M2 网页制图端** | 2 d | 管理员登录、赛事增删改查、高德选点编辑器、出图（选手图 / 布点图 / 卡片 / 二维码）、发布 | 能打印出可用的 A4 地图与卡片 |
| **M3 App 选手端** | 2.5 d | 扫码 / 手输加入、候赛、比赛分步页（上一个 / 下一个）、拍照与定位、持久化恢复、集中上传、结果确认 / 申诉 | 杀进程后可恢复；断网后可续传 |
| **M4 管理员端与闭环** | 1.5 d | PIN 进入、监控、仲裁、结束比赛（DNF）、排行榜；网页历史复盘 | API 端到端闭环通过 |
| **M5 联调与现场演练** | 1 d | 重型测试全量执行；3–5 台手机在校园实地演练；按 AGENTS.md 巡检文档 | 演练中无阻断问题 |

### 6.2 模型分工

| 模块 | 推荐执行者 | 理由 |
| --- | --- | --- |
| `domain/geo`、`render_math`、`scoring`、`state` | 强模型（Claude / Neon） | 数学与规则密集，出错会直接影响判定结果 |
| `render_map`（投影、比例尺、截断连线） | 强模型 | 需要精确几何计算 |
| `course-editor`（高德交互：拖拽、插入、删除） | 强模型 | 交互边界多 |
| `raceStore` + `uploadQueue` + Capacitor 原生配置 | 强模型 | 持久化、幂等、权限等坑集中 |
| OCR 服务 + 匹配规则 | 强模型出方案，轻量模型可补样本脚本 | |
| 后端常规 CRUD 路由（events / course 读写 / monitor / leaderboard / history 聚合） | **轻量模型（Trae）** | 契约和表结构已定，属于填空式工作 |
| `render_cards`（按 4.3 版式规格排版） | **轻量模型** | 规格明确 |
| 网页赛事列表 / 详情 / 历史页；App 候赛、设置、排行榜、监控列表等页面 | **轻量模型** | 纯展示 + 调用已生成的 API 类型 |
| 演示数据脚本、README 运行说明 | **轻量模型** | |
| 卡住两轮以上的疑难 Bug、关键代码审查 | ChatGPT（Codex CLI）提供第二意见 | |

**派给轻量模型的任务卡模板：**

```text
【任务】<一句话目标>
【只允许修改】<文件或目录列表>（禁止修改 domain/、schema.d.ts、models.py）
【依据】docs/TECH_PLAN.md 第 X 节；接口类型使用 client/src/shared/api/schema.d.ts
【完成标准】<可验证的结果>
【测试要求】遵循 AGENTS.md：只为本次改动涉及的逻辑写测试，禁止写按钮文案 / 属性赋值类机械测试；
           收尾时只运行相关的轻量测试一次；涉及界面时只为该页面生成一张快照
【提交】完成后单独 git commit
```

### 6.3 分层测试计划

**轻量测试（每个小功能收尾时跑一次，数秒内完成）**

| 位置 | 内容 |
| --- | --- |
| `server/tests/unit/test_geo.py` | 已知向量的正反转换误差 < 0.5 m；Haversine 对照基准值；境外坐标原样返回；共用 `fixtures/geo_cases.json` |
| `test_codes.py` | 格式（1 字母 + 1 数字）、字符集、唯一性；n = 30 时可生成；非法符号被拒绝 |
| `test_render_math.py` | 150 m / 400 m / 4 km 三档外接框的 zoom 选择；经纬度 ↔ 像素往返；比例尺取整；截断后的线段端点落在圆周上 |
| `test_scoring.py` | **复杂场景**：GPS 合格但 OCR 失败 → 通过；GPS 漂移但 OCR 合格 → 通过；两者都失败 → 无效；漏点；1→3→2 后补拍 → 无效；跑到后面再回头重拍、原尝试仍有效 → 有效；弃权；用时计算 |
| `test_state.py` | 确认后不能再申诉；只有 INVALID 能申诉；裁决结果；结束比赛时的 DNF 与未处理申诉驳回；排行榜并列名次 |
| `test_ocr_match.py` | 用伪造的 OCR 输出测试规范化与命中规则（不加载模型） |
| `client/tests/unit` | `haversine.ts`（共用 fixture）、`codes`、`raceStore` 导航与追加重拍规则、`uploadQueue` 的重试 / 幂等 / 409 补传（mock fetch） |
| 界面快照 | 只为本次改动的那一个页面，用 Playwright 加 mock API 截一张图 |

命令：`uv run pytest -m "not heavy"`、`pnpm test`（只运行 vitest 单元测试）。

**重型测试（大批量调整后或合并前统一跑一次）**

| 内容 | 命令 |
| --- | --- |
| 真实调用高德出图（需 Key 和网络）、实拍点标样本集 OCR 准确率 ≥ 95%（覆盖倒置、斜拍、阴影） | `uv run pytest -m heavy` |
| API 端到端：建赛 → 选点 → 出图 → 发布 → 5 名选手加入 / 开始 / 上传 / 完成 → 申诉 → 裁决 → 结束 → 排行榜 | `uv run pytest tests/heavy/test_e2e_flow.py` |
| 网页端到端（Playwright）：登录 → 选点 → 出图 → 下载 | `pnpm test:e2e` |
| Android 打包检查 + 真机清单（拍照、定位、杀进程恢复、断网续传） | `pnpm android:build` + 人工清单 |

**明确不写的测试**：按钮文案、DTO 字段赋值、纯样式渲染、对第三方库行为的重复验证。

---

## 7. 风险与避坑清单

### 7.1 Android 与网络

| 风险 | 对策 |
| --- | --- |
| 国产安卓手机缺少谷歌服务（GMS） | 已直接采用自定义 `NativeGpsPlugin` 调用 Android 原生 `LocationManager` + 纯 JS 扫码，**全程零 GMS 依赖** |
| WebView 默认以 `https://localhost` 加载，请求局域网 `http://` 会被**混合内容拦截** | `capacitor.config.ts` 设置 `server.androidScheme: 'http'`，并开启明文 HTTP（`cleartext`）；后端 CORS 放行 `http://localhost` |
| 室内调通阶段手机 GPS 信号弱 | 家庭宽带 PC + 手机同连家庭 Wi-Fi 即可局域网互通；App 开发版内置“模拟 GPS 开关”辅助室内全流程联调；正式比赛部署阿里云公网后无局域网问题 |
| Windows 防火墙拦截 8000 端口 | 演示手册写明放行入站规则 |
| 拍照或定位权限被拒 | 首次进入比赛页集中申请权限；被拒时给出引导；定位缺失时仍允许拍照，依赖 OCR 判定 |

### 7.2 地图与识别

| 风险 | 对策 |
| --- | --- |
| 静态图 API **只有标准样式、没有卫星图** | v1 打印使用标准样式；卫星图只用于网页选点时参考（见 8.1） |
| 高德 Key 类型配错（Web 端 Key 与 Web服务 Key 不能混用） | 1.3 节已区分；M0 两个 Key 都要实测 |
| 小场地底图放大后发虚 | 叠加图层在 300 dpi 直接绘制，保证圈、线、字清晰；底图发虚不影响相对位置 |
| OCR 误识 | 字符集规避易混字符 + 多角度旋转重试 + GPS 二选一兜底 + 人工申诉 |

### 7.3 计时与并发

| 风险 | 对策 |
| --- | --- |
| 手机时钟不准 | 用时取同一设备的结束时间减开始时间；服务器时间仅用于异常提示 |
| 50 人同时上传 | 照片约 150–250 KB；SQLite WAL；OCR 单实例串行推理。单场约 1000 张照片、约 200 MB，本地磁盘可以承受 |

---

## 8. 已确认决策记录（已同步至 PRD）

1. **打印底图样式**：v1 打印统一采用高德标准平面图；卫星图留待后续版本扩展。
2. **字符集**：在原排除名单之外一并排除 `Q`、`W`、`M`（总排除 `0 O 1 I L 2 Z 5 S 6 9 8 B Q W M`，剩余 102 种组合）。
3. **序号位置**：统一放在圆圈外侧（IOF 惯例），删除冗余的 `number_position` 切换配置。
4. **重拍存储**：界面表现为“覆盖”，后台保留全部尝试，按时间递增贪心链判定严格顺序。
5. **布点工作图**：保留带符号标注与点位表的 `map_staff` 工作人员布点对照图。
6. **结束比赛时的未处理申诉**：自动驳回（维持原判）。
7. **定位实现**：直接封装 Android 原生 `LocationManager`，不依赖谷歌服务；室内开发阶段借助家庭 Wi-Fi 局域网与开发版模拟 GPS 开关调通。
