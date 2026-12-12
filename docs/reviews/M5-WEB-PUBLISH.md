# M5-WEB-PUBLISH / R1 采纳检验报告

结论：PASS；0 严重、0 一般、1 T 级建议。

## 对象与授权

- 基准：72b95695b78bb5a56f524a5f823782b424d611c3。
- 开发：34f3d77a942fdea0d9b99870dbdcd26839a7c521；前轮报告：无。
- 分支 codex/m5-web-publish；工作树 C:/Users/Administrator/.codex/worktrees/m5-web-publish/Orienteering。
- 核验者 Codex(Astra)，本会话未参与本轮开发；负责人直接派发，按最新 AGENTS.md 为采纳报告作者。
- 开始时 HEAD 为固定开发提交，暂存、未暂存、未跟踪文件均为空；基准是开发祖先，区间仅一个开发提交。
- 开发 Trailer 标注 Trae(DeepSeek)，不同于任务表长期推荐；不推测实际底层模型，按负责人固定提交独立核验。

已从主目录 master 读取最新 AGENTS.md、TASKS.csv、PLAYBOOK.md。对照指定基准/分支 PRD §3.1、TECH_PLAN §3、§4.2、§5.1、§6.3，用 git show、git diff 检查全部提交和完整差异。仅改动授权五文件：adminApi.ts、ArtifactPanel.tsx、artifactMock.ts、adminApi.test.ts、client/tests/e2e/admin-flow.spec.ts（前四项均位于 client/src/web/pages）。无共享契约、数据库、配置、任务表或其他业务文件改动。

## 行为、契约与并发

- 默认详情使用后台持久状态；出图、发布、撤回调用已有 POST 契约；无失败后自动降级模拟。模拟须 DEV=true 且显式开关=1，界面有警示。
- 文件下载采用后台相对 download_url 和 fetchBinary 的管理员 Bearer，缺少 URL 时回退契约路径；对照后台描述符和二进制下载接口一致。
- 开始操作清空反馈，HTTP 失败传播错误；成功后重新查询持久化详情。父页查询失败显示错误并移除详情，不继续显示过时操作区。
- 发布二维码按持久描述符鉴权读取 Blob；effect 取消标志隔离失效响应，清理回收对象 URL；撤回后不展示有效报名二维码。
- busy 禁用同面板操作。跨客户端并发仍由后台负责：render 条件登记草稿当前版本，publish 写事务核对版本和整套文件，unpublish 原子核对无报名；前端未绕过或伪造冲突成功。
- E2E 脚本改为真实页面按钮驱动下载并核对五文件哈希，覆盖发布、刷新、二维码加载、撤回和四种失败注入。此项是静态脚本核查，不等于独立运行证据。

## T1：补充生产环境模拟开关回归（非阻断）

位置：client/src/web/pages/adminApi.test.ts:91–96；实现 adminApi.ts:100–101。

复现/核查：用例仅在默认 DEV=true 下切换 VITE_ENABLE_ARTIFACT_MOCK 的 0/1，没有覆盖 DEV=false 且开关=1。当前双条件实现正确，但将来误删 DEV 条件时现有用例不能捕获。

建议与验证：补充 DEV=false、开关=1 时返回 false 的断言，必要时确认此配置调用真实 fetch。无需业务契约调整。

## 本轮独立验证

使用任务专属工作树进行一次无状态轻量验证；fetch 在各测试进程内替身化，命令进程设置 VITE_ENABLE_ARTIFACT_MOCK=0、VITE_API_BASE_URL 为空。不启动服务、不连接数据库、不访问真实高德或现有业务数据，无有状态环境、端口占用或清理残留。

- client 下 pnpm exec vitest run src/web/pages/adminApi.test.ts src/web/pages/view.test.ts src/shared/api/client.test.ts：退出 0，实际执行 2 文件13项，全通过；view.test.ts 不存在，未计入覆盖。
- client 下 pnpm typecheck：退出 0。
- git diff --check 72b9569 34f3d77：通过；报告 git diff --check 通过。

按轻重分层，本轮未重跑真实高德端到端、真实导出、浏览器截图或真机扫码。开发提交自报17项及真实高德E2E 1项通过，仅作交付说明，未在本轮独立认证。

只提交本报告，不修改业务或 master 任务状态。PASS 不替代人工 Gate 与负责人批准合入。
