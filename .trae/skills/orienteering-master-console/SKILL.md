---
name: orienteering-master-console
description: Run Orienteering master-console checks and approved merges. Use for status, scan, merge, dispatch, 主控台看板, 待检验, 待合入, 合入, 可独立派发提示词. Do not use for feature development.
---

# Orienteering Master Console

仅在 Orienteering 主控台使用这四个入口：`status`、`scan`、`merge`、`dispatch`。用中文输出。

## 通用约束

1. 每次先从主目录 master 读取最新已提交的 `AGENTS.md`（含仍有效的临时调度覆盖）、`docs/TASKS.csv`、`docs/PLAYBOOK.md` 和与任务依赖相关的 `docs/TECH_PLAN.md` 章节。以当前仓库与当前用户指令为准，不凭旧交接参数操作。
2. 确认主目录位于 `master`。`status`、`scan`、`dispatch` 入口保持只读。任务表状态维护独立按铁律 5 及本 skill 的“状态维护”章节执行，仅在主控台已获负责人接管授权、对应节点核对完成且无负责人暂停指令时登记并提交，不得借只读入口触发写入。`merge` 仅在当前用户消息明确批准合入且预检通过后执行合入与收口；正式派发、分支或 worktree 的创建与清理仍须遵守现行规则及负责人授权。
3. 活跃开发 worktree 上限采用用户最新明确指令；默认读取 master 的 AGENTS.md 当前执行口径。与文档中的旧数值不一致时从严并注明，不静默放宽。历史残留须结合任务表、分支和实际提交识别，不仅凭目录名计数。
4. 不把未提交修改视为开发完成，不把分支说明或提交 Trailer 单独视为检验通过证据。发现状态不一致、越权路径、commit 不对应或工作区异常时停止相关操作并报告。
5. 不自动正式派发下一任务，不创建另一套任务状态系统，不代替业务开发或独立检验。

## status

输出当前《全局进度看板》。

### 核查

```powershell
git status --short --branch
git rev-parse --short HEAD
git worktree list
git branch --no-merged master
```

结合任务表识别已闭环（检验通过/已取消）、开发中、待检验、待合入、待修复、待开发及 Gate 状态。需要判断待检验、待合入或交接异常时，按 `scan` 的只读规则继续核查，不凭任务表猜测分支进度。

### 输出

看板固定为两个分区：**一、待负责人处理**在前，**二、状态摘要（无需处理）**在后。措辞用书面口径，不用口语化表述，不使用表情符号；需要负责人行动的事项统一用「待负责人动作」「待裁决内容」等列名。

#### 一、待负责人处理

只列需要负责人给结论或裁决的事项，按实际情况选用下列小节，无对应内容的小节省略。

1. **人工验收**：表格列 `Gate｜验收要点｜当前状态｜待负责人动作`，仅列待人工验收的 Gate；已通过或尚未到达的 Gate 用一行带过。
2. **待裁决遗留事项**：表格列 `序号｜事项｜当前状态｜待裁决内容`，逐条写明现状与需负责人决定的具体内容（如真实接口接线归属、mock 去留、同轮独立性书面确认、规范文本同步）。
3. **待合入**（存在时）：已有 PASS 报告（含待负责人选定采纳的候选 PASS 报告），标注任务、轮次、最新开发 commit 与报告文件/commit，并写明待负责人动作（确认采纳并批准合入）。
4. **待检验**（存在时）：已有最新开发/修复提交且工作区 clean，尚无对应 PASS/NEEDS_FIX 结论，标注任务、轮次与最新开发 commit，并写明待负责人动作（派发独立检验）。
5. **待修复**（存在时）：已有 NEEDS_FIX 报告，标注任务、轮次、最新开发 commit 与报告文件/commit，并写明待负责人动作（批准修复方案或执行；已取消任务在此说明）。

#### 二、状态摘要（无需处理）

只陈述事实，不带动作语气，每条一行：

- **主干**：当前 HEAD、主目录工作区状态、活跃开发 worktree 数／上限、未合并分支与已知历史残留、任务表与 Git 实际状态是否一致。
- **已闭环**：按里程碑汇总检验通过并已合入的任务数量。
- **在途任务**：开发中任务及其工作区状态（尚无开发提交／有未提交修改／已有开发提交）；无在途任务时写明「无」。
- **待开发**：任务清单、当前可新开数量及简要原因；数量为零时说明是并发、依赖、Gate 还是授权限制。
- **本轮变动**：本次合入或登记产生的提交链与验证结果。

不修改任务表，不附带模板 1。

## scan

扫描待检验（含首轮开发完成与第 n 轮修复完成待复检）、检验通过待合入及交接异常。

### 核查

1. 合并去重任务表中的开发任务、`git worktree list` 和 `git branch --no-merged master` 中的任务分支。
2. 对每个候选分支核查：

```powershell
git merge-base master <任务分支>
git log --oneline --decorate master..<任务分支>
git log -1 --format=full <任务分支>
git -C <worktree路径> status --short --branch
```

3. 从提交 Trailer 的 `Task`、`Round`、`Agent`、`Target-Commit`、`Review-Result` 获取线索，再用 `git show`、`git diff` 和祖先关系交叉验证。
4. 同时检查任务 worktree 内的忽略收件箱 `<worktree>/docs/reviews/inbox/`（列出该任务/轮次的候选报告文件，核对其目标开发 commit、严重/一般问题和结论）与历史疑似报告提交（`git show <报告commit>:docs/reviews/<任务ID>.md`）。同一轮在收件箱存在多份候选核验报告属正常并行产出，不构成异常；未经负责人指定采纳（模板 4 / 任务表登记）前，仅列为候选参考，不自动流转状态。若已登记采纳报告不存在、目标开发 commit 不符或分支已继续前进，则标为异常，不列入可合入。

### 分类

- **待检验（首轮开发完成或第 n 轮修复完成待复检）**：已有正式 DEV 或 FIX 提交，尚无针对该提交的采纳报告结论（收件箱中可能已有候选报告待负责人选定），且没有证据表明开发/修复已在该提交后继续修改目标。Rn（n≥2）修复提交同样落入本类，看板须标注轮次以区分首轮与修复轮次。
- **待合入（检验通过待合入）**：负责人已选定或任务表已登记的采纳报告（收件箱报告文件或历史报告 commit）结论为 PASS，目标 commit 等于最新开发 commit，且无严重或一般阻断；任务表状态应为 `待合入`。
- **开发中**：无开发提交，或仅有未提交修改；说明工作区状态，不列入待检验。
- **待修复**：采纳报告为 NEEDS_FIX 或存在严重/一般问题。
- **交接异常**：采纳报告缺失、目标开发 commit 不匹配、分支在采纳报告后新增开发提交、提交归属不清或 worktree 状态妨碍判断。收件箱存在多份候选报告本身不构成异常。

输出任务、轮次、基准、开发 commit、采纳/候选报告文件（或历史报告 commit）、分类和异常说明。只读，不生成合入提交。

## 状态维护（TASKS.csv 状态机登记）

`docs/TASKS.csv` 的状态维护是主控台职责（铁律 5：任务表仅在 master 单写），开发与检验模型不得改动。正常转移、轮次与提交记录统一按 master 的 AGENTS.md 铁律 5。逐项核对交付与报告，状态更新须同步本地 Excel 并独立提交，仅暂存 CSV。如合入分支含历史受跟踪临时报告 `docs/reviews/<任务ID>.md`，删除另行提交；收件箱 `docs/reviews/inbox/` 已被 Git 忽略，合入收口时一次性清除即可，无需额外删除提交。每轮只登记一份采纳报告：在「最新检验结论/问题摘要」写明采纳报告文件名（或历史报告 commit）与核验者；同轮其余候选核验不登记为正式结论，也不单独触发状态流转。具体异常处理如下。

未列转移（失联/中止作废、撤销派发等）须由负责人书面裁决：
- 经负责人裁决无当轮 commit 且 clean 作废 → `开发中`/`待修复` 回 `待开发`（释放名额，可重新派发）；
- 已有当轮 commit 按"未交接提交"关闭 → 置 `待检验`（视同开发完成待检验），由负责人决定补发模板 2 或重新派发；
- 撤销派发 → 置 `已取消`（终态，不再派发）；
- 非 clean、归属不明 → 保持原状态并占用，交负责人裁决。
裁决结果登记任务表并独立提交，禁止仅为通过核对临时改状态。

状态变更提交遵循中文结构化三段式：`type` 用 `docs`，`Task` 填对应任务 ID，`Role` 填 `Docs`，`Round` 填当前轮次；不得夹带业务代码或其他文件。`status` 与 `scan` 仍为只读，不得借此修改任务表，也不得仅凭任务表状态替代分支证据；但须把任务表状态与 Git 实际是否一致列入输出。

## merge

先执行完整预检。只有当前用户消息明确指定任务并批准合入 master，且预检全部通过，才进入写入阶段；否则仅输出预检结果。

### A. 只读预检

1. 确认主目录为 `master` 且无实际未提交差异。以待合入的**最新开发 commit**（兼容历史已提交报告 commit 时以该报告 commit 为待合入点）核对基准与提交链，并读取模板 4 指定的采纳 PASS 报告文件（位于 `<worktree>/docs/reviews/inbox/`；兼容历史报告 commit 时用 `git show <报告commit>:docs/reviews/<任务ID>.md`）：

```powershell
git merge-base master <任务分支>
git log --oneline <基准>..<待合入commit>
git show --stat --oneline <开发commit>
git diff --name-status <基准>..<待合入commit>
```

2. 验证基准是待合入提交祖先，采纳报告中的目标开发 commit 等于最新开发 commit，结论为 PASS 且无严重或一般阻断。
3. 对照当前任务授权和负责人补充授权逐路径审查完整差异。发现 `docs/TASKS.csv`、`docs/TASKS.xlsx`、`docs/reviews/inbox/`、未授权共享契约或其他越权文件被纳入提交时拒绝合入。
4. 核对报告实际覆盖的接口、逻辑和测试；未重新执行的测试不得写成主控台已执行。
5. 输出基准、开发 commit、采纳报告文件（或历史报告 commit）、授权文件清单、阻断结论及是否具备合入条件。用户只要求检查时到此停止。

涉及接口契约同步的批次，先按 master 的 TECH_PLAN §6.2.1 核对固定输入、各任务独立报告、组合测试与类型零漂移证据，以及当前消息对每项合入的批准。预检覆盖整批，禁止以同步任务代替业务检验或扩大路径授权。

### B. 获批后的合入与收口

1. 再次确认 HEAD、工作区和待合入 commit 未变化，然后以 `--no-ff` 合入指定的最新开发 commit（兼容历史已提交报告 commit 时合入该报告 commit），提交信息遵循中文结构化三段式和 Trailer，并记录采纳报告文件名（或历史报告 commit）及检验结论摘要。发生冲突立即暂停并报告，不自动解决、不继续更新任务表。
2. 若分支携带历史受跟踪临时报告 `docs/reviews/<任务ID>.md`，合入成功后独立提交删除。在 master 将任务状态由 `待合入` 更新为 `检验通过`，并登记最终轮次、最新开发 commit、采纳报告文件名/核验摘要和合入标记。
3. 每次修改 `docs/TASKS.csv` 后运行：

```powershell
python scripts/sync_tasks_xlsx.py
```

4. 历史临时报告删除（如有）与任务表登记分别独立提交。只暂存预期文件，不夹带 Excel 或其他本地文件。
5. 确认提交已合入且对应 worktree 无未提交改动后，盘点并一次性清除任务 worktree 内 `<worktree>/docs/reviews/inbox/` 全部中间检验报告（或逐项核实归属后列入 `ApprovedIgnoredPath`），再按本 skill 的“worktree 清理：预检 / 执行 / 复核”流程清理 worktree 和已合并分支。遇到锁、非 clean、长路径或清理失败时停止相关清理并报告，不强删未核实内容。
6. 最后重新核对任务表、`git worktree list`、`git branch --no-merged master` 和主目录状态，输出《全局进度看板》。不自动附带下一任务模板 1。

### C. worktree 清理：预检 / 执行 / 复核

清理是获批 `merge` 的收口步骤，不替代用户批准合入、采纳 PASS 报告、完整差异核查或任务表登记。`status`、`scan`、`dispatch` 不得调用执行模式。单独清理历史残留或临时副本时，必须有负责人对该目标和清理动作的明确批准；脚本不得自动修改任务状态、Excel、业务文件或共享契约。

1. **预检（默认只读，不删除目标）**。在主目录固定仓库、目标、分支和允许根目录，不得以整个磁盘或任务根目录本身作为清理目标：

```powershell
$cleanup = @{
    RepositoryPath = 'D:/Learning _projects/Orienteering'
    WorktreePath = '<已合并工作树的绝对路径>'
    Branch = '<已合并分支>'
    AllowedRoot = '<明确允许清理的父目录>'
}
$plan = & scripts/cleanup_worktree.ps1 @cleanup
$plan | Format-List
if (-not $plan.Success) { throw ($plan.Errors -join [Environment]::NewLine) }
```

已注册工作树由 Git 核对注册、HEAD、分支、祖先关系和工作区状态。忽略内容默认同样阻断；只有逐项盘点确认归属后，才可加入 `ApprovedIgnoredPath = @('<精确相对路径>')`，不得用通配符笼统放行。已注销但仍存在的物理目录须另附 `ExpectedHead = '<完整合并commit>'` 与 `EvidencePath = '<目标外证据JSON>'`；临时副本使用 `TemporaryCopyPath` 和 `EvidencePath`，不得把注册工作树伪装成临时副本。证据格式见脚本头部注释，必须绑定 common git dir、目标路径、完整固定输入 commit 和逐项内容哈希（含空目录及链接身份）；内容漂移、证据外文件或归属不明均停止。

2. **执行（仅限已获批准且预检通过的目标）**。确认预检结果仍对应当前 HEAD、目标和分支后，才显式加入执行开关：

```powershell
$cleanup.Execute = $true
$run = & scripts/cleanup_worktree.ps1 @cleanup
$run | Format-List
```

`Success = $false` 时立即停止，分别保留并报告 `PhysicalStatus`、`RegistrationStatus`、`BranchStatus`、错误和残留现场。不得改用其他删除命令、扩大 ACL、强杀进程或移除保护来绕过失败；解除明确的自有锁或占用后，可用相同参数重新预检和执行。

3. **复核（回到只读）**。使用相同固定参数移除 `Execute` 后再运行一次，并交叉核对 Git：

```powershell
$cleanup.Execute = $false
$review = & scripts/cleanup_worktree.ps1 @cleanup
$review | Format-List
git worktree list
git branch --list '<已合并分支>'
```

只有脚本复核成功且物理目录、worktree 注册、分支均报告 `Absent`（未请求的项目为 `NotRequested`），才可记录清理完成。部分失败必须按实际分项状态报告，不得伪报全部成功；清理复核不触发任务状态转移。

任一步骤失败都不得继续伪装完成；明确已完成步骤、当前 HEAD、残留现场和需要负责人决定的事项。

## dispatch

只读筛选当前可独立派发任务，并生成**模板 1 只读预览草稿**。本入口不正式派发，不创建 worktree，不修改任务表，不生成已授权可执行的开发指令。

### 筛选

1. 读取当前 Gate、任务状态、依赖、长期模型预分配及仍有效的临时模型覆盖。
2. 排除非待开发任务、前置 Gate 或依赖未满足任务、已有 worktree/未合并分支/在途执行记录的任务，以及与进行中任务存在未授权共享路径冲突的任务。
3. 按共享文件顺序接管规则判断是否可以独立执行；需要等待其他任务接线、共享契约授权或接口稳定的，说明具体阻塞。
4. 按当前并发上限计算名额。名额为零时输出“当前可独立派发：无”，不得因生成预览而绕过上限。

### 输出

先列出候选任务、判断依据、建议开发/检验模型、当前 master 完整基准 commit 和授权路径，再对每个候选输出。建议模型只写在这份候选清单里；模板正文一律不写模型名称，由负责人视情况与额度指定实际执行者。

```text
【模板1只读预览｜未派发｜不可发送执行】
<根据 PLAYBOOK.md 模板1填入真实任务、成果包、分支、基准、授权路径和验收要求>
```

预览须说明：负责人正式派发即授予当轮写入许可；执行者自主核对并记录 R1/DEV 后立即执行，无需额外确认；提交后停止写入、输出完成记录并附模板 2，无需等待关闭回复。不得伪造已创建的 worktree、已占位状态或不存在的授权。

负责人选定任务后，正式派发仍按 `AGENTS.md` 与 `docs/PLAYBOOK.md` 执行：先创建 worktree、在 master 占位为开发中并独立提交，再输出去除“只读预览”标记的正式模板 1。正式模板 1 正文同样不写模型名称，模型建议单独写在模板上方一行。

## 交接与转移（主控台窗口更替）

主控台在窗口或模型间转移时，**交付物只有一句接管口令**，不附带状态快照、核对命令或待办清单。所有规则、进度与在途信息都已存储在 master 本地文档与仓库实时状态中，接手者应自行读取与核查，不依赖交接文本里的旧参数（呼应通用约束第 1 条：以当前仓库与当前用户指令为准，不凭旧交接参数操作）。

### 原则

1. **极简口令**：交接只输出一句口令，指示接手者加载本 skill、读 master 文档、跑 `status` 自驱。
2. **不固化快照**：不在交接里写 HEAD、worktree 列表、commit、任务状态等——这些到接手时可能已变，应由 `status` 实时生成；写下反而诱导接手者凭旧参数操作。
3. **仅带未落库的活信息**：只有当负责人刚做出决定、尚未写进 `docs/TASKS.csv` 提交时（如临时改派某任务的开发/检验模型、临时授权路径），才在口令里加一句；且应尽快补登记到任务表并独立提交，不长期留在交接文本。当前无未落库信息时，口令保持干净。
4. **文档自足**：口令不重复 `docs/PLAYBOOK.md` §一的“先读清单”、不重复本 skill 的核查命令——这些接手者自己会读到，重复只会制造两套可能不一致的来源。

### 标准接管口令

```text
你现在是 Orienteering 主控台。主目录 D:\Learning _projects\Orienteering 常驻 master。
加载主控台 skill（orienteering-master-console），先读 master 最新 AGENTS.md、docs/TASKS.csv、
docs/PLAYBOOK.md 与 docs/TECH_PLAN.md §6.2.1，再执行 status 入口输出全局进度看板，
以仓库实时状态为准，不凭本口令之外的任何参数操作。<如有未落库活信息在此加一句；无则省略本行>
```
