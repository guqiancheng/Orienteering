# Orienteering 双端 UI 审计清单

> [!NOTE]
> **归档说明（2026-12-30 Harness 审计）**：v2.1 双端 UI 精修与 2.3 节 6 项缺陷已随 `v2.1.0` 合入发布；为降低仓库体积与上下文开销，原 `.agents/skills/` 下的 12 个一次性外部 UI 技能（`ui-ux-pro-max`、`hallmark`、`better-*`、`interface-review`、`viewport-audit`）已移除。本文保留为历史审计基线与分层核查参考，现行视觉与交互规范以 [docs/DESIGN.md](../DESIGN.md) 和 [client/src/index.css](../../client/src/index.css) 为准。
>
> **唯一视觉契约**：[docs/DESIGN.md](../DESIGN.md) 与 [client/src/index.css](../../client/src/index.css)（`.web-tactical` / `.mobile-outdoor` / `.mobile-night`）。任何审计或修复都不得覆盖三套隔离光学 Token，也不得引入无关的营销页主题抽卡。

---

## 1. 技能组合与职责分工

所有技能均位于 `.agents/skills/`：

| 技能 | 来源与版本快照 | 在本项目中的职责 |
| :--- | :--- | :--- |
| `ui-ux-pro-max` | 既有安装（保留不变） | 新页面/新模块的通用 UX 与组件规范底座 |
| `better-interface` | `jakubkrehel/skills` @ `2c72762` | 单页/整流程综合评审入口，输出分级报告 |
| `better-ui` | `jakubkrehel/skills` @ `2c72762` | 圆角嵌套、光学对齐、边框、阴影与图标状态 |
| `better-motion` | `jakubkrehel/skills` @ `2c72762` | 动效时长、曲线、Framer Motion 与合成属性性能 |
| `better-typography` | `jakubkrehel/skills` @ `2c72762` | 字阶、行高、等宽数字 `tabular-nums`、截断换行 |
| `better-colors` | `jakubkrehel/skills` @ `2c72762` | Token 一致性、半透明背景对比度、暗/亮双模式校验 |
| `better-accessibility` | `jakubkrehel/skills` @ `2c72762` | WCAG 2.2 语义、键盘可达、焦点环、ARIA 与表单错误 |
| `better-layout` | `jakubkrehel/skills` @ `2c72762` | 信息分组、窄屏/横屏适配、`min-width: 0` 与防溢出 |
| `better-writing` | `jakubkrehel/skills` @ `2c72762` | 按钮/错误/空态/危险确认文案清晰度与可恢复引导 |
| `interface-review` | `jakubkrehel/skills` @ `2c72762` | 针对分支 / diff 做 UI 回归专项评审 |
| `viewport-audit` | `jakubkrehel/skills` @ `2c72762` | 手机到桌面多宽度断层巡检 |
| `hallmark` | `Nutlope/hallmark` @ `04977e1`（精简只读版，已剔除 `themes/*.jpg` 与 `scripts/fixtures/`） | **仅用于 `audit` 巡检**（`sloplint.mjs` 静态/渲染扫描）；禁用 Greenfield 主题替换 |

---

## 2. Hallmark 只读基线与规则豁免口径

### 2.1 当前静态扫描基线（Floor 级）

执行命令（只读、不改仓库文件）：

```powershell
node .agents/skills/hallmark/scripts/sloplint.mjs client/src/web --scope app --tier floor --json
node .agents/skills/hallmark/scripts/sloplint.mjs client/src/mobile --scope app --tier floor --json
node .agents/skills/hallmark/scripts/sloplint.mjs client/src/shared/ui --scope component --tier floor --json
```

| 范围 | 命中总数 | 主要规则分布 |
| :--- | :---: | :--- |
| `client/src/web` | 186 | `48`(138)、`33`(20)、`67`(12)、`63`(5)、`19`(3)、`20`(3)、`39a`(2)、`54`(2)、`10a`(1) |
| `client/src/mobile` | 73 | `48`(40)、`67`(19)、`54`(7)、`10a`(3)、`63`(2)、`20`(1)、`7a`(1) |
| `client/src/shared/ui` | 32 | `48`(30)、`39a`(1)、`20`(1) |

### 2.2 本项目需豁免/区分对待的 Hallmark 规则

- **Gate `20`（Hallmark CSS Stamp）**：本项目未采用 Hallmark 生成流程，无需补 stamp，直接忽略。
- **Gate `48`（Token 块外硬编码色值）**：
  - `.web-tactical` / `.mobile-outdoor` / `.mobile-night` 定义块本身以及 `ui.css` 的 `:root` 兜底值可保留；
  - 其余业务 CSS（尤其是 `studio.css`、`mobile-theme.css`、`routes.tsx`）的硬编码颜色须逐项核查是否破坏双光学模式或遗留旧色板。
- **Gate `54` / `67`（大写追踪标签）**：品牌标识词（如顶栏 `ORIENTEERING`）可保留；普通区块眉标（eyebrow）与中文旁英文小标签须评估去噪。
- **Gate `58` / `69`（营销页字数预算）**：不适用于工具型后台、制图台与赛事表单。
- **Gate `63`（中点拼接/状态圆点）**：`StatusPulse` 为 `docs/DESIGN.md` 明确定义的带文字可见标签状态原语，不按“纯装饰圆点”打回。

### 2.3 规划期已核实的优先真实缺陷（首批可直接排期）

1. **`client/src/mobile/pages/mobile-theme.css:145`（未定义变量）**：`.mobile-code-cell[data-filled='false']` 引用了不存在的 `var(--mobile-muted)`（实际 Token 为 `--mobile-ink-muted`），导致空赛事码格退化为继承色加 `opacity: 0.55`。
2. **`client/src/shared/ui/ui.css:77,81,89,90`（旧色板残留与硬编码）**：`.web-tactical` 下 `--ui-primary-hover` 兜底值仍为旧版品红 `#e879f9`；`--ui-border` / `--ui-secondary-hover` / `--ui-input-surface` 硬编码为灰阶 `#71717a` / `#1f2530` / `#0f1217`，偏离冷青战术 Token。
3. **`client/src/shared/ui/ui.css:39`（校验态边框抖动，Gate `39a`）**：`input:where(.ui-input[aria-invalid=true])` 将边框从 `1px` 改为 `2px`，触发表单高度/文字微跳；可改用 `outline` / `box-shadow: inset` 保持尺寸稳定。
4. **`client/src/mobile/pages/mobile-theme.css:249-262`（非合成属性动画，Gate `10a`）**：`@keyframes mobile-scan-sweep` 动画化 `top: 14% -> 84%`，`mobile-hold-scan` 动画化 `background-position`；建议改为 `transform: translateY(...)` / `translateX(...)` 以降低低端户外 Android 机掉帧与耗电。
5. **`client/src/mobile/routes.tsx:365-414`（兜底屏硬编码浅色）**：`PendingCleanupRetryScreen` 与 `MobileBootScreen` 使用 `text-slate-900` / `bg-slate-900` / `text-slate-500` / `text-[#A22D25]`，在 `.mobile-night`（纯黑 OLED）下存在低对比度风险。
6. **`client/src/web/map-studio/studio.css:236-238,291` & `MapStudioPage.tsx:612` 起**：`studio.css` 存在 `transition: all 0.12s;`、旧紫焦点投影 `rgba(217, 70, 239, 0.25)` 与大量硬编码色值（77 处）；`MapStudioPage.tsx` 至少 20 个内联装饰 `<svg>` 缺少 `aria-hidden="true"`。

---

## 3. 分层审计清单

### Part A：Web 管理 / 教练复盘 / 制图台（`.web-tactical`）

适用页面：`AdminLayout`、`LoginPage`、`EventListPage`、`EventNewPage`、`EventDetailPage`、`EventCoursePage`、`ImageCourseEditor`、`CoachAnalysisPage`、`AthleteHistoryPage`、`AthleteRecordDetailPage`、`MapStudioPage`、`JoinFallbackNotice`。

- [ ] **A1 光学对比与玻璃可读性**（`better-colors`）
  - 检查 `bg-tactical-glass` / `bg-tactical-glass-strong` 叠加在 `TopoBeamsBackground` 等高线扫光上时，正文与次要文字（`--tactical-ink-muted`）实际对比度是否稳定 ≥ 4.5:1。
  - 核对 IOF 路线紫 `#A626A4` 仅在低亮度底面（`--tactical-iof-ground`）上呈现，图形对比度 ≥ 3:1；未误作普通文本色。
  - 清理 `shared/ui/ui.css` 与 `studio.css` 中的旧品红/无关灰阶硬编码，统一回收到 `--tactical-*`。
- [ ] **A2 顶栏与导航热区/窄屏收敛**（`better-layout` + `viewport-audit`）
  - 在 `1920`、`1440`、`1280`、`1024`、`768`、`390` 宽度验证 `AdminLayout` 悬浮顶栏：导航换行是否整洁、无横向溢出（`min-width: 0`）。
  - 核查 `.tac-header-control` 与 `.tac-tabs__link` 的 `min-height: 44px` 与 `docs/DESIGN.md`“Web 同样沿用 48×48 CSS px”是否存在口径差异（确认统一为 48 px 或书面修订规范）。
  - `AnimatedTabs` 胶囊切换与 `aria-current="page"` 同步，焦点环可见且不被 `overflow: hidden` 裁切。
- [ ] **A3 数据密度、排版与等宽数字**（`better-typography`）
  - 所有计时、配速、距离、排名、赛事码均启用 `tabular-nums`，数值与单位不发生孤立断行。
  - 评估 `EventCoursePage.tsx:125`、`web/routes.tsx:77` 及 `.tac-metric__label` 中的大写/字间距标签，去除无意义眉标。
  - 核对 `SegmentReplayPanel.tsx`、`AthleteRecordDetailPage.tsx` 的中点拼接信息串（Gate `63`），改为清晰的独立标签或间隔布局。
- [ ] **A4 教练复盘与双底图交互**（`better-interface` + `better-writing`）
  - 验证 `IMAGE` / 高德 / 纯轨迹画布三种切换态与 `DEGRADED` 配准退化提示文案清晰、不误导。
  - 配速色阶（`#10b981` / `#f59e0b` / `#ef4444` / 缺省 `#a626aa`）与图例文字同时出现，不单靠颜色传递含义。
  - 按需加载回放面板切换轨迹后状态重置清晰，无“仍显示旧轨迹进度”错觉。
- [ ] **A5 Web-OCAD 制图工作台（`MapStudioPage`）**（`better-accessibility` + `better-motion` + `hallmark`）
  - 逐一补全 20 处内联装饰 `<svg>` 的 `aria-hidden="true"`（或评估迁回 `lucide-react`）；独立图标按钮补齐 `aria-label` 与 `title`。
  - 移除 `studio.css:291` 的 `transition: all`，聚焦态统一改为可见 `outline`（`:focus-visible`）并使用 `--tactical-focus`。
  - 分段距离样式表单与工具栏在窄视口下可滚动或折行，无遮挡。
- [ ] **A6 动效与减弱动态效果**（`better-motion` + `better-accessibility`）
  - `TopoBeamsBackground` 在 `prefers-reduced-motion: reduce` 与手动暂停开关下均停在静态首帧；`MotionGrid` / `SpotlightCard` 不延迟关键数据呈现。
  - 卡片悬停抬升与聚光仅在可交互卡启用；表单与画布容器均传 `interactive={false}`。

---

### Part B：Mobile 参赛 / 户外码表 / 指北针（`.mobile-outdoor` & `.mobile-night`）

适用页面：`MobileBootScreen` / `PendingCleanupRetryScreen`、`JoinPage`、`AthleteLoginPage`、`AthleteHubPage`、`LobbyPage`、`RacePage`（含 `CompassCard` / `CompassFullscreen`）、`UploadPage`、`ResultPage`、`SettingsPage`、`Training*`、`admin/*`。

- [ ] **B1 双光学模式隔离与兜底屏**（`better-colors`）
  - 在 `.mobile-outdoor`（强光浅底）与 `.mobile-night`（OLED 纯黑）下分别检查全部页面，确认无 `.web-tactical` 类混入，无纯黑底暗字/白闪。
  - 重点修复 `mobile/routes.tsx` 的启动页/清理失败重试页硬编码浅色类，以及 `mobile-theme.css:145` 的 `var(--mobile-muted)` 拼写错误。
  - 检查 `.mobile-outdoor` 下 `MobilePlaceholder` 与 `admin/*` 看板 3×2 指标卡的次要文字对比度（≥ 4.5:1）。
- [ ] **B2 户外单手触控与安全区**（`better-layout` + `viewport-audit`）
  - 在 `320×568`、`360×800`、`390×844` 及横屏下检查主操作按钮与底部操作区：触控目标 ≥ 48×48 CSS px，相邻间距 ≥ 8 px，避开刘海/手势栏安全区。
  - 检查 6 格赛事码输入在 320px 窄屏与系统大字号（125%/150%）下无裁切，且 `<input>` `font-size` 保持 `≥ 16px` 避免移动端自动缩放。
  - 确认扫码页与赛中卡片无横向溢出，长赛事名/点位名正确换行或省略。
- [ ] **B3 指南针表盘与全屏层**（`better-accessibility` + `better-ui`）
  - 检查 `CompassDial` / `CompassFullscreen` 在户外与夜跑两套光学模式下：正北 `#DC2626`、对准 `#16A34A`、转向 `#EA580C`、不可靠 `#94A3B8` 均与文字提示同时出现。
  - 全屏层打开时焦点落关闭按钮，支持 Escape 与 Android 返回键，关闭后焦点回到「放大」；横屏双列可滚动。
- [ ] **B4 `HoldButton` 与两档退出确认弹窗**（`better-accessibility` + `better-writing`）
  - 核对高风险终态按钮文案均明确标注“（长按 3 秒）”；强警告弹窗红框（4px `#A22D25`）、提示条与离线说明在夜跑模式下同样高对比清晰。
  - 确认 `touch-action: none` 仅作用于长按按钮本身，不锁死页面滚动；进度条仅作视觉反馈，整秒倒计时播报准确。
- [ ] **B5 动效性能与省电**（`better-motion`）
  - 将 `mobile-scan-sweep`（`top` 动画）和 `mobile-hold-scan`（`background-position` 动画）改为合成层 `transform`，在 `prefers-reduced-motion: reduce` 下完全静止。
  - 检查所有倒计时、用时、配速、方位角使用 `--mobile-font-mono` / `tabular-nums`，数字跳动时不引起布局抖动。
- [ ] **B6 状态文案与断网可恢复性**（`better-writing`）
  - 清理 `LobbyPage`、`ResultPage`、`Training*` 中的无效英文眉标（Gate `54`/`67`）。
  - 检查断网、上传中、已封存、待核时、重试清理等状态是否给出明确中文下一步动作，无误导性的“已完成”措辞。

---

### Part C：共享控件与通用基线（`client/src/shared/ui/`）

- [ ] **C1 表单与对话框状态稳定性**：修复 `ui.css:39` 错误态边框宽度突变（`1px -> 2px`），确认 `Input` / `Field` / `Dialog` / `Button` 在默认、悬停、聚焦、按下、禁用、错误六态均无位移且 `:focus-visible` 清晰。
- [ ] **C2 无障碍基础**：所有独立图标按钮具备 `aria-label`；表单输入均关联可见 `label`、`hint` 与 `error`；`Dialog` 默认可 Escape 关闭且危险确认支持 `initialFocusCancel`。
- [ ] **C3 主题兜底同步**：将 `ui.css` 内 `.web-tactical` 的旧品红兜底与硬编码灰阶全部对齐至 `client/src/index.css` 的现行 Token。

---

## 4. 建议执行顺序与验证方式

1. **第一轮（低风险快赢）**：修复第 2.3 节列出的 6 项已核实真实缺陷（`var(--mobile-muted)`、旧色板兜底、边框抖动、`mobile-scan-sweep` 合成动画、兜底屏夜跑对比度、`MapStudioPage` 内联 SVG `aria-hidden`）。
2. **第二轮（Web 端精修）**：按 Part A 逐页跑 `better-interface` + `viewport-audit` + Chrome DevTools `a11y-debugging`，用 `interface-review` 审 diff。
3. **第三轮（Mobile 端精修）**：按 Part B 在双光学模式下完成窄屏/横屏/大字号对比度与触控检查，尤其复测指北针与 `HoldButton`。

> **验证隔离提醒**：遵循仓库 `AGENTS.md` 规定，所有带状态的渲染截图与 E2E 验证须在隔离环境或临时目录执行，避免向工作树写入临时截图、数据库或 `.app_secret_key`。
