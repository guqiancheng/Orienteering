# M4-GATE4-ENTRY / R1 独立检验报告

结论：PASS（0 严重 / 0 一般 / 3 建议）。首页与设置页均提供可见的“现场管理员登录”入口并进入现有 `/admin/login`；选手查询、报名、凭据与设置功能未回退。

## 固定输入与范围

- 基准 651fb409a4f1116836783c35885cde3434df1c64；开发 a8945b46a4bef3809f12828c70e016b212814460；前轮报告 无。
- 开始时 codex/m4-gate4-entry HEAD 等于固定开发提交，工作区 clean。`651fb40..a8945b4` 仅 1 个提交，逐提交 git show 已核对。
- 差异路径与任务表授权完全一致：client/src/mobile/pages/JoinPage.tsx（+6/-0）、client/src/mobile/pages/SettingsPage.tsx（+5/-0）、新增 client/tests/unit/admin-entry/adminEntry.test.tsx（+106）。未改 routes.tsx、Android 深链、鉴权、API、共享契约、依赖或任务表。`git diff --check 651fb40..a8945b4` 通过。
- 独立性：开发提交由本会话前一底层模型产出（Trailer 自记 CC(DeepSeek)）。核验者先按“同轮自写自审”暂停并报告；负责人在对话窗口切换实际模型后明确指示继续检验，本轮核验由切换后的独立模型执行。开发 Trailer 的 Agent 字段与实际入口可能不符，主控台登记已按实际 Trailer 记录，本报告不改写历史。

## 逐项核查

1. 入口目标为现有路由：JoinPage.tsx:619 与 SettingsPage.tsx:412 均 `navigate(MOBILE_ROUTES.ADMIN_LOGIN)`；常量在 routes.tsx:42 为 `/admin/login`，路由挂载 routes.tsx:340 未改动。无新增路由、深链或鉴权分支。
2. 入口清晰可见：两处均为 `Button variant="secondary"`（白底描边、最小高度 48px）加 KeyRound 图标与文字“现场管理员登录”，符合 DESIGN 组件规范（图标 aria-hidden、文字承载语义、次级动作不抢占主操作）。首页入口位于赛事码查询卡片之后（JoinPage.tsx:619-622），无参赛记录时位于首屏；设置页入口位于服务器地址卡片之后（SettingsPage.tsx:412-415）。
3. 选手流程未回退：JoinPage 仅新增按钮与一个图标导入，查询、扫码、报名、凭据卡片、隐私说明与扫码 Dialog 原样保留；SettingsPage 仅新增按钮，换机领用、服务器地址、清理说明与 Dialog 原样保留。浏览器实测见下。
4. 测试范围合规：新增测试位于授权目录 client/tests/unit/admin-entry/，6 个用例覆盖目标路由常量、首页未查询/已查到赛事/已有参赛记录、设置页无/有参赛记录各入口出现一次，并断言原有控件仍渲染。未改共享测试或既有测试。
5. 并发与契约：改动为纯前端导航，无请求、无状态写入、无共享契约变更；不引入并发面。

## 独立验证（隔离轻量，一次执行）

- 在任务 worktree 内执行：`pnpm exec tsc --noEmit` 退出码 0；`pnpm test` 20 个文件 179/179 通过（原 173 加新增 6）。
- 浏览器实测：隔离 vite 端口 15461（VITE_TARGET=mobile，代理指向 18461，未启动后端，未接触 18340 验收环境），msedge 通道运行独立核验脚本（page.route 拦截 by-code 返回可控赛事）。覆盖：无记录首页入口首屏可见；已发布赛事查询后报名必填校验仍生效且入口唯一；已结束赛事无报名表单但入口可达；已有参赛记录时凭据卡片、“进入候赛/查看成绩”完整且入口可达；设置页有/无记录入口各一次且取回码、服务器地址控件完整；首页与设置页入口点击后均进入 `/admin/login` 并显示“PIN 进入赛事管理”与 PIN 输入；管理员页“返回选手端”、设置页“前往加入比赛”仍回到 `/join`。全部请求停留在 15461。输出 PASS，退出码 0。
- 首次运行在设置页断言处失败，原因是脚本未等待页面渲染（非产品缺陷）；补显式等待后重跑通过，作废首次结果。
- 核验快照 5 张存于 C:/Users/Administrator/.codex/tmp/m4-gate4-entry-runtime/review-snapshots（不入库）：review-join-fresh、review-join-found、review-admin-login、review-join-session、review-settings-session。验证后已停止隔离 dev server；核验脚本与快照留在隔离运行根，未改业务文件。
- 未执行真机验证、Android 打包或 GATE-4 人工验收；这些仍由负责人在合入后重建调试包复验。

## 建议（T 级，不阻断）

- T1：单测以 react-dom/server 静态标记断言入口存在，不触发 onClick；点击跳转仅由浏览器实测覆盖（adminEntry.test.tsx:37）。vitest 环境为 node 且未授权新增依赖，属合理取舍；后续若引入 DOM 测试环境可补点击级单测。
- T2：测试在 beforeEach 静音 console.error（adminEntry.test.tsx:10-12）以抑制 react-router 的 SSR useLayoutEffect 警告，会同时掩盖渲染期其他 console.error；影响仅限本文件，可改为只过滤该警告文本。
- T3：已有参赛记录时首页入口位于首屏之下（需少量滚动，见 review-join-session.png）；任务要求“清晰可见”已在无记录首屏满足，且设置页另有入口，可后续视真机反馈调整位置。
