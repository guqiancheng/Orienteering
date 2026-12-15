# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 TASKS.csv 和 Git 为准。本文件仅保存无法由 Git 推导的运行现场。每次接管、环境变化、验收推进或裁决发生后更新并提交；以下是观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与切换依据

- 2026-12-15（UTC+8）负责人在 OpenCode 会话（会话标识 `ses_d8820e442ffeiY3QBmei7ua2vt`）下达「现在你是主控台」，本会话接替前持有人，标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。

- 2026-12-15（UTC+8）负责人在 Claude 桌面会话（会话目录标识 `8f566fae-00000000-039f4078`）下达「现在你是主控台」，本会话接替前持有人，标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。

- 2026-12-14（UTC+8）负责人在 Antigravity（Gemini 4 Hydrogen (Low)）会话 `0614277f-cd99-439a-9619-2bcd872aadb9` 下达「现在你是主控台」，本会话接替前持有人，标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。

- 2026-12-14（UTC+8）负责人指定 Codex 会话 `01a2735d-23a2-7740-94e4-3f36f32ec874` 接管主控台，标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。

- 2026-12-14（UTC+8）负责人指定 Codex 会话 `01a26aee-169d-7f33-9188-791736529c2e` 接管主控台，标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。

- 2026-12-13（UTC+8）负责人在 Antigravity（Gemini 4 Hydrogen (Low)）会话 `4e037eca-4994-4abb-b715-4b8564d2e0c4` 下达「现在你是主控台」，本会话接替前持有人，标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。

- 2026-12-12（UTC+8）负责人在 Codex 会话 `01a26aee-169d-7f33-9188-791736529c2e` 下达「现在你是主控台」，本会话接替前持有人，标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。

- 2026-12-12（UTC+8）负责人在 Codex 会话 `01a26986-2f54-7d72-88b5-eae54ede0c01` 下达「现在你是主控台」，该会话接替 Trae（DeepSeek-V4.1-Flash），标题「主控台｜调度与验收」。此前持有人写入前须核对本记录。
- 2026-12-12（UTC+8），负责人批准主控台本地接管治理及会话标题规范，描述允许必要英文，合计不超过25字符。以后明确说“你现在是主控台”的会话更新本节持有人，无需二次确认。
- 当前重点：`GATE-V1.3` 已于 2026-12-15 经负责人确认通过，v1.3 全部代码任务闭环合入；验收反馈另立的 `V1.3-CARD-STYLE`、`V1.3-APP-SURVEY-FIX`、`V1.3-WEB-IMAGE-FIX` 三项修复任务均已检验通过并合入，当前无在途开发任务。早期里程碑（M0–M5、GATE-0 至 GATE-5、v1.1、v1.2）均已闭环合入；GitHub 公开版曾发布 `v1.0.0`。

## GATE-V1.3 人工验收现场

- 2026-12-15：主控台按 AGENTS 与任务表开展 GATE-V1.3 人工验收准备。隔离根 `C:/Users/Administrator/.codex/gate-v13-evidence`（runtime/data、materials、screenshots）；后端监听 `192.168.31.121:18510`，复用已有 18510 局域网防火墙规则，网页由 `client/dist-web` 提供，登录凭据与赛事管理员 PIN 存于本地 `runtime/admin-login.txt`（未入库）。调试 APK 由 master `d7db973` 构建，SHA256 `F05AF53E2BF93A0B1A68050E6EC93F0433120EB64FDF1805AB312FE4E9901C2C`，已安装至设备 `ca3b0b06`（2203121C）。
- 验收进度：网页新建赛事 ID 1（图片制图、旧底图、1600×1200 合成底图，路线版本 2）；手机 App 登录赛事 #1 管理员后离线采集 5 个点位（集合批次 `cce8cb03-c185-4467-a78b-2b1225485912`），断网重启后点位保留，恢复局域网后上传成功，回执摘要 `06bda948454e…`。服务端同批次原样重放返回 200 `deduplicated=true`，改内容同批次返回 409 `SURVEY_BATCH_CONFLICT`，数据库仍为 1 个集合、5 个点位；证据 `runtime/idempotency-verification.json`。当前停在图片路线编辑器载入手机采集集合。
- 2026-12-15 负责人反馈待记录问题：图片路线编辑器顶部工具栏按钮样式异常（放大、缩小、适应窗口、平移模式与更换底图排列不齐，“更换底图”换行偏右并压近下方提示文字）。另观察到尚未载入路线（已标圆心 0/0）时绿色提示却显示“全部点位已标圆心，可保存路线版本后生成产物”，与下方“还没有正式点位”提示矛盾。以上记录供负责人决定是否立项修复；未修改任务表状态或业务代码。
- 2026-12-15 负责人补充反馈（Android App 离线采点页）：①每个点位卡片右侧竖排的「重采 / 备注 / 删除」按钮应移至卡片下侧更合理；②点位列表应按新采集在前倒序排列（当前按点位 1→N 正序）。记录供负责人决定是否立项修复；未修改任务表状态或业务代码。
- 2026-12-15 负责人补充反馈（图片路线编辑器）：①样式保存提示“保存后路线版本递增，需重新出图”/“需重新出图”字样易被理解为底图或画布未刷新，应改为明确指向“生成整套产物”的措辞；②修改字号并点击「保存距离样式」成功后，左侧画布预览的分段距离字样式（字号、颜色、衬底等）不会更新。核查代码：画布预览标签使用固定样式 `text-[11px]` 与 `bg-white/85`，未消费 `distance_style`，样式仅在服务端生成产物时生效；数据库已保存 `font_size_pt=17.5`、`course_revision=10`。以上记录供负责人决定是否修复/立项，以及是否影响 GATE-V1.3 结论；未修改业务代码或任务表状态。
- 2026-12-15 负责人反馈点标卡片样式：①左上角不应显示 `No.1` 等序号提示；②点标符号 `3C` 等数字字母不应占据整张卡片画面，负责人回忆此前观感不同。核查 `server/app/services/render_cards.py` 自 M2-3 合入（`07b7870`、`6155bfe`）后无改动，当前实现按当时规格绘制左上 `No.k` 与约 90 mm 字高符号。已记录供负责人裁决是否修改点标卡样式及是否影响 GATE-V1.3 结论；未修改业务代码或任务表状态。
- 2026-12-15 GATE-V1.3 验收继续：主控台经内置浏览器完成成品图模式切换（版本 12，旧产物提示不一致且发布按钮禁用）、上传与当前 5 圆心对齐的预绘成品底图（版本 13，圆心/样式/标签偏移保留）并生成整套产物（产物版本 13，`FINISHED_MAP`）；下载至 `downloads/v13_finished/` 并核对 PNG：保留原图预绘符号，仅叠加分段距离字与表格，`11.3cm`/`120m` 避让位置保留。浏览器全程 Network 记录 20 个请求、`amap` 请求 0 条。下一步待负责人打印成品图版并核对后发布，进入 App 选手端打卡/OCR 串联验收。
- 2026-12-15 负责人指出成品图运动员版连线穿透打卡点圆圈。核查为测试合成成品底图夹具自身把线画到圆心（`FINISHED_MAP` 保留原图不重绘路线；`BASE_MAP` 渲染使用 `clip_segment_between_circles` 在圆圈边缘截断），非产品缺陷。已重绘合成成品底图使连线止于圆圈外缘并重新上传生成版本 14，产物下载至 `downloads/v14_finished/`，PNG 核对连线不再穿入圆圈，其余样式、标签避让、数值均保留。
- 2026-12-15 GATE-V1.3 串联验收完成：网页端已发布赛事 1（赛事码 `UH4DJT`，路线/点位锁定，路线版本 14、产物版本 14）。主控台通过手机 WebView 调试桥接填写并报名选手 `GATE13 Runner` / 参赛号 `V1301`，真机完成起表、第 1 点拍 `3C`、第 2 点拍 `7D`、第 3 点拍 `4Y`，停表后 3/3 照片上传；服务端记录：第 1、2 点 GPS 未通过但 OCR 分别识别 `3C`、`7D` 通过，第 3 点 GPS 通过（偏差 40.2m）跳过 OCR，成绩有效、用时 03:38.5，选手已确认成绩，数据库 run phase=CLOSED/outcome=VALID/appeal_state=CONFIRMED。另临时从项目渲染卡片页裁切生成单卡 PDF 供验收打印（`downloads/v14_finished/cards_single_pages.pdf`、`card_*_single.pdf`），未改产品代码。待完成：负责人打印并核对版本 14 成品图双版纸面；对已记录的界面/文案/点标卡样式反馈裁决是否修复或影响 GATE-V1.3 结论，之后由负责人确认 Gate 结果并登记任务表。
- 2026-12-15 负责人确认版本 14 成品图打印核对通过，并确认 GATE-V1.3 人工验收通过；同时要求修复验收反馈的界面、文案与点标卡样式问题，明确不影响 GATE-V1.3 通过结论。任务表已登记 GATE-V1.3 已通过（`db880e4`）；新增 `V1.3-WEB-IMAGE-FIX`、`V1.3-APP-SURVEY-FIX`、`V1.3-CARD-STYLE` 三项修复任务并从 master `db880e4` 创建独立 worktree/分支，登记为开发中（`3343e14`），已生成正式派发模板。
- 2026-12-15 负责人批准 `V1.3-CARD-STYLE/R1` 合入。预检通过：基准 `db880e4f4ac727d95a8ce7300c5cd3c564e8ff7b`，开发 `0adf5c8c87aa4a1a0c475c1cccbf39997b0777b2`，采纳 PASS 报告 `V1.3-CARD-STYLE-R1-DeepSeek-142308.md`（核验者 DeepSeek，0严重/0一般/0建议，SHA256 `AF4A9371953A5CDAE3D37159EF77AD8B2984036E4EBB16F7FE2BB6E24CC6EEBF`），5 个文件均在授权路径内、无任务表/共享契约/历史报告；已以 `--no-ff` 合入 master（merge `64da8f6`），主控台复跑 `pytest tests/unit/test_render_cards.py -q` 13 passed。任务表登记 `06f4c81` 并同步 Excel。收件箱报告已清除，工作树按清理脚本预检/执行/只读复核均 Success（PhysicalStatus Absent / RegistrationStatus Absent / BranchStatus Absent），已合并分支 `fix/v1.3-card-style` 删除。外部阅读导航已更新至版本 `64da8f6` 并同步管理员指南说明。
- 2026-12-15 负责人批准 `V1.3-APP-SURVEY-FIX/R1` 合入。预检通过：基准 `db880e4f4ac727d95a8ce7300c5cd3c564e8ff7b`，开发 `5bd80bdf3c269d466d6284bb54544d75a3246c3a`，采纳 PASS 报告 `V1.3-APP-SURVEY-FIX-R1-DeepSeek-142447.md`（核验者 DeepSeek，0严重/0一般/0建议，SHA256 `8716CD845C1DD15445D86D9C37FAC8CA9F703EC4F2CFAF7D7563D4BDCEFC221C`），仅改 `client/src/mobile/pages/admin/AdminSurveyPage.tsx` 且在授权范围内、无任务表/共享契约/历史报告；已以 `--no-ff` 合入 master（merge `b91a803`），主控台复跑 `pnpm typecheck` 通过、定向 Vitest 4 文件 44 项通过。任务表登记 `6d6d966` 并同步 Excel；收件箱报告已清除，工作树按清理脚本预检/执行/只读复核均 Success（PhysicalStatus Absent / RegistrationStatus Absent / BranchStatus Absent），已合并分支 `fix/v1.3-app-survey` 删除。当前仅余 `V1.3-WEB-IMAGE-FIX` 开发中（分支 `fix/v1.3-web-image-editor` 已有 R1 提交 `fc65fec`，工作树 clean，待独立检验）。
- 2026-12-15 负责人批准 `V1.3-WEB-IMAGE-FIX/R1` 合入。预检通过：基准 `db880e4f4ac727d95a8ce7300c5cd3c564e8ff7b`，开发 `fc65fec8ffd6e8d08cbb3ecd53aa9ff139c61e3b`，采纳 PASS 报告 `V1.3-WEB-IMAGE-FIX-R1-Neon-142540.md`（核验者 Neon，0严重/0一般/0建议，SHA256 `D4A2236947643CEAC48ACC73A6CFA48800FF45734B8FAAFA39C72E525EED80E6`），7 个文件均在授权范围内、无任务表/共享契约/历史报告；已以 `--no-ff` 合入 master（merge `245343f`），主控台复跑 `pnpm typecheck` 通过、定向 Vitest `imageModel.test.ts` 19 项通过、`pnpm build:web` 通过。任务表登记 `662dea3` 并同步 Excel；收件箱报告已清除，工作树按清理脚本预检/执行/只读复核均 Success（PhysicalStatus Absent / RegistrationStatus Absent / BranchStatus Absent），已合并分支 `fix/v1.3-web-image-editor` 删除。外部阅读导航已更新至版本 `245343f`，管理员指南说明与图 20/21 已同步。至此验收反馈三项修复任务全部闭环，当前无在途开发任务。
- 2026-12-15 负责人要求查看 UI 修复后 Web/Android 界面：master 临时构建带修复的调试 APK（`client/android/app/build/outputs/apk/debug/app-debug.apk`，6837415 bytes）覆盖安装到 `ca3b0b06` 保留数据；隔离展示库复制自 gate-v13 验收库（`C:/Users/Administrator/.codex/gate-v13-evidence/showcase/data`，事件 1 置为 DRAFT），后端临时监听 18510 供 Web 图片编辑器与 App 草稿采点登录展示；App 本地新增只读采集集合副本用于显示卡片操作按钮（原已上传集合未改）。展示页 `docs/reviews/inbox/ui-showcase/index.html`（忽略目录，展示后清理）与浏览器标签；展示服务为临时环境。

## 在途执行者与协作注意

- 2026-12-15：负责人批准清理 V1.2-MAP-PAPER-DISTANCE 残留。主控台在 master 执行 `git worktree prune` 移除失效 worktree 注册 `C:/Users/Administrator/.codex/worktrees/v1.2-map-paper-distance/Orienteering`（gitdir 指向不存在位置），并执行 `git branch -d codex/v1.2-map-paper-distance`（`10f0388`，已为 master 祖先）。宿主机侧核实残留物理目录为空（条目 0），写入外部证据 `C:/Users/Administrator/.codex/tmp/v1.2-map-paper-distance-cleanup/evidence.json` 后，按 `scripts/cleanup_worktree.ps1` 预检 Success（PhysicalStatus Ready / RegistrationStatus Absent）、执行 Success（PhysicalStatus Absent / RegistrationStatus Absent / BranchStatus NotRequested）、只读复核 Success（PhysicalStatus Absent / RegistrationStatus Absent）；物理目录、Git 注册与分支均复核 Absent。残留的检验隔离根 `C:/Users/Administrator/.codex/tmp/v1.2-map-paper-distance`（含 samples/、check_scale.py、commit-msg.txt、make_long_samples.py、make_samples.py）经宿主机盘点生成临时副本证据 `C:/Users/Administrator/.codex/tmp/v1.2-map-paper-distance-cleanup/temporary-copy-evidence.json`（inputs 为基准 `9cf0a43424876c160da997cd59e782aec1d7b27b` 与开发 `10f038826662e3979c6b08b1c80a5bf7da3942a6`），`scripts/cleanup_worktree.ps1` 预检 Success（PhysicalStatus Ready）、执行 Success（PhysicalStatus Absent）、只读复核 Success（PhysicalStatus Absent）；TemporaryCopyPath 复核为 Absent。至此 V1.2-MAP-PAPER-DISTANCE 工作树、分支与检验隔离副本残留全部清理完毕。

- 2026-12-14，`IMG-4/R2`（开发 `284a06e`，基准 `c36234b`，采纳 PASS 报告 `IMG-4-R2-Neon-221800.md`，Neon，0严重/0一般/3 T级建议不阻断，SHA256 `5050ECE0774C57FEC68C6AE71BC4718E456A6F021F5268922AF7560C12031765`）已合入 `master`（merge `4c844cf`），任务表登记 `0902ac7`；收件箱报告与已盘点忽略项随 `cleanup_worktree.ps1` 预检、执行与只读复核一并清理，物理目录、Git 注册与已合并分支 `feat/img-4-web-editor` 均复核为 `Absent`；外部阅读导航 `D:/Learning _projects/定向越野文档/我的定向越野资料导航.md` 已同步管理员指南说明与版本。至此 `v1.3` 全部 4 项代码任务（`IMG-1`–`IMG-4`）均已闭环合入 `master`。

- 2026-12-14，负责人批准清理后，V1.2-MAP-EXTENT 工作树已按清理脚本预检、执行及复核，物理目录、Git 注册与已合并分支均为 Absent；自动生成的工作树本地开发密钥及测试环境已按盘点清理。V1.2-MAP-PAPER-DISTANCE 的空目录仍有失效 Git 注册，清理脚本预检因无法读取 git-dir 失败，物理目录、注册和分支均保留，未绕过脚本。检验隔离副本仍保留。

- 2026-12-14，负责人确认 GATE-V1.2 人工验收通过，任务表登记 a945a43。双区域 10 点样例基准 659ba3c，证据 C:/Users/Administrator/.codex/gate-v12-evidence/school-two-areas-10/（选手及工作人员版 PDF、PNG）；真机指南针、真实高德地图范围与两版实印检查均按负责人确认通过。历史停点按当时现场保留。

- 2026-12-14，V1.2-MAP-EXTENT/R1 开发 105e63c 已合入 cc28979，采纳 PASS 报告 V1.2-MAP-EXTENT-R1-Codex-152000.md（0严重/0一般/0建议，SHA256 4F1DDDFDC6FBBA6395241AB1D2AFE9455D9E5EBA92A64EE9E66D828430D9AB92）已按收口清理；任务表登记 5b6fd29。真实高德导出及双版地图范围、比例尺和纸面距离实印补验仍待完成，GATE-V1.2 未通过。清理预检遇未放行忽略内容，工作树内 server/data/.app_secret_key 归属待核，保留整个工作树、Git 注册及分支；另保留检验隔离副本 C:/Users/Administrator/AppData/Local/Temp/extent-review-01a27369，须按清理流程核验。

- 2026-12-14 GATE-V1.2 停点：负责人确认基准 aab3aba 的指南针真机横屏、锁角、磁北/真北等现场检查及双版地图实印尺量、可读性通过。设备 2203121C，APK SHA256 DA297E2B134D951A2616BC82075692FD3AEA6272397B5922A07C510CF08D4046，证据根 C:/Users/Administrator/.codex/gate-v12-evidence/master-aab3aba/。地图范围过大待 V1.2-MAP-EXTENT 修复并补验，Gate 仍待人工验收。任务工作树 C:/Users/Administrator/.codex/worktrees/v1.2-map-extent/Orienteering，执行者待负责人转发后确认，隔离根 C:/Users/Administrator/.codex/tmp/v1.2-map-extent，端口18484/15484。

- 2026-12-14，横屏修复 bba8ad6 与纸面厘米修复 3e799a7 已合入，GATE-V1.2 待真机横屏与两版 PDF 实印尺量。指南针工作树、收件箱、注册及分支清理完成；地图收件箱已清，工作树仅余空根目录，删除遇 Windows 占用（Win32=32），Git 注册待清理。

- `V1.2-COMPASS/R7`（已闭环合入）：开发 `934ce44`（Trae(DeepSeek)）、采纳 PASS 报告 `V1.2-COMPASS-R7-Neon-021200.md`（Neon，0严重/0一般/2 T级建议）随 merge `18783de` 合入 `master`，历史报告清理 `bf39250`，收件箱已清空，任务表登记 `1d356ca`；主控台合入后复跑 `pnpm typecheck` 与定向 Vitest 126/126 passed。工作树与分支清理核验中（户外真机指南针与真实地图试印待后续安排）。
- `V1.2-MAP-ENHANCE/R1`（已闭环合入）：开发 `bf2dea9`、采纳 PASS 报告 `9b96ea8`（Neon，0严重/0一般/3非阻断建议 T1–T3）随 merge `266174f` 合入 `master`，临时报告清理 `8966d65`，任务表登记 `8e33d2f`；主控台合入后复跑定向 pytest 63 passed。工作树与分支清理核验中（人工真实试印待后续安排）。
- `V1.2-COMPASS-REFACTOR/R1`（已闭环合入）：开发 `c1dc5c3`（Trae(DeepSeek)）、采纳 PASS 报告 `V1.2-COMPASS-REFACTOR-R1-Neon-120800.md`（Neon，0严重/0一般/0建议）已合入 `master`，收件箱已清空，任务表登记 `a1f6ebf`；主控台合入后复跑 `pnpm typecheck` 与定向 Vitest 121/121 passed。工作树与分支已清理。
- `V1.2-DOCS-SYNC/R1` 已合入 65c6c0c，登记 689b492；采纳报告 V1.2-DOCS-SYNC-R1-Codex-133707.md 的 SHA256 为 7FF4E001382D9865200F57081A277BA779BBA289645ECD556DB5EA2594E85C23，收件箱随工作树清理；目录、注册及分支复核 Absent。外部阅读导航已更新；地图厘米距离与横屏裁切修复已合入，待实印尺量与真机补验；已登记顺带对齐 `admin.md:35` 与 `TECH_PLAN.md:93` 的 `PUBLIC_BASE_URL` 文档口径，以及固定 20Hz / JS 单侧 1500ms 看门狗两项规格调整。

- `M5-WEB-PUBLISH/R1` 已合入（`eb7c3d1`，采纳 PASS `ae6b316`），临时报告已清理，工作树物理目录、Git 注册和分支均复核为 Absent。网页已默认走真实接口，显式开发模拟开关为 `VITE_ENABLE_ARTIFACT_MOCK=1`；主控台已完成合入后网页复验。

- `M5-APP-COPY/R2` 已合入（merge `a904af7`、采纳 PASS `bd851cb`、报告清理 `2ec847a`）；工作树物理目录、注册、分支均复核为 Absent。

- `M4-GATE4-SCAN/R2` 已合入（merge `d47054f`，采纳 PASS `f0259e1`，报告清理 `2f9f356`）。报告称小米 12 Ultra 已恢复验收地址 18340；隔离真机已验证识别，GATE4C/410 双机领用与旧凭证失效仍待复验。首次清理遇 Win32=32；重试时核实空目录及已合入提交，注销失效注册，并按 §C 使用外部证据清理。复核物理目录、Git 注册及已合并分支均为 Absent。

- `M5-USER-GUIDES/R2` 已按负责人批准方案处理 README，合入 0c24ab6。工作树目录、注册、分支复核均为 Absent。个人导航六处已直连主干，原快照保留。指南定稿剩余范围见任务表。

- `M4-UI-FEEDBACK/R3` 已合入（merge `c8a781f`、报告清理 `1286e81`）。负责人书面追认 R2 测试路径及保留 R3 修改，登记见任务表。失效 Git 注册已注销；负责人关闭可能占用的窗口后，使用既有外部证据按 §C 重试，复核物理目录、Git 注册及已合并分支均为 Absent。

- `M4-GATE4-SCAN/R1`：负责人指定 Codex(Sol) 开发；执行会话标识待执行者接收后提供。worktree、基准、端口与授权见 TASKS.csv。交付前保留双机和 GATE4C/410 供后续真机复验。

- `ENG-WT-CLEANUP`：已闭环。开发 `65dd025` + 采纳报告 `e043f6d`（Qoder，PASS）随 merge `2df9756` 合入，报告清理 `7ac525d`，任务表登记 `0c4fe00`；worktree 与分支已按新 skill §C 用清理脚本预检/执行/复核，物理目录、注册、分支均为 Absent。2026-12-13 已按 §C 全部清理 `C:/Users/Administrator/.codex/tmp/eng-wt-cleanup-runtime/` 下 5 个开发侧回归残留目录（`regression-5f56...`、`regression-6615...`、`regression-7813...`、`regression-eee8...`、`regression-f0a4...`），逐项预检、执行与复核 `PhysicalStatus` 均为 `Absent`，目录已清空。
- `M5-1`：已闭环。R1 开发 `d8a9307`/`b2eb8ad`/`b63f051`、R1 报告 `db0e69f`（NEEDS_FIX）、R2 修复 `6f3c126`、R2 采纳 PASS 报告 `2274fd7` 随 merge `84b33e3` 合入；报告清理 `a4fc8f7`，任务表登记 `acae28b`。合入前主控台在任务工作树补跑 `pytest tests/heavy -m heavy -q` 9 passed（50人压测50/50有效、回执p95 444.6ms、上传p95 1711.1ms）及 `playwright --list` 1 用例。源码发布验收保留以上证据。签名构建按分发需要，真实高德按实际私用范围补验。
- `M5-2`：已闭环。R1 开发 `c6f91d3`、R1 报告 `e7c9ca5`（NEEDS_FIX）、R2 修复 `5b2b03c`、R2 采纳 PASS 报告 `51e0c02` 随 merge `9b73e3b` 合入；报告清理 `3ebd5f1`，任务表登记 `e44e9cd`。GATE-5 文档巡检已修正 README/TECH_PLAN 中的 M5-1 在途说明、Playwright 配置路径和 `PUBLIC_BASE_URL` 配置说明。
- 接管时核对 Git 与任务表，无在途执行者或活跃开发 worktree。M4-GATE4-UX（merge `c3ae99a`）及 ENG-WT-CLEANUP-PERF（merge `f07dd8f`）的采纳报告与开发提交均已进入 master。
- 本轮治理修改 AGENTS.md、PLAYBOOK.md 和本记录时未改写 `.trae/skills/orienteering-master-console/SKILL.md`；ENG-WT-CLEANUP 合入时会带入该 skill 的清理流程接入（§C），合入预检须保留现有状态机、模板与标题规则不被覆盖。
- `M4-GATE4-ENTRY`：R1 已闭环，开发 `a8945b4`、采纳报告 `6605088`（Qoder，PASS）随 merge `32f80f4` 合入 master；临时报告已清理；任务分支与 worktree 已注销。入口补丁已随571d60b调试包覆盖安装，待真机复验。

## GATE-4 真机现场

- 最终补验已完成：GATE4C/410 双机扫码接管，权限申请、预览、识别填入、领用与新旧凭证复核均通过。两机安装包基准 59f2a06、哈希一致；证据 `C:/Users/Administrator/.codex/gate4-evidence/takeover-two-device-verification.json`。以下保留各阶段现场历史。

- 待补跑 OCR 手机拒关：独立运行根 `C:/Users/Administrator/.codex/gate4-evidence/ocr-phone-fixture`、SQLite `app.db`、端口 18341；赛事 `GATE4E`（ID 1）、425 的合成记录已就绪且一条 OCR 为 PENDING。从 server 目录以该 DATA_DIR、DATABASE_URL 与 PUBLIC_BASE_URL 启动 `.venv/Scripts/python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 18341 --lifespan off`；仅此独立环境关闭后台消费以稳定复现。真实预览确认 pending_reruns=1、verifying=[]、两种关赛均不可用。小米 17 Ultra 已建立 18341 reverse，18340 映射仍在。小米 17 Ultra 截图 36978.jpg 显示待补跑 OCR 为 1、拒关提示及正常和强制关赛按钮均不可用，单独待补跑 OCR 真机拒关通过。临时服务与 18341 映射已关闭，18340 后端健康且映射保留；待手机设置恢复 18340。

- GATE4D 强制关赛复验通过：截图 `36975.jpg` 显示未勾选待核时处置时有拦截提示，后台仍 PUBLISHED/v7；勾选后截图 `36976.jpg` 显示已结束、榜单已锁定、无预览刷新失败提示。隔离数据库核实 ENDED/v8，423 CLOSED/INVALID/REJECTED，424 CLOSED/INCOMPLETE_UPLOAD 且保留停表回执及缺件原因；真实锁定榜单仅 421，采用核准用时 65.0 秒。剩余双机扫码和单独待补跑 OCR 真机验证，GATE-4 仍待负责人确认。

- 拒关复验：小米 17 Ultra 截图 `36973.jpg` 显示快照 v6、424 核验中提示及两个关赛按钮禁用，真实预览接口确认两类关赛均不可用。负责人真机备忘：① 关赛页「刷新」按钮的状态样式变化不明显；代码已有加载期间图标旋转，待核对反馈是否容易察觉。② 设置页点击「保存地址」后，界面状态变化不明显，未看到明确的保存成功提示；待核对成功反馈。待补跑 OCR 的正常/强制关赛接口回归通过（pytest 1 passed），单独手机场景仍待。配合下一项验收已将合成样例 424 恢复为停表缺件；真实预览确认 424 缺件、423 待核时，正常关赛不可用、强制关赛可用。

- 继续其他真机验收：隔离库新增 `GATE4D`（event_id=3，已发布，沿用原演示 PIN）。仅合成测试资料，421 核时甲、422 核时乙、423 关赛保留均已核实为 PENDING。小米 17 Ultra 已核准 421 为 65.0 秒；截图显示 421 已处理摘要保留原位、422 和 423 仍待核时，隔离库只读核实 421 APPROVED/65000ms、422 与 423 PENDING。已核实 422 最终驳回（CLOSED/INVALID/REJECTED），423 仍 PENDING。独立合成样例 424（run_id=14）已置为 FINISHING/VERIFYING，赛事仍 PUBLISHED/version 4。停点：在手机关赛页刷新并核对 424 核验中提示及正常与强制关赛拒关表现。423 保留给后续强制关赛。保留 GATE4C/410 供双机扫码修复复验。

- GATE-4 真机缺陷（2026-12-12，UTC+8）：`GATE4C` 的 410 号已报名。小米 12 Ultra（ADB `ca3b0b06`）首次点「扫描接管二维码」，负责人确认系统未弹相机权限申请；截图显示取景框为播放图标、下方仍为「正在扫描」。ADB 核查 `android.permission.CAMERA` 为 `granted=false`，AppOps 为 `ignore`。预期在未授权时发起权限申请，不能打开相机时提供准确反馈与领用途径。当前扫码接管验收受阻；手动授权或输入取回码仅用于辅助验证。负责人手动授予后复现相同播放图标。ADB 确认权限为 granted=true、AppOps 为 foreground，取样时无活动相机客户端。代码中 SettingsPage 调用共享 startQrVideoScan，经 ZXing decodeFromConstraints 请求 WebView 后摄视频流；报名扫码共用该入口，尚未确认是否同样受影响。权限请求与取景预览的运行时根因待定位。

- 双机准备（2026-12-12，UTC+8）：主机小米 17 Ultra（上午测试机，ADB `8ef364e5`，设备型号 `25128PNA1C`）与副机小米 12 Ultra（负责人暂用称呼，ADB `ca3b0b06`，设备型号 `2203121C`，商品型号待手机端确认）均获 ADB 授权。从 master `3fb9916` 构建 GATE-4 调试包，SHA-256 `723B0B4E33CB15A044163FCC1CB8859FE77CF84BA30EBA9AD35CC8E3A3915A2B`，两机 `adb install -r` 均成功并经 `pm path` 核实。两机均已建立 `tcp:18340 -> tcp:18340`，主机后端健康检查通过。已在隔离库新建扫码接管复验赛事 `GATE4C`（event_id=2，合成赛道，空参赛名单，沿用旧验收赛事 PIN）；HTTP 查询确认新赛事 PUBLISHED、旧 `GATE4A` 仍为 ENDED。停点为小米 17 Ultra 报名一个测试选手，随后签发接管二维码，由小米 12 Ultra 扫码领用。

- 接管复核：127.0.0.1:18340/health 返回 ok，本地 SQLite 文件存在，ADB 真机在线，db reverse --list 未见映射。已记录的最后安装包基准为 571d60b，手机当前包哈希未重新核验。GATE4A 已关赛，UX 修复需重新构建并安装调试包、恢复反向映射，并使用新赛事复验。

- 手机 ADB 序列号：`8ef364e5`，设备型号 `25128PNA1C`。SDK ADB：`C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`。
- 2026-12-12 13:48:45（UTC+8）已覆盖安装最新调试包，构建基准 master `571d60b`（含管理员入口补丁），SHA256 `1673BFDD5E13FD965665629CEB5A51CF8CBC66C8D6528C8FDBA7B0E405ABB370`。assembleDebug通过，覆盖安装保留应用数据；GATE-4赛事查询及18340服务正常。待用户打开App验证入口及登录。
- 用户已经按要求自行清除旧应用数据并设置服务器；最后截图停在选手报名页，已查询到 GATE4A，尚未指导其报名。不要让用户为进入管理员页创建选手记录。
- 独立后端：`http://127.0.0.1:18340`；手机服务器设置同地址，通过 ADB reverse 连接。最近健康检查正常；启动进程由当前会话终端维持，终端会话ID不是跨平台恢复依据。
- 数据根：`C:/Users/Administrator/.codex/gate4-evidence/runtime/data`；SQLite：该目录下 `app.db`。应用签名密钥由该目录 `.app_secret_key` 保存，勿打印或提交。运行时若丢失该文件，不得悄悄生成新密钥导致旧令牌失效。
- 恢复既有环境：先检查端口占用及启动命令，不重复启动或杀掉未知进程；仅在服务确实已停止时，在仓库 `server` 目录执行：

```powershell
$env:DATA_DIR='C:/Users/Administrator/.codex/gate4-evidence/runtime/data'
$env:DATABASE_URL='sqlite:///C:/Users/Administrator/.codex/gate4-evidence/runtime/data/app.db'
$env:PUBLIC_BASE_URL='http://127.0.0.1:18340'
.venv/Scripts/python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 18340
```

- 连接恢复：`adb -s 8ef364e5 reverse tcp:18340 tcp:18340`（使用上面的完整ADB路径）；验证 `/health`、赛事查询及手机设置。不要修改 GATE-3 的18330服务或复用它的数据库。
- 预置测试赛事码：`GATE4A`，event_id=1。演示PIN及样例清单仅从本地 `C:/Users/Administrator/.codex/gate4-evidence/scenarios.json` 读取。G401核时批准、G402最终驳回、G403申诉与OCR、G404接管、G405强制关赛待核时、G406普通成绩；均是专用预置样例，不冒充真实完赛数据。禁止重新播种覆盖用户后续操作。
- 2026-12-12 核时操作：G401已批准65000ms；G402和G405均被最终驳回，服务日志显示分别收到run 2与run 5的POST，用户不确定是否额外操作。未改写原裁决；按用户要求在独立GATE-4数据库新建G407、G408复测样例及G409关赛保留样例，清单 `C:/Users/Administrator/.codex/gate4-evidence/clock-retest-fixtures.json`。下一步先仅驳回G407，逐项核对G408/G409未变，再继续下一条。
- G407/G408已分别手动驳回并核对：各仅出现对应run 7/run 8一次POST、均CLOSED/INVALID/REJECTED，原因分别为GATE-4复测甲/乙；G409仍PENDING。负责人说明G405误操作可能源于处理后列表自动上移，未注意下一条顶到原位置；建议保留已处理折叠摘要、突出姓名及参赛号，待负责人决定是否立项。下一步继续G403申诉原图及OCR，保留G409用于强制关赛。
- GATE-4进展：G401核时APPROVED 65000ms并入榜；G402最终驳回CLOSED/INVALID/REJECTED；G407/G408逐条复测驳回，G409仍待核时。G403手机查看样例原图并补跑OCR：202后DONE、A3匹配；手机裁决ACCEPTED/VALID，榜单63000ms。G404手机签发二维码及6位码成功，主控台使用隔离模拟新设备经真实API领用200、旧令牌401、新令牌200、重复领用409；二维码实际扫码和第二台真机领用未覆盖。证据 `C:/Users/Administrator/.codex/gate4-evidence/takeover-verification.json`。下一步补跑/核验未完成时拒关测试及G409强制关赛确认；GATE-4仍待人工确认。
- GATE-4关赛：隔离pytest test_force_end_checks_verification_before_version_and_applies_dispositions通过，核验中及OCR待完成两种状态下NORMAL/FORCE均返回VERIFICATION_IN_PROGRESS；未覆盖手机禁用表现。手机未勾选G409时前端拦截；随后强制关赛成功，服务端ENDED/state_version12，G404为DNF，G409为CLOSED/INVALID/REJECTED，榜单锁定G403/G401/G406。真机同时显示EVENT_NOT_PUBLISHED及预览刷新失败：AdminEndEventPage.tsx提交成功后仍await load()，end-preview对ENDED返回错误，成功页残留误导性失败提示。需按任务体系修复；不得将GATE-4判通过。
- 已有预检证据：同目录 `preflight.json`。真实管理员接口及照片访问正常；待核时确认返409 CLOCK_REVIEW_PENDING。尚未完成手机管理员操作验收，也未完成关赛/补跑并发及接管实测。
- 下一步：新调试包和新赛事就绪后，验证核时处理后已处理项保留及下一项身份提示、关赛成功后无误报；补齐第二台真机扫码领用和核验或补跑未完成时的手机拒关表现。Gate 最终通过须负责人明确确认。

## 构建与旧证据

- 2026-12-13，使用真实本机高德配置重新验证全新解压 RC1。隔离数据库和存储位于 C:/Users/Administrator/.codex/gate5-evidence/rc1-install/runtime/data，端口18471/15471。pnpm install --frozen-lockfile、uv sync --frozen、Alembic升级、Web构建、后端 pytest 292 passed、前端Vitest 201 passed、typecheck通过，真实地图 Playwright 1 passed。修订候选包加入 DESIGN-LOG.md 以满足文档链接，251文件，SHA256 979AA3EA9251BA78DCE4CB8B0CAEEABA3F40C60C69369A25841385B39D7EC5F2。包内相对 Markdown 链接与 zip 完整性均通过。


- 2026-12-13，cf14572，client 执行 pnpm exec playwright test -c tests/e2e/playwright.config.ts，进程从根 .env 注入三项高德配置，隔离端口18471/15471，1 passed。证据 C:/Users/Administrator/.codex/gate5-evidence/rc1-cf14572/playwright-report.json。个人文档目录 Orienteering-RC1.zip 共250文件，SHA256 cc2587c215a4938c5ed92cb0c7200f39e6cc3be60333c67aeedbc1299e482f52。沿用 github-release/public-files.txt 加入指南，排除内部设计记录及相应入口，仅候选包补前端配置步骤、移除管理员初稿过时模拟提示。正式发布前沿用这些文档调整。未做解压后全新安装，待人工裁决。

- GATE-5 局域网赛事后续：502 室内屏拍 U3/V7 未自动识别，负责人查看原片后批准申诉有效；501 确认无效。正常关赛成功，截图 36989.jpg 显示已锁榜，数据库核实 ENDED/v16；真实榜单仅 502，用时 48479ms。502 离线停表后 2/2 自动续传，回执等待约 42 秒未计入成绩。负责人另发两张不同距离屏拍原图，使用现有 OCR 独立验证 U3、V7 均可识别；这两张未作为赛事打卡照片。小规模实赛已完成操作链，网页真实出图发布接线与现场屏拍识别仍为已知问题，Gate 仍待负责人裁决。

- GATE-5 局域网双机实赛停点：GATE-5 赛事 A3G37P，501 在线完成、502 离线停表后续传，均收齐2/2并出分 INVALID。502 单调时间 48479ms，服务器回执晚于本机停表约42147ms，等待未计入用时。两机均在室内拍屏，室外点位使 GPS 未通过；502 原片 U3/V7 和方向线完整，RapidOCR 四方向识别到卡片标题但未输出预期字符，屏幕有摩尔纹，具体原因待定位。保留原始记录、照片及后台，不伪造有效成绩。Web 出图/发布面板仍调用 artifactMock，主控台已用真实 API 生成及发布供本次验收；正式工作流问题待纳入任务。

- GATE-5 局域网双机实赛准备：主机小米 17 Ultra（ADB 8ef364e5）、副机小米 12 Ultra（ADB ca3b0b06），均核对现装 59f2a06 调试包哈希与 GATE-4 证据一致。独立运行根 `C:/Users/Administrator/.codex/gate5-evidence/lan/runtime`，SQLite 已迁移；后端监听 `192.168.31.121:18510`，PUBLIC_BASE_URL 同地址；电脑 Web Vite `127.0.0.1:18511` 代理后端并从根 .env 读取高德 Web 配置。后端登录和签名材料来自运行根 `admin-login.txt` 与 `.app_secret_key`，仅存本地。已建草稿赛事 ID 1「GATE-5 局域网双机验收」，限两人；两机已确认 Wi-Fi 连通；赛事路线版本 3 含 U3、V7 两点。Web 产物面板仍接 artifactMock，点击生成仅模拟，后台仍草稿；主控台通过真实 API 生成版本 3 产物并发布，赛事码 A3G37P，真实点标卡 C:/Users/Administrator/.codex/gate5-evidence/lan/cards.pdf。待主机报名并进行在线赛。

- 桌面 Web 预览：从 master `744a881` 重建 `pnpm build:web`，本机 `http://127.0.0.1:18500/login`，隔离根 `C:/Users/Administrator/.codex/gate4-evidence/web-preview`，内含 `app.db` 和本地演示登录配置 `preview-login.txt`。恢复时从 server 设置 DATA_DIR 为该根、DATABASE_URL 指向该 SQLite、PUBLIC_BASE_URL 为本机 18500、ADMIN_PASSWORD 从演示配置读入，然后运行 uvicorn 仅监听 127.0.0.1:18500。演示库含一场发布、一场已结束和一场草稿，已生成地图与照片均为合成占位内容。地图编辑另启本机 Vite 开发预览 `http://127.0.0.1:18501/login`，代理 18500；恢复时将仓库根 .env 的 `VITE_AMAP_JS_KEY`、`VITE_AMAP_SECURITY_CODE` 注入启动环境，从 client 运行 `pnpm dev:web --host 127.0.0.1 --port 18501 --strictPort`，并设置 `VITE_API_PROXY_TARGET=http://127.0.0.1:18500`。后端 Web 服务 Key 从根 .env 读取。已核对前端配置和代理，地图供应商实际显示待用户浏览器确认。

- JDK：`C:/Users/Administrator/.jdks/ms-21.0.10`；ANDROID_HOME：`C:/Users/Administrator/AppData/Local/Android/Sdk`。在 `client` 设置上述环境后运行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 运行 `gradlew.bat assembleDebug`。包位于 `client/android/app/build/outputs/apk/debug/app-debug.apk`；安装前确认手机未进行拍摄或上传，是否保留数据按当前验收需求判断并说明，禁止默认清空所有轮次数据。
- GATE-3 已通过，证据目录：`C:/Users/Administrator/.codex/gate3-evidence/g303-camera-r2/`，核心文件 `receipt-photo-time-verification.json`。该设备旧数据已由用户清除，服务器与文件证据保留。
- 历史残留：原回归样本 `C:/Users/Administrator/.codex/worktrees/m3-gate3-camera/Orienteering` 已于 2026-12-13 按 `SKILL.md` §C（外部证据 `C:/Users/Administrator/.codex/tmp/m3-gate3-camera-cleanup/evidence.json`，`expectedHead` `3da8775c90d5fabf53cf9d8b07cdde5acf7e37d6`，批准忽略项 `client/node_modules`）完成预检、清理与只读复核，物理目录与 Git 注册均报告 `Absent`。当前无已知历史 worktree 残留。
- 2026-12-13 复核并完成 `C:/Users/Administrator/.codex/worktrees/m4-gate4-entry/Orienteering` 清理：使用 `C:/Users/Administrator/.codex/tmp/m4-entry-cleanup/evidence.json`（`expectedHead` `660508870c84bdceaa5202686bc10725d2596c2f`）按 `SKILL.md` §C 执行预检（12s）、清理（22s）及复核，物理目录、Git 注册与分支均报告 `Absent`。
- 2026-12-12 清理 `C:/Users/Administrator/.codex/worktrees/m5-2/Orienteering`：脚本预检 Ready，执行时因文件占用（Win32=32）中止并留下空目录与可修剪注册；已用 `git worktree prune` 注销失效注册、核对残留条目为 0 后删除空目录，并删除已合并分支 `feat/M5-polish-docs`。内容均已在合入提交中，无未核实内容被删除；下次清理遇占用时应先排查占用进程再重试脚本。
- 用户上传附件 `.codex-attachments/` 为未跟踪内容，不属于业务开发遗留；保留，不暂存或清理。
- 远程WebView调试曾对19222/19223端口尝试转发，HTTP连接超时，未能进入管理员页。后续不要把调试绕过入口当作产品可达性通过证据；如需清理旧转发先检查归属。

## 决策与其他遗留入口

- 负责人确认 Android 图标与启动画面为 AI 生成素材，保留于公开候选；负责人已确认许可证、第三方资源及公开文件范围事项闭环；实际公开快照按确认范围筛查。负责人裁决本次屏拍 OCR 验收通过：实赛照片未自动识别、后续独立照片识别成功的证据均保留；网页真实出图发布接线仍为首发条件。运动员海报与六页 A5 小册子已获认可。

- Web 路线编辑器点位图形（负责人截图，演示草稿 `/events/3/course`，待立项）：现有双环圆形不符合预期。打卡点统一用细线单圆环并保留序号；直径参考当前内环，线宽参考当前外环。起点用无序号的细线单圆环，直径与打卡点一致；终点用大小和线宽与圆环近似的空心三角形。地图标记和右侧点位列表的图形须同步，编辑提示中的旧符号及相关文档图例、示例图同步检查并更新。地图单独绘制的 GPS 容许半径属于判分覆盖范围，验收时与节点描边区分。排查入口为 CourseMap.tsx、course-map.css、CourseEditor.tsx 及 PRD、TECH_PLAN、ui_demo.html；现有 TECH_PLAN 的旧图例涉及打印套印，印刷产物是否同步调整待单独明确。

- 负责人要求后续提出生成任务供派发时，主控台直接准备工作树、登记并给出可转发的正式开发指令，按任务表推荐执行者，无需另等一句逐项派发确认。

- 2026-12-13（UTC+8）GitHub v1.0.0 正式发布完成：基于 `master @ 5a6874c` 创建孤立分支 `main`（根提交 `9ba180f`，含 272 个公开文件，已排除 101 个内部协作与治理文件并清理 2 处低敏路径/断链），仅推送 `main` 分支与 `v1.0.0` 标签至 `https://github.com/guqiancheng/Orienteering.git`（本地 `master` 完整历史保留）；基于最新 `master @ 5a6874c` 重新构建 `Orienteering-v1.0.0-debug.apk`（`6.96 MB`，SHA-256 `7cb5afe589ca46056cf79037433746d5400f556d2e17c11a6ea583d0a7b08303`），已上传并发布为 `https://github.com/guqiancheng/Orienteering/releases/tag/v1.0.0`；本地备份位于 `D:/Learning _projects/定向越野文档/Orienteering-v1.0.0-debug.apk`。
- 2026-12-13（UTC+8）负责人书面确认遗留事项收口裁决：① 清理 `AGENTS.md` 已到期的临时多模型调度规则（`5c14e0e`）；② 书面确认维持 `API-SYNC-1` 与 `M3-3` 已合入登记并关闭历史独立性备注；③ 选手端 `VITE_PLAYER_API_MOCK` 过渡开关（默认关闭）、Web 路线编辑器点位图形调整、`M5-USER-GUIDES` 选手指南真机截图/印刷打样、`M5-WINDOWS-DEPLOY` T1–T3 均延后至 v1.1 按需处理，不阻塞 v1.0 源码发布；④ 下一步基于最新 `master` 生成 GitHub 孤立分支公开清单与敏感项筛查报告，待负责人确认后正式推送。
- 目前无已获批但尚未登记的合入决定。重型测试延期至M5-1、GATE-5前完成的裁决已在任务表登记。
- Web产物接线的artifactMock遗留、选手过渡mock归属，以及历史独立性备注，逐项读取TASKS.csv对应行；不得依据本文件自行关闭或扩大授权。M1-2境外边界按负责人已明确的中国大陆使用范围保留历史备注，不自动派发境外修复。
- 新会话若无法访问外部证据目录，明确标注缺失并从已有Git登记核对，勿将路径存在与否或旧记录文字当作验证成功。
