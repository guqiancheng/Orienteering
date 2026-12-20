# 系统架构与工程专题

一名队员在校园里跑完比赛，手机途中断过网，教练赛后仍想在一张手绘图上复盘路线。
这条链路串起三个问题：手机留下什么，服务端何时接受数据，教练看到的线有多可信？

初读可先看[系统分层](#系统分层)和[一次比赛的数据流](#一次比赛的数据流)。
希望直接跟代码走，可跳到[三条源码阅读路线](#三条源码阅读路线)。

| 工程问题 | 阅读入口 |
| --- | --- |
| 图片没有经纬度，线怎么画上去？ | [A 图片配准](#a-图片配准) |
| 服务端收到了分段，手机却没收到响应怎么办？ | [B 弱网补传](#b-弱网补传) |
| 最后一张照片和关赛同时到达怎么办？ | [C 关赛竞争](#c-关赛竞争) |
| 读九万个点，需要把它们都交给浏览器吗？ | [D 分析性能](#d-分析性能) |
| 自动回放如何与正式包隔离？ | [E 定位验证](#e-定位验证) |

## 系统分层

Web 和 Android 共享 HTTP 接口。管理员在浏览器办赛，队员在手机上采集，
教练从 Web 查看汇总与回放。下图的服务端各框都在同一个 FastAPI 应用内。

```mermaid
flowchart TB
  subgraph clients["使用端"]
    direction LR
    W["Web · React<br/>制图 / 关赛 / 教练分析"]
    subgraph phone["Android · Capacitor"]
      N["前台定位服务"] -->|追加与封段| F[("设备文件")]
      F -->|读取已封段| Q["移动端界面与上传队列"]
    end
  end
  subgraph app["FastAPI 应用"]
    R["API 路由 · 身份与参数校验"]
    R --> S["赛事状态机与打卡处理"]
    R --> T["轨迹解析与去重"]
    R --> A["配准与分析聚合"]
  end
  subgraph storage["服务端存储"]
    D[("SQLite<br/>赛事 / 参赛记录 / 压缩轨迹")]
    P[("数据目录<br/>图片与照片")]
  end
  W <-->|管理与分析 API| R
  Q <-->|参赛与上传 API| R
  S --> D
  S --> P
  T --> D
  D -->|只读快照| A
  classDef local fill:#d9f5ed,stroke:#167364,color:#103e38
  classDef durable fill:#e1ecff,stroke:#335ea8,color:#132f60
  class F,Q,N local
  class D,P durable
```

### 如何运行

- 开发时在 server 目录完成依赖安装、数据库迁移和管理员口令配置，
  用 `uv run uvicorn app.main:app --host 0.0.0.0 --port 8000` 启动 API。
- 在 client 目录用 `pnpm dev:web` 启动 Vite，代理目标需指向上述后端。
  单端口演示可用 `pnpm build:web` 生成静态页面，由 FastAPI 从根路径托管。
- 手机连接设备可达的服务地址。正式包使用 HTTPS，手机上的 localhost 指向手机自身。
- `DATABASE_URL` 指定数据库，`DATA_DIR` 指定数据目录。
  复制环境时要同时考虑数据库里的记录和磁盘上的关联文件。

完整准备步骤见[项目入口](../README.md)与[Android 构建说明](../client/android/README.md)。
从[应用入口](../server/app/main.py)可以查看路由和静态资源如何组合。

## 一次比赛的数据流

1. **配置**。管理员创建草稿，选择在线地图或图片，配置路线与打卡点，再发布赛事。
   使用图片时，保留点在图上的位置和可用的地理坐标，供赛后配准。
2. **参赛**。手机登记后取得参赛记录和对应凭据。起跑后，队员模式可采集轨迹。
   轻量模式仍可打卡，轨迹接口会拒绝轻量记录。
3. **途中**。照片随打卡尝试进入上传流程。定位点由原生服务写入设备文件，
   移动端按已封闭的段上传。两类数据有独立的完成条件。
4. **停表**。手机提交停表回执和预期打卡尝试清单。
   服务端据清单核对已收尝试，收齐后进入判定流程。另用轨迹段键清单核对轨迹。
5. **关赛**。管理员查看预览并提交关赛决定。服务端在事务内重新核对，
   保存参赛记录的处置结果和赛事结束时间。
6. **复盘**。分析接口按赛事和范围汇总。Web 先取热区、分段统计与预览，
   选中某人后再取详细轨迹。轨迹也可供申诉复核参考，裁决仍走业务流程。

## A 图片配准

假设校园图只是一张 PNG。已知操场入口在图上的位置，也知道入口的地理位置，
这就得到一对控制点。选取分布在校园不同方向的对应点，可以估计整张图的变换。

![三个地标将局部米制坐标与校园图像素连接，橙色轨迹随之落在图中](images/engineering/map-registration.svg)

### 先统一单位

[配准实现](../server/app/services/image_registration.py)把计算拆成两个坐标空间。

- 地面一侧，`wgs84_to_metric` 先将 WGS84 轨迹转到 GCJ-02，
  再与 GCJ-02 控制点共用局部原点，得到向东、向北的距离 E、N，单位为米。
- 图片一侧，归一化横纵坐标分别乘图片宽、高，得到像素 u、v。
  例如宽 1200、高 800 的图片，位置 (0.25, 0.5) 对应 (300, 400)。
- 把同一地标的两组数配对，拟合从米到像素的矩阵。
  仿射形式为 `u = aE + bN + c`、`v = dE + eN + f`。
  轨迹点沿用同一变换，显示时还要让底图和线共享缩放与平移。

### 何时可以相信这条线

`register_image_tracks` 先过滤不可用的控制点，再按有效数量选择模型。

| 有效点 | 计算 | 失败或降级条件 |
| --- | --- | --- |
| 少于 3 | 返回降级原因 | 对应关系不足 |
| 3 | 相似变换，约束统一尺度；同时比较正向与镜像候选并取较低 RMS | 地面或图片一侧共线，或无法拟合 |
| 4 及以上 | 仿射拟合，允许两个方向尺度不同及剪切 | 秩不足、条件数过大、可计算的覆盖率过低或求解失败 |

仿射分支的条件数上限为 10⁶，覆盖率下限为 5%。
有非零面积的轨迹包围盒时，覆盖率取两个包围盒的相交面积除以轨迹包围盒面积。
缺少轨迹范围时无法计算这一项。

例如四个控制点都集中在校门附近，即使这些点拟合得很好，远端操场仍可能偏移。
读结果时结合模式、以米表示的均方根误差和覆盖率。
误差衡量控制点的拟合情况，不能给每个定位点提供精度保证。

## B 弱网补传

关键边界在文件发布和服务端确认。网络不可用时，只要定位服务继续取得位置并能写盘，
采集就可以继续。已关闭的文件可重读，正在写入的文件留给原生端。

```mermaid
sequenceDiagram
  autonumber
  participant S as Android 定位服务
  participant F as 设备文件
  participant Q as 移动端轨迹队列
  participant A as FastAPI
  participant D as SQLite
  loop 定位回调
    S->>F: 追加到 .ndjson.active
  end
  S->>F: 刷新并关闭，原子发布 .ndjson
  Q->>F: 枚举已封段并读取
  Q->>Q: 生成段键，打包点列
  alt 断网，请求未送达
    Q->>Q: 保留文件，等待重试
  else 服务端已提交，响应丢失
    Q->>A: PUT 轨迹段
    A->>D: 写入并提交
    A--xQ: 确认未到达
  end
  Note over S,Q: 后续定位可以写入新段
  Q->>A: 恢复通信后重发同一段
  A->>A: 校验参赛归属与时间窗口
  A->>D: 按参赛记录与段键查询
  alt 首次收到
    A->>D: 保存轨迹段
  else 已存在且内容摘要相同
    A->>A: 复用已收段
  end
  A-->>Q: 返回成功与清单信息
  Q->>Q: 持久化确认
  Q->>F: 清理已确认文件
```

图中恢复路径假定凭据有效、窗口开放、内容一致。实际排查可按以下顺序进行。

1. **文件是否已发布**。[写入器](../client/android/app/src/main/java/com/orienteering/app/TrackSegmentWriter.java)
   将非空段从活动文件发布为普通 NDJSON，停录另有 `last-stop.json` 记录。
2. **重发能否识别**。[分段打包](../client/src/mobile/race/trackSegments.ts)中的
   `buildSegmentKey` 使用设备标识、启动标识和段起始单调时间。
   `packTrackSegment` 整理点列，上传体使用 gzip 和 Base64。
3. **服务端是否已收**。[轨迹接口](../server/app/api/tracks.py)的
   `PUT /api/v1/runs/{id}/track` 在同一参赛记录内比较段键与内容摘要。
   同键异内容，或与未收齐的封存段键清单不一致，返回 409 `TRACK_CONFLICT`，避免默默覆盖。
4. **确认后能否清理**。[上传队列](../client/src/mobile/race/trackUploadQueue.ts)
   先保存确认再删除文件，后续同步可继续处理清理记录。
   网络错误允许重试，窗口关闭或认证失效走终止处理。

设备重启或换机可能留下断点。查看分段时要保留这些边界，
把两段端点直接连线会让人误以为中间有连续观测。

## C 关赛竞争

管理员打开预览后，另一台手机可能刚好送达最后一张照片。
页面上的未完成名单只能代表读取当时。最终决定由服务端在写事务中作出。

[关赛接口](../server/app/api/event_admin.py)的 `end_event` 按以下次序执行。

1. 通过[事务辅助函数](../server/app/services/db_locking.py)进入写事务。
   SQLite 用 `BEGIN IMMEDIATE` 在读取赛事状态之前取得写入保留锁。
2. 重读已发布赛事、参赛记录与尝试，重算预览。仍有判定或重跑工作阻塞时，
   即使强制关赛也会返回 `VERIFICATION_IN_PROGRESS`。
3. 比较 `expected_state_version` 和当前版本，过期返回 `STATE_VERSION_MISMATCH`。
   普通关赛需满足放行条件，强制关赛还要核对各类处置确认。
4. 应用[领域状态机](../server/app/domain/state.py)，处理待复核、申诉和自动锁定，
   同一事务写入 `ENDED`、结束时间和递增的版本，再提交。

### 强制关赛时的记录处理

| 关赛时所见 | `apply_force_end` 的处理 |
| --- | --- |
| 已取消报名 | 保持终态 |
| 已登记或跑动中 | 关闭记录，结果为 DNF |
| 已有结束类型，处于 FINISHING 或 SUBMITTED，尝试未收齐 | 保留回执，结果为 INCOMPLETE_UPLOAD |

若照片先落盘，[打卡接口](../server/app/api/player.py)仍会在写锁内重新检查状态。
若关赛先提交，后到的打卡写入会遇到 410 `EVENT_ENDED`。
若尝试先收齐并进入判定，管理员需要等待判定完成再刷新预览。

轨迹有单独的截止条件。[默认配置](../server/app/config.py)给队员留出关赛后 72 小时。
超过结束时间加宽限期，或已结束却缺少结束时间，返回 410 `TRACK_WINDOW_CLOSED`。
因此关赛后仍可能补齐复盘资料，补传不会重新开放打卡。

## D 分析性能

教练打开赛事总览时，需要知道哪里容易停留，随后才可能逐人查看完整路线。
[分析服务](../server/app/services/analysis.py)按这两种访问方式组织数据。

- `build_event_analysis` 在同一读快照内处理汇总，先扫描坐标范围，
  再扫描填充热区网格。多读一遍换来确定的网格边界，无需保留全场点列。
- 按归属和分段顺序流式读取，逐段解压。热区网格最多 64 × 64，
  预览最多 100 人，每人最多 200 点。预览采样上限只约束总览。
- `load_owner_segments` 按需返回单个对象的有序分段。
  [回放面板](../client/src/web/analysis/SegmentReplayPanel.tsx)是查看交互的入口。

### G27 与 G28 的历史证据

下表摘自[自动化基准记录](testing/v2-gates-reference.md)，R2 对应候选 `82fc8b3`，
可交叉查阅[任务登记](TASKS.csv)中的 `GATE-V2.2-AUTO`。两轮分别记录。

| 场景 | R1 基线 | R2 复测 |
| --- | --- | --- |
| G27 混排 | 25 队员 + 25 轻量，150 次上传，零错乱 | 50 人混排，150 次打卡上传，零错乱 |
| G28 分析 HTTP p95 | 1,196.96 ms | 1,160.91 ms |
| G28 SQLite 原生内存峰值 | 8.53 MB | 8.53 MB |

[G27 用例](../server/tests/heavy/test_g27_mixed_concurrency.py)还覆盖强制关赛与轨迹上传竞争。
R1 记录包含 25 条正式赛轨迹、宽限期内补传和 10 次训练，数据库完整性检查为 ok。
这组结果描述给定混排流程，不能据此推算服务吞吐上限。

[G28 用例](../server/tests/heavy/test_g28_analysis_perf.py)对正式赛范围的分析接口计时。
输入为 3 人各 30,000 点，共 90,000 点。R1 在 Windows 11、Ryzen 7 7800X3D、
SQLite 3.53.1 环境下记录 gzip 载荷 766,580 B。
三次 HTTP 采样分别为 1,196.96、1,076.40、1,092.98 ms。

三次样本按该用例计算的 p95 取到最大值，门槛为低于 1,500 ms。
SQLite 原生峰值门槛为低于 64 MB，测量范围不含完整 Python 进程或浏览器内存。
这些历史测量也不覆盖手机网络延迟和浏览器绘制耗时。

## E 定位验证

定位验证需要区分输入来源和观察对象。可以按脚本注入一串已知位置，
再观察真机锁屏期间服务是否运行、文件是否封段、恢复后是否收到对应轨迹。

| 边界 | simDebug | release |
| --- | --- | --- |
| 应用 ID | com.orienteering.app.sim | com.orienteering.app |
| 输入 | 独立测试桥、模拟定位与媒体回放 | 正式输入路径，禁用模拟定位 |
| 通信 | 允许局域网明文调试 | 禁用明文 HTTP 和混合内容 |

[Gradle 配置](../client/android/app/build.gradle)为仿真构建添加包名后缀，
并将仪器测试目标设为 simDebug。[输入桥](../client/android/app/src/simDebug/java/com/orienteering/app/sim/SimInputBridge.java)
和[仿真清单](../client/android/app/src/simDebug/AndroidManifest.xml)位于专用源集。
[设备测试](../client/android/app/src/androidTest/java/com/orienteering/app/SimTrackServiceTest.java)
可检查分段发布、停录记录读写及缺少模拟定位授权时的行为。

正式验收还要审计实际 APK，检查测试桥、素材、附加权限、导出组件和调试入口。
按[验收指南](testing/v2-acceptance-guide.md)，两台不同真机各需锁屏 300 秒，
并验证 A → B → A 接管。每机窗口覆盖率和采样完整率均须至少 95%，
注入完整率至少 99%，最长缺失不超过 30 秒。

这些是验收要求。回放能观察设备上的服务、存储和上传行为，
不能证明户外卫星精度、物理镜头效果或续航表现。正式放行另需同候选、同批次证据。

## 三条源码阅读路线

1. **从定位回调到数据库**。从 [TrackRecorderService](../client/android/app/src/main/java/com/orienteering/app/TrackRecorderService.java)
   找到定位监听，再看 [TrackSegmentWriter](../client/android/app/src/main/java/com/orienteering/app/TrackSegmentWriter.java)
   的文件发布、[TrackUploadQueue](../client/src/mobile/race/trackUploadQueue.ts)
   的确认顺序，最后在 [upload_run_track](../server/app/api/tracks.py) 找同键重发分支。
2. **从关赛按钮到记录终态**。对照 [get_end_event_preview 与 end_event](../server/app/api/event_admin.py)
   的两次读取，查看 [write_transaction](../server/app/services/db_locking.py)
   如何排序写操作，再到 [apply_force_end](../server/app/domain/state.py) 核对处置条件。
3. **从像素到教练回放**。先看 [register_image_tracks](../server/app/services/image_registration.py)
   的降级分支，再跟 [build_event_analysis](../server/app/services/analysis.py)
   的两遍扫描，最后对照 [配准面板](../client/src/web/analysis/RegistrationPanel.tsx)
   和 [教练地图](../client/src/web/analysis/CoachAnalysisMap.tsx) 查看结果如何呈现。
