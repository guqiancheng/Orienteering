# ENG-WT-CLEANUP 独立检验报告（R1·采纳报告）

- 任务：ENG-WT-CLEANUP（Windows worktree 与临时目录安全清理脚本、回归验证及主控台 skill 接入）
- 轮次：R1
- 分支：codex/eng-wt-cleanup
- 基准：4d0451fa3157e1feb532264fc687fbc5b9e710a0
- 开发提交：65dd02517c5d62682afcc08fc5c72a716b40474e（单提交，HEAD 与固定交付一致，检验前后 worktree clean）
- 前轮报告：无
- 结论：**PASS**（严重 0 / 一般 0 / T 级建议 4；符号链接用例为环境权限阻断，不计通过）

## 一、范围与规则核查

`git diff --name-status 4d0451f..65dd025` 仅 3 个授权路径，无夹带：

| 路径 | 状态 | 授权核对 |
| --- | --- | --- |
| scripts/cleanup_worktree.ps1 | A（900 行） | 授权内 |
| scripts/tests/test_cleanup_worktree.ps1 | A（364 行） | 授权内 |
| .trae/skills/orienteering-master-console/SKILL.md | M（+43/-1） | 仅清理流程接入 |

- 无业务代码、共享契约（models.py/schemas.py/schema.d.ts/domain/）、TASKS.csv/xlsx 变更。
- SKILL.md 差异仅第 5 步措辞改为引用新流程，及新增 §C（136–177 行）：预检默认只读、执行须负责人对该目标明确批准、复核回到只读；明确 status/scan/dispatch 不得调用执行模式，不替代用户批准合入、采纳 PASS 报告与任务表登记，不改既有权限、状态机、独立检验规则。符合任务授权限制。
- 提交说明符合中文三段式规范。Trailer `Agent: Kimi-K3.1-Pro` 不在模型池清单内，按任务表既有备注（Trailer 自记不可靠）如实登记，不影响本轮结论；检验独立性以负责人直接派发本会话为准。
- 本工程脚本不涉及 PRD 业务功能与 TECH_PLAN §6.3 业务测试面；回归全部在授权隔离运行根内自建副本执行，符合分层测试与隔离纪律。

## 二、安全机制逐项核查（scripts/cleanup_worktree.ps1）

| 机制 | 行号 | 核查结果 |
| --- | --- | --- |
| 默认只读预检，显式 `-Execute` 才删除 | 19、802–865 | 通过；预检路径无任何删除调用 |
| 允许根边界：拒文件系统根、拒根本身、根须真实目录非链接、越界拒绝 | 370–393 | 通过 |
| 主目录、当前执行工作树（PSScriptRoot+CWD 双探针）、其他注册工作树重叠保护 | 394–424 | 通过 |
| 目标至允许根逐层祖先重解析点检查 | 409–417 | 通过；链接祖先拒绝，边界不可确认即停 |
| clean 核验：非 `!!` 一律拒绝；忽略内容须逐项精确批准，拒批 .git；引号转义路径拒绝（fail-closed） | 438–463 | 通过 |
| 占用检测：独占打开（share=0）逐文件预检 | 213–223、465–483 | 通过 |
| 链接删除不沿目标：目录链接 RemoveDirectoryW、文件链接 DeleteFileW，仅删链接本身 | 235–268 | 通过；DeleteTree 对重解析点只走 DeleteLink，绝不递归进入 |
| 长路径：原生 Win32 + `\\?\` 前缀枚举/删除 | 158–163、180–211 | 通过；>260 路径夹具实测删除成功 |
| 只读属性文件先清属性再删 | 225–233 | 通过 |
| 已注册工作树：HEAD 明确、已合并祖先、HEAD=分支 commit、管理目录须为 common/worktrees 直接真实子目录 | 662–699 | 通过 |
| 已注销目录：必须外部证据 + ExpectedHead 已合并；注册在而目录缺失拒绝（人工核对） | 700–714 | 通过 |
| 证据绑定：schema/kind/commonDir/targetPath/40 位 inputs 可解析/证据文件在目标外；内容双向全覆盖（缺条目与证据外内容均拒绝）、SHA-256、链接类型+目标 | 532–602 | 通过 |
| 临时副本：不得为注册工作树，须证据，漂移拒绝 | 720–733 | 通过 |
| 执行前重建计划并全量身份比对；删除物理→注销→删分支每步前再核身份；分支删除前复核 commit/祖先/未被检出，`branch -d` 于检出集成分支的主目录执行 | 807–858、619–622 | 通过 |
| 部分失败分项报告（Physical/Registration/Branch），执行后复核仍存在即报失败；同参数幂等 | 751–800、860–864 | 通过 |

设计说明（非问题）：身份复核与删除之间存在固有 TOCTOU 窗口，依赖单操作者纪律与每步前复核缓解；因 DeleteTree 永不跟随重解析点，即便窗口内被换入链接也只删链接本身，不危及外部目标。

## 三、问题清单

严重：无。一般：无。

T 级建议（不阻断合入）：

- **T1** cleanup_worktree.ps1:493–503 `Get-LinkDescription` 用 `Get-Item`，Windows PowerShell 5.1 对 >260 字符链接路径会失败，证据盘点随即拒绝清理（fail-closed，安全不受影响）。建议后续改原生读取重解析数据或长路径兼容。复现：在证据目标内构造超长路径 junction 后运行带 EvidencePath 的预检。
- **T2** cleanup_worktree.ps1:505–530 证据清单未覆盖 NTFS 备用数据流（ADS）与硬链接身份；删除本身不影响其他硬链接目标，安全性不受影响，属证据完备性的理论缺口。
- **T3** cleanup_worktree.ps1:287–305 `Invoke-Git` 仅清空 GIT_INDEX_FILE，未清 GIT_DIR/GIT_WORK_TREE；环境污染时核验失败拒绝（fail-closed），不会误删。建议一并隔离。
- **T4** cleanup_worktree.ps1:365 主工作树选择表达式依赖 `-or/-and` 优先级与 git worktree list 主目录在首位的隐含约定，功能正确但可读性低，建议显式改写。

## 四、隔离轻量验证记录（2026-12-12，检验会话执行一次）

1. **回归套件**：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/test_cleanup_worktree.ps1 -RuntimeRoot C:/Users/Administrator/.codex/tmp/eng-wt-cleanup-runtime`
   结果 **12 PASS / 0 FAIL / 1 BLOCKED**，与开发提交声明一致。运行目录 regression-d73d324ededf45efb1da350d56a60f49（13:47，检验后已清理）。覆盖：合并清理+幂等、未合并分支拒绝、unstaged/staged/untracked 拒绝、主目录/当前工作树/活跃任务/允许根本身保护、越界拒绝、长路径+junction+只读、占用保留注册与分支、已注销目录证据与证据外内容拒绝、临时副本固定输入与漂移拒绝、部分失败分项与解锁恢复。
2. **符号链接阻断复核**：BLOCKED 用例（test_cleanup_worktree.ps1:248–271）未计通过，汇总单列 Blocked 并告警（357–364 行），符合“不得将阻断项按通过统计”。独立探针在运行根创建 SymbolicLink 报“此操作需要管理员权限”，确认系非提升 Windows 环境限制，非脚本缺陷；该用例阻断前仍完成自身夹具清理。文件符号链接删除路径（235–245 行）已静态核查，与已实测的普通文件/junction 共用 DeleteFileW/RemoveDirectoryW。
3. **真实样本只读盘点与预检拒绝**：m3-gate3-camera/Orienteering 未注册、无 .git，顶层仅 client/docs/fixtures/scripts/server，无顶层重解析点，与测试注释一致。无证据预检返回 `Success=false`“已注销但仍存在的目录必须提供 EvidencePath”；前后 `find -maxdepth 2` 各 33 项完全一致，结构保持，未做任何破坏性操作。
4. **SKILL 复核示例可用性**：按 §C 第 3 步以 hashtable splatting 传 `Execute=$false`，返回 Mode=Precheck，行为正确。
5. `git diff --check 4d0451f..65dd025` 通过；两脚本均 UTF-8 BOM（PS 5.1 中文兼容）；检验前后任务 worktree clean、HEAD=65dd025。

## 五、残留与移交

- 授权运行根内另有 5 个开发侧回归残留目录（regression-5f56db44/66159ca0/7813c1a9/eee825f5/f0a4173a，13:17–13:26），归属开发执行者，本检验未触碰，移交主控台登记处理。
- 本检验自建副本与探针脚本已全部清理。
- 结论 PASS，待负责人批准合入；合入后符号链接用例可在具备权限的环境补跑一次（非阻断项）。