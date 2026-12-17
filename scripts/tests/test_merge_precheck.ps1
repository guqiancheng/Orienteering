[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$RuntimeRoot
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$PrecheckScript = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\merge_precheck.ps1'))
$runtime = [IO.Path]::GetFullPath($RuntimeRoot)
$runRoot = Join-Path $runtime ('precheck-regression-' + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $runRoot -Force)
$script:Results = New-Object Collections.Generic.List[object]

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

function Invoke-Git {
    param([string]$Path, [string[]]$Arguments)
    $oldErrorPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = @(& git -C $Path @Arguments 2>&1 | ForEach-Object { $_.ToString() })
        $exitCode = $LASTEXITCODE
    }
    finally { $ErrorActionPreference = $oldErrorPreference }
    if ($exitCode -ne 0) { throw "git $($Arguments -join ' ') 失败：$($output -join [Environment]::NewLine)" }
    return $output
}

function New-PrecheckRepo {
    param(
        [string]$Name,
        [switch]$IncludeForbidden,
        [string]$TaskStatus = '待合入'
    )
    $caseRoot = Join-Path $runRoot $Name
    $repo = Join-Path $caseRoot 'main'
    $targets = Join-Path $caseRoot 'targets'
    [void](New-Item -ItemType Directory -Path $repo -Force)
    [void](New-Item -ItemType Directory -Path $targets -Force)
    [void](& git init -b master $repo 2>&1)
    if ($LASTEXITCODE -ne 0) { throw "git init 失败：$repo" }
    Invoke-Git $repo @('config', 'user.name', 'Precheck Regression') | Out-Null
    Invoke-Git $repo @('config', 'user.email', 'precheck-regression@example.invalid') | Out-Null
    Invoke-Git $repo @('config', 'commit.gpgsign', 'false') | Out-Null
    Invoke-Git $repo @('config', 'core.autocrlf', 'false') | Out-Null
    $hooks = Join-Path $caseRoot 'empty-hooks'
    [void](New-Item -ItemType Directory -Path $hooks -Force)
    Invoke-Git $repo @('config', 'core.hooksPath', $hooks) | Out-Null
    [IO.File]::WriteAllText((Join-Path $repo '.gitignore'), "docs/reviews/inbox/`nnode_modules/`n", [Text.Encoding]::ASCII)
    [IO.File]::WriteAllText((Join-Path $repo 'tracked.txt'), 'base', [Text.Encoding]::ASCII)
    [void](New-Item -ItemType Directory -Path (Join-Path $repo 'docs') -Force)
    [IO.File]::WriteAllText((Join-Path $repo 'docs/MASTER_CONSOLE_STATE.md'), "# 主控台运行交接记录`n`n- **当前持有人**：测试持有人（UTC+8）`n", [Text.Encoding]::UTF8)
    Invoke-Git $repo @('add', '--', '.gitignore', 'tracked.txt', 'docs/MASTER_CONSOLE_STATE.md') | Out-Null
    Invoke-Git $repo @('commit', '-m', 'base') | Out-Null
    $base = (Invoke-Git $repo @('rev-parse', 'HEAD') | Select-Object -First 1).Trim()

    $worktree = Join-Path $targets 'wt'
    $branch = 'feat/t-precheck'
    Invoke-Git $repo @('worktree', 'add', '-b', $branch, $worktree, 'master') | Out-Null
    [IO.File]::WriteAllText((Join-Path $worktree 'feature.txt'), 'feature', [Text.Encoding]::ASCII)
    if ($IncludeForbidden) {
        $csvInBranch = Join-Path $worktree 'docs/TASKS.csv'
        [IO.File]::WriteAllText($csvInBranch, "任务ID`nT-PRECHECK`n", [Text.Encoding]::UTF8)
        Invoke-Git $worktree @('add', '--', 'feature.txt', 'docs/TASKS.csv') | Out-Null
    }
    else {
        Invoke-Git $worktree @('add', '--', 'feature.txt') | Out-Null
    }
    Invoke-Git $worktree @('commit', '-m', 'feature') | Out-Null
    $dev = (Invoke-Git $worktree @('rev-parse', 'HEAD') | Select-Object -First 1).Trim()

    $row = [pscustomobject]@{
        '任务ID' = 'T-PRECHECK'
        '里程碑' = 'v0'
        '类型' = '核心模块'
        '模块/功能名称' = '预检测试'
        '允许修改的文件范围' = 'feature.txt'
        '开发分支' = $branch
        '建议开发模型' = 'Dev'
        '建议检验模型' = 'Verify'
        '当前状态' = $TaskStatus
        '轮次' = 'R1'
        '最新开发Commit' = $dev
        '检验报告路径' = 'docs/reviews/inbox/T-PRECHECK-R1-Tester-120000.md'
        '最新检验结论/问题摘要' = 'PASS'
        '是否合入master' = '否'
    }
    $csvPath = Join-Path $repo 'docs/TASKS.csv'
    $row | Export-Csv -LiteralPath $csvPath -NoTypeInformation -Encoding UTF8
    Invoke-Git $repo @('add', '--', 'docs/TASKS.csv') | Out-Null
    Invoke-Git $repo @('commit', '-m', 'register task') | Out-Null

    $reportDir = Join-Path $worktree 'docs/reviews/inbox'
    [void](New-Item -ItemType Directory -Path $reportDir -Force)
    $reportPath = Join-Path $reportDir 'T-PRECHECK-R1-Tester-120000.md'
    $report = @"
# T-PRECHECK / R1 独立检验报告

- **目标开发提交**：``$dev``（分支 ``$branch``，基准 ``$base``）
- **核验结论**：``PASS``（严重 0 / 一般 0 / T级建议 1）
- **报告文件**：``$reportPath``
- **工作区与提交状态**：未修改受跟踪文件、未执行 Git 提交、工作区 clean
"@
    [IO.File]::WriteAllText($reportPath, $report, [Text.Encoding]::UTF8)

    return @{
        Root = $repo
        Worktree = $worktree
        Branch = $branch
        Base = $base
        Dev = $dev
        ReportPath = $reportPath
    }
}

function Invoke-Precheck {
    param([hashtable]$Repo, [string]$ReportPath = '', [string]$BaseCommit = '', [string]$DevCommit = '')
    if ([string]::IsNullOrEmpty($ReportPath)) { $ReportPath = $Repo.ReportPath }
    if ([string]::IsNullOrEmpty($BaseCommit)) { $BaseCommit = $Repo.Base }
    if ([string]::IsNullOrEmpty($DevCommit)) { $DevCommit = $Repo.Dev }
    return & $PrecheckScript -RepositoryPath $Repo.Root -TaskId 'T-PRECHECK' -WorktreePath $Repo.Worktree -Branch $Repo.Branch -BaseCommit $BaseCommit -DevCommit $DevCommit -ReportPath $ReportPath
}

function Invoke-Case {
    param([string]$Name, [scriptblock]$Body)
    try {
        & $Body
        $script:Results.Add([pscustomobject]@{ Case = $Name; Result = 'PASS'; Detail = '' })
    }
    catch {
        $script:Results.Add([pscustomobject]@{ Case = $Name; Result = 'FAIL'; Detail = $_.Exception.Message })
    }
}

Invoke-Case '完整预检通过' {
    $repo = New-PrecheckRepo 'pass'
    $result = Invoke-Precheck $repo
    Assert-True $result.Success "预检应通过：$($result.BlockingReasons -join '；')"
    Assert-True ($result.ReportVerdict -eq 'PASS') '未识别 PASS 结论。'
    Assert-True ($result.ReportTargetMatches -eq $true) '未识别目标开发提交匹配。'
    Assert-True ($result.WorktreeClean -eq $true) '工作区 clean 识别错误。'
    Assert-True ($result.BaseIsAncestor -eq $true) '基准祖先关系识别错误。'
    Assert-True ($result.ForbiddenFiles.Count -eq 0) '误报禁止路径。'
}

Invoke-Case 'NEEDS_FIX 报告阻断' {
    $repo = New-PrecheckRepo 'needs-fix'
    $badReport = Join-Path ([IO.Path]::GetDirectoryName($repo.ReportPath)) 'T-PRECHECK-R1-Tester-120001.md'
    $content = [IO.File]::ReadAllText($repo.ReportPath)
    $content = $content.Replace('`PASS`（严重 0 / 一般 0 / T级建议 1）', '`NEEDS_FIX`（严重 1 / 一般 0 / T级建议 0）')
    [IO.File]::WriteAllText($badReport, $content, [Text.Encoding]::UTF8)
    $result = Invoke-Precheck $repo -ReportPath $badReport
    Assert-True (-not $result.Success) 'NEEDS_FIX 报告被错误接受。'
    Assert-True (($result.BlockingReasons -join '；') -match '不是 PASS') "未报告结论错误：$($result.BlockingReasons -join '；')"
    Assert-True (($result.BlockingReasons -join '；') -match '严重 1') "未报告阻断项：$($result.BlockingReasons -join '；')"
}

Invoke-Case '报告目标提交不一致阻断' {
    $repo = New-PrecheckRepo 'wrong-target'
    $badReport = Join-Path ([IO.Path]::GetDirectoryName($repo.ReportPath)) 'T-PRECHECK-R1-Tester-120002.md'
    $content = [IO.File]::ReadAllText($repo.ReportPath)
    $content = $content.Replace($repo.Dev, '0000000')
    [IO.File]::WriteAllText($badReport, $content, [Text.Encoding]::UTF8)
    $result = Invoke-Precheck $repo -ReportPath $badReport
    Assert-True (-not $result.Success) '目标提交不一致被错误接受。'
    Assert-True (($result.BlockingReasons -join '；') -match '目标开发提交') "未报告目标提交不一致：$($result.BlockingReasons -join '；')"
}

Invoke-Case '禁止路径夹带阻断' {
    $repo = New-PrecheckRepo 'forbidden' -IncludeForbidden
    $result = Invoke-Precheck $repo
    Assert-True (-not $result.Success) '夹带 docs/TASKS.csv 被错误接受。'
    Assert-True (($result.ForbiddenFiles -join '、') -match 'docs/TASKS.csv') '未识别禁止路径。'
}

Invoke-Case '任务状态非待合入阻断' {
    $repo = New-PrecheckRepo 'status' -TaskStatus '待检验'
    $result = Invoke-Precheck $repo
    Assert-True (-not $result.Success) '非待合入状态被错误接受。'
    Assert-True (($result.BlockingReasons -join '；') -match '待合入') "未报告状态不符：$($result.BlockingReasons -join '；')"
}

Invoke-Case '工作树非 clean 阻断' {
    $repo = New-PrecheckRepo 'dirty'
    [IO.File]::WriteAllText((Join-Path $repo.Worktree 'untracked-extra.txt'), 'dirty', [Text.Encoding]::ASCII)
    $result = Invoke-Precheck $repo
    Assert-True (-not $result.Success) '非 clean 工作树被错误接受。'
    Assert-True (($result.BlockingReasons -join '；') -match 'clean') "未报告工作树非 clean：$($result.BlockingReasons -join '；')"
}

Invoke-Case '基准不是 merge-base 阻断' {
    $repo = New-PrecheckRepo 'wrong-base'
    $result = Invoke-Precheck $repo -BaseCommit $repo.Dev
    Assert-True (-not $result.Success) '错误基准被错误接受。'
    Assert-True (($result.BlockingReasons -join '；') -match 'merge-base') "未报告基准不符：$($result.BlockingReasons -join '；')"
}

$passed = @($script:Results | Where-Object { $_.Result -eq 'PASS' }).Count
$failed = @($script:Results | Where-Object { $_.Result -eq 'FAIL' }).Count
$script:Results | Format-Table -AutoSize -Wrap
[pscustomobject]@{ TestRunRoot = $runRoot; Passed = $passed; Failed = $failed; Total = $script:Results.Count }
if ($failed -gt 0) { throw "预检脚本回归失败：$failed/$($script:Results.Count)" }
exit 0
