# Web 端战术指挥台升级与遥测增强设计方案

> 本文档分为两份独立设计方案：
> - **方案 A（纯前端视觉与骨架升级）**：不改后端契约与业务接口，升级配色 Token、Canvas 流动等高线背景、物理动效原语及悬浮顶栏骨架，并基于现有赛事数据构建指挥台视图。
> - **方案 B（实时遥测与数据增强）**：新增实时打卡动态流、配速/完赛率聚合统计，以及可选的选手端实时 GPS 位置上报与轨迹展示。

---

## 方案 A：Web 端视觉骨架与动效体系升级（基于现有数据）

### 1. 目标与边界
- **目标**：彻底消除“左栏右表”的后台模板感，建立“航空测绘 × 战术指挥台”的视觉辨识度，同时**严格隔离** Web 端 `.web-tactical` 与 App 端 `.mobile-outdoor` / `.mobile-night`，不破坏户外强光可读性与既有路由/测试锚点。
- **零后端改动原则**：本方案不修改 `server/` 下的任何模型、Schema 或接口，仅消费现有 `adminApi.ts` 返回的赛事列表、赛事详情、路线点位与离线包状态。

### 2. 视觉 Token 调整（`client/src/index.css` & `docs/DESIGN.md`）
将 `.web-tactical` 从“纯炭黑 + 高饱和荧光紫”调整为“冷青深板岩 + 赛场翡翠绿 + 玻璃拟态”，IOF 紫仅保留在路线/点位图形中：

| Token | 现值（v1.6） | 升级建议值 | 用途说明 |
| --- | --- | --- | --- |
| `--tactical-bg` | `#09090B` | `#061013`（渐变至 `#0A181D`） | 深邃冷青板岩底色，强化航空测绘感 |
| `--tactical-glass` | `rgba(17,19,24,.72)` | `rgba(11,25,30,.56)` | 半透明毛玻璃卡片底，透出背景流动等高线 |
| `--tactical-glass-strong` | `rgba(17,19,24,.88)` | `rgba(10,22,27,.78)` | 顶部悬浮玻璃导航条与弹窗容器 |
| `--tactical-border` | `rgba(255,255,255,.10)` | `rgba(148,226,213,.14)` | 冷青微光边框 + 顶部 `1px` 内高光 |
| `--tactical-border-strong` | `rgba(217,70,239,.36)` | `rgba(16,185,129,.45)` | 悬停/激活态改用翡翠绿微光边框 |
| `--tactical-accent` | `#D946EF` | `#10B981`（主交互） | 主按钮、导航激活、状态强调转翡翠绿 |
| `--tactical-accent-iof` | `#A626A4` | `#D946EF` / `#A626A4` | 仅用于赛道连线、检查点圆环、IOF 标签 |

### 3. 背景与动效原语升级（`client/src/web/ui/`）
1. **`TopoBeamsBackground.tsx`（Canvas 有机流动等高线）**
   - 替换现有的 3 组静态 `<ellipse>` 椭圆，改用轻量化 `<canvas>` + 多谐波高度场（Marching Squares 等值线提取）。
   - 控制帧率在 ~30fps，主等高线（每 3 级加深）使用 `rgba(16,185,129,0.22)`，次等高线使用 `rgba(148,226,213,0.09)`，并叠加斜向低亮度青绿雷达扫描带。
   - **无障碍与性能兜底**：侦听 `useReducedMotion()`，开启减少动态效果时仅绘制首帧静态等高线，停止 `requestAnimationFrame` 循环；`aria-hidden="true"` 且 `pointer-events: none`。
2. **`SpotlightCard.tsx`（物理浮动与玻璃拟态）**
   - 在现有光标径向聚光基础上，增加 `framer-motion` 悬停物理抬升（`y: -4`, `scale: 1.006`）与按下微缩回弹（`scale: 0.996`）。
   - 表面切换为 `backdrop-blur-lg` 半透明毛玻璃，悬停聚光颜色默认改为 `rgba(16, 185, 129, 0.14)`。
3. **新增轻量动效容器（`MotionGrid` / `AnimatedTabs`）**
   - 提供 Bento 网格与列表的 `staggerChildren` 错峰入场容器，以及基于 `layoutId` 的弹簧滑动胶囊指示器（`spring`, `stiffness: 380, damping: 30`）。

### 4. 布局骨架重构（`client/src/web/pages/AdminLayout.tsx` & 首页）
- **顶部悬浮玻璃导航条（取代左侧 220px 侧边栏）**：
  - 左侧：Compass 徽标 + `ORIENTEERING` 标识；
  - 中间：带弹簧滑动胶囊的导航切换（「赛事列表 / 指挥台」「历史赛事」「制图台」「新建赛事」）；
  - 右侧：在线状态脉冲 `StatusPulse`、背景流动开关（可选）、退出登录；
  - 保留既有路由常量 `WEB_ROUTES`（`client/src/web/routes.tsx`）与测试所需的 `aria-label` / `aria-current="page"` 语义。
- **Bento 非对称指挥台视图（`EventDetailPage.tsx` 或新首页聚合）**：
  - 左侧 8 列：当前赛事路线态势预览（基于已有检查点坐标/图片点位渲染 IOF 套印路线缩略图、比例尺与总长）；
  - 右侧 4 列：当前赛事关键进度与待处理事项入口（待核申诉数、离线包就绪状态、快速进入编辑/制图台）；
  - 底部 4×3 列 `MetricTile`：报名/参赛人数、检查点数、总距离、当前状态等已有字段，统一采用等宽数字 `tabular-nums`。

### 5. 页面覆盖分级与交互防踩坑细则（已确认口径）
- **第一档（骨架与布局重构）**：`AdminLayout.tsx`（顶部悬浮玻璃导航）、`EventListPage.tsx`（Bento 态势卡 + 悬浮玻璃列表与放大 `MiniRouteTopology`）、`EventDetailPage.tsx`（Bento 非对称两栏）。
- **第二档（自动继承 + 微调）**：`LoginPage.tsx`、`EventNewPage.tsx`、`HistoryPage.tsx`，自动复用新 `.web-tactical` Token 与背景原语，补齐毛玻璃表单表面与入场缓动。
- **第三档（制图工作区克制适配）**：`MapStudioPage.tsx` 与 `EventCoursePage.tsx` 仅同步工具栏与浮层毛玻璃质感，**画布工作时自动暂停背景流动等高线**，避免装饰等高线与真实地图等高线视觉冲突。
- **防误触与性能边界**：
  1. **能点才浮，填表不晃**：仅可点击/导航卡片开启 `translateY(-4px)` 抬升与聚光；包含表单输入的大卡片固定 `interactive={false}`。
  2. **Canvas 性能兜底**：流动等高线锁定 ~30fps、DPR 上限 `1.5`，保留顶栏手动开关与 `prefers-reduced-motion` 自动静止。
  3. **零契约与零测试破坏**：严格保留 `WEB_ROUTES` 与既有 `aria-*` / `role` 测试锚点。

### 6. 验证与回归重点
- 运行 `client` 单元测试与既有 Web E2E 测试，确保移除左侧边栏改为顶部悬浮导航后，所有路由跳转、登录态校验、无障碍标签及键盘焦点环正常工作。
- 人工抽检 `MapStudioPage.tsx` 等全屏制图工作区：确认悬浮顶栏不遮挡 Paper.js 画布操作。

---

## 方案 B：实时赛事遥测与指挥台数据增强（全栈功能扩展）

> [!NOTE]
> 本方案涉及新增后端聚合查询、状态统计或位置上报接口，需修改 `server/app/schemas.py`、`server/app/models.py`（若含定位）及前端 `schema.d.ts` 等共享契约，立项时须按项目规则申请共享契约专项授权。

### 1. 能力拆分（建议按复杂度分两期）

#### Phase B1：实时打卡动态流 & 赛事聚合指标（无需改造 App 定位）
利用选手端**现有的打卡、冲线、申诉提交记录**，在指挥台补齐“实时感”与统计维度：

1. **实时打卡遥测流（Live Feed）**
   - **后端新增接口**：`GET /api/admin/events/{event_id}/telemetry/feed?since=<cursor>&limit=20`（或合并进指挥台快照接口）。
   - **返回内容**：按时间倒序合并近期三类事件——① 检查点打卡（选手号牌、姓名、组别、点位号、用时）；② 完赛冲线；③ 新发起的补卡/申诉（状态标记为待裁决）。
   - **前端轮询策略**：Web 指挥台每 5–10 秒轻量轮询（页面不可见 `document.hidden` 时暂停），新到达条目通过 `framer-motion` `AnimatePresence` 从顶部平滑滑入。

2. **赛事聚合 KPI 接口**
   - **后端新增接口**：`GET /api/admin/events/{event_id}/telemetry/summary`
   - **计算指标**：
     - `active_runners` / `total_runners`：在途人数（已起跑未停表）与总人数、实时完赛率；
     - `fastest_pace_sec_per_km`：当前完赛或有效分段中的最快配速（`min/km`）及领先选手号牌；
     - `recent_10m_delta`：近 10 分钟新增打卡/完赛人次；
     - `pending_appeals_count`：待人工裁决申诉数。

#### Phase B2：选手实时 GPS 位置遥测（可选，独立立项）
仅当需要**在指挥台地图上看到在途选手圆点实时移动**时实施：

1. **选手端（App `client/src/mobile/`）**：
   - 在比赛进行中按固定间隔（如 15–30 秒）低功耗采集经纬度与精度，批量/静默上报至服务端；离线时本地缓存，恢复网络后补传（或仅保留最新位置点以节省带宽）。
   - 需在选手端增加隐私提示与电量/网络降级处理，避免干扰核心打卡流程。
2. **后端与地图叠加**：
   - 新增选手最新坐标表（或轻量内存/SQLite 快照表，仅存最近 N 条避免表膨胀）与上报接口 `POST /api/player/runs/{run_id}/telemetry`；
   - 指挥台接口返回各在途选手最新坐标与状态（正常/久未更新告警），前端在高德地图/矢量底图上叠加动态圆点与号牌标签。

---

## 推荐推进顺序

```mermaid
flowchart LR
    A["1. 方案 A（纯前端视觉与骨架升级）"] --> B["2. Phase B1（实时打卡流 + 配速聚合统计）"]
    B --> C["3. Phase B2（可选：App GPS 实时位置遥测）"]
```

1. **先落方案 A**：零后端风险，能立刻把你截图里的“流动等高线 + 毛玻璃 + 悬浮顶栏 + 物理浮动 + 已有数据 Bento 展示”变成正式可用的前端版本。
2. **再落 Phase B1**：只需新增两个只读聚合接口和轻量轮询，就能让右侧「实时打卡遥测」和底部「在途/最快配速/近 10 分钟趋势」真正动起来，性价比最高。
3. **最后评估 Phase B2**：因为涉及 App 后台定位权限、电量消耗和离线弱网容错，建议前两步跑通并真机验证后再决定是否投入。
