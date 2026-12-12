# M4-UI-FEEDBACK / R2 独立检验

- 结论：**NEEDS_FIX**。严重 0，一般 1。
- 分支：codex/m4-ui-feedback。检验开始及写入报告前工作树均 clean。
- 基准：96132ab2eef24dca9552954ab170ec57b663dd55
- R2 开发：32d31f1af33229bfad0e74ea851c1971848ced08
- R1 报告：ade42c660f2e5d355db6faf22760ec3d91060333。该报告是 R2 开发提交的直接父，目标为 b7839d24ac76c4c81b1fe23058b9bce1b8f90cd2。
- R2 开发记录为 Qoder，本会话按指定独立检验。

## 前轮结论复核

G1 原报告的两种顺序均已修复。手动失败后自动成功会清除失败条；自动先成功时递增快照序号，随后到达的手动失败提示写明内容已更新。自动成功在空闲、完成或手动在途时不新增状态条。定位：AdminMonitorPage.tsx:78、:90、:154、:175、:296。

## 一般问题

### G1 延伸：较早手动请求在较新手动失败之后回写名单，失败条仍称内容未更新

位置：client/src/mobile/pages/admin/AdminMonitorPage.tsx:81、:154、:167、:265、:296。

按源码可达的请求顺序复现：

1. 现场看板已有名单，点击手动刷新 A，让请求挂起。
2. 5 秒自动轮询发出后令其失败。轮询的 finally 将共享 refreshing 置为 false，尽管 A 仍在途，按钮会重新可点。
3. 点击手动刷新 B，令 B 先失败。在 B 期间没有成功快照，状态条显示「当前显示内容未更新」。
4. 让 A 成功并返回不同的名单。A 更新名单和更新时间、清除原错误并递增快照序号。由于 A 是手动请求，成功路径不发出 autoSuccess；随后 A 的 manualResult 被新的尝试序号过滤，状态条仍称内容未更新。

预期：最新操作的失败应与页面实际应用的快照一致，或者较早的响应应在数据和反馈两处一起丢弃。影响：旧请求的成功会更新页面，让管理员再次看到数据与提示相矛盾。后续成功轮询才会解除该提示。现有测试覆盖较早尝试结果被忽略，未覆盖较早请求的快照仍被应用。本项按页面源码和 reducer 事件顺序复核，未运行浏览器或真机复现。

## 路径与契约

- 逐提交核对：6561db5 为五个管理员页；f517fe5 第二父为 master 2642f7e，继承已合入扫码及主控登记；b7839d2 仅地址反馈；ade42c6 仅 R1 报告；32d31f1 仅现场看板及回归文件 adminMonitorRefresh.test.ts。R2 提交说明将测试文件标为补充批准路径，master 任务表仍保留 R1 授权路径，当前检验可见记录未提供该项原始书面批准。
- 对照 PRD 关赛规则与 TECH_PLAN 预览快照接口、§6.3 验证分层。R2 差异未触及关赛、接管、扫码、地址持久化、共享 API/schema 或任务表。并发风险集中在看板名单更新与反馈采用不同的响应判定。

## 验证

- 固定提交任务工作树执行：pnpm test src/mobile/pages/admin/adminMonitorRefresh.test.ts src/mobile/pages/admin/endEventConfirmation.test.ts src/mobile/native/scanner.test.ts tests/unit/admin-entry/adminEntry.test.tsx。4 文件 29 项通过，含新增看板状态机 6 项。单元测试未启服务、连接数据库或使用实机数据。
- git diff --check master...32d31f1 与 git diff --check ade42c6 32d31f1 均通过。
