[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$TaskId,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$WorktreePath,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$Branch,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$BaseCommit,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$DevCommit,

    [string]$ReportPath,
    [string]$RepositoryPath,
    [switch]$AsJson
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# 合入预检（只读）：一次输出机械核查项，供主控台对照授权范围与采纳报告。
# 不修改工作区、任务表或任何 Git 状态；Success 仅表示机械核查通过。

$timer = [Diagnostics.Stopwatch]::StartNew()
$blocking = New-Object Collections.Generic.List[string]
$warnings = New-Object Collections.Generic.List[string]

function Invoke-Git {
    param(
        [Parameter(Mandatory = $true)][string]$StartPath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    $oldIndex = $env:GIT_INDEX_FILE
    $oldErrorPreference = $ErrorActionPreference
    $env:GIT_INDEX_FILE = $null
    $ErrorActionPreference = 'Continue'
    try {
        $output = @(& git -C $StartPath @Arguments 2>&1 | ForEach-Object { $_.ToString() })
        $code = $LASTEXITCODE
    }
    finally {
        $env:GIT_INDEX_FILE = $oldIndex
        $ErrorActionPreference = $oldErrorPreference
    }
    return [pscustomobject]@{ ExitCode = $code; Output = $output }
}

function Invoke-GitChecked {
    param(
        [Parameter(Mandatory = $true)][string]$StartPath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    $result = Invoke-Git -StartPath $StartPath -Arguments $Arguments
    if ($result.ExitCode -ne 0) {
        throw "git $($Arguments -join ' ') 失败：$($result.Output -join [Environment]::NewLine)"
    }
    return $result.Output
}

function Resolve-Commit {
    param([string]$StartPath, [string]$Reference)
    $output = Invoke-GitChecked -StartPath $StartPath -Arguments @('rev-parse', '--verify', "$Reference^{commit}")
    return (($output | Select-Object -First 1).Trim().ToLowerInvariant())
}

function Normalize-PathText {
    param([Parameter(Mandatory = $true)][string]$Path)
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) { $full = $full.TrimEnd([char]'\', [char]'/') }
    return $full
}

function Test-PathEqual {
    param([string]$Left, [string]$Right)
    if ([string]::IsNullOrWhiteSpace($Left) -or [string]::IsNullOrWhiteSpace($Right)) { return $false }
    return [string]::Equals((Normalize-PathText $Left), (Normalize-PathText $Right), [StringComparison]::OrdinalIgnoreCase)
}

function Get-Worktrees {
    param([Parameter(Mandatory = $true)][string]$Root)
    $lines = Invoke-GitChecked -StartPath $Root -Arguments @('worktree', 'list', '--porcelain')
    $items = New-Object Collections.Generic.List[object]
    $current = $null
    foreach ($line in @($lines)) {
        if ($line.StartsWith('worktree ')) {
            if ($null -ne $current) { $items.Add([pscustomobject]$current) }
            $current = @{ Path = Normalize-PathText ($line.Substring(9)); Head = $null; Branch = $null }
        }
        elseif ($null -ne $current -and $line.StartsWith('HEAD ')) { $current.Head = $line.Substring(5).Trim().ToLowerInvariant() }
        elseif ($null -ne $current -and $line.StartsWith('branch ')) { $current.Branch = $line.Substring(7).Trim() }
    }
    if ($null -ne $current) { $items.Add([pscustomobject]$current) }
    return $items.ToArray()
}

$repoRoot = $null
$mainRoot = $null
$masterHead = $null
$mainBranch = $null
$mainStatus = @()
$holderLine = $null
$taskRow = $null
$taskStatus = $null
$taskRound = $null
$taskLatestCommit = $null
$taskReportPath = $null
$allowedScope = $null
$worktreeRegistered = $false
$worktreeBranch = $null
$worktreeHead = $null
$worktreeClean = $null
$baseFull = $null
$devFull = $null
$branchTip = $null
$mergeBase = $null
$baseIsAncestor = $false
$commitList = @()
$diffNameStatus = @()
$diffFiles = @()
$forbiddenFiles = @()
$contractFiles = @()
$reportFile = $null
$reportFound = $false
$reportTarget = $null
$reportTargetMatches = $false
$reportVerdict = $null
$reportBlockingCount = $null
$inboxReports = @()

try {
    if (-not $RepositoryPath) { $RepositoryPath = Split-Path -Parent $PSScriptRoot }
    $repoRoot = Normalize-PathText (($(Invoke-GitChecked -StartPath $RepositoryPath -Arguments @('rev-parse', '--path-format=absolute', '--show-toplevel')) | Select-Object -First 1))
    $mainRoot = $repoRoot

    $branchResult = Invoke-Git -StartPath $mainRoot -Arguments @('symbolic-ref', '--short', '-q', 'HEAD')
    if ($branchResult.ExitCode -eq 0) { $mainBranch = ($branchResult.Output | Select-Object -First 1).Trim() }
    if ($mainBranch -ne 'master') { $blocking.Add("主目录当前分支不是 master（实际：$mainBranch）。") }

    $masterHead = Resolve-Commit -StartPath $mainRoot -Reference 'master'

    $statusLines = @(Invoke-GitChecked -StartPath $mainRoot -Arguments @('-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $mainStatus = @($statusLines)
    if ($mainStatus.Count -gt 0) {
        $sample = @($mainStatus | Select-Object -First 5) -join '；'
        $warnings.Add("主目录存在 $($mainStatus.Count) 项未提交内容，需确认是否为 MASTER_CONSOLE_STATE.md 记录的本地残留：$sample")
    }

    $stateFile = Join-Path $mainRoot 'docs/MASTER_CONSOLE_STATE.md'
    if (Test-Path -LiteralPath $stateFile) {
        $stateLine = Get-Content -LiteralPath $stateFile -Encoding UTF8 | Where-Object { $_ -match '当前持有人' } | Select-Object -First 1
        if ($null -ne $stateLine) {
            $holderLine = $stateLine.Trim()
            if ($holderLine.Length -gt 200) { $holderLine = $holderLine.Substring(0, 200) + '…' }
        }
        else { $warnings.Add('MASTER_CONSOLE_STATE.md 未找到「当前持有人」记录，请人工核对主控台权限。') }
    }
    else { $warnings.Add('未找到 docs/MASTER_CONSOLE_STATE.md，请人工核对主控台权限。') }

    $csvPath = Join-Path $mainRoot 'docs/TASKS.csv'
    if (Test-Path -LiteralPath $csvPath) {
        $rows = @(Import-Csv -LiteralPath $csvPath -Encoding UTF8)
        $taskRow = @($rows | Where-Object { $_.'任务ID' -eq $TaskId }) | Select-Object -First 1
    }
    if ($null -eq $taskRow) {
        $blocking.Add("docs/TASKS.csv 未找到任务 $TaskId。")
    }
    else {
        $taskStatus = $taskRow.'当前状态'
        $taskRound = $taskRow.'轮次'
        $taskLatestCommit = $taskRow.'最新开发Commit'
        $taskReportPath = $taskRow.'检验报告路径'
        $allowedScope = $taskRow.'允许修改的文件范围'
        if ($taskStatus -ne '待合入') {
            $blocking.Add("任务表状态为「$taskStatus」，不是「待合入」。")
        }
    }

    $worktrees = @(Get-Worktrees -Root $mainRoot)
    $registered = @($worktrees | Where-Object { Test-PathEqual $_.Path $WorktreePath }) | Select-Object -First 1
    if ($null -ne $registered) {
        $worktreeRegistered = $true
        $worktreeBranch = $registered.Branch
        $worktreeHead = $registered.Head
    }
    else {
        $blocking.Add("工作树未在 git worktree list 中注册：$WorktreePath")
    }

    $branchFull = if ($Branch.StartsWith('refs/heads/')) { $Branch } else { 'refs/heads/' + $Branch }
    $branchShort = $branchFull.Substring('refs/heads/'.Length)
    if ($worktreeRegistered) {
        if ($worktreeBranch -ne $branchFull) { $blocking.Add("工作树注册分支为 $worktreeBranch，与参数 $branchFull 不一致。") }
    }

    $baseFull = Resolve-Commit -StartPath $mainRoot -Reference $BaseCommit
    $devFull = Resolve-Commit -StartPath $mainRoot -Reference $DevCommit
    $tipResult = Invoke-Git -StartPath $mainRoot -Arguments @('rev-parse', '--verify', "$branchFull^{commit}")
    if ($tipResult.ExitCode -eq 0) { $branchTip = ($tipResult.Output | Select-Object -First 1).Trim().ToLowerInvariant() }
    else { $blocking.Add("分支不存在：$branchFull") }

    if ($null -ne $worktreeHead -and $worktreeHead -ne $devFull) { $blocking.Add("工作树 HEAD（$worktreeHead）不等于最新开发提交（$devFull）。") }
    if ($null -ne $branchTip -and $branchTip -ne $devFull) { $blocking.Add("分支末端（$branchTip）不等于最新开发提交（$devFull）。") }
    if ($null -ne $taskLatestCommit -and -not [string]::IsNullOrWhiteSpace($taskLatestCommit)) {
        $taskLatestLower = $taskLatestCommit.Trim().ToLowerInvariant()
        if (-not $devFull.StartsWith($taskLatestLower)) { $blocking.Add("任务表登记的最新开发Commit（$taskLatestCommit）与参数 $DevCommit 不一致。") }
    }

    if (Test-Path -LiteralPath $WorktreePath) {
        $wtStatus = @(Invoke-GitChecked -StartPath $WorktreePath -Arguments @('-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $worktreeClean = ($wtStatus.Count -eq 0)
        if (-not $worktreeClean) { $blocking.Add("任务工作树不是 clean：$($wtStatus -join '；')") }
    }
    else {
        $worktreeClean = $false
        $blocking.Add("任务工作树路径不存在：$WorktreePath")
    }

    $mbResult = Invoke-Git -StartPath $mainRoot -Arguments @('merge-base', 'master', $branchFull)
    if ($mbResult.ExitCode -eq 0) { $mergeBase = ($mbResult.Output | Select-Object -First 1).Trim().ToLowerInvariant() }
    if ($mergeBase -ne $baseFull) { $blocking.Add("merge-base（$mergeBase）不等于基准 $baseFull。") }

    $ancestorResult = Invoke-Git -StartPath $mainRoot -Arguments @('merge-base', '--is-ancestor', $baseFull, $devFull)
    $baseIsAncestor = ($ancestorResult.ExitCode -eq 0)
    if (-not $baseIsAncestor) { $blocking.Add("基准 $baseFull 不是开发提交 $devFull 的祖先。") }

    $commitList = @(Invoke-GitChecked -StartPath $mainRoot -Arguments @('log', '--oneline', "$baseFull..$devFull") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $diffNameStatus = @(Invoke-GitChecked -StartPath $mainRoot -Arguments @('-c', 'core.quotepath=false', 'diff', '--name-status', $baseFull, $devFull) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $diffFiles = @(Invoke-GitChecked -StartPath $mainRoot -Arguments @('-c', 'core.quotepath=false', 'diff', '--name-only', $baseFull, $devFull) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { $_.Trim() })

    $forbidden = New-Object Collections.Generic.List[string]
    $contracts = New-Object Collections.Generic.List[string]
    foreach ($file in $diffFiles) {
        $normalized = $file.Replace('\', '/')
        if ($normalized -eq 'docs/TASKS.csv' -or $normalized -eq 'docs/TASKS.xlsx' -or $normalized.StartsWith('docs/reviews/inbox/')) {
            $forbidden.Add($normalized)
        }
        if ($normalized -eq 'server/app/models.py' -or $normalized -eq 'server/app/schemas.py' -or $normalized -eq 'client/src/shared/api/schema.d.ts' -or $normalized.StartsWith('server/app/domain/')) {
            $contracts.Add($normalized)
        }
    }
    $forbiddenFiles = @($forbidden)
    $contractFiles = @($contracts)
    if ($forbiddenFiles.Count -gt 0) { $blocking.Add("提交包含禁止路径：$($forbiddenFiles -join '、')") }
    if ($contractFiles.Count -gt 0) { $warnings.Add("提交涉及共享契约文件，需按专项授权与 TECH_PLAN §6.2.1 核对：$($contractFiles -join '、')") }

    if (-not [string]::IsNullOrWhiteSpace($ReportPath)) {
        $candidate = if ([IO.Path]::IsPathRooted($ReportPath)) { $ReportPath } else { Join-Path $WorktreePath $ReportPath }
        if (-not (Test-Path -LiteralPath $candidate)) {
            $leaf = Split-Path -Leaf $ReportPath
            $candidate2 = Join-Path (Join-Path $WorktreePath 'docs/reviews/inbox') $leaf
            if (Test-Path -LiteralPath $candidate2) { $candidate = $candidate2 }
        }
        if (Test-Path -LiteralPath $candidate) {
            $reportFile = Normalize-PathText $candidate
            $reportFound = $true
            $content = Get-Content -LiteralPath $reportFile -Raw -Encoding UTF8
            $targetMatch = [regex]::Match($content, '目标开发提交[^\r\n]*?([0-9a-fA-F]{7,40})')
            if ($targetMatch.Success) {
                $reportTarget = $targetMatch.Groups[1].Value.ToLowerInvariant()
                $reportTargetMatches = $devFull.StartsWith($reportTarget)
                if (-not $reportTargetMatches) { $blocking.Add("采纳报告目标开发提交（$reportTarget）与最新开发提交（$devFull）不一致。") }
            }
            else {
                $blocking.Add('采纳报告未找到「目标开发提交」字段。')
            }
            $verdictLine = @($content -split "\r?\n" | Where-Object { $_ -match '核验结论' }) | Select-Object -First 1
            if ($null -ne $verdictLine) {
                $verdictMatch = [regex]::Match($verdictLine, '(PASS|NEEDS_FIX)')
                if ($verdictMatch.Success) { $reportVerdict = $verdictMatch.Groups[1].Value }
                $severeMatch = [regex]::Match($verdictLine, '严重\s*(\d+)')
                $generalMatch = [regex]::Match($verdictLine, '一般\s*(\d+)')
                if ($severeMatch.Success -or $generalMatch.Success) {
                    $severe = if ($severeMatch.Success) { [int]$severeMatch.Groups[1].Value } else { 0 }
                    $general = if ($generalMatch.Success) { [int]$generalMatch.Groups[1].Value } else { 0 }
                    $reportBlockingCount = $severe + $general
                    if ($reportBlockingCount -gt 0) { $blocking.Add("采纳报告存在阻断项：严重 $severe / 一般 $general。") }
                }
            }
            if ($reportVerdict -ne 'PASS') { $blocking.Add("采纳报告结论不是 PASS（实际：$reportVerdict）。") }
        }
        else {
            $blocking.Add("采纳报告文件不存在：$ReportPath")
        }
    }
    else {
        $blocking.Add('未提供采纳报告文件（-ReportPath）。')
    }

    $inboxDir = Join-Path $WorktreePath 'docs/reviews/inbox'
    if (Test-Path -LiteralPath $inboxDir) {
        $inboxReports = @(Get-ChildItem -LiteralPath $inboxDir -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "$TaskId*" } | Select-Object -ExpandProperty Name)
    }
}
catch {
    $blocking.Add("预检执行异常：$($_.Exception.Message)")
}

$timer.Stop()
$success = ($blocking.Count -eq 0)
$result = [pscustomobject][ordered]@{
    Mode = 'MergePrecheck'
    Success = $success
    ElapsedSeconds = [math]::Round($timer.Elapsed.TotalSeconds, 2)
    TaskId = $TaskId
    TaskStatus = $taskStatus
    TaskRound = $taskRound
    TaskLatestCommit = $taskLatestCommit
    TaskReportPath = $taskReportPath
    AllowedScope = $allowedScope
    RepositoryRoot = $repoRoot
    MainBranch = $mainBranch
    MasterHead = $masterHead
    MainStatusLines = @($mainStatus)
    HolderLine = $holderLine
    WorktreeRegistered = $worktreeRegistered
    WorktreeBranch = $worktreeBranch
    WorktreeHead = $worktreeHead
    WorktreeClean = $worktreeClean
    BaseCommit = $baseFull
    DevCommit = $devFull
    BranchTip = $branchTip
    MergeBase = $mergeBase
    BaseIsAncestor = $baseIsAncestor
    CommitList = @($commitList)
    DiffNameStatus = @($diffNameStatus)
    DiffFiles = @($diffFiles)
    ForbiddenFiles = @($forbiddenFiles)
    ContractFiles = @($contractFiles)
    ReportFile = $reportFile
    ReportFound = $reportFound
    ReportTargetCommit = $reportTarget
    ReportTargetMatches = $reportTargetMatches
    ReportVerdict = $reportVerdict
    ReportBlockingCount = $reportBlockingCount
    InboxReports = @($inboxReports)
    BlockingReasons = @($blocking)
    Warnings = @($warnings)
    Note = '只读预检；Success 仅代表机械核查通过，授权路径仍需对照 AllowedScope 人工核对，涉契约同步按 TECH_PLAN §6.2.1 复核。'
}

if ($AsJson) { $result | ConvertTo-Json -Depth 6 }
else { $result }
