# Orienteering · 校园定向越野赛事系统

[![License MIT](https://img.shields.io/badge/License-MIT-246b56)](LICENSE)
[![Self-hosted](https://img.shields.io/badge/Deploy-Self--hosted-315475)](docs/deployment.md)
[![Web React](https://img.shields.io/badge/Web-React-116886)](docs/user-guides/admin.md)
[![Android Capacitor](https://img.shields.io/badge/Android-Capacitor-356b42)](client/android/README.md)

用一张校园平面图布置赛道，让选手用 Android 手机拍照打卡。老师在网页上跟进比赛、处理申诉，赛后可以把队员的路线叠回原图，讲清一次绕行发生在哪里。

[看完整展示](docs/SHOWCASE.md) · [第一次办赛](docs/getting-started.md) · [快速启动](#快速启动) · [系统架构](#系统架构) · [全部文档](docs/README.md)

![跨端比赛现场，展示网页管理端与 Android 选手端](docs/images/showcase/hero-cross-platform.png)

## 一场比赛如何完成

| 阶段 | 组织者 | 选手 |
| --- | --- | --- |
| 赛前布点 | 上传校园图或使用在线高德，绑定实地点位，打印地图与点标卡 | 准备手机，确认服务器地址和权限 |
| 发布与报名 | 发布赛事，展示报名码，需要长期记录时先为队员建档 | 轻量参赛直接扫码填姓名，队员先登录再报名 |
| 起跑与打卡 | 查看在途人数、冲线动态和待处理记录 | 起表后按图找点，拍摄点标，核对照片后确认 |
| 停表与核验 | 处理核时和申诉，核对关赛预览后锁榜 | 确认停表回执与照片收齐，查看成绩或提出申诉 |
| 赛后复盘 | 导出榜单，结合热区、分段矩阵、失误雷达与 2–4 人 Ghost Replay 分析路线，按需开放复用训练 | 队员可查看跨场战绩、年度热力日历与荣誉勋章，在开放后按纸质图再次训练 |

### 四个核心界面

| 01 · 赛前布点 | 02 · 途中打卡 |
| --- | --- |
| ![图片制图编辑器中的成品图底图与待绑定路线点位](docs/images/showcase/08-image-course-editor.png) | ![Android 选手端的比赛界面](docs/images/showcase/09-mobile-race.png) |
| **03 · 现场指挥** | **04 · 教练复盘** |
| ![现场看板的赛事指标与冲线动态](docs/images/showcase/05-bento-telemetry.png) | ![教练分析台的多人轨迹、热区与分段数据](docs/images/showcase/03-coach-analysis.png) |

截图使用演示数据。[继续看单场回放、个人趋势与战报](docs/SHOWCASE.md#从一次停顿看一场比赛)。

## 适用场景与准备条件

- **体育课**。轻量模式免建个人账号，适合一节课内完成报名、比赛和成绩确认。
- **校级比赛**。轻量选手与队员可以同场排名。安排工作人员核对点标、处理异常和申诉。
- **社团训练**。为队员建档，让教练能对照多次训练的配速、绕行与停顿。

只体验网页，一台电脑和一张有权使用的校园图就能创建草稿。
实际办赛还需准备手机可访问的服务、匹配的 Android 客户端、相机与定位权限，以及现场核对过的纸图和点标。

| 选择地图 | 需要准备 |
| --- | --- |
| 图片制图 IMAGE | 纯净底图或成品图，无需高德 Key。真实出图前完成点圈圆心与地理坐标绑定 |
| 在线高德 ONLINE | 按[地图配置](docs/deployment.md#地图模式)准备对应凭据，生产构建另核实地图代理接入 |

## 快速启动

全新本地空库使用 Python 3.10+、uv、Node.js 和 pnpm。推荐 Node 24.9.0、pnpm 12.28.0（最低 Node 20+、pnpm 11+）。
以下为 Bash，两个终端均从仓库根目录开始。另见 [PowerShell 步骤](docs/deployment.md#windows-powershell)和[已有数据升级](docs/deployment.md#备份与升级)。

```bash
test -e .env || cp .env.example .env
# 先编辑根目录 .env，设置自己的非空 ADMIN_PASSWORD，核对数据目录与数据库
cd server && uv sync && uv run alembic upgrade head && uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
# 另开终端
cd client && pnpm install && pnpm dev:web --host 127.0.0.1
```

打开 Vite 输出的地址（默认 `http://127.0.0.1:5173`），登录后在「新建赛事」左右分栏中选择「图片底图模式」，右侧可当场暂存一张本地底图（或从线上底图库挑选），创建后直达布点编辑页。
空赛事列表是正常的。[跟着图文建第一场练习赛](docs/getting-started.md#a-先看看系统)。

上面的服务仅供本机访问。手机联调请看[局域网与单端口托管](docs/deployment.md#单端口托管与局域网)，
正式客户端使用 [HTTPS](docs/deployment.md#公网-https)。`scripts/seed_demo.py` 与 `scripts/seed_demo_rich.py` 的演示库单独建表，勿对它执行上述迁移；`server/scripts/seed_demo.py` 则读写已迁移的隔离演示库。详见[演示数据](docs/deployment.md#演示数据)。

## 系统架构

浏览器和手机共用一套 FastAPI 接口。手机在本地保留待上传记录，服务端集中处理赛事状态、成绩与轨迹分析。

```mermaid
flowchart TB
  subgraph clients["使用端"]
    W["Web · React<br/>制图与教练分析"]
    M["Android · Capacitor<br/>参赛与轨迹队列"]
    M <--> F[("设备分段文件")]
  end
  subgraph service["FastAPI 应用"]
    R["管理与参赛 API"]
    R --> E["赛事状态与打卡核验"]
    R --> T["轨迹接收与分析"]
  end
  subgraph data["服务端存储"]
    D[("SQLite · 赛事与轨迹")]
    P[("数据目录 · 图片与照片")]
  end
  W <--> R
  M <--> R
  E --> D
  E --> P
  T <--> D
```

### 队员轨迹在弱网下如何补传

定位服务把采样点写到设备，上传队列只读已封闭的段。
如果服务端已收段但响应丢失，手机可以用原段键重发。

```mermaid
sequenceDiagram
  participant S as Android 定位服务
  participant F as 设备文件
  participant Q as 轨迹队列
  participant A as FastAPI
  S->>F: 写入定位点并封段
  Q->>F: 读取已封段
  Q--xA: 断网，保留待传文件
  S->>F: 继续记录新段
  Q->>A: 恢复通信后按段键重传
  A->>A: 核对归属、窗口与内容摘要
  A-->>Q: 首次写入或确认相同内容已收
  Q->>Q: 保存确认
  Q->>F: 清理已确认文件
```

同键异内容会触发冲突。设备重启或定位中断也可能留下缺口。
了解[文件发布与重试](docs/architecture.md#b-弱网补传)、[关赛竞争](docs/architecture.md#c-关赛竞争)和[图片配准](docs/architecture.md#a-图片配准)。

## 工程指标

以下为候选 `82fc8b3` 的 R2 历史复测。G27 模拟混合参赛，G28 测量正式赛范围的分析接口。

| 测试 | 指标 | 记录 |
| --- | --- | ---: |
| G27 | 混排人数 | 50 人 |
| G27 | 打卡上传 | 150 次，零错乱 |
| G28 | 轨迹输入 | 3 人 × 30,000 点 |
| G28 | 分析 HTTP p95 | 1,160.91 ms |
| G28 | SQLite 原生内存峰值 | 8.53 MB |

G28 共 90,000 点，连续三次采样，按用例算法 p95 取三次中的最大值。
内存只统计 SQLite 原生分配。数据不代表整机内存、手机端到端耗时或可承载人数上限。
参见[测试口径与历史记录](docs/architecture.md#g27-与-g28-的历史证据)及[验收指南](docs/testing/v2-acceptance-guide.md)。

## 使用边界

- 轻量选手可以拍照打卡和申诉，不上传连续轨迹。教练复盘需要队员模式和已上传的轨迹。
- 弱网期间仍需设备正常定位并能写盘。打卡要在关赛前收齐，队员轨迹默认可在关赛后 72 小时内补传。
- 图片配准依赖分布合理的控制点。请结合原始打卡资料复核争议，轨迹叠图仅供参考。

### Windows 一键部署（私人分发）

[私人包制作与重建](docs/deployment.md#windows-私人部署包)仅供受信任的接收者使用。
制包会重建输出目录，必须选择专用可丢弃目录。包内可能含真实配置，禁止公开分发。

### 隐私清理（赛后默认 7 天内）

管理员清理原片、逐点定位及相关导出副本，并通知和核实选手与工作人员清理设备副本。
按场清理原片与按队员跨场删除轨迹的范围不同，两者均不可恢复；删除个人轨迹还需在弹窗中输入管理员密码二次校验。
操作前请看[清理范围与网页不可用时的处理](docs/deployment.md#隐私与不可恢复操作)。

## 文档导航

| 想做什么 | 从这里开始 |
| --- | --- |
| 看产品或组织第一场比赛 | [图文展示](docs/SHOWCASE.md) · [首次办赛](docs/getting-started.md) |
| 现场操作 | [管理员与教练](docs/user-guides/admin.md) · [参赛选手](docs/user-guides/player.md) |
| 部署和维护 | [部署与运行](docs/deployment.md) · [Android 构建](client/android/README.md) |
| 了解实现与版本 | [架构与源码路线](docs/architecture.md) · [更新记录](CHANGELOG.md) · [完整文档索引](docs/README.md) |

## License 与第三方声明

项目采用 [MIT License](LICENSE)。第三方组件与字体的许可见[第三方声明](THIRD_PARTY_NOTICES.md)。
