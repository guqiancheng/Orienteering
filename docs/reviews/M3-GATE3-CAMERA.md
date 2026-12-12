# M3-GATE3-CAMERA / R2 独立检验

结论：**PASS（0 严重 / 0 一般 / 0 新增建议）**。R1 G1 已闭环。实际执行者为本独立 Codex 会话，Trailer 使用 Codex(Astra) 检验角色；本轮未参与实现，仅提交本报告。

## 固定对象、规范与路径

- 基准：873d3db10bc05718a534753f5416a40b5bff2f54。
- 固定开发：41bc64d9a299f2b6a0a1400693fb0a7496331e1c。
- 前轮采纳报告：6aff75c77121c3e7a4c31b7094bdefa9c8adaef0（G1 一般，NEEDS_FIX）。
- worktree：C:/Users/Administrator/.codex/worktrees/m3-gate3-camera/Orienteering；分支 feat/M3-gate3-camera。
- 检验开始 HEAD 精确等于固定开发，暂存、未暂存、未跟踪均为空；落盘报告前再次核对 clean。
- 读取 master 最新已提交 AGENTS.md、docs/TASKS.csv、docs/PLAYBOOK.md；按指定分支 PRD §3.2、TECH_PLAN §4.5 及 §6.3 核验。master 任务表仍登记开发中，本会话不据此改写状态。
- git log/show/diff 核对基准以来全部 4 个提交：d91207e 为 R1 开发；b0ba66f、6aff75c 为 R1 报告及补记；41bc64d 为 R2 修复。R1 业务差异与报告对应，R2 仅修改 client/src/mobile/race/capture.ts 和 client/tests/unit/race/capture.test.ts，均为授权路径。
- R2 相对前轮报告：cameraRecovery.ts、cameraRecovery.test.ts、routes.tsx、共享契约、依赖、锁文件及 Android 均无变化。注意 cameraRecovery.ts 在“基准至最终开发”的累计差异中包含已核验的 R1 改动，不能误称整个任务从未修改此文件。

## G1 闭环与并发证据

| 检查位置（固定开发行号） | 核验结论 |
| --- | --- |
| capture.ts:240–249 | ready 成功后、安装监听前固定启动 pending，只有对应运行的 pending 才获得资格。后续 reserve 不会替换 recoveryTarget |
| capture.ts:252–261 | 资格已关闭或当前 attemptId 不匹配时返回 null；当前运行还必须匹配 pending.runId。结合 raceStore 新尝试生成新 ID 的约束，恢复处理不会跟随新拍摄 |
| capture.ts:267–286 | 成功恢复和丢弃回调在恢复事件串行任务内执行，finally 关闭资格；照片落盘或记录 flush 失败也进入关闭路径，不让失败重放重新作用于新 pending |
| capture.ts:292–304 | reconcile 由外层 runSerialized 入队，其 finally 在同一任务中关闭资格；资格关闭先于链中后续事件执行 |
| capture.ts:295–300、314 起 | 内部选择 initialRecoverySettled: Promise.resolve()，不再嵌套 runSerialized，也不等待包含自身的 whenSettled；外层已确保等待前置恢复，故无自等死锁 |
| cameraRecovery.ts:147–173（沿用 R1） | 监听回调先 enqueue；App.getState 往返屏障保留，已保留重放仍先于调用方 reconcile 入链。资格固定不影响屏障与排队语义 |

前轮复现步骤为：启动 reconcile 清掉旧 pending → 新拍摄 reserve 且等待相机 → 旧成功事件晚到。R2 新增测试以真实 beginCapture 和可控相机 Promise 重现该交错，旧事件不触发 persistCheckpointPhoto，新 pending 保持原身份且无照片，新相机释放后正常进入待确认页。旧取消和跨确认后的重复事件亦有对应通过用例。启动无 pending、reconcile 前首个成功终态后的重复事件均验证忽略。

本轮未发现未解决的严重或一般问题；无需新增修复复现项。

## 六类结果与产品语义

| 类型 | 核查结果 |
| --- | --- |
| 恢复成功 | 原启动 pending 按尝试 ID 落盘并恢复 confirm；不新增尝试、不自动解锁，确认后才完成尝试 |
| 取消 | 丢弃原 pending，停留当前点，资格关闭，可重新拍摄；晚到取消无法清除新 pending |
| 晚到 | 无恢复资格或不匹配原目标时忽略，不落盘、不更改新拍摄；沿用已明确的无归属忽略策略 |
| 无事件 | reconcile 清理无照片 pending 并关闭资格，后续可拍；已有照片 pending 保留，不因自愈丢失 |
| 重复 | 同一已 staged pending 受 photoFile 防护；首个终态和 reconcile 关闭资格后，跨新拍摄的重复亦忽略，不重复落盘或创建尝试 |
| 落盘失败 | 保留原失败语义：丢弃本次 pending、当前点可重拍；记录 flush 失败沿用清理与错误处理。资格关闭不阻塞后续拍摄 |

无归属晚到事件和落盘失败不提供照片找回保证；这是本轮明确沿用的策略，不能把 PASS 理解为新增照片保留机制。正常保留重放恢复路径和原有落盘照片保留未回退。

## 一次隔离轻量验证

用途：固定 41bc64d 相机恢复、G1 交错与相关 race 回归。临时隔离副本由 git archive 导出固定提交 client 和 fixtures：

`%TEMP%/orienteering-camera-r2-review-3c130e68eb0b4cc1b14a5460092fa889`

仅依赖目录用 junction 复用；测试状态使用内存 storage，无数据库连接、真实照片、监听端口或运行服务，测试缓存位于副本。实际执行本地 CLI（与 pnpm 对应命令等价）：

- node node_modules/vitest/vitest.mjs run tests/unit/race/：**5 文件、64/64 通过**，退出码 0。包括屏障重放、异步落盘串行化、成功/取消/晚到/无事件/重复/落盘失败及新增 5 个 G1 边界用例。
- node node_modules/typescript/bin/tsc --noEmit：退出码 0。
- git diff --check 873d3db 41bc64d：通过；报告提交前 git diff --check 通过。
- 验证后检查临时绝对路径处于 TEMP 下及依赖为 junction，先移除 junction，再删除副本；确认 CLEANED=True。未触碰复用依赖内容。

未重复运行单测，未执行重型、APK 构建或真机验证；无界面改动，无截图。GATE-3 相机回收真机复验仍须人工完成。本报告仅给出 R2 独立检验结论，不修改任务表，不代表批准合入。

R1 历史结论保留于 b0ba66f / 6aff75c，不改写历史。