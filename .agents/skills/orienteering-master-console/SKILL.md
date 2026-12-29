---
name: orienteering-master-console
disable-model-invocation: true
description: Run Orienteering master-console checks and approved merges. Use for status, scan, merge, dispatch, 主控台看板, 待检验, 待合入, 合入, 可独立派发提示词. Do not use for feature development.
---

# Orienteering Master Console

仅在 Orienteering 主控台使用这四个入口：`status`、`scan`、`merge`、`dispatch`。用中文输出。

## 通用约束

1. 每次先从主目录 master 读取最新已提交的 `AGENTS.md`、`docs/PLAYBOOK.md`、`docs/MASTER_CONSOLE_STATE.md`、`docs/RELAY_PIPELINE.md`、`docs/relay/STATE.md` 和与任务依赖相关的 `docs/TECH_PLAN.md` 章节；任务表可用 `scripts/merge_precheck.ps1` 只读提取目标任务行与机械核查项，无需全量读取 `docs/TASKS.csv`。以当前仓库与当前用户指令为准，不凭旧交接参数操作。
2. 确认主目录位于 `master`；每次调度前确认自己仍是唯一持有人；临时执行窗口只可在持有人委派的范围内执行操作。窗口标题不授予调度权。日常单独调用 `status`、`scan`、`dispatch` 时保持只读；在**主控台接管**或**已核实节点需要登记**时，按 `AGENTS.md` 执行持有人更新（`MASTER_CONSOLE_STATE.md`）或状态补登（`TASKS.csv` + `sync_tasks_xlsx.py` 并独立提交）。`merge` 仅在当前用户消息明确批准合入且预检通过后执行合入与收口。
3. 活跃开发 worktree 上限读取 master `AGENTS.md` 当前执行口径，与用户最新明确指令冲突时以用户最新指令为准。历史残留须结合任务表、分支和实际提交识别，不仅凭目录名计数。
4. 不把未提交修改视为开发完成，不把分支说明或提交 Trailer 单独视为检验通过证据。发现状态不一致、越权路径、commit 不对应或工作区异常时停止相关操作并报告。
5. 未获负责人明确要求时不自动创建新任务 worktree；不创建另一套任务状态系统，不代替业务开发或独立检验。

## status

输出当前《全局进度看板》。

### 核查

```powershell
git status --short --branch
git rev-parse --short HEAD
git worktree list
git branch --no-merged master
```

结合任务表识别已闭环（检验通过/已取消）、开发中、待检验、待合入、待修复、待开发及 Gate 状态。需要判断待检验、待合入或交接异常时，按 `scan` 核查，不凭任务表猜测分支进度。

### 输出

看板统一使用「版本」概念，不再混用「里程碑」与版本号两套词（任务表底层列名 `里程碑` 保持不变）。严格按以下四个分区输出，禁止把任务明细与主干/变更日志混在同一级圆点列表里。措辞用书面口径，不用口语化表述，不使用表情符号；需要负责人行动的事项统一用「待负责人动作」「待裁决内容」等列名。

#### 一、待负责人处理（行动置顶，按动作分节）

1. **可立即派发（待开发）**：独立放在最前，列出前置与范围均已就绪、可直接派发的任务；表格列固定为 `任务ID｜版本｜简述｜前置/并行说明`，当前无则明确写「当前无」。
2. **可启动但部分受阻**：前置已满足但待定稿范围或补充授权的任务，逐项写明阻塞原因与待确认动作；当前无则写「当前无」。
3. **其余行动事项**：以下小节有则各自独立成节并写明「待负责人动作」/「待裁决内容」；全无时用一句简洁说明带过：
   - **待合入**：已有 PASS 报告（含待负责人选定采纳的候选 PASS 报告），标注任务、版本、轮次、最新开发 commit 与报告文件，写明待负责人动作（确认采纳并批准合入）。
   - **待检验**：已有最新开发/修复提交且工作区 clean，尚无对应 PASS/NEEDS_FIX 结论，标注任务、版本、轮次与最新开发 commit，写明待负责人动作（派发独立检验）。
   - **待修复**：已有 NEEDS_FIX 报告，标注任务、版本、轮次、最新开发 commit 与报告文件，写明待负责人动作（批准修复方案或执行；已取消任务在此说明）。
   - **自动化 Gate（待验收/未达成）**：单列执行条件、缺失依赖、可运行状态与最新结论；UI 视觉风格审查可单列且不阻断功能；已通过或尚未到达的 Gate 用一行带过，不虚构未规定的前置闸门。
   - **待裁决遗留事项**：表格列 `序号｜事项｜当前状态｜待裁决内容`，逐条写明现状与需负责人决定的具体内容。

#### 二、当前版本详细进度（总—分结构）

- 先给出当前推进版本（如有活跃迭代版本；若全部已闭环则注明当前无未完结版本）总体统计。
- 再按版本号逐一「总—分」展开：每个版本先用一行说明该版本总计、已合入、在途、待开发与 Gate 状态，紧接着用紧凑表格列出该版本包含的全部任务，列固定为 `任务ID｜内容｜状态｜备注 / 下一步`，明确标出在途进展、受阻或未解锁依赖。
- 统计口径：总任务数只计该版本的开发任务（不含门禁行）；已合入取检验通过且是否合入 master 为是的任务数；在途为开发中、待检验、待合入、待修复合并数量；Gate 状态按该版本自动化 Gate（及可选 UI 风格审查）当前状态汇总（如「自动化 0/1 待验收」）。

#### 三、历史已完结版本总览

用紧凑表格展示全部已完结版本进度：将 `M0–M5` 合并标注为 `v1.0（M0–M5）`，并列 `v1.1`～`v1.8` 及 `工程维护`。表头必须使用短列名 `版本 / 阶段｜目标闭环｜总计｜已合入｜验收状态`，禁止擅自拉长表头或堆砌长句导致数字列出现单字折行。目标闭环用一句话概括；验收状态按该版本 Gate 当前状态汇总，无 Gate 写「无 Gate」。

#### 四、主干与运行现场

独立列出以下条目：

- **主干状态**：当前 HEAD、主目录工作区状态、活跃开发 worktree 数／上限、未合并分支与已知历史残留、任务表与 Git 实际状态是否一致。
- **已闭环累计**：按版本汇总检验通过并已合入 master 的任务数量及必要说明。
- **待清理残留**：待清理项数量与简要内容。
- **本轮变动（含各阶段耗时）**：本次合入或登记产生的提交链、验证结果与各阶段实测耗时（未执行阶段注明未执行／延后）。

不附带模板 1。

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

3. 从提交 Trailer 的 `Task`、`Round`、`Agent`、`Target-Commit`、`Adopted-Report` 获取线索，再用 `git show`、`git diff` 和祖先关系交叉验证。
4. 检查任务 worktree 内的忽略收件箱 `<worktree>/docs/reviews/inbox/`（列出该任务/轮次的候选报告文件，核对其目标开发 commit、严重/一般问题和结论）。同一轮在收件箱存在多份候选核验报告属正常并行产出，不构成异常；未经负责人指定采纳（模板 4 / 任务表登记）前，仅列为候选参考，不自动流转状态。若已登记采纳报告不存在、目标开发 commit 不符或分支已继续前进，则标为异常，不列入可合入。

### 分类

- **待检验（首轮开发完成或第 n 轮修复完成待复检）**：已有正式 DEV 或 FIX 提交，尚无针对该提交的采纳报告结论（收件箱中可能已有候选报告待负责人选定），且没有证据表明开发/修复已在该提交后继续修改目标。Rn（n≥2）修复提交同样落入本类，看板须标注轮次。
- **待合入（检验通过待合入）**：负责人已选定或任务表已登记的收件箱采纳报告结论为 PASS，目标 commit 等于最新开发 commit，且无严重或一般阻断；任务表状态应为 `待合入`。
- **开发中**：无开发提交，或仅有未提交修改；说明工作区状态，不列入待检验。
- **待修复**：采纳报告为 NEEDS_FIX 或存在严重/一般问题。
- **交接异常**：采纳报告缺失、目标开发 commit 不匹配、分支在采纳报告后新增开发提交、提交归属不清或 worktree 状态妨碍判断。

输出任务、轮次、基准、开发 commit、采纳/候选报告文件、分类和异常说明。只读，不生成合入提交。

## 状态维护（TASKS.csv 状态机登记）

`docs/TASKS.csv` 的状态维护是主控台职责（仅在 master 单写），开发与检验模型不得改动。正常转移、轮次与提交记录统一按 master 的 `docs/PLAYBOOK.md` 状态流转表执行。逐项核对交付与报告，状态更新须运行 `python scripts/sync_tasks_xlsx.py`；合入收口时任务表登记可与 `docs/relay/STATE.md`、`docs/MASTER_CONSOLE_STATE.md` 合并为一次 docs 提交（仅暂存这些文档），其他状态更新仍独立提交（仅暂存 CSV）。每轮只登记一份采纳报告：在「最新检验结论/问题摘要」写明采纳报告文件名与核验者；同轮其余候选核验不登记为正式结论，也不单独触发状态流转。

异常转移须由负责人书面裁决并登记：
- 无当轮 commit 且 clean 作废 → `开发中`/`待修复` 回 `待开发`（释放名额）；
- 已有当轮 commit 按“未交接提交”关闭 → 置 `待检验`，由负责人决定补发模板 2 或重新派发；
- 撤销派发 → 置 `已取消`（终态）；
- 非 clean、归属不明 → 保持原状态并占用，交负责人裁决。

状态变更提交遵循中文结构化三段式：`type` 用 `docs`，`Task` 填对应任务 ID，`Role` 填 `Docs`，`Round` 填当前轮次；不得夹带业务代码、派生 xlsx 或其他非收口文档。

## merge

先执行完整预检。只有当前用户消息明确指定任务并批准合入 master，且预检全部通过，才进入写入阶段；否则仅输出预检结果。

获批合入时按任务记录实际经过时间，单位为秒：完整预检、Git 合并、任务表登记与 Excel 同步（含收口 docs 提交）、收件箱及 worktree/分支清理（标准收口时含 §C 三步；快速合入标为「延后」）、最终核对与看板整理。预检从读取本轮规则和状态开始计时；Git 合并单独记录执行命令到返回的时间。审批等待和暂停另列，未执行的阶段标为「未执行」。

### A. 只读预检

1. 确认主目录为 `master` 且无实际未提交差异。优先运行只读预检脚本，一次取得任务行、提交链、差异、报告与禁止路径等机械核查项（仍需人工对照授权与报告内容）：

```powershell
$pre = & scripts/merge_precheck.ps1 -TaskId '<任务ID>' -WorktreePath '<worktree>' -Branch '<分支>' -BaseCommit '<基准>' -DevCommit '<开发commit>' -ReportPath '<采纳报告>'
$pre | Format-List
```

脚本不可用时改用：

```powershell
git merge-base master <任务分支>
git log --oneline <基准>..<开发commit>
git show --stat --oneline <开发commit>
git diff --name-status <基准>..<开发commit>
```

2. 验证基准是待合入提交祖先，采纳报告中的目标开发 commit 等于最新开发 commit，结论为 PASS 且无严重或一般阻断。
3. 对照脚本输出的 `AllowedScope`、`DiffFiles` 与负责人补充授权逐路径审查完整差异。发现 `docs/TASKS.csv`、`docs/TASKS.xlsx`、`docs/reviews/inbox/`、未授权共享契约或其他越权文件被纳入提交时拒绝合入。
4. 核对报告实际覆盖的接口、逻辑和测试；未重新执行的测试不得写成主控台已执行。
5. 输出基准、开发 commit、采纳报告文件、授权文件清单、阻断结论及是否具备合入条件。用户只要求检查时到此停止。

涉及接口契约同步的批次，先按 master 的 `TECH_PLAN.md` §6.2.1 核对固定输入、各任务独立报告、组合测试与类型零漂移证据，以及当前消息对每项合入的批准。

### B. 获批后的合入与收口

1. 再次确认 HEAD、工作区和待合入 commit 未变化，然后以 `--no-ff` 合入指定的最新开发 commit，提交信息遵循中文结构化三段式和 Trailer，并记录采纳报告文件名及检验结论摘要。发生冲突立即暂停并报告，不自动解决、不继续更新任务表。
   Git merge 成功并确认合并 commit 后，立即发送一条中间进度消息：「<任务ID>/<轮次> 已合入 master（<合并 commit>，Git 合并耗时 <N> 秒），登记与清理待完成。」发出消息后直接继续收口。
2. 一次 docs 收口提交：在 master 将任务状态由 `待合入` 更新为 `检验通过`，并登记最终轮次、最新开发 commit、采纳报告文件名/核验摘要和合入标记；同步更新 `docs/relay/STATE.md` 收口记录与 `docs/MASTER_CONSOLE_STATE.md` 的闭环摘要/待清理清单。修改 `docs/TASKS.csv` 后运行 `python scripts/sync_tasks_xlsx.py`，仅暂存 `docs/TASKS.csv`、`docs/relay/STATE.md`、`docs/MASTER_CONSOLE_STATE.md` 提交（不夹带派生 xlsx 或其他文件）。
3. 按负责人指定的收口方式收口：
   - **快速合入（默认）**：跳过收件箱、worktree 与分支清理；在 `docs/MASTER_CONSOLE_STATE.md` 待清理清单登记该任务 worktree、分支与收件箱。清理沿用本次合入批准，主控台可在后续任意时机批量执行（§C），清理后更新待清理清单与看板。
   - **标准收口**：负责人明确要求「标准收口」时，确认提交已合入且对应 worktree 无未提交改动后，盘点并一次性清除任务 worktree 内 `<worktree>/docs/reviews/inbox/` 全部中间检验报告（或逐项核实归属后列入 `ApprovedIgnoredPath`），再按 §C 清理 worktree 和已合并分支。遇到锁、非 clean、长路径或清理失败时停止相关清理并报告，不强删未核实内容。
4. 清理复核（或快速合入的延后登记）后，重新核对任务表、`git worktree list`、`git branch --no-merged master` 和主目录状态。最终回复输出《全局进度看板》，在「本轮变动」列出各阶段耗时，并在状态摘要列明待清理数量。若清理受阻，按实况报告已合入的 commit、清理残留和已记录的耗时。不自动附带下一任务模板 1。

### C. worktree 清理：预检 / 执行 / 复核

清理是获批 `merge` 的收口步骤，不替代用户批准合入、采纳 PASS 报告、完整差异核查或任务表登记。`status`、`scan`、`dispatch` 不得调用执行模式。快速合入延后的已合入任务清理沿用该次合入批准，无需再次逐项批准；单独清理历史残留或临时副本时，必须有负责人对该目标和清理动作的明确批准。脚本不得自动修改任务状态、Excel、业务文件或共享契约。

已逐项批准忽略的生成目录（如 `client/node_modules`、`server/.venv`）在预检阶段不逐文件独占打开，删除阶段仍逐项处理并拒绝跟随链接目标；占用、权限或非 clean 失败按原规则停止并报告。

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

只有脚本复核成功且物理目录、worktree 注册、分支均报告 `Absent`（未请求的项目为 `NotRequested`），才可记录清理完成。部分失败必须按实际分项状态报告，不得伪报全部成功；清理复核不触发任务状态转移。清理复核完成后，同步更新 `docs/relay/STATE.md` 对应收口记录的「下一步」（去掉「待清理」字样），随当次清理登记提交。

## dispatch

筛选当前可独立派发任务：
- **只读预览模式**（负责人询问“有哪些可做/可派发”）：不创建 worktree、不改任务表，输出带 `【模板1只读预览｜未派发｜不可发送执行】` 标记的草稿。
- **正式派发模式**（负责人明确要求“生成任务供派发”）：按 `AGENTS.md` 直接创建 worktree、在 master 登记为开发中并独立提交，随后输出正式模板 1（模板正文不写模型名，推荐模型单独写在模板上方一行）。

### 筛选口径

1. 读取当前 Gate、任务状态、依赖、长期模型预分配及仍有效的临时模型覆盖。
2. 排除非待开发任务、前置 Gate 或依赖未满足任务、已有 worktree/未合并分支/在途执行记录的任务，以及与进行中任务存在未授权共享路径冲突的任务。
3. 按共享文件顺序接管规则判断是否可以独立执行；有阻塞时说明具体原因。
4. 按当前并发上限计算名额。名额为零时输出“当前可独立派发：无”。
5. **派发前范围与依赖自检（定稿必查）**：正式派发或定稿待开发任务文件范围前，逐项核查四点：① 任务若新增/改动 `/api/v1/...` 路由或 OpenAPI 定义，默认将 `server/app/api/__init__.py`（如需挂载新 router）、`server/tests/unit/test_openapi_contract.py`（仅本任务新增/改动路由清单与断言）及隔离环境用锁定 `openapi-typescript` 自动再生成的 `client/src/shared/api/schema.d.ts`（严禁手改）纳入该任务授权（仅多条并行后端任务冲突写上述文件时预先规划 `API-SYNC`）；② 任务目标若复用前置任务新建模块（如 `poster.py`），核对前置任务已合入 master；③ 任务目标若要求修改存量公共文件（如 `admin_auth.py`、`routes.tsx`），核对对应文件已写入授权清单；④ 核对并行在途任务无共享文件写重叠（尤其是 `schema.d.ts`、`test_openapi_contract.py`、`routes.tsx`）。

## 主控台窗口转移（一句话接管）

负责人在新会话只需说“你现在是主控台”，不要求历史对话或长交接口令。接收者按 `AGENTS.md` 执行接管标准动作：
1. 从主目录 master 读取最新 `AGENTS.md`、本 skill、`docs/TASKS.csv`、`docs/PLAYBOOK.md`、`docs/TECH_PLAN.md` 相关章节及 `docs/MASTER_CONSOLE_STATE.md`；
2. 更新 `docs/MASTER_CONSOLE_STATE.md` 的当前持有人并独立提交（按精简活跃态原则，同时清理已闭环的过期现场）；
3. 核对 Git 实时状态与任务表，按铁律 5 补齐普通进度登记滞后并独立提交；
4. 输出《全局进度看板》。
