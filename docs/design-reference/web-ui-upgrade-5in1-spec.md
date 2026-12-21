# Web 五项 UI 精修与新建赛事单页整合方案

> **状态**：负责人已确认满意并拍板方案（新建赛事选「A 真正一步直达」），待主控台派单实现。
> **配套交互 Demo**：[web-ui-upgrade-5in1-demo.html](./web-ui-upgrade-5in1-demo.html)（含满屏 `terrain3d`、`trails`、`blueprint`、`compass` 四套双主题动效 + 精修下拉框 `TacticalSelect`）

---

## 一、需求清单（共 5 项）

### 1. 赛事列表背景网格铺满视口（`terrain3d`）
- **现状问题**：`terrain3d` 默认 `26×18` 网格配合当前 `scale` 在宽屏下只聚在屏幕中央，边缘留白较大。
- **改动要求**：在 `client/src/web/ui/TacticalCanvasField.tsx` 中将 `terrain3d` 网格密度扩大至约 `34×22~24`，`scale` 改按 `Math.max(width, height)` 基准自适应，让地形网格自然延展至宽屏四角；保留指针经过隆起、点击波纹与双主题色值适配。

### 2. 顶栏「+ 新建赛事」居中
- **改动要求**：在 `client/src/web/pages/AdminLayout.tsx` 中调整 `buildNavItems()` 顺序为对称排布：
  `赛事列表` ｜ `历史赛事` ｜ **`+ 新建赛事`（正中）** ｜ `队员管理` ｜ `制图台`
- 核对 `AnimatedTabs` 的 `activeIndex` 与路由高亮匹配逻辑无回归。

### 3. 四大主页面专属主题背景动效（均适配深曜石 / 瑞士图纸白）
在 `client/src/web/ui/TacticalCanvasField.tsx` 的 `TacticalCanvasVariant` 中新增 **`trails`** 与 **`blueprint`** 两个变体，并完成页面映射：

| 页面 | 文件 | `backgroundVariant` | 视觉语义 |
| --- | --- | --- | --- |
| 赛事列表 | `EventListPage.tsx` | `terrain3d`（满屏扩大版） | 赛场宏观 3D 地形网格 |
| 历史赛事 | `HistoryPage.tsx` | **`trails`**（新增） | 多条历史定向航迹丝带流动 + 选手光点脉冲（指针轻度牵引） |
| 新建赛事 | `EventNewPage.tsx` | **`blueprint`**（新增） | 测绘坐标纸 + 预设草稿航线 + 随指针吸附的十字准星与临时虚线连线 |
| 队员管理 | `AthletesPage.tsx` | `compass` | 全屏磁北罗盘阵（指针经过时偏转） |

- 保留 `prefers-reduced-motion` 与顶栏「背景流动」暂停开关兼容性。

### 4. 全局精修下拉框组件 `TacticalSelect`
- **现状问题**：全站 9 处原生 `<select>` 在展开时显示系统默认蓝框与粗糙白底，与深曜石 / 瑞士图纸白玻璃体系割裂。
- **改动要求**：
  - 新建通用无障碍组件 `client/src/web/ui/TacticalSelect.tsx`（并在 `client/src/web/ui/index.ts` 导出）：
    - 触发器：统一圆角、玻璃底、主题强调聚焦圈、旋转 Chevron 箭头；
    - 下拉浮层：玻璃面板（`backdrop-filter`）、柔和投影、选项悬停高亮、当前选中项主题强调底 + `✓` 勾号；
    - 完整键盘交互：`Enter`/`Space` 开合、`↑`/`↓` 移动高亮、`Escape` 关闭、点击外部关闭、保持 `aria-haspopup="listbox"` / `aria-expanded` / `role="option"` / `data-testid` 透传兼容现有测试；
    - **双主题自适应**：全部使用 `--tactical-*` 语义变量。
  - 替换全部 9 处原生 `<select>`：
    1. `client/src/web/pages/EventListPage.tsx`（L209，状态筛选）
    2. `client/src/web/pages/AthletesPage.tsx`（L676）
    3. `client/src/web/pages/AthleteRecordDetailPage.tsx`（L903）
    4. `client/src/web/analysis/SegmentReplayPanel.tsx`（L205）
    5. `client/src/web/image-editor/DistanceStyleForm.tsx`（L210）
    6. `client/src/web/image-editor/ImageCourseEditor.tsx`（L1332、L1426）
    7. `client/src/web/map-studio/MapStudioPage.tsx`（L662、L825）

### 5. 新建赛事页单页整合（选定 A：真正一步直达，重点优化排版）
- **现状问题**：当前 `EventNewPage.tsx` 仅左侧一张 `max-w-3xl` 窄表单卡片，右侧大片空白，且选完「图片底图模式」后还要先跳详情页再选择 A/B 底图与导入。
- **改动要求**：
  - **左右分栏自适应布局**（桌面端如 `lg:grid-cols-12`，左 5–6 列基础信息表单 / 右 6–7 列动态模式工作区，充分利用宽屏空间；移动端自然堆叠）；
  - **切换「在线高德」**：
    - 右侧展示**场景快捷预设卡片**（如百米定向 15m / 城市中距离 25m / 山地长距离 40m，点击一键回填 GPS 误差半径等合理默认值）+ 创建后直达高德选点页的清晰步骤预览；
  - **切换「图片底图模式」**：
    - 右侧直接整合 **A 纯净底图 / B 成品图** 选择器，以及 **本地图片选择暂存 / 从线上底图库挑选**（复用现有底图库与上传 API，不重复造轮子，不改后端契约）；
    - 提交「创建草稿」时按顺序执行：**① 创建赛事草稿 → ② 若已选定/暂存底图则自动上传或绑定 → ③ 成功后直达对应编辑页（或详情页兜底）**；
    - 若第 ② 步底图上传/绑定失败，保留已创建的草稿赛事并给出明确错误提示及直达详情页重试入口，避免重复创建垃圾草稿；
  - **排版细节**：对齐表单基线、统一卡片玻璃层级与内边距、确保双主题下字阶与提示文案清晰透气。

---

## 二、验收与边界约束

- **不改后端接口契约与数据库结构**，不改移动端 `.mobile-outdoor` / `.mobile-night` 主题，不改 `TASKS.csv` / `TASKS.xlsx`。
- 若单任务改动偏大，主控台可按写冲突风险决定**单任务推进**或拆为：
  - 子批次 1：第 1–4 项（`AdminLayout.tsx` + `TacticalCanvasField.tsx` + `TacticalSelect.tsx` 及 9 处替换）
  - 子批次 2：第 5 项（`EventNewPage.tsx` 一步直达整合与排版精修）
- **轻量验证**：`client` 下 `pnpm exec tsc --noEmit`、`pnpm run build`（或对应组件单测）通过；截图验证双主题下赛事列表（满屏网格 + 新下拉框）、历史赛事（`trails`）、新建赛事（`blueprint` + 在线/图片两态左右分栏）、队员管理（`compass`）。
