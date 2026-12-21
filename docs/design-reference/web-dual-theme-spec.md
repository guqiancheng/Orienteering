# Web 双主题与统一玻璃层交互规范（冻结版）

- **制定日期**：2026-12-21
- **对应交互原稿**：[web-dual-theme-demo.html](./web-dual-theme-demo.html)
- **负责人拍板口径**：
  1. **白色主题**：选用 **瑞士图纸白**（`light` / `[data-web-theme="light"]`）
  2. **默认主题**：保持 **暗色绿色**（`dark` / 默认 `.web-tactical`）
  3. **统一玻璃透明范围**：所有外层页面面板、列表主卡、制图右侧点位面板与内层子卡均走玻璃层；仅**顶栏（`.tac-admin-header`）、输入框/下拉框、弹窗（Dialog）**保留高对比实底保护
  4. **卡片浮动分级**：**小卡片**（`.tac-metric` KPI 小卡、赛事列表卡、点位绑定子卡等）悬停轻微上浮 `translateY(-2px)` + 柔光投影 + 顶部色条微伸；**大容器面板**悬停仅提亮边框，不上浮

---

## 1. 双主题语义 Token 对照（`client/src/index.css`）

> 严格隔离：仅作用于 `.web-tactical`，严禁修改移动端 `.mobile-outdoor` / `.mobile-night` 变量。

| Token | 暗色绿色（默认 `dark`） | 瑞士图纸白（`light`） | 说明 |
| --- | --- | --- | --- |
| `color-scheme` | `dark` | `light` | 浏览器原生表单/滚动条配色 |
| `--tactical-bg` | `#05090c` | `#f7f7f4` | 画布底色起点 |
| `--tactical-bg-end` | `#0a1318` | `#ecece6` | 画布底色终点 |
| `--tactical-glass` | `rgba(11, 20, 25, 0.32)` | `rgba(255, 255, 255, 0.30)` | 一级面板/卡片玻璃底 |
| `--tactical-glass-nested` | `rgba(16, 29, 36, 0.26)` | `rgba(255, 255, 255, 0.22)` | 卡片内嵌套子卡玻璃底 |
| `--tactical-glass-blur` | `3px` | `3px` | 统一低模糊保证通透动效 |
| `--tactical-glass-strong` | `rgba(10, 22, 27, 0.86)` | `rgba(252, 252, 250, 0.90)` | 顶栏、弹窗、登录主卡高对比保护 |
| `--tactical-control-bg` | `rgba(9, 18, 23, 0.90)` | `rgba(255, 255, 255, 0.96)` | 输入框/下拉框高对比实底保护 |
| `--tactical-surface` | `#0b1419` | `#ffffff` | 仅作无玻璃兜底/图表背景 |
| `--tactical-surface-2` | `rgba(16, 29, 36, 0.88)` | `rgba(244, 244, 240, 0.92)` | 控件悬停/徽章弱底 |
| `--tactical-border` | `rgba(148, 226, 213, 0.16)` | `rgba(24, 24, 27, 0.15)` | 常规卡片边框 |
| `--tactical-border-strong` | `rgba(16, 185, 129, 0.56)` | `rgba(255, 77, 0, 0.62)` | 悬停/激活边框 |
| `--tactical-highlight` | `rgba(181, 242, 228, 0.16)` | `rgba(255, 255, 255, 0.85)` | 顶部 1px 内高光 |
| `--tactical-ink` | `#f3f7f8` | `#141416` | 主文字 |
| `--tactical-ink-muted` | `#93acb2` | `#525258` | 辅助文字 |
| `--tactical-accent` | `#10b981` | `#e64800` | 主强调色（翡翠 / 瑞士信号橙） |
| `--tactical-accent-hover` | `#34d399` | `#ff5a14` | 主按钮悬停 |
| `--tactical-accent-soft` | `rgba(16, 185, 129, 0.14)` | `rgba(255, 77, 0, 0.11)` | 激活胶囊/标签弱底 |
| `--tactical-on-accent` | `#04130d` | `#ffffff` | 主按钮文字 |
| `--tactical-north` | `#ff5a1f` | `#ff4d00` | 北针语义色 |
| `--tactical-accent-iof` | `#c026d3` | `#a626a4` | IOF 套印紫 |
| `--tactical-amber` | `#f59e0b` | `#b45309` | 警告/草稿色 |
| `--tactical-iof-ground` | `#03090b` | `rgba(238, 238, 233, 0.50)` | 迷你路线拓扑 SVG 底 |

### X-Ray 亮块页保护覆盖
- `.web-tactical[data-bg-variant="xray"]`（暗色默认）：`--tactical-glass: rgba(11, 20, 25, 0.62)`、`--tactical-glass-nested: rgba(16, 29, 36, 0.52)`、`--tactical-glass-blur: 5px`。
- `.web-tactical[data-web-theme="light"][data-bg-variant="xray"]`（瑞士图纸白 + **赤霞红图**）：已改为亮底柔和光圈（无黑块），卡片维持通透 `--tactical-glass: rgba(255, 255, 255, 0.34)`、`--tactical-glass-nested: rgba(255, 255, 255, 0.26)`、`--tactical-glass-blur: 3px`。

---

## 2. 玻璃层收敛与卡片浮动规则

1. **共享 `<Card>`（`client/src/shared/ui/ui.css`）**：
   - Web `.web-tactical` 下 `--ui-surface` 改为 `var(--tactical-glass)`（并补 `backdrop-filter: blur(var(--tactical-glass-blur))`），不再写死实色 `#0b1419`。
   - `--ui-input-surface` 改为 `var(--tactical-control-bg)`；`--ui-dialog-surface` 维持 `var(--tactical-glass-strong)`。
2. **清理实色面板残余（116 处 `bg-tactical-surface` / `bg-tactical-surface-2`）**：
   - 外层面板/卡片改为统一玻璃层（`bg-tactical-glass` / `tac-glass` + `backdrop-blur`）；
   - 卡片内嵌子卡（如制图右侧点位绑定卡、赛事列表小卡）改为 `var(--tactical-glass-nested)`；
   - 输入框/下拉框/`<select>`/强提示条保持 `var(--tactical-control-bg)` 或高对比语义底。
3. **小卡片上浮（`client/src/web/ui/web-ui.css`）**：
   - `.tac-metric`：补 `transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1), border-color 180ms ease, box-shadow 180ms ease`；`@media (hover: hover)` 下悬停 `transform: translateY(-2px)`、边框提亮为 `--tactical-border-strong`、顶部色条 `width: 28px -> 44px` 并增强柔光。
   - `.tac-spotlight--interactive:hover`：同步增加 `transform: translateY(-2px)`。
   - 新增可复用 `.tac-float-card` 供赛事小卡、点位绑定子卡等小卡片复用上浮手感；大容器（整页外层面板）仅提亮边框，不上浮。
   - `@media (prefers-reduced-motion: reduce)` 下禁用 `transform` 上浮与 `transition`。

---

## 3. `TacticalCanvasField` 瑞士图纸白适配 & 顶栏切换

- **持久化键名**：`localStorage` 键 `orienteering.web-theme`（取值 `'dark' | 'light'`，默认 `'dark'`）。
- **DOM 属性**：在 `.web-tactical` 根节点（`AdminLayout`、`LoginPage`、兜底屏）同步 `data-web-theme={theme}`。
- **顶栏切换控件**：在 `AdminLayout` 顶部悬浮导航栏控制区新增「暗色 / 图纸白」切换按钮（沿用 `.tac-header-control` 样式与 `aria-pressed` 语义）。
- **Canvas 变体在 `light` 模式下的配色**：
  - `compass`：北针 `#ff4d00`，尾针 `rgba(24, 24, 27, 0.26)`，基础透明度 `0.36` 保证通透感。
  - `terrain3d`：网格线 `rgba(24, 24, 27, 0.20)`，线宽 `1.15`。
  - `nighto`：网格 `rgba(24, 24, 27, 0.09)`，探照光晕 `rgba(255, 77, 0, 0.20)`，准星 `#ff4d00`。
  - `xray`：亮色模式下**禁用黑色反色块**，采用负责人选定的 **赤霞红图** 亮底原生显影：
    - 镜内径向渐变光圈：中心 `rgba(253, 226, 222, 0.78)` 渐隐至边缘 `rgba(253, 226, 222, 0.28)`（`r = 120px`，按住拖拽 `220px`）
    - 等高线：`rgba(176, 46, 36, 0.34)`，线宽 `1.25`
    - 路线与打卡点圈：`#d92d20`，线宽 `2.6`
    - 取景环与中心十字细刻度：`rgba(217, 45, 32, 0.52)`，环线宽 `1.6`
