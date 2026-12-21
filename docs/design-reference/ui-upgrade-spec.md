# Orienteering 双端 UI 升级冻结设计参数表

> **用途**：作为 `UI-FOUNDATION-POLISH`、`UI-WEB-CANVAS-ENGINE`、`UI-WEB-MAPSTUDIO-POLISH`、`UI-MOBILE-POLISH-AND-MOTION` 四项任务的唯一视觉与交互施工依据。
> **原稿参考**：
> - 四页统一视觉与拖拽引擎：[ui-unified-suite-demo.html](ui-unified-suite-demo.html)
> - 控件微交互与双光学对比：[ui-polish-demo.html](ui-polish-demo.html)
> - 移动端双光学与轻量微互动：[ui-mobile-demo.html](ui-mobile-demo.html)
> - 审计基线与缺陷明细：[ui-audit-checklist.md](../testing/ui-audit-checklist.md)
>
> **冲突优先级**：`AGENTS.md` 安全/业务红线 > 本文冻结参数与 `docs/DESIGN.md` > 执行者个人偏好。严禁脱离原稿自创配色、重写业务布局或引入 WebGL 重依赖。

---

## 1. Web 全局统一四色 Token（`.web-tactical` 平滑升级）

| 语义角色 | CSS Token 建议 | 冻结值 | 使用边界 |
| :--- | :--- | :--- | :--- |
| 深曜石底色 | `--tactical-bg` / `--tactical-bg-end` | `#05090C` → `#0A1318` | 全站 160° 渐变背景 |
| 玻璃表面 | `--tactical-glass` / `--tactical-surface-2` | `rgba(11,20,25,0.76)` / `rgba(16,29,36,0.88)` | 卡片/面板，`backdrop-filter: blur(14px)` |
| 边框 | `--tactical-border` / `--tactical-border-strong` | `rgba(148,226,213,0.14)` / `rgba(16,185,129,0.48)` | 禁止用灰阶硬编码（如 `#71717a`）替代 |
| 主文字 / 次文字 | `--tactical-ink` / `--tactical-ink-muted` | `#F3F7F8` / `#8EA7AD` | 对比度均须 ≥ 4.5:1 |
| 翡翠主交互 | `--tactical-accent` / `--tactical-accent-hover` | `#10B981` / `#34D399` | 主按钮、激活态、头灯光锥、3D 山脊主线 |
| 国际橙（新增） | `--tactical-north` | `#FF5A1F` | 磁针北端、夜跑反光点标、3D 顶峰、待核时/待申诉提示 |
| IOF 套印紫 | `--tactical-accent-iof` | `#C026D3`（透视镜纸白内用 `#A626A4`） | 赛道连线、检查点圆环、X-Ray 镜环 |
| X-Ray 纸白底（新增） | `--tactical-xray-bg` | `#F4F1EA` | **仅限** X-Ray 透视镜裁剪内部使用 |

---

## 2. 微交互与共享控件冻结参数（参考 `ui-polish-demo.html`）

- **按钮按压**：`:active:not(:disabled)` 统一 `transform: scale(0.96)`，`150ms ease-out`；`:hover` 包裹在 `@media (hover: hover)` 内。
- **弹窗节奏**：入场 `250ms ease-out`（`scale(0.98) translateY(8px) → 1/0`）；退场 `150ms ease-out`；滚动容器加 `overscroll-behavior: contain`。
- **图标状态切换**：`scale 0.25 → 1`、`opacity 0 → 1`、`blur 4px → 0`，`300ms cubic-bezier(0.2, 0, 0, 1)`。
- **表单校验态（防抖动）**：`[aria-invalid="true"]` 禁止把 `border-width` 从 `1px` 改成 `2px`，统一保持 `1px` 并使用 `box-shadow: inset 0 0 0 1px var(--ui-danger)`。
- **清理遗留缺陷**：删除 `shared/ui/ui.css` 中的旧品红兜底 `#e879f9` 与硬编码灰阶 `#71717a / #1f2530 / #0f1217`。
- **严禁改动**：`HoldButton` 3 秒长按直接执行、取消条件与无障碍倒计时播报规则保持不变。

---

## 3. Web 统一交互背景引擎参数（`TacticalCanvasField`）

基于现有 `TopoBeamsBackground` 升级，保留并复用顶栏「背景流动」开关与 `prefers-reduced-motion: reduce` 静默机制。

### 3.1 通用安全边界
- 使用纯 2D Canvas（零 WebGL/Three.js 依赖），`DPR = Math.min(window.devicePixelRatio || 1, 1.5)`，`pointer-events: none`、`aria-hidden="true"`。
- 指针监听挂在容器/窗口并**自动跳过**交互控件与画布：`e.target.closest('button, input, textarea, select, a, label, [role="dialog"], [data-no-canvas-drag]')`。高德地图容器、图片制图画布外层必须标注 `data-no-canvas-drag`。
- 暂停或 `prefers-reduced-motion: reduce` 时停在静态首帧，不启动 `requestAnimationFrame` 循环。

### 3.2 四种变体与页面映射

| `variant` | 对应页面 | 关键冻结参数（对齐 `ui-unified-suite-demo.html`） |
| :--- | :--- | :--- |
| `nighto`（夜跑头灯探照） | `LoginPage`、`JoinFallbackNotice` | 光锥半径默认 `220px` / 拖拽 `320px`；18 行地形线；反光点标 `#FF5A1F`；拖拽虚线测距，松手翡翠航点脉冲 |
| `terrain3d`（3D 地形沙盘） | `EventListPage`、`HistoryPage` | `26×18` 网格；默认偏航 `0.55rad` / 俯角 `0.62rad`；指针半径 `185px` 抬升地形；拖拽旋转（俯角限 `0.35–1.0`）；点击激发海拔冲击波 |
| `compass`（百枚罗盘磁针） | `EventDetailPage`、`AthletesPage`、`EventNewPage` | 网格间距 `44px`、针长 `12px`；影响半径默认 `200px` / 拖拽 `310px`；北端 `#FF5A1F`、南端 `rgba(148,226,213,0.12–0.37)`；拖拽产生磁旋涡 |
| `xray`（液态 X-Ray 透视镜） | `CoachAnalysisPage`、`AthleteRecordDetailPage`、`EventCoursePage` | 镜片半径默认 `110px` / 拖拽 `230px`；48 段液态边缘微颤；内部 `#F4F1EA` 纸白底 + 棕褐等高线 + `#A626A4` 路线与点位；仅作用于页面外围背景 |
| 保持静默（不挂载 Canvas） | `MapStudioPage` | 保留专业制图手势纯净，只做 SVG `aria-hidden` 与 `studio.css` 清理 |

---

## 4. Mobile 端升级边界（户外高对比与省电优先）

- **不加常驻背景粒子**；赛中页（`RacePage`、`TrainingRunPage`、`CompassFullscreen`、`UploadPage`、`admin/*`）保持零耗电纯净与 3 秒 `HoldButton` 规范不变。
- **必做缺陷修复**：
  1. `mobile-theme.css:145`：`var(--mobile-muted)` 修正为 `var(--mobile-ink-muted)`。
  2. `mobile-theme.css:249-282`：`mobile-scan-sweep`（`top` 动画）与 `mobile-hold-scan`（`background-position` 动画）改为纯 GPU `transform` 合成。
  3. `mobile/routes.tsx:365-414`：`PendingCleanupRetryScreen`、`MobileBootScreen` 移除硬编码 `text-slate-900` / `bg-slate-900` / `text-slate-500`，改用 `.mobile-outdoor` / `.mobile-night` 语义 Token，确保 OLED 纯黑底高对比。
- **轻量仪式感微互动**（仅非赛中页）：`JoinPage`、`AthleteHubPage`、`ResultPage` 战绩海报卡（`.mobile-topo-banner` / `.mobile-poster`）可叠加 ≤30fps 的触控等高线/磁针微动（仅前台可见时运行，严格服从 `prefers-reduced-motion`）。

---

## 5. 统一禁止项（Red Lines）

1. 禁止引入第五种主强调色或推翻现有 `.web-tactical` / `.mobile-outdoor` / `.mobile-night` 隔离架构。
2. 禁止在业务组件中新增 `transition: all` 或动画化 `width / height / top / left`。
3. 禁止改动后端接口、路由路径、表单 `id`/`label` 或 `data-testid`。
4. 禁止在任务 worktree 内提交临时截图、数据库或 `.app_secret_key`。

---

## 6. 独立检验必查项

1. **静态门禁**：对任务改动路径运行 `node .agents/skills/hallmark/scripts/sloplint.mjs <path> --scope app --tier floor`，确认无新增 `10a`（`transition: all` / `top/left` 动画）、`33`（缺失 `aria-hidden`）、`39a`（边框抖动）或遗留 `#e879f9`。
2. **渲染对照**：在隔离环境截取桌面 `1440×900` 与手机 `390×844`（户外 + 夜跑双模式），与 [ui-unified-suite-demo.html](ui-unified-suite-demo.html) / [ui-polish-demo.html](ui-polish-demo.html) 核对配色、透视镜反差、触控不冲突。
3. **静默兜底验证**：确认开启 `prefers-reduced-motion: reduce` 或点击顶栏「背景流动」暂停后，所有动效立即静止。
