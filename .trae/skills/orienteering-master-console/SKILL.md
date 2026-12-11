---
name: orienteering-master-console
description: Run Orienteering master-console checks and approved merges. Use for status, scan, merge, dispatch, 主控台看板, 待检验, 待合入, 合入, 可独立派发提示词. Do not use for feature development.
---

# Orienteering Master Console

仅在 Orienteering 主控台使用这四个入口：`status`、`scan`、`merge`、`dispatch`。用中文输出。

## 通用约束

1. 每次先读取 `AGENTS.md`（含仍有效的临时调度覆盖）、`docs/TASKS.csv`、`docs/PLAYBOOK.md` 和与任务依赖相关的 `docs/TECH_PLAN.md` 章节。以当前仓库与当前用户指令为准，不凭旧交接参数操作。
2. 确认主目录位于 `master`。默认只读；除 `merge` 在当前用户消息明确批准合入后的收口阶段外，不修改文件、不提交、不清理分支或 worktree。
3. 活跃开发 worktree 上限采用用户最新明确指令；当前主控台临时上限为 3。与文档中的旧数值不一致时从严并注明，不静默放宽。历史残留须结合任务表、分支和实际提交识别，不仅凭目录名计数。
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

结合任务表识别已闭环、开发中、待修复、待开发及 Gate 状态。需要判断待检验或待合入时，按 `scan` 的只读规则继续核查，不凭任务表猜测分支进度。

### 输出

- 当前 HEAD、主目录工作区状态及实际活跃开发 worktree 数。
- 当前进行中任务，区分尚无开发提交、有未提交修改和已有开发提交。
- 待检验任务（含首轮开发完成与第 n 轮修复完成待复检，须标注轮次与最新开发 commit）、检验通过待合入、待修复任务。
- 未合并分支及已知历史残留。
- 当前可新开数量和简要原因；数量为零时说明是并发、依赖、Gate 还是授权限制。
- 任务表与 Git 实际状态的任何不一致。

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
4. 对疑似报告提交读取 `git show <报告commit>:docs/reviews/<任务ID>.md`，核对目标开发 commit、严重/一般问题和结论。报告不存在、目标不符或分支已继续前进时标为异常，不列入可合入。

### 分类

- **待检验（首轮开发完成或第 n 轮修复完成待复检）**：已有正式 DEV 或 FIX 提交，尚无针对该提交的匹配正式检验结论，且没有证据表明开发/修复已在该提交后继续修改目标。R2/R3 修复提交同样落入本类，看板须标注轮次以区分首轮与修复轮次。
- **检验通过待合入**：最新匹配报告的 `Review-Result` 为 PASS，目标 commit 等于最新开发 commit，且无严重或一般阻断。
- **开发中**：无开发提交，或仅有未提交修改；说明工作区状态，不列入待检验。
- **待修复**：最新匹配报告为 NEEDS_FIX 或存在严重/一般问题。
- **交接异常**：报告缺失、Target-Commit 不匹配、分支在报告后新增开发提交、提交归属不清或 worktree 状态妨碍判断。

输出任务、轮次、基准、开发 commit、报告 commit、分类和异常说明。只读，不生成合入提交。

## 状态维护（TASKS.csv 中间态登记）

`docs/TASKS.csv` 的状态维护是主控台职责（铁律 5：任务表仅在 master 单写），开发与检验模型不得改动。除派发占位（`待开发`→`开发中`）与合入收口（→`检验通过`）外，在下列交接节点须在 `master` 更新状态、轮次与最新开发 commit；每次改动后运行 `python scripts/sync_tasks_xlsx.py`，并独立提交（仅暂存 `docs/TASKS.csv`，`.xlsx` 为 gitignore 本地视图不入库）：

1. **R1/DEV 当轮关闭确认后**：`开发中` → `待检验`，登记轮次 R1、最新开发 commit。
2. **收到正式检验 NEEDS_FIX 并核对报告后**（模板 3A 交接）：`待检验` → `待修复`；最新开发 commit 保持指向被否提交，轮次不变，等待下一轮修复。
3. **R2/R3/FIX 当轮关闭确认后（完成第 n 轮修复待检验）**：`待修复` → `待检验`，登记轮次 Rn、最新修复开发 commit。任务回到待检验池，`status`/`scan` 标注为"第 n 轮修复完成待复检"。
4. **收到正式检验 PASS 后**（模板 4 交接）：保持 `待检验` 直至合入；合入时按 `merge` B 更新为 `检验通过`。

状态变更提交遵循中文结构化三段式：`type` 用 `docs`，`Task` 填对应任务 ID，`Role` 填 `Docs`，`Round` 填当前轮次；不得夹带业务代码或其他文件。`status` 与 `scan` 仍为只读，不得借此修改任务表，也不得仅凭任务表状态替代分支证据；但须把任务表状态与 Git 实际是否一致列入输出。

## merge

先执行完整预检。只有当前用户消息明确指定任务并批准合入 master，且预检全部通过，才进入写入阶段；否则仅输出预检结果。

### A. 只读预检

1. 确认主目录为 `master` 且无实际未提交差异。以任务分支最新报告 commit 为待合入点，核对基准、最新开发 commit 和报告 commit：

```powershell
git merge-base master <任务分支>
git log --oneline <基准>..<报告commit>
git show --stat --oneline <开发commit>
git show --stat --oneline <报告commit>
git diff --name-status <基准>..<报告commit>
```

2. 验证基准是待合入提交祖先，报告的 `Target-Commit` 等于最新开发 commit，报告为 PASS 且无严重或一般阻断。
3. 对照当前任务授权和负责人补充授权逐路径审查完整差异。发现 `docs/TASKS.csv`、`docs/TASKS.xlsx`、未授权共享契约或其他越权文件时拒绝合入。
4. 核对报告实际覆盖的接口、逻辑和测试；未重新执行的测试不得写成主控台已执行。
5. 输出基准、开发/报告 commit、授权文件清单、阻断结论及是否具备合入条件。用户只要求检查时到此停止。

### B. 获批后的合入与收口

1. 再次确认 HEAD、工作区和待合入 commit 未变化，然后以 `--no-ff` 合入指定报告 commit，提交信息遵循中文结构化三段式和 Trailer。发生冲突立即暂停并报告，不自动解决、不继续更新任务表。
2. 合入成功后删除任务分支带来的 `docs/reviews/<任务ID>.md`，在 master 更新任务最终状态、轮次、最新开发 commit、检验摘要和合入标记。
3. 每次修改 `docs/TASKS.csv` 后运行：

```powershell
python scripts/sync_tasks_xlsx.py
```

4. 对报告删除和任务表登记独立提交。只暂存预期文件，不夹带 Excel 或其他本地文件。
5. 确认提交已合入且对应 worktree 无未提交改动后，清理 worktree 和已合并分支。遇到锁、非 clean、长路径或清理失败时停止相关清理并报告，不强删未核实内容。
6. 最后重新核对任务表、`git worktree list`、`git branch --no-merged master` 和主目录状态，输出《全局进度看板》。不自动附带下一任务模板 1。

任一步骤失败都不得继续伪装完成；明确已完成步骤、当前 HEAD、残留现场和需要负责人决定的事项。

## dispatch

只读筛选当前可独立派发任务，并生成**模板 1 只读预览草稿**。本入口不正式派发，不创建 worktree，不修改任务表，不生成已授权可执行的开发指令。

### 筛选

1. 读取当前 Gate、任务状态、依赖、长期模型预分配及仍有效的临时模型覆盖。
2. 排除非待开发任务、前置 Gate 或依赖未满足任务、已有 worktree/未合并分支/有效写入登记的任务，以及与进行中任务存在未授权共享路径冲突的任务。
3. 按共享文件顺序接管规则判断是否可以独立执行；需要等待其他任务接线、共享契约授权或接口稳定的，说明具体阻塞。
4. 按当前并发上限计算名额。名额为零时输出“当前可独立派发：无”，不得因生成预览而绕过上限。

### 输出

先列出候选任务、判断依据、建议开发/检验模型、当前 master 完整基准 commit 和授权路径，再对每个候选输出：

```text
【模板1只读预览｜未派发｜不可发送执行】
<根据 PLAYBOOK.md 模板1填入真实任务、成果包、分支、基准、授权路径和验收要求>
```

预览必须包含 `R1/DEV` 先登记后写入，以及“当轮提交后先取得【当轮写入关闭】再发送模板 2”的顺序。不得伪造已创建的 worktree、已占位状态或不存在的授权。

负责人选定任务后，正式派发仍按 `AGENTS.md` 与 `docs/PLAYBOOK.md` 执行：先创建 worktree、在 master 占位为开发中并独立提交，再输出去除“只读预览”标记的正式模板 1。
