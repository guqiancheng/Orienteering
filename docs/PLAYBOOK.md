# 多模型协同开发操作说明书（人类指挥手册）

> 本文档**专门给你（项目负责人）阅读和使用**；执行模型按 `AGENTS.md`、`docs/PRD.md`、`docs/TECH_PLAN.md` 和 `docs/TASKS.csv` 工作，并在交接及验收时使用本手册。

---

## 一、仓库文档分层速查

| 层级 | 给谁看 | 文件 | 作用 |
| --- | --- | --- | --- |
| **人类指挥层** | **你** | `docs/PLAYBOOK.md`（本文件） | 分支命令、复制即用的 5 套指令模板、Gate 验收清单 |
| **人类指挥层** | **你** | `docs/TASKS.xlsx` | 纯本地派生视图（已加入 `.gitignore`，不入库），双击用 Excel/WPS 打开，带颜色与筛选，一眼看全局进度 |
| **AI 规范层** | 所有 AI | `AGENTS.md` | 铁律：每改必 commit、分层测试、检验只查不改、禁止私自修复与私自合并、`TASKS.csv` 仅在 `master` 单一写入 |
| **AI 规范层** | 所有 AI | `docs/PRD.md` / `docs/TECH_PLAN.md` | 需求真相与技术/接口契约真相 |
| **AI 规范层** | 所有 AI | `docs/DESIGN.md`（M1 生成） | 视觉配色、字体与组件统一规范（配 `docs/ui_demo.html` 供你预览） |
| **AI 规范层** | 主窗口 (`master`) | `docs/TASKS.csv` | 进度总表纯文本源，**仅允许在 `master` 更新**（功能分支禁止修改）；更新后运行 `python scripts/sync_tasks_xlsx.py` 刷新本地 `.xlsx` |
| **临时交接层** | 检验/修复 AI | `docs/reviews/<任务ID>.md` | 存放未闭环任务的详细检验问题清单；**任务合入 `master` 后自动删除** |

### `docs/TASKS.xlsx` 颜色图例
- **浅紫粗体**：`GATE-0` ~ `GATE-5` 里程碑人工验收闸门（由项目负责人确认通过）
- **浅蓝**：开发中
- **浅黄**：待检验 / 待人工验收
- **浅红**：待修复（检验发现问题，等你发起下一轮修复）
- **浅绿**：检验通过 / 已通过

---

## 二、多窗口并行与独立分支命令（PowerShell）

> **铁律**：主目录 `D:\Learning _projects\Orienteering` 常驻 `master` 作为唯一**主控台/监控台**（只负责盘点看板、拉起 worktree、占位登记与合入收口）；所有新任务由主控台统一派发，在独立 `git worktree` 中完成自身闭环。常态最多保持 **5 个**活跃开发 worktree，`master` 串行合入；每个 worktree 必须隔离数据库（`DATABASE_URL`）、存储目录（`DATA_DIR`）、服务端口（后端与前端 dev 端口及代理目标）与运行状态。先完成 M0 与 M1；Gate 1 确认契约冻结后，可按授权路径和依赖并行推进 M2 制图与 M3 三点真机纵向最小闭环，无需等整个 M2 的非核心页面合入。

### 场景 A：主控台常驻 master，多窗口并行干活（Git Worktree）
例如：主目录 `D:\Learning _projects\Orienteering` 保持在 `master` 作主控台，同时并发拉起 `M2-1`（Trae）和 `M2-4`（其他窗口）：

```powershell
# 1. 由主控台在 master 为并发任务各自拉出独立物理目录与独立分支（同时在 master 将 TASKS.csv 占位为“开发中”）
git worktree add "..\Orienteering-m2-1" -b feat/M2-admin-crud master
git worktree add "..\Orienteering-m2-4" -b feat/M2-course-editor master

# 2. 用对应工具打开独立文件夹（如 D:\Learning _projects\Orienteering-m2-1），粘贴主控台输出的【模板 1】
#    每条任务线独立走完“开发 → 检验 → (修复) → 模板 4 交回主控台合入”即闭环关窗
```

### 场景 B：只开一个工具，依次做不同任务
```powershell
git checkout -b feat/M2-render-map master
```

### 场景 C：任务检验合格、确认合入主分支后清理 Worktree
```powershell
# 如果使用了 Worktree，合入 master 后删掉临时文件夹与已合并分支
git worktree remove "..\Orienteering-trae"
git branch -d feat/M2-admin-crud
```

---

## 三、复制即用的 5 套标准指令模板

四模型池为 `Neon`、`Codex(Sol)`、`Codex(Astra)`、`Trae(DeepSeek)`。开发及独立检验直接读取 `docs/TASKS.csv` 对应模型列。各阶段交接在最终回复末尾注明推荐对象，并附填好真实参数的 `text` 代码块。首轮没有前轮报告时填“无”。

### 模板 1：派发新任务开发（首轮 R1）

推荐发送给任务行的“建议开发模型”。按可演示成果包批量派发时，为每个任务逐一填写下列信息，按模型分发，保持独立分支和 Worktree。共享接线有重叠时按依赖排队。

```text
请阅读 AGENTS.md、docs/PRD.md、docs/TECH_PLAN.md、docs/PLAYBOOK.md 与 docs/TASKS.csv。
成果包（单任务可填任务名）：<可演示成果及验收>
任务：<任务ID>｜分支：<分支名>｜基准 commit：<master commit>
1. 从基准 commit 创建任务分支，并行窗口使用独立 Worktree。
2. 只修改任务授权路径。配套授权（如锁文件、对应测试、路由接线）：<明确路径或无>。未经授权不得修改共享契约。功能分支禁止修改 docs/TASKS.csv 和 docs/TASKS.xlsx。
3. 按 TECH_PLAN 与适用的 DESIGN 规范实现，收尾时运行一次直接相关轻量测试。有具体界面改动时生成单处快照。
4. 只提交授权改动，不合入 master。汇报结果、测试与最新开发 commit，按 AGENTS.md 附模板 2。
```

### 模板 2：独立检验最新实现（只查不改）

推荐发送给任务行的“建议检验模型”，交接材料使用仓库文档与提交。

```text
请独立检验任务 <任务ID> 的实现。
分支：<分支名>｜基准 commit：<开发基准>｜最新开发 commit：<开发commit>｜前轮检验报告 commit：<上轮报告commit或无>
1. 对照 AGENTS.md、docs/PRD.md、docs/TECH_PLAN.md 与任务授权，使用 git show 和 git diff <开发基准>...<开发commit> 核查边界、并发、契约及测试，运行一次对应轻量验证。
2. 不修改业务代码或任务表。将发现按严重 / 一般 / 建议（T 级）写入 docs/reviews/<任务ID>.md，附文件行号与复现条件，提交独立检验报告。
3. 汇报“检验通过”或“待修复”，记录检验报告 commit。严重或一般问题阻断，只有 T 级建议可通过。按 AGENTS.md 附模板 3A 或模板 4。
```

### 模板 3A：读取检验报告并给出修复方案

推荐发送给任务行的“建议开发模型”。

```text
请读取任务 <任务ID> 的检验报告并提出修复方案。
分支：<分支名>｜基准 commit：<开发基准>｜最新开发 commit：<开发commit>｜检验报告 commit：<报告commit>
1. 用报告 commit 读取 docs/reviews/<任务ID>.md，逐条核实阻断问题、T 级建议与根因。
2. 写明修改路径、修复方案和验证。低风险且未扩权项可列为一次批准的批次，规则变更、扩权、数据迁移及争议成绩裁决单列。
3. 等待负责人批准后再修，当前只提交方案结论到回复并附模板 3B。
```

### 模板 3B：批准并执行定点修复（R2 / R3）

推荐发送给任务行的“建议开发模型”。

```text
我批准任务 <任务ID> 的以下修复：<批准范围或低风险批次>。下一轮：<R2/R3>。
分支：<分支名>｜基准 commit：<开发基准>｜最新开发 commit：<开发commit>｜检验报告 commit：<报告commit>
1. 按批准范围在任务分支修复。规则变更、扩权、数据迁移及争议成绩裁决须逐项取得确认。
2. 遵守任务路径限制，禁止变更 docs/TASKS.csv 和 docs/TASKS.xlsx。收尾运行一次直接相关轻量测试。
3. 提交修复，不合入 master。汇报改动、轮次及新开发 commit，并附模板 2。
```

### 模板 4：批准合入 master

推荐发送给 `Neon`（主控台）。

```text
任务 <任务ID> 已检验通过，我批准合入 master。
分支：<分支名>｜基准 commit：<开发基准>｜最新开发 commit：<开发commit>｜检验报告 commit：<报告commit>
1. 核对预定合入提交和报告对应，检查基准至待合入提交的分支差异及提交路径。发现夹带 docs/TASKS.csv、docs/TASKS.xlsx 或其他越权文件时拒绝合入并报告。
2. 确认没有严重或一般阻断问题后合入 master，遇冲突先暂停报告。
3. 在 master 删除临时报告 docs/reviews/<任务ID>.md，更新 docs/TASKS.csv 的最终状态、轮次、开发 commit、检验摘要及合入标记，运行 python scripts/sync_tasks_xlsx.py 刷新本地 Excel 并提交；清理对应的临时 worktree 与已合并分支。
4. 不自动附带下一任务的模板 1；改为核对 docs/TASKS.csv、git worktree list 与 git branch --no-merged master，输出《全局进度看板》（当前进行中 / 当前可新开），等待负责人发令后再统一派发。
```

---

## 四、Gate 0–5 人工验收

Gate 0 先完成 M0-4 补丁，M0–M1 按 Gate 0、Gate 1 顺序验收。Gate 1 通过后，可按可演示成果包并行派发 D3–4 的 M2 制图和 M3 三点真机纵向最小闭环，在闭环中贯通报名、起表、三点打卡、停表回执、补图与出分。Gate 2–5 分别验收对应成果。推进核心切片不依赖非核心页面全部合入。

- **Gate 0**。LAN 调试包真机连家庭宽带 PC 并验证原生定位与拍照，外置相机回收后可取回结果的最小探针，高德校准图 100% 实印尺量（比例误差 ≤ 1.5 px、角点总误差 ≤ 3.0 px），`spike_ocr.py` 实拍清单验收（≥ 10 正例、≥ 3 负例），3 点拍照测速。
- **Gate 1**。带类型接口路由可调用，OpenAPI 自动生成 `schema.d.ts`，前端编译通过，核心纯计算单测全绿，精简设计规范与轻量风格页确认通过，契约冻结。
- **Gate 2**。出图校验 `course_revision == artifact_revision` 且整套三件齐全，发布后下载二维码，正式选手图、工作人员图和卡片均以 100% 实印核对。
- **Gate 3**。真机外置相机回收后恢复至完整待确认页，完成重拍与断网续传，停表回执入库防 DNF。
- **Gate 4**。验证待核时确认受限、核时批准与最终驳回、申诉仲裁、补跑 OCR 恢复、接管码签发与领用。并发验证正常与强制关赛在核验或补跑未完成时均拒关，以及强制关赛须显式确认驳回待核时名单。
- **Gate 5**。重型并发回归，50 人仿真压测，关闭制图 PC 后签名 APK 经 HTTPS 完成四人全场景赛，最终文档巡检。
