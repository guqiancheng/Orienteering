#requires -Version 5.1
# Shared isolation helpers for SIM-GATE. Dot-source from run_v2_acceptance.ps1.
# All runtime data stays outside the repository; candidate code is cloned from a
# verified clean commit with --no-hardlinks and detached HEAD.

function Get-SimGateGitState {
    param([Parameter(Mandatory = $true)][string]$RepoRoot)
    $root = [IO.Path]::GetFullPath($RepoRoot)
    # Do not pipe native git output into Select-Object -First: under Windows PowerShell 5.1
    # the early pipeline stop can kill git and set $LASTEXITCODE to -1 even on success.
    $commitLines = @(& git -C $root rev-parse HEAD 2>$null)
    $commitExit = $LASTEXITCODE
    $commit = if ($commitLines.Count -gt 0) { [string]$commitLines[0] } else { '' }
    if ($commitExit -ne 0 -or -not $commit.Trim()) { throw "Not a git repository: $root" }
    $branchLines = @(& git -C $root rev-parse --abbrev-ref HEAD 2>$null)
    $branch = if ($branchLines.Count -gt 0) { [string]$branchLines[0] } else { '' }
    $status = @(& git -C $root status --porcelain 2>$null | Where-Object { $_ -and $_.Trim() })
    return [pscustomobject]@{
        Root = $root
        Commit = $commit.Trim()
        Branch = [string]$branch
        Clean = ($status.Count -eq 0)
        DirtyFiles = $status
    }
}

function Assert-SimGateCleanCandidate {
    param([Parameter(Mandatory = $true)][string]$RepoRoot)
    $state = Get-SimGateGitState -RepoRoot $RepoRoot
    if (-not $state.Clean) {
        throw ("Candidate worktree is not clean: " + ($state.DirtyFiles -join '; '))
    }
    if ($state.Commit -notmatch '^[0-9a-f]{40}$') {
        throw "Candidate commit is not a full 40-character SHA: $($state.Commit)"
    }
    return $state
}

function Test-SimGatePathOutsideRepo {
    param([string]$Path, [string]$RepoRoot)
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetFullPath($RepoRoot).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    return -not ($full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or
        [string]::Equals($full.TrimEnd('\', '/'), $root.TrimEnd('\', '/'), [StringComparison]::OrdinalIgnoreCase))
}

function New-SimGateRunRoot {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$Commit,
        [Parameter(Mandatory = $true)][ValidateSet('Quick', 'Release', 'Diagnostic')][string]$Mode,
        [string]$RuntimeDir = ''
    )
    $repo = [IO.Path]::GetFullPath($RepoRoot)
    if ([string]::IsNullOrWhiteSpace($RuntimeDir)) {
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $short = $Commit.Substring(0, [Math]::Min(8, $Commit.Length))
        $RuntimeDir = Join-Path $env:USERPROFILE ('.codex/tmp/orienteering-sim/acceptance/' + $stamp + '-' + $short + '-' + $Mode.ToLowerInvariant())
    }
    $root = [IO.Path]::GetFullPath($RuntimeDir)
    if (-not (Test-SimGatePathOutsideRepo -Path $root -RepoRoot $repo)) {
        throw 'RuntimeDir must be outside the repository'
    }
    if (Test-Path -LiteralPath $root) {
        throw "RuntimeDir must be a new directory: $root"
    }
    foreach ($name in @('', 'logs', 'reports', 'l0', 'l1', 'l2', 'release')) {
        $target = if ($name) { Join-Path $root $name } else { $root }
        [void](New-Item -ItemType Directory -Path $target -Force)
    }
    return [pscustomobject]@{
        Root = $root
        RunId = (Split-Path -Leaf $root)
        Logs = (Join-Path $root 'logs')
        Reports = (Join-Path $root 'reports')
        L0 = (Join-Path $root 'l0')
        L1 = (Join-Path $root 'l1')
        L2 = (Join-Path $root 'l2')
        Release = (Join-Path $root 'release')
    }
}

function New-SimGateClone {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$Commit,
        [Parameter(Mandatory = $true)][string]$Destination
    )
    $src = [IO.Path]::GetFullPath($RepoRoot)
    $dest = [IO.Path]::GetFullPath($Destination)
    if (-not (Test-SimGatePathOutsideRepo -Path $dest -RepoRoot $src)) {
        throw "Clone destination must be outside the repository: $dest"
    }
    if (Test-Path -LiteralPath $dest) {
        throw "Clone destination already exists: $dest"
    }
    $parent = Split-Path -Parent $dest
    if ($parent) { [void](New-Item -ItemType Directory -Path $parent -Force) }
    & git clone --quiet --local --no-hardlinks --no-checkout $src $dest
    if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
    & git -C $dest checkout --detach --quiet $Commit
    if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
    $head = (& git -C $dest rev-parse HEAD).Trim()
    if ($head -ne $Commit) { throw "clone HEAD mismatch: $head != $Commit" }
    return $dest
}

function Write-SimGateJson {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Object
    )
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        [void](New-Item -ItemType Directory -Path $dir -Force)
    }
    $json = $Object | ConvertTo-Json -Depth 30
    $tmp = $Path + '.tmp-' + [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($tmp, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Get-SimGateSha256 {
    param([Parameter(Mandatory = $true)][string]$Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try {
        $hash = $sha.ComputeHash($stream)
    } finally {
        $stream.Dispose()
        $sha.Dispose()
    }
    return ([BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
}

function Resolve-SimGateCommand {
    param([string]$Name, [string[]]$Fallback = @())
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    foreach ($candidate in $Fallback) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return ''
}

function Resolve-SimGatePython {
    param([Parameter(Mandatory = $true)][string]$RepoRoot)
    $venv = Join-Path $RepoRoot 'server/.venv/Scripts/python.exe'
    if (Test-Path -LiteralPath $venv) { return $venv }
    $cmd = Resolve-SimGateCommand -Name 'python.exe'
    if (-not $cmd) { $cmd = Resolve-SimGateCommand -Name 'python' }
    if (-not $cmd) { $cmd = Resolve-SimGateCommand -Name 'py.exe' }
    return $cmd
}

function Resolve-SimGatePnpm {
    $direct = Resolve-SimGateCommand -Name 'pnpm.exe'
    if ($direct) { return $direct }
    $cmd = Get-Command 'pnpm.cmd' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) {
        $candidate = Join-Path (Split-Path $cmd.Source -Parent) 'node_modules\pnpm\pnpm.exe'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
        return $cmd.Source
    }
    return Resolve-SimGateCommand -Name 'pnpm'
}

function Resolve-SimGateJavaHome {
    param([string]$Explicit = '')
    $candidates = @()
    if ($Explicit) { $candidates += $Explicit }
    if ($env:JAVA_HOME) { $candidates += $env:JAVA_HOME }
    $jdkRoot = Join-Path $env:USERPROFILE '.jdks'
    if (Test-Path -LiteralPath $jdkRoot) {
        foreach ($dir in (Get-ChildItem -LiteralPath $jdkRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending)) {
            $candidates += $dir.FullName
        }
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath (Join-Path $candidate 'bin\java.exe'))) {
            return [IO.Path]::GetFullPath($candidate)
        }
    }
    return ''
}

function Resolve-SimGateAndroidHome {
    param([string]$Explicit = '')
    $candidates = @()
    if ($Explicit) { $candidates += $Explicit }
    if ($env:ANDROID_HOME) { $candidates += $env:ANDROID_HOME }
    if ($env:ANDROID_SDK_ROOT) { $candidates += $env:ANDROID_SDK_ROOT }
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Android\Sdk') }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return [IO.Path]::GetFullPath($candidate)
        }
    }
    return ''
}

function Get-SimGateCommandFirstLine {
    param([Parameter(Mandatory = $true)][string]$Exe, [string[]]$Arguments = @())
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& $Exe @Arguments 2>&1 | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
        if ($lines.Count -gt 0) { return [string]$lines[0] }
    } catch {
        return ''
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    return ''
}

function Get-SimGateToolchain {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [string]$JavaHome = '',
        [string]$AndroidHome = ''
    )
    $python = Resolve-SimGatePython -RepoRoot $RepoRoot
    $pnpm = Resolve-SimGatePnpm
    $node = Resolve-SimGateCommand -Name 'node.exe'
    $java = ''
    if ($JavaHome) {
        $javaExe = Join-Path $JavaHome 'bin\java.exe'
        if (Test-Path -LiteralPath $javaExe) {
            $java = Get-SimGateCommandFirstLine -Exe $javaExe -Arguments @('-version')
        }
    }
    $pythonVersion = ''
    if ($python) {
        $pythonVersion = Get-SimGateCommandFirstLine -Exe $python -Arguments @('--version')
    }
    $pnpmVersion = ''
    if ($pnpm) {
        $pnpmVersion = Get-SimGateCommandFirstLine -Exe $pnpm -Arguments @('--version')
    }
    $nodeVersion = ''
    if ($node) {
        $nodeVersion = Get-SimGateCommandFirstLine -Exe $node -Arguments @('--version')
    }
    $gitVersion = ''
    $git = Resolve-SimGateCommand -Name 'git.exe'
    if ($git) {
        $gitVersion = Get-SimGateCommandFirstLine -Exe $git -Arguments @('--version')
    }
    $adbFallback = @()
    if ($AndroidHome) { $adbFallback += (Join-Path $AndroidHome 'platform-tools\adb.exe') }
    return [ordered]@{
        os = [System.Environment]::OSVersion.VersionString
        powershell = $PSVersionTable.PSVersion.ToString()
        git = $gitVersion
        python = $pythonVersion
        node = $nodeVersion
        pnpm = $pnpmVersion
        java = $java
        java_home = $JavaHome
        android_home = $AndroidHome
        adb = (Resolve-SimGateCommand -Name 'adb.exe' -Fallback $adbFallback)
    }
}
