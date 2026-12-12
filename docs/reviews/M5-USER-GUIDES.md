# M5-USER-GUIDES / R2 采纳独立检验报告

结论：**PASS**（0 严重、0 一般、0 T 级建议）。核验者 Codex(Astra)，本会话未参与本轮开发；依负责人直接派发，作为本轮采纳报告作者。

## 固定对象与授权核对

- 工作树：C:/Users/Administrator/.codex/worktrees/m5-user-guides/Orienteering；分支 codex/m5-user-guides。
- 总基准 2213d4983b5007d49f4740588f8157e273314724；初稿 7dc9f09b50c5aa6d8e622c9a755b01b113aeb687；R1 开发 1d8b75c3e04647c6f48e62e7803e068e57a57185；R2 基准/前轮报告 bc7c4974813b5aa2959fc8ba497f209a38ad78bc；固定开发 4797a68ef42b2a76bc8996924a370d6ac60a7f67。
- 开始及报告写入前 HEAD 均等于固定开发，暂存、未暂存、未跟踪均为空。本会话标题已按指令设置。
- 已从主目录 master 读取最新 AGENTS.md、TASKS.csv、PLAYBOOK.md、TECH_PLAN §6.2.1/§6.3，结合任务分支和 master PRD §3.2、实现核查；核验时 master 为 64d663984778ae3342082500de34da9ee9eb59fc。
- git show / git diff 逐提交核查 7dc9f09、1d8b75c、bc7c497、4797a68 及总差异。前两提交仅 README 和授权指南目录，前轮报告仅 reviews；R2 仅 guide-v2.html 和 DESIGN-LOG.md，无业务、任务表、共享契约、数据库迁移及运行配置改动，无新增并发路径。
- master 相较任务基准的 LobbyPage 文案变化已明确核对：当前按钮为“核对起表状态”，保存参赛状态失败提示为“本机已起表，但参赛状态未保存”。startRunWithRuntime 的本机先起表再 flush 顺序未变化，无共享契约同步要求。

## R1 G1 复核：已关闭

- 位置：docs/user-guides/player-illustrated/guide-v2.html:39；DESIGN-LOG.md:52、59。
- 原问题为“一般”：失败时本机可能已计时，不能保证起表失败不会开始计时。
- 修订明确“起表失败不一定表示未计时”，先核对状态；仅在提示本机已起表但状态未保存时建议联网后点“核对起表状态”；仍无法继续联系工作人员，避免盲目重复起表。符合当前实现，未承诺异常时一定可恢复。
- 复现验证：从固定提交提取真实 startRunWithRuntime，仅移除 TS 类型，注入成功时钟快照及抛出 disk full 的 flush。结果 error=disk full、localStarted=true，快照未撤销；新文案准确覆盖这一失败分支。正常离线本机起表不依赖同步网络调用，联网说明仅用于异常后的服务器状态核对。

## 独立轻量验证

隔离证据根 C:/Users/Administrator/.codex/tmp/m5-guides-r2-review，用 git archive 导出 4797a68 静态文档快照。未启动业务服务、未使用数据库/业务存储或监听端口，未触碰 18340 环境。临时浏览器已关闭；静态快照与验证证据保留供复查。

- node check.cjs：Playwright Chromium 离线打开固定快照，0→1→2→3→4→5→6→1→0 切页通过；pageerror=0，各页 article 高度无溢出，文字块无横纵溢出。
- 第 3 页 page3.png 已目视检查，新增长文及三条异常说明完整，无重叠或裁切；article scrollHeight=clientHeight=1135。
- node repro.cjs：上述保存失败分支复现通过，证据 start-failure.json；非真机存储故障验证。
- 两段内联脚本 node --check 均通过；git diff --check 2213d49 4797a68 通过，报告差异检查通过。
- 未执行全量业务测试、真机比赛或正式印刷；本轮仅文档修正，未重复重型验证。

## 交接与剩余范围

本轮可交负责人决定合入，仅提交本报告，不改业务、指南或任务表。HTML 示意交付按已确认授权核验；真实截图、印刷打样、Markdown 初稿旧文案与管理员真实发布说明等原任务剩余事项继续保留，不视为原任务全部完成。下附 R1 报告作为历史记录，其 NEEDS_FIX 已由本轮复核替代。

---

# M5-USER-GUIDES / R1 采纳独立检验报告

结论：**NEEDS_FIX**（0 严重、1 一般、0 T 级建议）。核验者 Codex(Astra)，本会话未参与开发。

## 固定对象与范围

- 工作树：C:/Users/Administrator/.codex/worktrees/m5-user-guides/Orienteering；分支 codex/m5-user-guides。
- 基准 2213d4983b5007d49f4740588f8157e273314724；初稿 7dc9f09b50c5aa6d8e622c9a755b01b113aeb687；开发 1d8b75c3e04647c6f48e62e7803e068e57a57185；前轮报告无。
- 开始时 HEAD 等于开发提交，暂存、未暂存、未跟踪均为空。已读取 master 最新 AGENTS、TASKS、PLAYBOOK、TECH_PLAN §6.3 及 PRD §3；核验时 master 为 d2a5195。
- 用 git show 逐提交检查 7dc9f09 和 1d8b75c，并检查基准到开发的完整 diff。共 7 个授权文件：README、admin.md、player.md，以及 player-illustrated 下的两个 HTML、PNG 和设计记录；无业务代码、任务表、契约、迁移或运行配置修改，无新增业务并发路径。
- 按任务授权，本轮允许 HTML 界面示意交付；Markdown 初稿旧文案、管理员发布模拟说明、真实截图和印刷打样为保留待办，不据此要求本轮完成原任务全部事项。当前六页入口和冻结旧版区分清楚。
- 对照固定实现及 master 核查报名、起表、拍照重拍、停表与回执、核时、申诉和换机。无跨版本共享契约变更需要同步。

## G1 / 一般：不能保证起表失败时尚未计时

位置：`docs/user-guides/player-illustrated/guide-v2.html:39`，第 3 页“网络异常”写“起表失败不会开始计时”。

影响：选手看到起表异常后可能误以为尚未计时，继续等待或重复操作，错误判断比赛用时。

依据：固定版本及 master 的 `client/src/mobile/routes.tsx:259-264` 先调用 startRun(snapshot)，再 await store.flush()。raceStore 已写入起表快照，后续 flush 失败不会撤销它。master LobbyPage 的 handleStart 还明确处理“本机已起表，但参赛状态未保存”的分支。不能把起表流程失败一概等同于未计时。

复现：从固定提交提取真实 startRunWithRuntime 函数，用 TypeScript 编译器仅移除类型；注入成功时钟快照、记录 startSnapshot 的 store，并令 flush 抛出 disk full。调用抛错后 localStarted=true，快照仍存在。此为隔离分支复现，未模拟真机存储故障。

建议：删除绝对保证，说明确认起表后可能已在本机计时；异常时核对本机状态和界面提示，必要时找工作人员，不要盲目重复起表。限本轮 HTML 及对应设计记录，不要求修改业务。

复核标准：第 3 页不再将任意失败等同于未计时，离线起表、保存失败及状态核对指引与实现一致。

## 独立轻量验证与证据

隔离目录 `C:/Users/Administrator/.codex/tmp/m5-guides-r1-review`，用于固定提交静态快照及分支复现，保留证据供复查。不启动业务服务，不使用数据库、数据目录或端口，不触碰 18340 环境。

- git archive 导出固定版本文档，以 Playwright Chromium 离线打开 guide-v2.html；0→1→2→3→4→5→6→1→0 切页正常，标题正确，pageerror=0；各页 article 无高度溢出，检查的文字块无横纵溢出。第 3 页截图已目视核查。
- check.cjs / validation.json / page3.png 为预览证据；repro.cjs / start-failure.json 为起表失败复现，结果 error=disk full 且 localStarted=true。
- git diff --check 2213d49 1d8b75c 通过，报告 git diff --check 通过。
- 未跑全量测试、真机比赛或正式印刷；仅文档整合，无需重复业务全量测试。

## 交接

先只读分析 G1 修复方案，经负责人批准后进入 R2。当前不得合入。上述原任务剩余事项继续保留，不能视为全部完成。本次仅提交本报告，未改指南、代码和任务表。
