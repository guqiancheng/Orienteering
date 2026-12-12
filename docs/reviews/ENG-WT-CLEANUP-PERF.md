# ENG-WT-CLEANUP-PERF / R1 独立检验报告

结论：**PASS（0 严重 / 0 一般 / 4 建议）**。证据校验由“逐条线性查找证据数组”改为“一次性建立证据索引与实际清单索引后比对”，保持证据完整性、路径规范化、类型、SHA-256 与链接目标校验语义，并新增 10500 文件 + 20 目录的大清单回归（通过、缺条目、哈希不符、重复路径、证据外内容及耗时护栏）。未发现阻断问题；唯一可观察差异是缺条目报告顺序由哈希表枚举序改为证据原顺序，属确定性改进（见 T2）。

## 固定输入与范围

- 基准 `09e88117befe0f044cc19a1bf5684ab2d2e755c7`；开发 `76ad5a1dd2ae2b2cf6d4c4505234024e9b210a10`；前轮报告 无。
- 开始时 `codex/eng-wt-perf` HEAD 等于固定开发提交，`git status --short` 为空；核验结束时 HEAD 不变、工作区仍 clean，未改业务文件与任务表。
- 区间 `09e8811..76ad5a1` 仅 1 个提交，已逐提交 `git show` 核对；`git diff --check 09e8811..76ad5a1` 通过。
- 差异路径与授权完全一致：`scripts/cleanup_worktree.ps1`（+13/−9）、`scripts/tests/test_cleanup_worktree.ps1`（+104/−0），共 +117/−9；未改 `docs/TASKS.csv`、共享契约、业务代码或依赖。
- 授权核对（master `8232594`/`889e807` 派发记录）：要求改为一次性索引比对、保持证据完整性与路径/哈希校验语义不回退、补大清单回归；基准 `09e8811`；worktree `C:/Users/Administrator/.codex/worktrees/eng-wt-perf/Orienteering`；隔离运行根 `C:/Users/Administrator/.codex/tmp/eng-wt-perf-runtime`；证据 `C:/Users/Administrator/.codex/tmp/m4-entry-cleanup/evidence.json` 只读复用；本任务不执行 `m4-gate4-entry` 实际清理。以上均符合。
- 独立性：开发提交 Trailer 自记 `Agent: Codex(Sol)`；本会话为新核验会话，未参与该提交，同轮无他人写入。

## 逐项核查

1. **性能改动**（`scripts/cleanup_worktree.ps1:569-593`）。基线在 `09e8811:584-589` 对每条实际条目执行 `$expected | Where-Object { $_.path -eq $entry.path }`，复杂度 O(n·m)；新代码一次建立 `$expectedIndex` 与 `$actualIndex`，缺失检查遍历 `$expectedOrder`、内容比对取 `$expectedIndex[$entry.path]`，降为 O(n+m)。真实证据 17893 条时旧实现下界与任务描述的“分钟级/数小时”一致，新实现为线性。

2. **证据完整性语义未回退**。证据文件自身哈希与 `schema/kind/repositoryCommonDir/targetPath/inputs/expectedHead` 校验（`cleanup_worktree.ps1:532-563`）未改；路径规范化与 `-cne` 规范形式检查、类型/SHA/链接字段合法性、重复路径检测逐条保留（`:573-583`）。

3. **路径与哈希/链接语义未回退**。实际清单同样一次建索引；条目匹配仍为大小写不敏感（PowerShell `@{}` 与 `-eq` 默认均大小写不敏感，替换前后一致），文件哈希仍以 `OrdinalIgnoreCase` 比较，链接目标（含 rooted 路径 `Test-PathEqual`）与 `linkType` 比较未改（`:594-604`）。`$null -eq $wanted` 与原 `ContainsKey` 等价：能进入索引的值必为非空证据对象，空/非法条目在校验阶段已抛出，故不存在“键存在但值为 `$null`”的误判。

4. **唯一可观察差异**：缺条目报告顺序由 `$seen.Keys`（哈希表枚举序，非确定）改为 `$expectedOrder`（证据原顺序，`cleanup_worktree.ps1:569-570,588-589`）。错误类别与文案不变；对“证据与目标完全一致”的正常路径无可观察影响。属确定性改进，记为 T2。

5. **并发与执行安全**。脚本为单进程 CLI，本次仅新增只读预检比对，未引入并发、端口、共享文件或新写路径；执行分支（`cleanup_worktree.ps1:806-904`）与删除语义未改动。

6. **测试覆盖**。新增 `New-SyntheticEvidence`（`test_cleanup_worktree.ps1:135-157`）与 10500 文件 + 20 目录大清单（`:381-459`），覆盖：完整通过、缺条目、哈希不符、重复路径、证据外内容，以及五次预检 <300 s 的耗时护栏。用例数由基线 13（10 单引号 + 循环 3）增至 19（16 单引号 + 循环 3）；其中符号链接用例按预期 BLOCKED，其余 18 PASS/0 FAIL，与提交所述“18 通过/0 失败/1 符号链接权限阻断”吻合。

7. **授权与清理边界**。仅改两个授权文件；未执行实际清理。真实目标 `C:/Users/Administrator/.codex/worktrees/m4-gate4-entry/Orienteering` 仍存在（见下只读抽查），未被本任务删除。

## 独立验证（隔离轻量，一次执行）

- **环境限制（如实说明）**：本核验会话运行于 Linux 沙箱，无 Windows PowerShell，也无脚本依赖的 Win32 P/Invoke 与 junction/符号链接创建能力，无法重跑 `.ps1` 回归。为完成独立验证，执行以下只读证据核验与逻辑级等价模拟；未在仓库或真实目标写入、删除任何内容。建议主控台在 Windows 侧合入前复跑一次回归（见 T1）。
- **证据结构（只读）**：`evidence.json` 17893 条（directory 2305 / link 945 / file 14643）；`schema=orienteering.cleanup-evidence.v1`、`kind=orphaned-worktree`、`expectedHead=660508870c84bdceaa5202686bc10725d2596c2f`、`inputs` 含该 head，均合规；全部路径为规范 `'/'` 相对路径（无 `\`、无首尾或重复斜杠），无大小写不敏感重复键；14643 个文件 SHA-256 均为 64 位十六进制；945 个链接均有 `linkType`/`target`。
- **真实目标抽样（只读）**：在 `m4-gate4-entry/Orienteering` 抽取 12 个文件核对 SHA-256，12/12 一致；抽取 5 个目录均存在；抽取 4 个 junction 在挂载中表现为符号链接，且 evidence `target` 与链接目标一致。目标顶层仍为 `client/docs/fixtures/scripts/server`，未删除、未修改。
- **新旧逻辑等价模拟（独立实现，非 PowerShell 执行）**：将基线 `Assert-EvidenceContent` 与补丁版按语义移植为等价脚本，覆盖 9 类变异（无变异、缺条目、证据外内容、哈希不符、重复路径、大小写差异、类型变更、非法证据、大写重复），400/400 结果一致。规模趋势：n=1500→3000 时基线 0.074 s→0.301 s（约 4×，O(n²)），补丁 0.0027 s→0.0056 s（约 2×，O(n)），加速 27×/54×。
- **仓库状态**：`git diff --check 09e8811..76ad5a1` 通过；核验前后 `git status --short` 为空、HEAD 恒为 `76ad5a1`。
- **未执行**：`.ps1` 回归重跑、真实清理预检（针对真实目标）、`m4-gate4-entry` 实际清理、全量与重型测试（按任务边界与本环境能力）。

## 建议（T 级，不阻断）

- **T1（验证限制）** 本环境无法重跑 `.ps1` 回归；建议主控台在 Windows 侧合入前执行一次 `pwsh scripts/tests/test_cleanup_worktree.ps1 -RuntimeRoot C:/Users/Administrator/.codex/tmp/eng-wt-perf-runtime`，确认 18 通过/0 失败/1 权限阻断及耗时护栏，再据以登记结论。复现：在 Linux 沙箱执行 `pwsh` 不存在（命令不可用），且脚本 `Add-Type` 依赖 Win32。
- **T2（缺条目报告顺序）** 报告顺序改为证据原顺序属行为变化，测试仅断言错误子串、未断言具体条目。复现：构造证据同时缺失两个路径，脚本只报告证据序中的第一个；建议用例同时缺失多条并断言首条按证据序报告（`test_cleanup_worktree.ps1:416-424`）。
- **T3（耗时护栏）** 300 s 为粗粒度阈值，且计时包含 4 次全量清单哈希，不能直接证明比对为 O(n+m)。复现：人为把单次预检放慢到约 59 s（5 次约 295 s）仍会通过。建议改为单次预检上限，或“2× 条目数耗时 <2.5×”的比例断言（`test_cleanup_worktree.ps1:455-459`）。
- **T4（隔离残留）** 大清单用例在隔离根写出 10520 个条目且脚本未自动清理该 runRoot；本次开发运行后已清理（当前隔离根仅余 `bench-baseline.ps1`），后续每轮需同样清理，避免隔离根膨胀（`test_cleanup_worktree.ps1:383-405`）。

## 提请负责人知悉

- 真实证据为 `orphaned-worktree`、`expectedHead=6605088…`，与任务表命令一致；本任务未执行实际清理，合入验收后由主控台按 §C 执行。
- 开发者遗留 `bench-baseline.ps1` 于隔离运行根（仓库外），未入库、未影响工作区；可随隔离根一并清理。
- 本轮仅新增 `docs/reviews/ENG-WT-CLEANUP-PERF.md`，未改业务代码与任务表。
