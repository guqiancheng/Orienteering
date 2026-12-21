# Web 战术界面卡片透明度两档方案设计规范

> **状态**：负责人已裁决采用本两档方案（`xray` 选方案一 + 单独设定透明度/模糊度），待主控台派发单任务实现。
> **配套交互 Demo**：
> - [web-glass-xray-demo.html](./web-glass-xray-demo.html)（`xray` 方案一 / 方案二 / 当前效果对比）
> - [web-glass-variants-demo.html](./web-glass-variants-demo.html)（`compass` / `terrain3d` / `nighto` / `xray` 四背景局部透明度对比）

---

## 一、背景与问题定位

当前 Web 端 `.web-tactical` 主题存在两个叠加问题，导致背景画布（尤其 `xray` 纸质等高线透视镜）被严重遮挡且卡片层次不统一：

1. **外层玻璃卡太实且模糊过重**：`.tac-spotlight` 使用 `--tactical-glass: rgba(11, 20, 25, 0.76)` + `backdrop-filter: blur(14px)`（见 `client/src/index.css`、`client/src/web/ui/web-ui.css`），背景线条/等高线被糊成灰块。
2. **指标卡完全不透明**：`.tac-metric`（`MetricTile`）使用实色 `var(--tactical-surface, #0b1419)`，与半透明的 `SpotlightCard` 形成“黑胶带补丁”反差。

---

## 二、设计理论依据（WCAG 2.2 最坏情况对比度）

以卡片底色 `#0b1419`、主文字 `#f3f7f8`、X-Ray 纸底 `#f4f1ea` 计算叠加后的最坏情况对比度：

| 卡片透明度 `α` | 透出 `#f4f1ea` 纸底后实际底色 | 主文字 `#f3f7f8` 对比度 | WCAG AA（正文 ≥ 4.5:1） |
| --- | --- | --- | --- |
| `0.30` | `#aeafab`（浅灰） | ≈ `2.0 : 1`（辅助字 ≈ `1.1 : 1`） | ❌ 几乎不可读 |
| `0.52` | `#7e8383`（中灰） | ≈ `3.9 : 1` | ⚠️ 仅大字勉强过线 |
| **`0.62`** | **`#646868`（深灰）** | **≈ `5.3 : 1`** | ✅ **正文安全** |
| `0.76`（当前） | `#43494b`（炭灰） | ≈ `8.5 : 1` | ✅ 稳定但遮挡强 |

结论：**不能全站一刀切 `0.30` + `blur 3px`**；按背景亮度分为两档即可兼顾通透感与可读性。

---

## 三、正式定稿参数（两档方案）

### 1. 暗底档（默认：`compass` / `terrain3d` / `nighto`）
- **卡片底色**：`--tactical-glass: rgba(11, 20, 25, 0.30)`（若验收发现局部网格线条偏吵，可微调至 `0.34–0.38`，不超过 `0.40`）
- **模糊半径**：`--tactical-glass-blur: 3px`
- **指标卡 `.tac-metric`**：与 `.tac-spotlight` 统一改为 `var(--tactical-glass)` + `backdrop-filter: blur(var(--tactical-glass-blur))`（去掉实色 `#0b1419`）
- **涉及页面**：
  - `compass`：`AthletesPage.tsx`、`EventDetailPage.tsx`、`EventNewPage.tsx`
  - `terrain3d`（默认）：`EventListPage.tsx`、`HistoryPage.tsx`、`AthleteHistoryPage.tsx`、`routes.tsx`
  - `nighto`：`LoginPage.tsx`、`routes.tsx`（**注意**：登录主卡片仍走高保护档，见下节）

### 2. 亮块档（`xray` 专用，采用方案一）
- **保留原有 `TacticalCanvasField` 的 `xray` 画布风格**：不改 `loupeR: 110`、硬切洋红描边与 `#f4f1ea` 纸质等高线（负责人已明确选定**方案一**）。
- **卡片底色**：`rgba(11, 20, 25, 0.58)` ~ `rgba(11, 20, 25, 0.62)`（默认推荐 **`0.60`** 或 **`0.62`**）
- **模糊半径**：**`5px`**（压低高频等高线干扰，同时保持轮廓可见）
- **指标卡 `.tac-metric`**：同步使用该档玻璃变量，不再用实色 `#0b1419`。
- **涉及页面**：
  - `AthleteRecordDetailPage.tsx`（单场复盘）
  - `CoachAnalysisPage.tsx`（教练分析台）
  - `EventCoursePage.tsx`（路线规划 / 制图台入口）

### 3. 高对比度保护区（不受透明化下调影响）
以下区域维持 `--tactical-glass-strong`（建议 `rgba(10, 22, 27, 0.78~0.84)` + `blur(12px~16px)`）或原有实色保护：
- 顶部导航栏 `.tac-admin-header`
- 登录页表单卡片（`LoginPage.tsx`）
- 表单输入框 / 下拉框 / 弹窗 / 警告条
- 地图底图容器与高密度表格区域（如需要可保持不透）

---

## 四、建议改动范围（最小改动，单任务闭环）

1. `client/src/index.css`
   - 在 `.web-tactical` 新增 `--tactical-glass-blur: 3px`；
   - 将 `--tactical-glass` 调整为暗底档默认值 `rgba(11, 20, 25, 0.30)`；
   - 保留 `--tactical-glass-strong`（保护导航栏、弹窗与登录框）。
2. `client/src/web/ui/web-ui.css`
   - `.tac-spotlight`：`backdrop-filter: blur(var(--tactical-glass-blur, 3px))`；
   - `.tac-metric`：背景改为 `linear-gradient(180deg, rgba(255, 255, 255, 0.03), transparent 55%), var(--tactical-glass, rgba(11, 20, 25, 0.30))`，补 `backdrop-filter: blur(var(--tactical-glass-blur, 3px))`；
   - 新增 `.web-tactical[data-bg-variant="xray"]` 覆盖：
     - `--tactical-glass: rgba(11, 20, 25, 0.60);`（或 `0.62`）
     - `--tactical-glass-blur: 5px;`
3. `client/src/web/pages/AdminLayout.tsx`
   - 在根容器 `.web-tactical` 上添加 `data-bg-variant={backgroundVariant}`。
4. `client/src/web/pages/EventCoursePage.tsx`
   - 如外层容器使用 `.web-tactical` 且直接渲染 `TacticalCanvasField variant="xray"`，同步补 `data-bg-variant="xray"`。
5. `client/src/web/pages/LoginPage.tsx`（核查项）
   - 确认登录主卡片使用 `--tactical-glass-strong`（而非降到 `0.30` 的 `--tactical-glass`），保障账号/密码输入聚焦度。

> **禁改项**：不修改 `TacticalCanvasField.tsx` 的 `xray` 绘制逻辑、不改 `App` 移动端 `.mobile-outdoor` / `.mobile-night` 主题、不改共享接口契约。

---

## 五、轻量验证与验收标准

1. 运行前端类型检查与构建（或相关单测）：
   - `cd client && pnpm run build`（或 `npx tsc --noEmit`）通过，无 CSS/TS 报错。
2. 截图对比验证（暗底页 1 张 + `xray` 页 1 张）：
   - **`xray` 页（如单场复盘 `AthleteRecordDetailPage`）**：纸质等高线白块扫过 `SpotlightCard` 与 `MetricTile` 时，能自然透出轮廓，且**主文字清晰可读、无“黑胶带实色块”断层**；
   - **暗底页（如赛事列表 `terrain3d` / 队员管理 `compass`）**：卡片呈轻盈半透（`0.30 / 3px`），背后网格/罗盘针清晰浮现；
   - **登录页 / 顶部导航栏 / 输入框**：仍保持高对比度与稳固底色。
3. 核对 `TacticalCanvasField.tsx` 无非预期修改；工作树 clean 并按规范提交中文三段式 commit。
