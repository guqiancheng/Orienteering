[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$RuntimeRoot
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$CleanupScript = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\cleanup_worktree.ps1'))
$runtime = [IO.Path]::GetFullPath($RuntimeRoot)
$runRoot = Join-Path $runtime ('regression-' + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $runRoot -Force)
$script:CaseNumber = 0
$script:Results = New-Object Collections.Generic.List[object]

# 真实样本只读盘点（2026-12-12）：m3-gate3-camera/Orienteering 无 .git，
# 顶层仅 client、docs、fixtures、scripts、server，顶层无重解析点。
# 原样本仅用于结构记录；以下破坏性测试全部使用本脚本构造的独立副本。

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

function Invoke-Cleanup {
    param([hashtable]$Arguments)
    return & $CleanupScript @Arguments
}

function New-Repo {
    param([string]$Name)
    $caseRoot = Join-Path $runRoot $Name
    $repo = Join-Path $caseRoot 'main'
    $targets = Join-Path $caseRoot 'targets'
    $evidence = Join-Path $caseRoot 'evidence'
    [void](New-Item -ItemType Directory -Path $repo -Force)
    [void](New-Item -ItemType Directory -Path $targets -Force)
    [void](New-Item -ItemType Directory -Path $evidence -Force)
    [void](& git init -b master $repo 2>&1)
    if ($LASTEXITCODE -ne 0) { throw "git init 失败：$repo" }
    Invoke-Git $repo @('config', 'user.name', 'Cleanup Regression') | Out-Null
    Invoke-Git $repo @('config', 'user.email', 'cleanup-regression@example.invalid') | Out-Null
    Invoke-Git $repo @('config', 'commit.gpgsign', 'false') | Out-Null
    Invoke-Git $repo @('config', 'core.autocrlf', 'false') | Out-Null
    Invoke-Git $repo @('config', 'core.longpaths', 'true') | Out-Null
    $hooks = Join-Path $caseRoot 'empty-hooks'
    [void](New-Item -ItemType Directory -Path $hooks -Force)
    Invoke-Git $repo @('config', 'core.hooksPath', $hooks) | Out-Null
    [IO.File]::WriteAllText((Join-Path $repo '.gitignore'), "node_modules/`nignored/`n", [Text.Encoding]::ASCII)
    [IO.File]::WriteAllText((Join-Path $repo 'tracked.txt'), 'base', [Text.Encoding]::ASCII)
    Invoke-Git $repo @('add', '--', '.gitignore', 'tracked.txt') | Out-Null
    Invoke-Git $repo @('commit', '-m', 'base') | Out-Null
    $base = (Invoke-Git $repo @('rev-parse', 'HEAD') | Select-Object -First 1).Trim()
    $common = (Invoke-Git $repo @('rev-parse', '--path-format=absolute', '--git-common-dir') | Select-Object -First 1).Trim()
    return @{ Root = $repo; CaseRoot = $caseRoot; Targets = $targets; Evidence = $evidence; Base = $base; CommonDir = $common }
}

function New-WorktreeFixture {
    param(
        [hashtable]$Repo,
        [string]$Name,
        [switch]$Merged
    )
    $path = Join-Path $Repo.Targets $Name
    $branch = 'feature/' + $Name
    Invoke-Git $Repo.Root @('worktree', 'add', '-b', $branch, $path, 'master') | Out-Null
    [IO.File]::WriteAllText((Join-Path $path 'feature.txt'), $Name, [Text.Encoding]::ASCII)
    Invoke-Git $path @('add', '--', 'feature.txt') | Out-Null
    Invoke-Git $path @('commit', '-m', "feature $Name") | Out-Null
    $head = (Invoke-Git $path @('rev-parse', 'HEAD') | Select-Object -First 1).Trim()
    if ($Merged) { Invoke-Git $Repo.Root @('merge', '--no-ff', $branch, '-m', "merge $Name") | Out-Null }
    return @{ Path = $path; Branch = $branch; Head = $head }
}

function New-Evidence {
    param(
        [hashtable]$Repo,
        [string]$Target,
        [string]$Kind,
        [string[]]$Inputs,
        [string]$ExpectedHead,
        [string]$Name
    )
    $entries = New-Object Collections.Generic.List[object]
    $pending = New-Object Collections.Generic.Stack[string]
    $pending.Push($Target)
    while ($pending.Count -gt 0) {
        $directory = $pending.Pop()
        foreach ($item in @(Get-ChildItem -LiteralPath $directory -Force)) {
            $relative = $item.FullName.Substring($Target.Length).TrimStart([char]'\').Replace('\', '/')
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                $linkTarget = @($item.Target) | Select-Object -First 1
                $entries.Add([pscustomobject]@{ path = $relative; type = 'link'; linkType = [string]$item.LinkType; target = [string]$linkTarget })
            }
            elseif ($item.PSIsContainer) {
                $entries.Add([pscustomobject]@{ path = $relative; type = 'directory' })
                $pending.Push($item.FullName)
            }
            else {
                $hash = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
                $entries.Add([pscustomobject]@{ path = $relative; type = 'file'; sha256 = $hash })
            }
        }
    }
    $document = [ordered]@{
        schema = 'orienteering.cleanup-evidence.v1'
        kind = $Kind
        repositoryCommonDir = $Repo.CommonDir
        targetPath = [IO.Path]::GetFullPath($Target)
        expectedHead = $ExpectedHead
        inputs = @($Inputs)
        entries = @($entries | Sort-Object path)
    }
    $path = Join-Path $Repo.Evidence ($Name + '.json')
    $json = ConvertTo-Json -InputObject $document -Depth 6
    [IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding($true)))
    return $path
}

function New-SyntheticEvidence {
    param(
        [hashtable]$Repo,
        [string]$Target,
        [object[]]$Entries,
        [string]$Name,
        [string]$Kind = 'temporary-copy',
        [string[]]$Inputs = @()
    )
    $document = [ordered]@{
        schema = 'orienteering.cleanup-evidence.v1'
        kind = $Kind
        repositoryCommonDir = $Repo.CommonDir
        targetPath = [IO.Path]::GetFullPath($Target)
        expectedHead = $null
        inputs = @($Inputs)
        entries = @($Entries)
    }
    $path = Join-Path $Repo.Evidence ($Name + '.json')
    $json = ConvertTo-Json -InputObject $document -Depth 6
    [IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding($true)))
    return $path
}

function Invoke-Case {
    param([string]$Name, [scriptblock]$Body)
    $script:CaseNumber++
    try {
        & $Body
        $script:Results.Add([pscustomobject]@{ Case = $Name; Result = 'PASS'; Detail = '' })
    }
    catch {
        if ($_.Exception.Message.StartsWith('BLOCKED:')) {
            $script:Results.Add([pscustomobject]@{ Case = $Name; Result = 'BLOCKED'; Detail = $_.Exception.Message.Substring(8) })
        }
        else {
            $script:Results.Add([pscustomobject]@{ Case = $Name; Result = 'FAIL'; Detail = $_.Exception.Message })
        }
    }
}

Invoke-Case '干净已合并工作树、分支及同参数重复执行' {
    $repo = New-Repo 'merged-clean'
    $fixture = New-WorktreeFixture $repo 'merged-clean' -Merged
    $cleanupArgs = @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; Branch = $fixture.Branch; AllowedRoot = $repo.Targets }
    $pre = Invoke-Cleanup $cleanupArgs
    Assert-True $pre.Success "预检失败：$($pre.Errors -join '; ')"
    Assert-True (Test-Path -LiteralPath $fixture.Path) '默认预检不得删除目录。'
    $cleanupArgs.Execute = $true
    $run = Invoke-Cleanup $cleanupArgs
    Assert-True $run.Success "执行失败：$($run.Errors -join '; ')"
    Assert-True ($run.PhysicalStatus -eq 'Absent' -and $run.RegistrationStatus -eq 'Absent' -and $run.BranchStatus -eq 'Absent') '最终分项状态不正确。'
    Assert-True (-not (Test-Path -LiteralPath $fixture.Path)) '物理目录仍存在。'
    $again = Invoke-Cleanup $cleanupArgs
    Assert-True $again.Success "重复执行失败：$($again.Errors -join '; ')"
    Assert-True ($again.PhysicalStatus -eq 'Absent' -and $again.BranchStatus -eq 'Absent') '重复执行未保持幂等。'
}

Invoke-Case '未合并分支拒绝清理' {
    $repo = New-Repo 'unmerged-branch'
    Invoke-Git $repo.Root @('checkout', '-b', 'feature/unmerged') | Out-Null
    [IO.File]::WriteAllText((Join-Path $repo.Root 'unmerged.txt'), 'not merged', [Text.Encoding]::ASCII)
    Invoke-Git $repo.Root @('add', '--', 'unmerged.txt') | Out-Null
    Invoke-Git $repo.Root @('commit', '-m', 'unmerged') | Out-Null
    Invoke-Git $repo.Root @('checkout', 'master') | Out-Null
    $result = Invoke-Cleanup @{ RepositoryPath = $repo.Root; Branch = 'feature/unmerged'; AllowedRoot = $repo.Targets; Execute = $true }
    Assert-True (-not $result.Success) '未合并分支被错误接受。'
    & git -C $repo.Root show-ref --verify --quiet refs/heads/feature/unmerged
    Assert-True ($LASTEXITCODE -eq 0) '未合并分支被删除。'
}

Invoke-Case '未批准的忽略目录仍阻断，批准后快速路径可清理' {
    $repo = New-Repo 'ignored-approval'
    $fixture = New-WorktreeFixture $repo 'ignored-approval' -Merged
    $modules = Join-Path $fixture.Path 'node_modules'
    $ignoredDir = Join-Path $fixture.Path 'ignored'
    [void](New-Item -ItemType Directory -Path (Join-Path $modules 'nested') -Force)
    [void](New-Item -ItemType Directory -Path $ignoredDir -Force)
    [IO.File]::WriteAllText((Join-Path $modules 'nested\generated.txt'), 'generated', [Text.Encoding]::ASCII)
    [IO.File]::WriteAllText((Join-Path $ignoredDir 'unknown.txt'), 'unknown', [Text.Encoding]::ASCII)
    $blocked = Invoke-Cleanup @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; Branch = $fixture.Branch; AllowedRoot = $repo.Targets; ApprovedIgnoredPath = @('node_modules'); Execute = $true }
    Assert-True (-not $blocked.Success) '未批准的忽略目录被错误接受。'
    Assert-True (Test-Path -LiteralPath $fixture.Path) '未批准忽略目录时目录被删除。'
    $cleanupArgs = @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; Branch = $fixture.Branch; AllowedRoot = $repo.Targets; ApprovedIgnoredPath = @('node_modules', 'ignored') }
    $pre = Invoke-Cleanup $cleanupArgs
    Assert-True $pre.Success "批准忽略目录后预检失败：$($pre.Errors -join '; ')"
    $cleanupArgs.Execute = $true
    $result = Invoke-Cleanup $cleanupArgs
    Assert-True $result.Success "批准忽略目录后清理失败：$($result.Errors -join '; ')"
    Assert-True (-not (Test-Path -LiteralPath $fixture.Path)) '批准忽略目录的目录仍存在。'
}

foreach ($dirtyKind in @('unstaged', 'staged', 'untracked')) {
    Invoke-Case "工作树改动拒绝清理：$dirtyKind" {
        $repo = New-Repo ("dirty-" + $dirtyKind)
        $fixture = New-WorktreeFixture $repo ("dirty-" + $dirtyKind) -Merged
        $changed = Join-Path $fixture.Path 'feature.txt'
        if ($dirtyKind -eq 'untracked') { $changed = Join-Path $fixture.Path 'unique-untracked.txt' }
        [IO.File]::WriteAllText($changed, 'unique dirty content', [Text.Encoding]::ASCII)
        if ($dirtyKind -eq 'staged') { Invoke-Git $fixture.Path @('add', '--', 'feature.txt') | Out-Null }
        $result = Invoke-Cleanup @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; AllowedRoot = $repo.Targets; Execute = $true }
        Assert-True (-not $result.Success) "$dirtyKind 改动被错误接受。"
        Assert-True (Test-Path -LiteralPath $changed) "$dirtyKind 改动被删除。"
    }
}

Invoke-Case '主目录、当前执行工作树及其他活跃任务保护' {
    $repo = New-Repo 'protected-targets'
    $fixture = New-WorktreeFixture $repo 'protected-current' -Merged
    $mainResult = Invoke-Cleanup @{ RepositoryPath = $repo.Root; WorktreePath = $repo.Root; AllowedRoot = $repo.CaseRoot }
    Assert-True (-not $mainResult.Success -and (Test-Path -LiteralPath $repo.Root)) '主目录保护失败。'
    $rootResult = Invoke-Cleanup @{ RepositoryPath = $repo.Root; WorktreePath = $repo.Targets; AllowedRoot = $repo.Targets; Execute = $true }
    Assert-True (-not $rootResult.Success -and (Test-Path -LiteralPath $repo.Targets)) '允许根目录本身保护失败。'
    Push-Location $fixture.Path
    try {
        $currentResult = Invoke-Cleanup @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; AllowedRoot = $repo.Targets; Execute = $true }
    }
    finally { Pop-Location }
    Assert-True (-not $currentResult.Success -and (Test-Path -LiteralPath $fixture.Path)) '当前执行工作树保护失败。'
    $nested = Join-Path $fixture.Path 'nested-active-content'
    [void](New-Item -ItemType Directory -Path $nested)
    $activeResult = Invoke-Cleanup @{ RepositoryPath = $repo.Root; TemporaryCopyPath = $nested; AllowedRoot = $repo.Targets; Execute = $true }
    Assert-True (-not $activeResult.Success -and (Test-Path -LiteralPath $nested)) '其他注册工作树内部路径保护失败。'
}

Invoke-Case '越界路径拒绝清理' {
    $repo = New-Repo 'outside-root'
    $otherRoot = Join-Path $repo.CaseRoot 'other-allowed'
    [void](New-Item -ItemType Directory -Path $otherRoot)
    $fixture = New-WorktreeFixture $repo 'outside-root' -Merged
    $result = Invoke-Cleanup @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; AllowedRoot = $otherRoot; Execute = $true }
    Assert-True (-not $result.Success -and (Test-Path -LiteralPath $fixture.Path)) '越界目标被删除。'
}

Invoke-Case '长路径、pnpm 目录、junction 与只读文件' {
    $repo = New-Repo 'long-links'
    $fixture = New-WorktreeFixture $repo 'long-links' -Merged
    $external = Join-Path $repo.CaseRoot 'external-target'
    [void](New-Item -ItemType Directory -Path $external)
    $sentinel = Join-Path $external 'sentinel.txt'
    [IO.File]::WriteAllText($sentinel, 'do-not-delete', [Text.Encoding]::ASCII)
    $modules = Join-Path $fixture.Path 'node_modules'
    [void](New-Item -ItemType Directory -Path $modules)
    [void](New-Item -ItemType Junction -Path (Join-Path $modules 'external-junction') -Target $external)
    $longDirectory = Join-Path $modules ('long\' + ((('segment-' + ('x' * 45) + '\') * 4) -join '') + 'leaf')
    Assert-True ($longDirectory.Length -gt 260) '长路径夹具未达到 260 字符。'
    [void][IO.Directory]::CreateDirectory('\\?\' + $longDirectory)
    [IO.File]::WriteAllText('\\?\' + (Join-Path $longDirectory 'deep.txt'), 'long-path-content', [Text.Encoding]::ASCII)
    $readOnly = Join-Path $modules 'readonly.txt'
    [IO.File]::WriteAllText($readOnly, 'readonly', [Text.Encoding]::ASCII)
    (Get-Item -LiteralPath $readOnly).IsReadOnly = $true
    $cleanupArgs = @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; Branch = $fixture.Branch; AllowedRoot = $repo.Targets; ApprovedIgnoredPath = @('node_modules'); Execute = $true }
    $result = Invoke-Cleanup $cleanupArgs
    Assert-True $result.Success "长路径或链接清理失败：$($result.Errors -join '; ')"
    Assert-True (-not (Test-Path -LiteralPath $fixture.Path)) '含长路径的目录仍存在。'
    Assert-True (([IO.File]::ReadAllText($sentinel)) -eq 'do-not-delete') 'junction 外部哨兵被修改。'
}

Invoke-Case '符号链接外部目标（创建权限不足时明确阻断）' {
    $repo = New-Repo 'symbolic-link'
    $fixture = New-WorktreeFixture $repo 'symbolic-link' -Merged
    $externalFile = Join-Path $repo.CaseRoot 'external-file.txt'
    [IO.File]::WriteAllText($externalFile, 'file-sentinel', [Text.Encoding]::ASCII)
    $modules = Join-Path $fixture.Path 'node_modules'
    [void](New-Item -ItemType Directory -Path $modules)
    $link = Join-Path $modules 'external-file-link'
    $cleanupArgs = @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; Branch = $fixture.Branch; AllowedRoot = $repo.Targets; ApprovedIgnoredPath = @('node_modules'); Execute = $true }
    try {
        [void](New-Item -ItemType SymbolicLink -Path $link -Target $externalFile)
    }
    catch {
        if ($_.Exception.Message -match '管理员|权限|privilege') {
            $cleanup = Invoke-Cleanup $cleanupArgs
            Assert-True $cleanup.Success "权限阻断后的夹具清理失败：$($cleanup.Errors -join '; ')"
            throw 'BLOCKED: Windows 拒绝当前非提升进程创建符号链接；未执行该用例，也未改系统配置或绕过权限。'
        }
        throw
    }
    $result = Invoke-Cleanup $cleanupArgs
    Assert-True $result.Success "符号链接清理失败：$($result.Errors -join '; ')"
    Assert-True (([IO.File]::ReadAllText($externalFile)) -eq 'file-sentinel') '符号链接外部哨兵被修改。'
}

Invoke-Case '文件占用阻止执行并保留注册和分支' {
    $repo = New-Repo 'locked-file'
    $fixture = New-WorktreeFixture $repo 'locked-file' -Merged
    $modules = Join-Path $fixture.Path 'node_modules'
    [void](New-Item -ItemType Directory -Path $modules)
    $locked = Join-Path $modules 'locked.txt'
    [IO.File]::WriteAllText($locked, 'locked', [Text.Encoding]::ASCII)
    $stream = [IO.File]::Open($locked, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $result = Invoke-Cleanup @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; Branch = $fixture.Branch; AllowedRoot = $repo.Targets; ApprovedIgnoredPath = @('node_modules'); Execute = $true }
        Assert-True (-not $result.Success) '占用文件被错误忽略。'
        Assert-True (@($result.Errors | Where-Object { $_ -match '占用|Win32=32|Win32=5' }).Count -gt 0) '未报告占用或权限原因。'
        Assert-True (Test-Path -LiteralPath $locked) '占用文件被删除。'
        Assert-True ($result.BranchStatus -ne 'Absent') '占用失败后分支被误删。'
    }
    finally { $stream.Dispose() }
}

Invoke-Case '注册消失但目录残留需证据，额外内容被拒绝' {
    $repo = New-Repo 'orphan-residual'
    $fixture = New-WorktreeFixture $repo 'orphan-residual' -Merged
    $residual = Join-Path $repo.Targets 'orphan-physical'
    Move-Item -LiteralPath $fixture.Path -Destination $residual
    Invoke-Git $repo.Root @('worktree', 'prune', '--expire=now') | Out-Null
    Invoke-Git $repo.Root @('branch', '-d', '--', $fixture.Branch) | Out-Null
    # 与真实残留样本一致：连 .git 指针也已不存在，只能依赖外部完整证据。
    Remove-Item -LiteralPath (Join-Path $residual '.git') -Force
    $evidence = New-Evidence -Repo $repo -Target $residual -Kind 'orphaned-worktree' -Inputs @($fixture.Head) -ExpectedHead $fixture.Head -Name 'orphan'
    $extra = Join-Path $residual 'evidence-outside-content.txt'
    [IO.File]::WriteAllText($extra, 'unknown', [Text.Encoding]::ASCII)
    $cleanupArgs = @{ RepositoryPath = $repo.Root; WorktreePath = $residual; Branch = $fixture.Branch; ExpectedHead = $fixture.Head; EvidencePath = $evidence; AllowedRoot = $repo.Targets; Execute = $true }
    $mismatch = Invoke-Cleanup $cleanupArgs
    Assert-True (-not $mismatch.Success -and (Test-Path -LiteralPath $extra)) '证据外内容未被保护。'
    Remove-Item -LiteralPath $extra -Force
    $result = Invoke-Cleanup $cleanupArgs
    Assert-True $result.Success "已注销目录清理失败：$($result.Errors -join '; ')"
    Assert-True (-not (Test-Path -LiteralPath $residual)) '已注销目录仍存在。'
    $again = Invoke-Cleanup $cleanupArgs
    Assert-True $again.Success "已注销目录同参数重复执行失败：$($again.Errors -join '; ')"
}

Invoke-Case '临时组合副本固定输入、内容证据和重复执行' {
    $repo = New-Repo 'temporary-copy'
    [IO.File]::WriteAllText((Join-Path $repo.Root 'second.txt'), 'second input', [Text.Encoding]::ASCII)
    Invoke-Git $repo.Root @('add', '--', 'second.txt') | Out-Null
    Invoke-Git $repo.Root @('commit', '-m', 'second fixed input') | Out-Null
    $second = (Invoke-Git $repo.Root @('rev-parse', 'HEAD') | Select-Object -First 1).Trim()
    $copy = Join-Path $repo.Targets 'composed-copy'
    [void](New-Item -ItemType Directory -Path (Join-Path $copy 'empty') -Force)
    $composed = Join-Path $copy 'composed.txt'
    [IO.File]::WriteAllText($composed, 'expected composed difference', [Text.Encoding]::ASCII)
    $evidence = New-Evidence -Repo $repo -Target $copy -Kind 'temporary-copy' -Inputs @($repo.Base, $second) -ExpectedHead $null -Name 'temporary'
    $cleanupArgs = @{ RepositoryPath = $repo.Root; TemporaryCopyPath = $copy; EvidencePath = $evidence; AllowedRoot = $repo.Targets; Execute = $true }
    [IO.File]::WriteAllText($composed, 'unexpected drift', [Text.Encoding]::ASCII)
    $mismatch = Invoke-Cleanup $cleanupArgs
    Assert-True (-not $mismatch.Success -and (Test-Path -LiteralPath $copy)) '临时副本内容漂移未被拒绝。'
    [IO.File]::WriteAllText($composed, 'expected composed difference', [Text.Encoding]::ASCII)
    $result = Invoke-Cleanup $cleanupArgs
    Assert-True $result.Success "临时副本清理失败：$($result.Errors -join '; ')"
    $again = Invoke-Cleanup $cleanupArgs
    Assert-True $again.Success "临时副本同参数重复执行失败：$($again.Errors -join '; ')"
}

Invoke-Case '部分失败分项报告及解除分支锁后复核恢复' {
    $repo = New-Repo 'partial-failure'
    $fixture = New-WorktreeFixture $repo 'partial-failure' -Merged
    $refLock = Join-Path $repo.CommonDir ('refs/heads/' + $fixture.Branch + '.lock')
    $lockParent = [IO.Path]::GetDirectoryName($refLock)
    [void](New-Item -ItemType Directory -Path $lockParent -Force)
    [IO.File]::WriteAllText($refLock, 'owned test lock', [Text.Encoding]::ASCII)
    $cleanupArgs = @{ RepositoryPath = $repo.Root; WorktreePath = $fixture.Path; Branch = $fixture.Branch; AllowedRoot = $repo.Targets; Execute = $true }
    try {
        $partial = Invoke-Cleanup $cleanupArgs
        Assert-True (-not $partial.Success) '分支锁导致的部分失败被伪报成功。'
        Assert-True ($partial.PhysicalStatus -eq 'Absent' -and $partial.RegistrationStatus -eq 'Absent' -and $partial.BranchStatus -eq 'Present') "部分失败分项状态不准确：$($partial | ConvertTo-Json -Compress)"
    }
    finally {
        if (Test-Path -LiteralPath $refLock) { Remove-Item -LiteralPath $refLock -Force }
    }
    $retry = Invoke-Cleanup $cleanupArgs
    Assert-True $retry.Success "部分失败解除后重试失败：$($retry.Errors -join '; ')"
    Assert-True ($retry.PhysicalStatus -eq 'Absent' -and $retry.RegistrationStatus -eq 'Absent' -and $retry.BranchStatus -eq 'Absent') '重试后的最终状态不正确。'
}

# 大清单回归：10500 个文件 + 20 个目录的合成证据，覆盖通过、缺条目、哈希不符、
# 重复路径与证据外内容，并防止证据比对回退为逐条线性查找。
$largeRepo = New-Repo 'large-manifest'
$largeTarget = Join-Path $largeRepo.Targets 'large-copy'
[void](New-Item -ItemType Directory -Path $largeTarget -Force)
$largeDirectoryCount = 20
$largeFileCount = 10500
$largeEntries = New-Object Collections.Generic.List[object]
for ($d = 1; $d -le $largeDirectoryCount; $d++) {
    $dirName = 'group-{0:d2}' -f $d
    [void](New-Item -ItemType Directory -Path (Join-Path $largeTarget $dirName) -Force)
    $largeEntries.Add([pscustomobject]@{ path = $dirName; type = 'directory' })
}
$largeSha = [Security.Cryptography.SHA256]::Create()
try {
    for ($i = 1; $i -le $largeFileCount; $i++) {
        $dirName = 'group-{0:d2}' -f ((($i - 1) % $largeDirectoryCount) + 1)
        $relative = '{0}/file-{1:d5}.txt' -f $dirName, $i
        $bytes = [Text.Encoding]::ASCII.GetBytes(('synthetic-evidence-entry-' + $i.ToString('d5')))
        [IO.File]::WriteAllBytes((Join-Path $largeTarget ($relative.Replace('/', '\'))), $bytes)
        $hash = ([BitConverter]::ToString($largeSha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
        $largeEntries.Add([pscustomobject]@{ path = $relative; type = 'file'; sha256 = $hash })
    }
}
finally { $largeSha.Dispose() }
$largeOkEvidence = New-SyntheticEvidence -Repo $largeRepo -Target $largeTarget -Entries $largeEntries.ToArray() -Name 'large-ok' -Inputs @($largeRepo.Base)
$largeArgs = @{ RepositoryPath = $largeRepo.Root; TemporaryCopyPath = $largeTarget; AllowedRoot = $largeRepo.Targets }
$largeTimer = [Diagnostics.Stopwatch]::StartNew()

Invoke-Case '大清单证据完整通过（10500 文件 + 20 目录）' {
    $result = Invoke-Cleanup ($largeArgs + @{ EvidencePath = $largeOkEvidence })
    Assert-True $result.Success "大清单预检失败：$($result.Errors -join '; ')"
    Assert-True (Test-Path -LiteralPath $largeTarget) '大清单预检不得删除目录。'
}

Invoke-Case '大清单证据缺条目被拒绝' {
    $entries = @($largeEntries.ToArray())
    $entries += [pscustomobject]@{ path = 'group-01/absent-file.txt'; type = 'file'; sha256 = ('a' * 64) }
    $evidence = New-SyntheticEvidence -Repo $largeRepo -Target $largeTarget -Entries $entries -Name 'large-missing' -Inputs @($largeRepo.Base)
    $result = Invoke-Cleanup ($largeArgs + @{ EvidencePath = $evidence })
    Assert-True (-not $result.Success) '证据缺条目被错误接受。'
    Assert-True (($result.Errors -join '; ') -match '目标缺少证据条目') "未报告缺条目：$($result.Errors -join '; ')"
    Assert-True (Test-Path -LiteralPath $largeTarget) '缺条目校验失败后目录被删除。'
}

Invoke-Case '大清单哈希不符被拒绝' {
    $entries = $largeEntries.ToArray()
    $entries[$largeDirectoryCount] = [pscustomobject]@{ path = $entries[$largeDirectoryCount].path; type = 'file'; sha256 = ('0' * 64) }
    $evidence = New-SyntheticEvidence -Repo $largeRepo -Target $largeTarget -Entries $entries -Name 'large-hash' -Inputs @($largeRepo.Base)
    $result = Invoke-Cleanup ($largeArgs + @{ EvidencePath = $evidence })
    Assert-True (-not $result.Success) '哈希不符被错误接受。'
    Assert-True (($result.Errors -join '; ') -match '文件内容与证据不一致') "未报告哈希不符：$($result.Errors -join '; ')"
}

Invoke-Case '大清单重复路径被拒绝' {
    $entries = @($largeEntries.ToArray())
    $entries += $entries[$largeDirectoryCount]
    $evidence = New-SyntheticEvidence -Repo $largeRepo -Target $largeTarget -Entries $entries -Name 'large-duplicate' -Inputs @($largeRepo.Base)
    $result = Invoke-Cleanup ($largeArgs + @{ EvidencePath = $evidence })
    Assert-True (-not $result.Success) '重复路径被错误接受。'
    Assert-True (($result.Errors -join '; ') -match '证据路径重复') "未报告重复路径：$($result.Errors -join '; ')"
}

Invoke-Case '大清单证据外内容被拒绝' {
    $extra = Join-Path $largeTarget 'group-01/extra-file.txt'
    [IO.File]::WriteAllText($extra, 'outside-evidence', [Text.Encoding]::ASCII)
    try {
        $result = Invoke-Cleanup ($largeArgs + @{ EvidencePath = $largeOkEvidence })
        Assert-True (-not $result.Success) '证据外内容被错误接受。'
        Assert-True (($result.Errors -join '; ') -match '目标存在证据外内容') "未报告证据外内容：$($result.Errors -join '; ')"
        Assert-True (Test-Path -LiteralPath $extra) '证据外内容被删除。'
    }
    finally { Remove-Item -LiteralPath $extra -Force }
}
$largeTimer.Stop()

Invoke-Case '大清单比对耗时不随条目数平方增长' {
    Assert-True ($largeTimer.Elapsed.TotalSeconds -lt 300) ('大清单五次预检耗时过长：{0:N1}s' -f $largeTimer.Elapsed.TotalSeconds)
}

$passed = @($script:Results | Where-Object { $_.Result -eq 'PASS' }).Count
$failed = @($script:Results | Where-Object { $_.Result -eq 'FAIL' }).Count
$blocked = @($script:Results | Where-Object { $_.Result -eq 'BLOCKED' }).Count
$script:Results | Format-Table -AutoSize -Wrap
[pscustomobject]@{ TestRunRoot = $runRoot; Passed = $passed; Failed = $failed; Blocked = $blocked; Total = $script:Results.Count }
if ($failed -gt 0) { throw "清理脚本回归失败：$failed/$($script:Results.Count)" }
if ($blocked -gt 0) { Write-Warning "权限阻断用例不计通过：$blocked/$($script:Results.Count)" }
exit 0
