# 多模型协作操作手册

## 一、从哪里读取

主目录 `D:\Learning _projects\Orienteering` 常驻 master。协作规则和任务表均取 master 最新提交，可在任意工作树用 `git show master:路径` 读取。旧分支中的协作文本和历史交接快照不覆盖当前规则。

| 需要了解 | 读取位置 |
| --- | --- |
| 权限、调度口径、提交、测试纪律、检验规则及状态机 | [AGENTS.md](../AGENTS.md)（唯一规则源） |
| 进度、路径、分支和长期建议模型 | [TASKS.csv](TASKS.csv)，Excel 仅作本地视图 |
| 产品、技术依赖与界面 | [PRD](PRD.md)、[TECH_PLAN](TECH_PLAN.md) §6、[DESIGN](DESIGN.md) |
| 主控台活跃运行现场与未落库裁决 | [MASTER_CONSOLE_STATE.md](MASTER_CONSOLE_STATE.md)，不替代任务表 |
| 主控台核查与收口流程 | [主控台 skill](../.trae/skills/orienteering-master-console/SKILL.md) |
| 独立检验报告（收件箱） | `<任务worktree>/docs/reviews/inbox/<任务ID>-<轮次>-<执行者简名>-<HHMMSS>.md`（Git 忽略、不提交；合入收口时由主控台一次性清除） |

Excel 配色：开发中浅蓝、待检验浅黄、待修复浅红、待合入浅青绿、已取消浅灰、待验收 Gate 浅紫、检验通过及已通过浅绿。

## 二、主控台操作（PowerShell）

先查任务表、Gate、依赖、分工和在途执行者。负责人提出生成任务供派发时，主控台核对无重复且有名额后，直接建工作树、在 master 占位为开发中并独立提交，随后输出正式模板 1；仅在询问“有哪些可做”时输出只读预览。恢复旧任务沿用原分支，不重复创建。

```powershell
git status --short --branch
git worktree list
git branch --no-merged master
git rev-parse master
# 以下仅主控台按实际参数执行，准备和收口分属不同阶段
# git worktree add '<独立目录>' -b '<任务分支>' '<基准commit>'
# 合入预检（只读）：一次输出目标任务行、提交链、差异、报告与禁止路径
# & scripts/merge_precheck.ps1 -TaskId '<任务ID>' -WorktreePath '<worktree>' -Branch '<分支>' -BaseCommit '<基准>' -DevCommit '<开发commit>' -ReportPath '<采纳报告>'
# 每次更新 CSV 后、独立提交前运行 python scripts/sync_tasks_xlsx.py
# 合入收口可将 TASKS.csv 与 docs/relay/STATE.md、docs/MASTER_CONSOLE_STATE.md 合并为一次 docs 提交
# 标准收口时，已批准合入并核实 clean 后按 SKILL.md §C 执行清理脚本
```

## 三、五套交接模板

使用总则（完整纪律以 [AGENTS.md](../AGENTS.md) 为准）：
- **不写模型名**：所有模板正文一律不写模型名称；主控台仅在模板上方单独注明【推荐发送给：建议<角色>模型】，实际执行者由负责人指定。
- **真实参数与简记**：每份指令填入真实任务目录、分支、commit 与授权范围，无前轮报告填“无”；正常开工简记一行 `<任务ID> / Rn / 角色｜<执行者>｜<基准>｜clean`。
- **必附下一阶段模板**：正常交付（开发/修复完附模板 2，检验 `NEEDS_FIX` 附 3A，方案完附 3B，检验 `PASS` 附模板 4）必须在回复末尾用 text 代码块完整输出下一阶段模板；仅在前提/环境阻塞停机、触发 R3 架构熔断或需负责人先行裁决时豁免。模板草稿不代表批准。
- **会话标题**：首行保留真实标题 `任务ID｜中文描述｜Rn·角色`（描述 ≤ 25 字符）；支持重命名时直接设置，不支持时静默继续工作。

### 模板 1　正式开发

```text
会话标题：<任务ID>｜<描述>｜R1·开发
负责人派发 <任务ID> R1。
<worktree>｜<分支>｜基准 <commit>。先读 master 最新 AGENTS.md、docs/TASKS.csv、docs/PLAYBOOK.md，核对并简记后立即执行，无需二次确认。
成果与验收：<要求>｜仅授权：<路径及限制>｜隔离与依赖：<端口、数据目录、顺序接管等>。
按 PRD、TECH_PLAN 和适用 DESIGN 实现，收尾跑一次直接相关的轻量验证（界面改动附单处快照）。提交后停止写入，汇报 commit、验证与 clean 状态，文末直接附模板 2，不合入。
```

### 模板 2　独立检验

```text
会话标题：<任务ID>｜<描述>｜<轮次>·检验
请独立检验 <任务ID>/<轮次>。<worktree>｜<分支>｜基准 <commit>｜开发 <commit>｜前轮报告 <报告路径或无>。
按 master 最新 AGENTS.md 与任务授权，用 git show / git diff 核查全部提交、路径、契约、并发和测试，在隔离目录跑一次相关轻量验证（勿在任务 worktree 内残留测试或运行产物）。
【红线】不改受跟踪文件、不执行 git add/commit；将完整报告按下方标准模板写入 <worktree>/docs/reviews/inbox/<任务ID>-<轮次>-<执行者简名>-<HHMMSS>.md（禁覆盖，勿写主目录），并在最终回复正文完整输出同一份报告，文末直接附已填报告路径的模板 3A（NEEDS_FIX）或模板 4（PASS）。
```

> 定级现实校准与 R3 架构熔断口径见 [AGENTS.md](../AGENTS.md) 铁律 2、3。

#### 标准检验报告模板（写入收件箱并在最终回复正文完整输出）

```markdown
# <任务ID> / <轮次> 独立检验报告

- **目标开发提交**：`<完整开发commit>`（分支 `<分支>`，基准 `<基准commit>`）
- **核验结论**：`PASS` / `NEEDS_FIX`（严重 <N> / 一般 <N> / T级建议 <N>）
- **报告文件**：`<worktree>/docs/reviews/inbox/<任务ID>-<轮次>-<执行者简名>-<HHMMSS>.md`
- **工作区与提交状态**：未修改受跟踪文件、未执行 Git 提交、工作区 clean

## 1. 提交与授权核查
- 提交范围、路径授权、共享契约与并发隔离核对结论。

## 2. 问题清单
| 编号 | 级别 | 文件与行号 | 复现与影响 | 修复建议 |
| --- | --- | --- | --- | --- |
| - | 无 | - | 无阻断问题（若有问题逐行列出，级别仅用：严重 / 一般 / T级建议） | - |

## 3. 隔离轻量验证
- 隔离方式（副本/临时目录/端口）及实际执行的命令与结果摘要。

## 4. 下一阶段模板
（此处直接附已填入本报告文件路径的 `模板 3A` 或 `模板 4` text 代码块；遇阻塞或 R3 熔断停机时改写阻断/盘点结论）
```

### 模板 3A　只读修复方案

```text
会话标题：<任务ID>｜<描述>｜<计划修复轮次>·方案
请只读分析 <任务ID>/<轮次>。<worktree>｜<分支>｜基准 <commit>｜开发 <commit>｜报告文件 <报告路径>。
从指定报告读取问题，核实根因、改动路径、修复及验证方案；区分可整批批准项与须逐项确认项。仅只读回复方案，文末直接附已填真实范围与同一报告路径的模板 3B。
```

### 模板 3B　批准执行修复

```text
会话标题：<任务ID>｜<描述>｜<Rn>·修复
我批准执行 <任务ID>/<Rn，n≥2> 修复，范围：<批准项和路径>。
<worktree>｜<分支>｜基准 <commit>｜前序开发 <commit>｜报告文件 <报告路径>。
按 master 最新 AGENTS.md 核对并简记后立即执行，无需二次确认。收尾跑一次相关轻量验证，独立提交（严禁提交 docs/reviews/inbox/，在 Trailer 注明 Target-Commit 与 Adopted-Report），停止写入并汇报 commit、验证与 clean 状态，文末直接附模板 2，不合入。
```

### 模板 4　负责人批准合入，交当前主控台执行

```text
我批准 <任务ID>/<轮次> 合入 master。<worktree>｜<分支>｜基准 <commit>｜开发 <commit>｜采纳 PASS 报告文件 <报告路径>。
按主控台 skill 完整预检（优先用 scripts/merge_precheck.ps1），核实提交对应关系、路径授权及阻断项（涉契约同步时按 master TECH_PLAN §6.2.1 核查整批）；越权或冲突即停。
收口方式：<快速合入（默认）｜标准收口>。
按主控台 skill 分阶段计时。Git merge 成功后立即发送一条进度消息，注明合并 commit 和登记、清理仍待完成。
登记任务表并同步 Excel，与 docs/relay/STATE.md、docs/MASTER_CONSOLE_STATE.md 合并为一次 docs 提交；快速合入在待清理清单登记并直接输出看板，标准收口完成收件箱及 worktree/分支清理复核后输出看板，并在「本轮变动」列出各阶段实测耗时。
```

### 主控台窗口转移

负责人只需对目标 Dot 明确说“由你接管 Orienteering 流水线”或“你现在是主控台”，不另指定会话。旧主控停派并交清在途任务；接任 Dot 按 [AGENTS.md](../AGENTS.md) 与 [流水线规则](RELAY_PIPELINE.md) 核对现场、登记唯一持有人、接续原轮次并输出《全局进度看板》。模板 4 仍交当前主控台，负责人批准后才执行合入；不为合入切换为开发或检验角色。

## 四、V2 及后续自动化功能验收

按 [V2 无人值守验收指南](testing/v2-acceptance-guide.md) 执行。在候选 master 使用分项批次入口 `powershell -ExecutionPolicy Bypass -File scripts/run_v2_acceptance.ps1 -Action Probe` → `CreateBatch` → `BuildBatch` → `RunItem` → `PauseBatch`/`ResumeBatch` → `Finalize`/`Status`（各参数与阶段要求见验收指南），回报 SHA、版本、各层结果、失败和跳过数、两机锁屏与覆盖率、恢复结果、APK 审计和报告路径。环境阻塞或证据缺失维持待验收，禁止转人工补测。主控核实三道 Gate 的独立结论与正式资格后登记并同步 Excel。功能通过不自动授权发布。

## 五、Gate 0–5 人工验收（历史记录，不再执行）

Gate 0 先完成 M0-4 补丁，M0–M1 按 Gate 0、Gate 1 顺序验收。Gate 1 通过后，可按可演示成果包并行派发 D3–4 的 M2 制图和 M3 三点真机纵向最小闭环，在闭环中贯通报名、起表、三点打卡、停表回执、补图与出分。Gate 2–5 分别验收对应成果。推进核心切片不依赖非核心页面全部合入。

- **Gate 0**。LAN 调试包真机连家庭宽带 PC 并验证原生定位与拍照，外置相机回收后可取回结果的最小探针，高德校准图 100% 实印尺量（比例误差 ≤ 1.5 px、角点总误差 ≤ 3.0 px），`spike_ocr.py` 实拍清单验收（≥ 10 正例、≥ 3 负例），3 点拍照测速。
- **Gate 1**。带类型接口路由可调用，OpenAPI 自动生成 `schema.d.ts`，前端编译通过，核心纯计算单测全绿，精简设计规范与轻量风格页确认通过，契约冻结。
- **Gate 2**。出图校验 `course_revision == artifact_revision` 且整套三件齐全，发布后下载二维码，正式选手图、工作人员图和卡片均以 100% 实印核对。
- **Gate 3**。真机外置相机回收后恢复至完整待确认页，完成重拍与断网续传，停表回执入库防 DNF。
- **Gate 4**。验证待核时确认受限、核时批准与最终驳回、申诉仲裁、补跑 OCR 恢复、接管码签发与领用。并发验证正常与强制关赛在核验或补跑未完成时均拒关，以及强制关赛须显式确认驳回待核时名单。
- **Gate 5**。保留 M5-1 重型并发回归和 50 人压测证据。在实际私人部署完成小规模真机赛事，核对安装与使用文档、许可证、第三方资源和公开源码快照。实际使用公网或高德时验证对应路径。
