# 视觉与共享组件规范

现行双端视觉与共享组件规范：Web 管理端默认采用暗黑战术指挥台风格，并支持切换瑞士图纸白双主题；App 采用户外强光高对比与夜跑 OLED 双光学模式；共享组件实现见 `client/src/shared/ui/`，Web 动效原语见 `client/src/web/ui/`。以下各节保留 v1.2–v1.4 历史规范与 v1.6 双端视觉基础，v2 增补见文末「v2 布局与复盘视觉规范」。

## 方向与适用场景

以清晰的户外路标为线索：深林绿用于主要操作，暖橙用于键盘焦点；地图路线示意和打印默认使用套印紫 `#A626A4`，浅色实底承载信息。选手在阳光下优先看清当前步骤和一个主要动作；管理员 Web 端可并列显示地图与信息，但避免把重要状态仅放在地图颜色上。技能推荐的高对比、块状层级适合运动场景；其营销式大首屏不适合操作界面，故采用紧凑工作区。当前仅定义浅色主题，户外实机可读性仍须人工确认。

## 基础规则

| 用途 | 值 |
| --- | --- |
| 页面背景 / 卡片 | `#F4F6EF` / `#FFFFFF` |
| 正文 / 次要文字 | `#172E2A` / `#465F59` |
| 主要按钮 / 悬停 | `#185B48` / `#104636`（白字） |
| 危险 / 警告 | `#A22D25` / `#744400` |
| 输入边框 / 键盘焦点 | `#71867C` / `#AD5B00` |

使用系统无衬线字体，正文 16 px、行高 1.5，标题按层级加粗；数字与单位相邻。以 4/8 px 为间距基准，卡片圆角 12 px、控件 8 px。普通文字对比度至少 4.5:1，必要的图形及控件边界至少 3:1；颜色之外用文字传达状态。图标统一使用 Lucide，装饰图标隐藏于辅助技术，独立图标按钮必须有名称。

## 交互与布局

- 移动端交互目标至少 48×48 CSS px，邻近目标间距至少 8 px；Web 同样沿用，点击、键盘焦点、禁用与错误状态必须清楚。不可仅依赖悬停、拖动或颜色。
- 手机单列、桌面可多列；适配小屏和横屏，不锁定缩放。固定操作区应避开安全区并为滚动内容留出空间。
- 输入项始终关联可见标签；提示及错误关联字段，提交失败保留输入。对话框给出标题、说明与取消，焦点受控并可 Escape 关闭。
- 高风险操作须解释后果并二次确认。v1.4 起，退出/放弃/停表/确认成绩等高后果最终确认统一采用**长按 3 秒直接执行**（`HoldButton`），覆盖此前“长按不得作为唯一操作方式”的一般规则：这些操作不设普通单击旁路，已知对 TalkBack/开关控制用户不友好，由现场人员或他人协助完成（产品已接受该边界）；确认起表、确认打卡、提交申诉等非终态操作仍为普通点击。断网、上传等状态使用文字说明，避免暗示已完成。
- 减少动态效果并尊重系统减少动态效果设置；不依赖外网字体或图片。地图、定位和赛事数据按业务契约展示，示意图不可替代真实地图。

## 组件接入

从 `client/src/shared/ui` 导入 `Button`、`Card`、`Input`、`Field`、`Badge`、`IconSwap`、`Dialog`、`HoldButton`；入口自动加载同目录 `ui.css`。按钮默认为 `type="button"`，提交时显式传 `type="submit"`；图标按钮提供 `aria-label`。`Field` 使用唯一 `id`、`label`、可选 `hint` / `error`，`containerClassName` 控制外层。`IconSwap` 供低频状态切换交叉淡入（`aria-hidden="true"`，双图标常驻 DOM，文字标签同步表达状态）。`Dialog` 受控，`actions` 放确认操作，内置取消并可用 `cancelLabel` 自定义文案；`className` 可调整容器；`initialFocusCancel` 供危险确认让初始焦点落在取消按钮。`HoldButton` 默认 `duration=1200`，v1.4 高后果最终确认固定传 `duration={3000}`；支持指针与键盘按住、单调时钟判定、局部 `touch-action: none`、进度填充仅作视觉反馈、整秒倒计时无障碍播报、`resetKey` 变化解除完成后锁定。高后果确认不提供普通单击旁路，见下节规范。页面负责状态、文案、业务校验与安全区，组件不实现赛事逻辑。

## 指南针表盘（v1.2）

表盘为自绘 SVG：白色圆底、浅灰边框，每 5° 一条刻度，30° 主刻度加深，正北刻度与 `N` 使用警示红 `#DC2626`；表盘按当前朝向反向旋转，顶部固定红色三角代表手机正前方。锁定目标用圆环标记与虚线指针表示：对准（±10°）为绿 `#16A34A`，需要转向为橙 `#EA580C`，读数不可靠或已暂停为灰 `#94A3B8`，颜色必须与“向左转 / 向右转 / 方向对准 / 已暂停”文字同时出现。

比赛页内联卡片包含朝向数字、方位词、北向基准（磁北 / 真北）、精度标识、锁定按钮，以及“亮屏”“放大”“收起”三个小按钮；读数异常时在按钮下方显示单行警告。全屏覆盖层使用深绿标题栏、放大的朝向数字与 240 px 表盘，底部放锁定、保持亮屏与“切回拍照打卡”，供跑动中单手操作。候赛页自检卡片默认收起，展开后才显示表盘与校准提示。

全屏层为模态对话框，打开后焦点落在关闭按钮，支持 Android 返回键和 Escape；关闭后焦点回到“放大”。全屏指南针支持横屏双列布局，空间不足时可滚动查看表盘与操作按钮。

## 图片制图编辑器与离线采点页（v1.3）

- **Web 图片制图编辑器**：无高德依赖，工具栏按钮（放大、缩小、适应窗口、平移模式、更换底图）在统一面板内等宽排列；点位列表标明已标/待标状态，未载入点位、尚有缺项与全部配齐三态提示明确区分。画布按已保存样式预览分段距离字样（字号、文字/描边颜色、描边宽度与浅/深衬底），支持拖动标签避让。「分段距离样式」卡片内用分隔线拆分为上下两块：上方为文字样式并配独立「保存距离样式」按钮；下方为「在选手版地图底部印出分段距离表」自动保存开关，勾选即保存且与文字样式互不覆盖。
- **App 离线采点页**：延续浅色高对比单列卡片布局。顶部采用一行折叠式「采集集合」切换条，显示集合名、三态徽章（未上传/上传中/已上传）与点位数，展开后支持切换集合、复制已上传集合与「新建采集集合」。当前集合卡片提供改名/删除（可编辑态）或「复制为新集合」（只读态）、服务器回执与可选只读参考图缩略图（点击弹窗放大）。点位列表按新采在前倒序显示，可编辑态下每张点位卡片底部采用三等分横排「重采 / 备注 / 删除」按钮（满足 ≥ 44–48 px 触控高度与 8 px 间距）；已上传集合切换为只读并展示复制引导。

## 退出/重跑确认与长按 3 秒规范（v1.4）

- **适用操作**：所有退出/放弃类弹窗最终确认（候赛页“退出候赛 / 更换选手”、上传页与结果页“重跑或退出比赛 / 放弃上传并退出”、设置页“退出本机记录 / 放弃并退出本机记录”、设置页领用前“清空本机并领用”）、比赛页“完成打卡并停表”“放弃比赛”、结果页“确认成绩”。确认起表、确认打卡与提交申诉仍为普通按钮点击。按钮文案直接标注“（长按 3 秒）”，长按满 3 秒即直接执行，不再要求第二次点击。
- **`HoldButton` 交互**：仅主指针主按键（`isPrimary && button === 0`）可开始；按下后 `setPointerCapture`，`pointerup / pointercancel / lostpointercapture / 指针移出按钮边界 / blur / document.hidden / 第二指针按下 / Escape / disabled / resetKey 变化` 均立即取消且回前台不续算；长按期间用单调时钟判定完成（显示进度填充，按剩余整秒以 `3 / 2 / 1` 提示），进度动画不驱动完成；按钮屏蔽 `contextmenu` 与普通 click；保留键盘 Space/Enter 按住与 Esc 取消路径。完成后实例锁定，需 `resetKey` 变更或重新挂载才可再次触发；失败重试由调用方递增 `resetKey` 并提供独立“重试清理”按钮。
- **局部触控隔离**：`touch-action: none` 与 `user-select: none` 只作用于长按按钮自身，页面其余区域滚动、缩放不受影响；按钮内进度层与标签不接收指针事件。
- **两档退出确认弹窗（`ExitRunDialog`）**：使用共享 `Dialog`（Radix 焦点约束，Escape/遮罩关闭仅在非 busy 时允许），默认 `initialFocusCancel` 聚焦取消/留在此页。
  - **常规确认**：本机无未同步资料时使用中性边框。按钮文案为场景对应“确认退出候赛（长按 3 秒）”或“确认退出（长按 3 秒）”；照常说明退出后清空本机记录与照片、已提交成绩保留、本机无法再查看本次结果或发起新申诉（已提交申诉与待核时由管理员继续处理）。
  - **强警告**：本机仍有未上传完成的记录或照片时，弹窗使用 `4px` 红框（`#A22D25`），内含红色警告框（`#FBE5E0` 底、`#8B251E` 字）明确“继续退出后本机未上传资料将被永久删除且无法找回；服务器已收到的记录将按实际状态保留”；最终按钮为危险红色（文案为“放弃上传并退出（长按 3 秒）”或“放弃并退出（长按 3 秒）”），取消文案为“留在此页”。`eventEnded` 不豁免强警告。
  - **离线提示**：无网络时在两档弹窗中以黄色提示条显示“当前无网络，退出后仅清空本机记录，不阻塞退出。”
  - **隐私说明**：页脚提示“本机当前无其他选手的个人参赛记录与照片。”设置页领用清理复用同一弹窗规范并展示本机当前记录。
- **已知限制**：3 秒长按为唯一确认方式，没有单击旁路，TalkBack/开关控制等辅助技术用户无法独立完成，需要现场工作人员或他人协助。

## 双端视觉基础与动效原语

v1.6 建立 Web 与 App 各自独立的主题容器与 Token，定义在 `client/src/index.css`，并通过 `client/tailwind.config.ts` 的 `tactical` / `mobile` 色板暴露给 Tailwind。三套主题类彼此隔离，互不继承颜色：Web 暗黑主题不得污染 App 户外强光模式。

### Web 深曜石四色战术主题 `.web-tactical`

Web 根容器升级为深曜石四色战术体系（`docs/design-reference/ui-upgrade-spec.md` §1–§2）：深曜石底、翡翠主交互、国际橙北针/提示、IOF 套印紫（及透视镜纸白内专用紫）。

| Token | 值 | 用途 |
| --- | --- | --- |
| `--tactical-bg` / `--tactical-bg-end` | `#05090C` / `#0A1318` | 160° 深曜石渐变背景（叠加微弱翡翠/套印紫径向光晕） |
| `--tactical-surface` / `--tactical-surface-2` | `#0B1419` / `rgba(16,29,36,0.88)` | 实色表面与次级玻璃表面（`backdrop-filter: blur(14px)`） |
| `--tactical-glass` / `--tactical-glass-strong` | `rgba(11,20,25,0.76)` / `rgba(10,22,27,0.84)` | 卡片与悬浮顶栏的半透明玻璃表面 |
| `--tactical-border` / `--tactical-border-strong` | `rgba(148,226,213,0.14)` / `rgba(16,185,129,0.48)` | 玻璃装饰边框与悬停、激活态加强边框；禁用灰阶硬编码替代 |
| `--tactical-highlight` / `--tactical-control-border` | `rgba(181,242,228,0.14)` / `#547A76` | 顶部 1px 内高光与可操作控件边界（≥ 3:1） |
| `--tactical-ink` / `--tactical-ink-muted` | `#F3F7F8` / `#8EA7AD` | 正文与次要文字（均 ≥ 4.5:1） |
| `--tactical-accent` / `--tactical-accent-hover` / `--tactical-on-accent` | `#10B981` / `#34D399` / `#04130D` | 翡翠主交互、悬停与主色实底上的文字 |
| `--tactical-north` | `#FF5A1F` | 国际橙：磁针北端、夜跑反光点标、3D 顶峰、待核时/待申诉提示 |
| `--tactical-accent-iof` / `--tactical-accent-iof-xray` / `--tactical-iof-ground` | `#C026D3` / `#A626A4` / `#03090B` | 赛道连线、检查点圆环、X-Ray 镜环；透视镜纸白内使用 `#A626A4`（5.42:1） |
| `--tactical-xray-bg` | `#F4F1EA` | **仅限** X-Ray 透视镜裁剪内部使用的纸白底 |
| `--tactical-green` / `--tactical-amber` / `--tactical-danger` | `#10B981` / `#F59E0B` / `#F87171` | 成功、警告与异常状态 |
| `--tactical-focus` | `#79F2CC` | 键盘焦点环 |
| `--tactical-topo-line` / `--tactical-topo-line-soft` | `rgba(16,185,129,0.22)` / `rgba(148,226,213,0.09)` | 主、次装饰等高线 |
| `--tactical-glow` / `--tactical-accent-soft` | `rgba(16,185,129,0.14)` | 卡片聚光与激活表面 |

- 正文与次要文字对比度至少 4.5:1，识别控件所需的图形与键盘焦点指示至少 3:1。状态使用文字与可见图形表达。低亮度等高线以及玻璃高光属于纯装饰。
- 数字、计时与统计值使用 `tabular-nums`，`MetricTile` 的数值使用 `--tactical-font-mono`；`.tac-metric__label` 保持自然大小写与正常字间距（不强制全大写追踪眉标）。页面使用 `bg-tactical-glass`、`bg-tactical-glass-strong`、`text-tactical-accent`、`text-tactical-north` 等语义类。

### Web 管理端悬浮顶栏

- 管理端在页面顶部留出外边距，依次放置 Compass 与 ORIENTEERING 标识、主导航、在线状态、主题切换（暗色 / 图纸白）、背景流动开关和退出操作。窄屏时导航独占第二行。顶栏保留在文档流中，页面标题和本页操作位于其下。
- 主导航使用链接和 `aria-current="page"`，键盘可到达所有操作并显示焦点环。主题切换与背景流动按钮均用 `aria-pressed` 表达状态；主题选择持久化在 `localStorage` 的 `orienteering.web-theme`，背景流动设置在当前浏览器标签页内保留。

### Web 双主题与瑞士图纸白（light）

完整 Token 对照与交互原稿见 [web-dual-theme-spec.md](./design-reference/web-dual-theme-spec.md) 与 [web-dual-theme-demo.html](./design-reference/web-dual-theme-demo.html)。Web 主题由 `client/src/web/theme.ts` 管理，取值 `'dark' | 'light'`，默认 `'dark'`（暗色绿色，保持原 `.web-tactical` 视觉）；切换时同步写入 `document.documentElement.dataset.webTheme`，使未经过 `AdminLayout` 的登录页与兜底页也能通过 `html[data-web-theme="light"] .web-tactical` 继承当前主题。

瑞士图纸白（`light`）以几乎纯白的硫酸纸底、炭黑墨色与瑞士信号橙构成：

| Token | 暗色绿色（默认） | 瑞士图纸白（`light`） | 说明 |
| --- | --- | --- | --- |
| `--tactical-bg` / `--tactical-bg-end` | `#05090C` / `#0A1318` | `#F7F7F4` / `#ECECE6` | 画布底色渐变起止 |
| `--tactical-glass` / `--tactical-glass-nested` | `rgba(11,20,25,0.32)` / `rgba(16,29,36,0.26)` | `rgba(255,255,255,0.30)` / `rgba(255,255,255,0.22)` | 一级面板与嵌套子卡玻璃底 |
| `--tactical-glass-blur` | `3px` | `3px` | 统一低模糊保持通透 |
| `--tactical-glass-strong` / `--tactical-control-bg` | `rgba(10,22,27,0.86)` / `rgba(9,18,23,0.90)` | `rgba(252,252,250,0.90)` / `rgba(255,255,255,0.96)` | 顶栏、弹窗与输入控件高对比保护 |
| `--tactical-surface` / `--tactical-surface-2` | `#0B1419` / `rgba(16,29,36,0.88)` | `#FFFFFF` / `rgba(244,244,240,0.92)` | 无玻璃兜底与控件悬停弱底 |
| `--tactical-border` / `--tactical-border-strong` | `rgba(148,226,213,0.16)` / `rgba(16,185,129,0.56)` | `rgba(24,24,27,0.15)` / `rgba(255,77,0,0.62)` | 常规与悬停/激活边框 |
| `--tactical-highlight` | `rgba(181,242,228,0.16)` | `rgba(255,255,255,0.85)` | 顶部 1px 内高光 |
| `--tactical-ink` / `--tactical-ink-muted` | `#F3F7F8` / `#93ACB2` | `#141416` / `#525258` | 主文字与辅助文字 |
| `--tactical-accent` / `--tactical-accent-hover` / `--tactical-on-accent` | `#10B981` / `#34D399` / `#04130D` | `#E64800` / `#FF5A14` / `#FFFFFF` | 主强调色（翡翠 / 瑞士信号橙） |
| `--tactical-accent-soft` | `rgba(16,185,129,0.14)` | `rgba(255,77,0,0.11)` | 激活胶囊与标签弱底 |
| `--tactical-north` / `--tactical-accent-iof` | `#FF5A1F` / `#C026D3` | `#FF4D00` / `#A626A4` | 北针与 IOF 套印紫 |
| `--tactical-amber` | `#F59E0B` | `#B45309` | 警告与草稿色 |
| `--tactical-iof-ground` | `#03090B` | `rgba(238,238,233,0.50)` | 迷你路线拓扑 SVG 底 |

- 暗色 X-Ray 亮块档保持 `--tactical-glass: rgba(11,20,25,0.62)`、`--tactical-glass-nested: rgba(16,29,36,0.52)`、`--tactical-glass-blur: 5px`；瑞士图纸白 + X-Ray 因改为亮底柔和光圈，维持通透 `rgba(255,255,255,0.34)` / `rgba(255,255,255,0.26)` / `3px`。
- `client/tailwind.config.ts` 同步注册 `glass-nested`、`control-bg`、`accent-soft`、`iof-ground`、`bg-end` 等语义色，供页面使用 `bg-tactical-glass-nested`、`bg-tactical-control-bg` 等类。
- 严禁修改移动端 `.mobile-outdoor` / `.mobile-night` 变量；Web 主题选择器仅作用于 `.web-tactical`。

### `TacticalCanvasField` 亮色适配与赤霞红图 X-Ray

`TacticalCanvasField`（及兼容包装 `TopoBeamsBackground`）支持 `theme?: 'dark' | 'light'`，默认 `'dark'`；`AdminLayout` 将当前主题同时传给根容器 `data-web-theme` 与背景画布。

- **compass**：北针 `#FF4D00`，尾针 `rgba(24,24,27,0.26)`，基础透明度 `0.36`（随指针能量提升）。
- **terrain3d**：网格线 `rgba(24,24,27,0.20)`，线宽 `1.15`。
- **nighto**：等高网格 `rgba(24,24,27,0.09)`，探照光晕 `rgba(255,77,0,0.20)`，准星与点位标记 `#FF4D00`。
- **xray（赤霞红图）**：亮色模式禁用黑色反色块，改为亮底原生显影——镜内径向渐变光圈中心 `rgba(253,226,222,0.78)` 渐隐至边缘 `rgba(253,226,222,0.28)`（默认半径 `120px`，按住 `220px`）；等高线 `rgba(176,46,36,0.34)`、线宽 `1.25`；路线与打卡点圈 `#D92D20`、线宽 `2.6`；取景环与中心十字细刻度 `rgba(217,45,32,0.52)`、环线宽 `1.6`。暗色 X-Ray 的纸白透视镜（`#F4F1EA` 底、`#A626A4` 路线、`#C026D3` 镜环）保持原样。

### App 双光学模式 `.mobile-outdoor` / `.mobile-night`

App 根容器默认挂载 `.mobile-outdoor`（户外强光高对比码表风），设置页切换暗黑夜跑 OLED 时替换为 `.mobile-night`。两套模式共享圆角与字体 Token，光学颜色分别定义。

| Token | `.mobile-outdoor`（默认） | `.mobile-night`（夜跑 OLED） |
| --- | --- | --- |
| `--mobile-bg` | `#F8FAF7` | `#000000` |
| `--mobile-surface` / `--mobile-surface-2` | `#FFFFFF` / `#EEF3EE` | `#0B0D10` / `#14181E` |
| `--mobile-ink` / `--mobile-ink-muted` | `#0B1F1A` / `#3F554F` | `#F8FAFC` / `#CBD5E1` |
| `--mobile-primary` / `--mobile-on-primary` | `#065F46` / `#FFFFFF` | `#10B981` / `#04130D` |
| `--mobile-accent` | `#B45309` | `#FBBF24` |
| `--mobile-north` | `#FF5A1F`（仅深色横幅/表盘北针图形，不作浅底正文） | `#FF5A1F` |
| `--mobile-border` / `--mobile-divider` | `#6B7F78` / `#D4DDD7` | `#64748B` / `#1E293B` |
| `--mobile-danger` / `--mobile-warning` / `--mobile-focus` | `#A22D25` / `#744400` / `#AD5B00` | `#F87171` / `#FBBF24` / `#FDE68A` |
| 遥测条 `--mobile-telemetry-*` | 底 `#0B0F14`、字 `#FFFFFF`、辅助 `#CBD5E1`、强调 `#34D399` / `#FBBF24` | 底 `#000000`、其余同左 |

- 户外模式保持亮色高对比操作区；顶部遥测仪表条在两种模式下都为深黑底高亮字。夜跑模式以纯黑 OLED 底降低眩光，避免大面积高亮。
- App 端不使用 `.web-tactical` 类，避免暗黑战术变量覆盖户外强光对比度。

### Web 动效原语 `client/src/web/ui/`

引入 `framer-motion`、`clsx`、`tailwind-merge`（仅 v1.6 基础任务维护 `client/package.json` 与 `client/pnpm-lock.yaml`，后续任务不再改锁文件），不引入 Ant Design、MUI 等重型 UI 框架。原语从 `client/src/web/ui`（或 `@/web/ui`）导入：

- `cn(...inputs)`：合并条件类名并消解 Tailwind 冲突。
- `SpotlightCard` 使用 12 px 背景模糊、1 px 顶部内高光和光标径向聚光。可交互卡片悬停上移 4 px 并放大至 1.006 倍，按下缩至 0.996 倍并回弹。表单与画布表面传入 `interactive={false}` 关闭抬升和聚光。
- `TopoBeamsBackground` 通过 Canvas 绘制多谐波高度场的 Marching Squares 等值线，每三级加深一条主线，并叠加斜向青绿雷达扫光。采样网格在长边最多分为 120 格，目标约 30fps，DPR 上限 1.5。Canvas 使用 `aria-hidden` 和 `pointer-events: none`。
- `MotionGrid` 与 `MotionGridItem` 提供列表和 Bento 网格错峰入场，支持 `ul`、`ol` 与 `li` 的原生语义。错峰间隔为 55 ms。`AnimatedTabs` 提供基于 `layoutId` 的选中胶囊，弹簧刚度 380、阻尼 30，链接行为由调用方提供。
- `MetricTile`：遥测 KPI 格，支持 `label`、`value`、`unit`、`hint`、`tone`（`default`/`magenta`/`green`/`amber`/`danger`）；数字等宽，顶部 2 px 微光强调线，文案与提示解释状态。
- `StatusPulse`：状态脉冲指示，圆点仅作装饰，`label` 文案始终可见；`tone` 支持 `live`/`success`/`warning`/`danger`/`idle`，`pulse` 默认仅 `live` 启用。

动效与无障碍约定：

- 系统开启 `prefers-reduced-motion: reduce` 时，背景仅绘制静态首帧（尺寸变化时重绘），停止帧循环，手动开关遵循系统偏好。卡片关闭抬升和聚光，列表直接显示，导航胶囊即时换位，状态圆点停止扩散。手动关闭背景流动时同样保留静态首帧。
- 动效只作氛围与状态强调，不延迟信息呈现；关键状态、数值与操作结果必须有文字/图形表达，不得仅依赖动画或颜色。
- 原语仅提供视觉与交互容器，不实现赛事逻辑、数据请求或路由；页面在各自任务中接入并保留既有路由、表单 id/label 与无障碍语义。
- 共享控件 `client/src/shared/ui/ui.css` 已接入三套主题容器：挂载 `.web-tactical`、`.mobile-outdoor` 或 `.mobile-night` 后，`Button`、`Card`、`Input`、`Field`、`Badge`、`IconSwap`、`Dialog`、`HoldButton` 自动读取对应 Token（`.web-tactical` 已移除遗留 `#e879f9` 与灰阶 `#71717a / #1f2530 / #0f1217` 兜底，统一复用 `--tactical-accent-hover`、`--tactical-control-border`、`--tactical-surface`、`--tactical-surface-2`；未挂载主题容器时仍使用原 M1-3 浅色默认值）。
- **共享微交互冻结参数**：
  - 按钮 `:active:not(:disabled)` 统一 `transform: scale(0.96)`（`150ms ease-out`），禁用态不缩放；`:hover` 统一包裹在 `@media (hover: hover)` 内并配 `-webkit-tap-highlight-color: transparent`。
  - 输入校验态 `[aria-invalid="true"]` 保持 `1px` 边框宽度不变，改用 `box-shadow: inset 0 0 0 1px var(--ui-danger)` 实现零布局抖动。
  - 弹窗（`Dialog`）入场 `250ms ease-out`（`scale(0.98) translateY(8px) → 1/0`）、退场 `150ms ease-out`，容器启用 `overscroll-behavior: contain` 防止穿透滚动，并保留 `border: 1px solid transparent` 兼容强制色模式。
  - 图标状态切换（`IconSwap` / `.ui-icon-swap__item`）采用 `scale 0.25 → 1`、`opacity 0 → 1`、`blur 4px → 0`，`300ms cubic-bezier(0.2, 0, 0, 1)`，双图标常驻 DOM；`prefers-reduced-motion: reduce` 下全部过渡与弹窗动画静默。
  - `HoldButton` 3 秒长按直接执行、取消条件与整秒倒计时播报规则保持不变。

## v2 布局与复盘视觉规范

### Web 暗色战术 Bento 布局

v1.8 起的 Web 管理端已升级为 `.web-tactical` 深曜石四色战术主题（160° 渐变背景、`rgba(11,20,25,0.76)` 玻璃表面与 1 px 顶部内高光），页面骨架为悬浮玻璃胶囊导航 + 流式宽屏内容区。

- **赛事列表**：Bento 态势卡与悬浮玻璃列表组合，路线拓扑缩略图放大展示，统计值使用等宽数字（`tabular-nums`）。
- **赛事详情**：页面上半部为非对称两栏 Bento——左侧「路线态势预览」显示路线缩略示意与总长，右侧「关键进度与待处理事项」承载待核申诉与产物就绪状态；其下依次为「实时赛事态势」（待裁决申诉、近期完赛冲线动态流与七项聚合指标卡）和等宽数字赛事指标卡。
- **遥测卡片**：指标数值使用 `--tactical-font-mono`，`MetricTile` 以 `label` / `value` / `unit` / `hint` 与语义色（`default` / `magenta` / `green` / `amber` / `danger`）区分状态；冲线、核验完成、成绩有效等口径以文字说明并配 `StatusPulse`。数据每 7 秒轮询，页面不可见时暂停，失败时保留上次数据并给出中文提示。
- **表单与画布**：登录、建赛、历史与工作台使用毛玻璃表单表面；表单与画布表面传 `interactive={false}` 关闭抬升与聚光，保持输入控件边界 3:1 对比度；窄屏降级为单列并保留键盘可达与焦点环。
- **数据密度**：成组指标用 `MotionGrid` 错峰入场（间隔 55 ms），动效只作氛围、不延迟信息呈现，`prefers-reduced-motion` 下静态首帧直接呈现。

### App 运动码表风与 HoldButton

- **双光学模式**：App 根容器默认挂载 `.mobile-outdoor`（户外强光高对比，浅色高对比操作区），设置页可切换 `.mobile-night`（夜跑 OLED 纯黑底）；两种模式的遥测仪表条 `--mobile-telemetry-*` 均为深黑底高亮字，App 端不挂载 `.web-tactical`。
- **现场看板实时态势**：顶部 3×2 紧凑指标卡依次为在途/总人数、最快配速、近 10 分钟冲线、待办申诉/核时、核验完成与成绩有效，与下方赛事进度共用同一次 5 秒轮询；数字等宽，待办变色同时附文字说明，不单靠颜色表达。
- **HoldButton**：高风险终态操作（停表、弃权、退出/放弃、确认成绩、领用前清理）坚持长按 3 秒直接执行，不设单击旁路；进度填充仅作视觉反馈并播报剩余整秒 `3 / 2 / 1`，指针移出、失焦、切后台、第二指针或 `resetKey` 变化立即取消且不续算；失败重试由调用方递增 `resetKey`，已知无障碍边界见「退出/重跑确认与长按 3 秒规范（v1.4）」。
- **回放按需加载**：教练分析台与复盘面板默认只内联抽稀预览，完整分段在用户选择轨迹并点击加载后请求；切换轨迹后回放面板重置为未加载状态，避免误播旧轨迹。

### 双底图复盘、配速色阶与回退约定

- **底图来源**：单场复盘（`/athletes/<队员ID>/records/<RACE|TRAINING>/<记录ID>`）按赛事支持 `IMAGE` 配准底图（归一化圆心乘以底图实际像素宽高得到像素平面，含北向朝上的反射相似变换）或在线高德底图（保留高德标识与审图号）；也可随时切换为纯轨迹画布。在线赛事未配置地图服务、底图加载失败，或用户选择纯轨迹画布时，回退为纯轨迹画布并显示中文提示，已有轨迹仍可完整播放。
- **透明度**：底图默认不透明度 0.65，可在 0–1 之间以 0.05 步进调节；切到纯轨迹画布时保留透明度值以便切回。配准退化为 `DEGRADED`（不足 3 点、近共线或覆盖不足）时仅展示底图与点位、不叠加轨迹，并显示状态提示。
- **配速色阶**：轨迹与迷你配速条使用同一套配速分段颜色——较快 `#10b981`（绿）、中等 `#f59e0b`（黄）、较慢 `#ef4444`（红）；缺少有效配速时回退为 IOF 强调紫 `#a626aa`。颜色必须与图例（「快 → 慢」渐变条与无配速说明）、时间轴游标和文字提示同时出现，不单独依赖颜色表达；播放进度只高亮已到达区段，当前位置与时间轴游标同步移动。
- **点位与停顿标记**：起点使用绿色实心三角，打卡点使用 IOF 紫 `#a626aa` 圆环，断档或异常段落使用琥珀色 `#f59e0b` 提示；当前位置与个人停顿点使用独立实心标记，并保留文字说明。
