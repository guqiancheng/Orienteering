# 多模型协同开发操作说明书（人类指挥手册）

> 本文档**专门给你（项目负责人）阅读和使用**；大模型无需通读本文，大模型只需遵守 `AGENTS.md`、`docs/PRD.md`、`docs/TECH_PLAN.md` 和 `docs/TASKS.csv`。

---

## 一、仓库文档分层速查

| 层级 | 给谁看 | 文件 | 作用 |
| --- | --- | --- | --- |
| **人类指挥层** | **你** | `docs/PLAYBOOK.md`（本文件） | 分支命令、复制即用的 4 套指令模板、Gate 验收清单 |
| **人类指挥层** | **你** | `docs/TASKS.xlsx` | 纯本地派生视图（已加入 `.gitignore`，不入库），双击用 Excel/WPS 打开，带颜色与筛选，一眼看全局进度 |
| **AI 规范层** | 所有 AI | `AGENTS.md` | 铁律：每改必 commit、分层测试、检验只查不改、禁止私自修复与私自合并、`TASKS.csv` 仅在 `master` 单一写入 |
| **AI 规范层** | 所有 AI | `docs/PRD.md` / `docs/TECH_PLAN.md` | 需求真相与技术/接口契约真相 |
| **AI 规范层** | 所有 AI | `docs/DESIGN.md`（M1 生成） | 视觉配色、字体与组件统一规范（配 `docs/ui_demo.html` 供你预览） |
| **AI 规范层** | 主窗口 (`master`) | `docs/TASKS.csv` | 进度总表纯文本源，**仅允许在 `master` 更新**（功能分支禁止修改）；更新后运行 `python scripts/sync_tasks_xlsx.py` 刷新本地 `.xlsx` |
| **临时交接层** | 检验/修复 AI | `docs/reviews/<任务ID>.md` | 存放未闭环任务的详细检验问题清单；**任务合入 `master` 后自动删除** |

### `docs/TASKS.xlsx` 颜色图例
- **浅紫粗体**：`GATE-0` ~ `GATE-5` 里程碑人工验收闸门（必须你确认通过才进入下一阶段）
- **浅蓝**：开发中
- **浅黄**：待检验 / 待人工验收
- **浅红**：待修复（检验发现问题，等你发起下一轮修复）
- **浅绿**：检验通过 / 已通过

---

## 二、多窗口并行与独立分支命令（PowerShell）

> **铁律**：先串行做完 **M0 + M1（通过 Gate 1）**，冻结 `models.py`、`schema.d.ts` 和 `shared/ui/` 后，再开多窗口并行！

### 场景 A：同时开 Antigravity 和 Trae 两个窗口并行干活（Git Worktree）
例如：Antigravity 留在主目录 `D:\Learning _projects\Orienteering` 做 `M2-2`，你想同时开 **Trae** 做 `M2-1`（分支 `feat/M2-admin-crud`）：

```powershell
# 1. 在主目录为 Trae 拉出一个独立的物理文件夹和独立分支（不会影响主目录当前分支）
git worktree add "..\Orienteering-trae" -b feat/M2-admin-crud master

# 2. 用 Trae 打开新文件夹：D:\Learning _projects\Orienteering-trae
#    把下方【模板 1】发给 Trae 即可独立开发并 commit，完全不和主目录冲突！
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

## 三、复制即用的 4 套标准指令模板

> 使用方法：已将“自动附带下一棒提示词 + 推荐发送对象”写入 `AGENTS.md` 铁律——全部 19 个任务的开发/检验模型均已在 `docs/TASKS.csv` 一次性预分配完毕（原则：**边界清晰的小任务/CRUD/展示页优先 `Trae(DeepSeek)`，核心架构/数学/原生插件用 `Neon`，且开发与检验严格交叉**）。每次模型干完活，都会直接查表并在回复末尾给出 **`【推荐发送给：<模型>】`** 及填好参数的纯文本代码块，你无需思考该发给谁，直接复制发送即可。

### 模板 1：派发新任务开发（首轮 R1）
> **【推荐发送给】**：`<读取 TASKS.csv 中该任务的“建议开发模型”：Neon 或 Trae(DeepSeek)>`

```text
请严格阅读仓库中的 AGENTS.md、docs/PRD.md、docs/TECH_PLAN.md 和 docs/TASKS.csv，现在由你负责开发任务 <任务ID>：
1. 确认当前处于分支 <分支名>（若不存在请基于 master 创建）；
2. 仅允许修改 docs/TASKS.csv 中 <任务ID> 声明的“允许修改的文件范围”，严禁修改其他文件、共享契约（models.py / schema.d.ts / domain/），以及严禁在功能分支修改 docs/TASKS.csv 或 docs/TASKS.xlsx（进度表实行 master 单一写入权）；
3. 按 docs/TECH_PLAN.md 的接口契约与 docs/DESIGN.md（如已存在）实现功能；
4. 遵循 AGENTS.md 分层测试规范：只为本次改动涉及的核心逻辑编写有价值的测试（禁止机械表面单测），收尾时运行本次相关的轻量测试一次并确保通过；
5. 提交独立的 git commit（仅包含本任务授权文件），严禁合并到 master；
6. 完成后向我汇报改动文件、测试结果与 commit hash，并在末尾按 AGENTS.md 第 6 条附带下一棒【推荐发送给】与填好的模板 2。
```

### 模板 2：独立检验最新实现（只查不改）
> **【推荐发送给】**：`<读取 TASKS.csv 中该任务的“建议检验模型”：Neon 或 Trae(DeepSeek)>`（绝不附带开发过程聊天记录，防串扰）

```text
请严格阅读 AGENTS.md、docs/PRD.md、docs/TECH_PLAN.md 和 docs/TASKS.csv，现在请你作为独立检验者，审查任务 <任务ID> 的最新实现情况：
1. 查看分支 <分支名> 相对 master 的全部代码改动（git diff master...<分支名> 及最新 commit），并运行该模块对应的轻量测试验证；
2. 逐项核查：逻辑 Bug、并发与状态机边界遗漏、是否违背接口契约/PRD、是否越界修改了非授权文件（含是否违规改动了 docs/TASKS.csv）、是否写了无意义的机械表面单测；
3. 严禁修改任何业务代码，严禁主动修复问题，也严禁在功能分支修改 docs/TASKS.csv 或 docs/TASKS.xlsx；
4. 将详细检验报告写入当前分支的 docs/reviews/<任务ID>.md（按 严重/一般/建议 分级，附具体文件名和行号），并提交检验报告的独立 commit；
5. 向我汇报结论（检验通过 或 待修复）与简短摘要，并在末尾按 AGENTS.md 第 6 条附带下一棒【推荐发送给】与填好的模板 3A（待修复）或模板 4（检验通过）。
```

### 模板 3A：看检验结果 → 先给修复方案（暂不动代码）
> **【推荐发送给】**：`<读取 TASKS.csv 中该任务的“建议开发模型”：Neon 或 Trae(DeepSeek)>`

```text
请你读取 docs/TASKS.csv 和分支 <分支名> 下 docs/reviews/<任务ID>.md 中关于任务 <任务ID> 的最新检验结果，对照当前分支代码：
1. 逐条评估检验报告指出的每个问题（说明你是否认同、根因是什么）；
2. 给出清晰的修复方案（计划修改哪些文件、怎么改、怎么补测）；
3. 暂不修改代码，等待我确认方案后再动手，并在末尾按 AGENTS.md 第 6 条附带下一棒【推荐发送给】与填好的模板 3B。
```

### 模板 3B：批准方案 → 执行定点修复（进入 R2 / R3）
> **【推荐发送给】**：`<读取 TASKS.csv 中该任务的“建议开发模型”：Neon 或 Trae(DeepSeek)>`

```text
我同意你的修复方案（如有微调见下：无）。请按方案在分支 <分支名> 上执行修复：
1. 严禁超出 <任务ID> 允许修改的文件范围，且严禁在功能分支修改 docs/TASKS.csv 或 docs/TASKS.xlsx；
2. 修复完成后只运行相关的轻量测试一次确保全部通过；
3. 提交独立的 git commit，严禁合入 master；
4. 完成后汇报修复摘要、轮次（R2/R3）与新 commit hash，并在末尾按 AGENTS.md 第 6 条附带下一棒【推荐发送给】与填好的模板 2。
```

### 模板 4：检验合格 → 合入主分支并清理
> **【推荐发送给】**：`Neon`（Antigravity 主窗口）

```text
任务 <任务ID>（分支 <分支名>）已检验合格，我批准将其合入 master：
1. 将分支 <分支名> 合并到 master（保留清晰合并记录或快进合并，遇冲突先暂停询问我）；
2. 删除临时检验报告 docs/reviews/<任务ID>.md（若存在）；
3. 在 master 上统一更新 docs/TASKS.csv 中 <任务ID> 的最终记录（状态=检验通过、最终轮次、最新开发Commit、检验结论摘要、是否合入master=是）并提交，同时运行 python scripts/sync_tasks_xlsx.py 刷新本地 docs/TASKS.xlsx（不入库）；
4. 如果存在对应的临时 git worktree 或已合并分支，告知我清理命令或帮我清理完成；
5. 最后读取 docs/TASKS.csv 中的下一个待开发任务，按 AGENTS.md 第 6 条在末尾附带【下一步推荐发送给】与填好的模板 1。
```

---

## 四、6 道里程碑人工验收闸门（Gate 0 – Gate 5）

每当某里程碑下所有模块都合入 `master` 后，按以下清单由你亲自验证，通过后才进入下一里程碑：

- **Gate 0（M0 结束）**：本机环境全绿；真机装上空壳 APK 能在室内连家庭 Wi-Fi 访问 PC、拍照并拿原生 GPS；高德静态图四角校准 ≤ 2 px；RapidOCR 认出实拍点标卡片。
- **Gate 1（M1 结束）**：核心计算轻量单测全绿；双击打开 `docs/ui_demo.html` 认可双端视觉风格；OpenAPI 与 `schema.d.ts` 冻结（**过 Gate 1 后正式解锁多窗口并行开发**）。
- **Gate 2（M2 结束）**：PC 浏览器高德选点 → 真实下载并肉眼检查 `map_player.png`、`map_staff.png`、`cards.pdf`、`join_qr.png`。
- **Gate 3（M3 结束）**：手机室内实测（开模拟 GPS + 实拍纸质点标）：扫码 → 开始 → 顺序拍照 & 左上/右上重拍 → 强杀进程验证恢复 → 完赛集中上传 → 看核验对照图与申诉。
- **Gate 4（M4 结束）**：手机切入管理员 PIN 模式 → 审核申诉（判有效/驳回）→ 点结束比赛触发 DNF → 查看排行榜，并在 PC 网页看到该场历史复盘。
- **Gate 5（M5 结束）**：全量重型端到端测试全绿 → 户外实测 3–5 个真实 GPS 点位 → 完成仓库文档巡检精简。
