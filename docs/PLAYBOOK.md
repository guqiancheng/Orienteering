# 多模型协作操作手册

## 一、从哪里读取

主目录 `D:\Learning _projects\Orienteering` 常驻 master。协作规则和任务表均取 master 最新提交，可在任意工作树用 `git show master:AGENTS.md` 等命令读取。旧分支中的协作文本和历史交接快照不覆盖当前规则。

| 需要了解 | 读取位置 |
| --- | --- |
| 权限、实际调度口径、提交、测试纪律及状态机 | [AGENTS.md](../AGENTS.md)，状态见铁律 5 |
| 进度、路径、分支和长期建议模型 | [TASKS.csv](TASKS.csv)，Excel 仅作本地视图 |
| 产品、技术依赖与界面 | [PRD](PRD.md)、[TECH_PLAN](TECH_PLAN.md) §6、[DESIGN](DESIGN.md) |
| 主控台核查与收口 | [主控台 skill](../.trae/skills/orienteering-master-console/SKILL.md) |
| 当前正式检验报告 | 任务分支 `docs/reviews/<任务ID>.md`，合入后从报告 commit 查阅 |

Excel 中开发中为浅蓝，待检验浅黄，待修复浅红，待合入浅青绿，已取消浅灰。待验收 Gate 为浅紫，检验通过及已通过为浅绿。

## 二、主控台操作（PowerShell）

先查任务表、Gate、依赖、分工和在途执行者。只读预览不占位。负责人选定新任务后，主控台核对无重复且有名额，记录基准、建工作树、在 master 占位并独立提交，随后交模板 1。单窗口也使用已准备的任务目录。恢复旧任务沿用原分支，不重复创建。

```powershell
git status --short --branch
git worktree list
git branch --no-merged master
git rev-parse master
# 以下仅主控台按实际参数执行，准备和收口分属不同阶段
# git worktree add '<独立目录>' -b '<任务分支>' '<基准commit>'
# 每次更新 CSV 后、独立提交前运行 python scripts/sync_tasks_xlsx.py
# 已批准合入并核实 clean 后依次执行
# git worktree remove '<独立目录>'
# git branch -d '<已合并分支>'
```

## 三、五套交接模板

按当轮实际分工填写。每份指令使用真实任务目录和提交，无前轮报告填“无”。正常开工简记一行即可，例如 `<任务ID> / R1 / DEV｜<执行者>｜<基准>｜clean`。异常按铁律 7 处理。模板 3B、4 由负责人决定是否发出，AI 生成草稿不代表批准。

### 模板 1　正式开发

```text
负责人派发 <任务ID> R1，<开发模型> 开发，<正式检验模型> 检验。
沿用 <worktree>｜<分支>｜基准 <commit>。从 master 读取最新 AGENTS.md、docs/TASKS.csv、docs/PLAYBOOK.md，覆盖旧工作树协作说明。核对并简记后立即执行，无需二次确认。
成果与验收 <要求>｜仅授权 <路径及限制>｜隔离与依赖 <端口、数据目录、顺序接管等>。
按 PRD、TECH_PLAN 和适用的 DESIGN 实现，收尾做一次相关轻量验证，界面改动附单处快照。提交后停止写入，汇报 commit、验证及工作区状态，直接附模板 2，不合入。
```

### 模板 2　独立检验

```text
请 <指定检验模型> 独立检验 <任务ID>/<轮次>。<worktree>｜<分支>｜基准 <commit>｜开发 <commit>｜前轮报告 <commit或无>。
按 master 最新 AGENTS.md 与任务授权核对固定开发提交及 clean 环境。对照 PRD、TECH_PLAN，用 git show 和 git diff 核查全部提交、路径、契约、并发和测试，隔离运行一次相关轻量验证。
仅正式检验者在任务分支独立提交 docs/reviews/<任务ID>.md，列明级别、行号、复现和验证。汇报结论及报告 commit，待修复附 3A，通过附 4。补充审查仅聊天反馈。
```

### 模板 3A　只读修复方案

```text
请 <开发模型> 只读分析 <任务ID>/<轮次>。<worktree>｜<分支>｜基准 <commit>｜开发 <commit>｜报告 <commit>。
从报告提交读取问题，核实根因、路径、修复及验证方案。区分可整批批准项与须逐项确认项，仅回复方案并附模板 3B。
```

### 模板 3B　批准执行修复

```text
我批准 <开发模型> 执行 <任务ID>/<Rn，n≥2> 修复，范围 <批准项和路径>。正式检验 <模型>。
<worktree>｜<分支>｜基准 <commit>｜前序开发 <commit>｜报告 <commit>。
按 master 最新 AGENTS.md 核对并简记后立即执行，无需二次确认。收尾做一次相关轻量验证，独立提交，停止写入并汇报 commit、验证与工作区状态，直接附模板 2，不合入。
```

### 模板 4　负责人批准合入，交当前主控台执行

```text
我批准 <任务ID>/<轮次> 合入 master。<worktree>｜<分支>｜基准 <commit>｜开发 <commit>｜正式 PASS 报告 <commit>。
按主控台 skill 完整预检，核实对应关系、路径及阻断项。涉及契约同步时列明本次批准的每个任务和报告，按 master 的 TECH_PLAN §6.2.1 验证。越权或冲突即停。
合入后清理临时报告，登记结果、同步 Excel 并提交，清理已合并分支与干净工作树。仅输出全局进度看板。
```

## 四、Gate 0–5 人工验收

Gate 0 先完成 M0-4 补丁，M0–M1 按 Gate 0、Gate 1 顺序验收。Gate 1 通过后，可按可演示成果包并行派发 D3–4 的 M2 制图和 M3 三点真机纵向最小闭环，在闭环中贯通报名、起表、三点打卡、停表回执、补图与出分。Gate 2–5 分别验收对应成果。推进核心切片不依赖非核心页面全部合入。

- **Gate 0**。LAN 调试包真机连家庭宽带 PC 并验证原生定位与拍照，外置相机回收后可取回结果的最小探针，高德校准图 100% 实印尺量（比例误差 ≤ 1.5 px、角点总误差 ≤ 3.0 px），`spike_ocr.py` 实拍清单验收（≥ 10 正例、≥ 3 负例），3 点拍照测速。
- **Gate 1**。带类型接口路由可调用，OpenAPI 自动生成 `schema.d.ts`，前端编译通过，核心纯计算单测全绿，精简设计规范与轻量风格页确认通过，契约冻结。
- **Gate 2**。出图校验 `course_revision == artifact_revision` 且整套三件齐全，发布后下载二维码，正式选手图、工作人员图和卡片均以 100% 实印核对。
- **Gate 3**。真机外置相机回收后恢复至完整待确认页，完成重拍与断网续传，停表回执入库防 DNF。
- **Gate 4**。验证待核时确认受限、核时批准与最终驳回、申诉仲裁、补跑 OCR 恢复、接管码签发与领用。并发验证正常与强制关赛在核验或补跑未完成时均拒关，以及强制关赛须显式确认驳回待核时名单。
- **Gate 5**。重型并发回归，50 人仿真压测，关闭制图 PC 后签名 APK 经 HTTPS 完成四人全场景赛，最终文档巡检。
