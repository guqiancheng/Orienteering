#requires -Version 5.1
<#
.SYNOPSIS
Unified unattended V2 acceptance entry: L0 (G01-G31) + L1 (SIM-PC S01-S06)
+ L2 (SIM-DEVICE D01-D06) + R (Release APK audit).

Modes:
  Quick       full L0 + L1 + L2 Quick + R diagnostic; release_eligible is always false
  Release     full L0 + L1 + L2 Release + signed R audit; the only signable mode
  Diagnostic  focused L2 Quick run for -Scenario (for example D05); no signoff

Exit codes: 0 PASS, 1 NEEDS_FIX, 2 BLOCKED_ENV, 3 INVALID_EVIDENCE, 4 RESTORE_FAILED.
#>
[CmdletBinding()]
param(
    [ValidateSet('Quick', 'Release', 'Diagnostic')]
    [string]$Mode = 'Quick',
    [string]$Scenario = '',
    [string]$RuntimeDir = '',
    [string]$JavaHome = '',
    [string]$AndroidHome = '',
    [string]$Manifest = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
. (Join-Path $PSScriptRoot 'sim-gate\workspace.ps1')

$validIds = @('D01', 'D02', 'D03', 'D04', 'D05', 'D06')
$diagnosticScenarios = @()
if ($Mode -eq 'Diagnostic') {
    $diagnosticScenarios = @($Scenario.Split(',') | ForEach-Object { $_.Trim().ToUpperInvariant() } | Where-Object { $_ })
    if (-not $diagnosticScenarios.Count -or $diagnosticScenarios.Count -ne @($diagnosticScenarios | Select-Object -Unique).Count) {
        Write-Host 'BLOCKED_ENV: Diagnostic requires a unique -Scenario selection such as D05'
        exit 2
    }
    foreach ($id in $diagnosticScenarios) {
        if ($validIds -notcontains $id) {
            Write-Host "BLOCKED_ENV: invalid diagnostic scenario $id"
            exit 2
        }
    }
} elseif (-not [string]::IsNullOrWhiteSpace($Scenario)) {
    Write-Host 'BLOCKED_ENV: -Scenario is only valid with -Mode Diagnostic'
    exit 2
}

if ([string]::IsNullOrWhiteSpace($Manifest)) {
    $Manifest = Join-Path $RepoRoot 'scripts\sim-gate\manifest.json'
}
$Manifest = [IO.Path]::GetFullPath($Manifest)

function Invoke-CapturedScript {
    param(
        [Parameter(Mandatory = $true)][string]$ScriptPath,
        [string[]]$ScriptArgs = @(),
        [Parameter(Mandatory = $true)][string]$LogPath
    )
    # Native stderr redirected with 2>&1 becomes an error record under Windows PowerShell 5.1;
    # keep Continue locally so child diagnostics are captured instead of aborting the run.
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $watch = [System.Diagnostics.Stopwatch]::StartNew()
        $global:LASTEXITCODE = 0
        $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ScriptPath @ScriptArgs 2>&1
        $code = $LASTEXITCODE
        $watch.Stop()
        if ($null -eq $code) { $code = 1 }
        $text = ($output | Out-String)
        [IO.File]::WriteAllText($LogPath, $text, (New-Object System.Text.UTF8Encoding($false)))
        return [pscustomobject]@{
            exit_code = [int]$code
            duration_s = [math]::Round($watch.Elapsed.TotalSeconds, 2)
            log = $LogPath
        }
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
}

function Invoke-CapturedCommand {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$LogPath
    )
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $watch = [System.Diagnostics.Stopwatch]::StartNew()
        $global:LASTEXITCODE = 0
        $code = 1
        $output = $null
        Push-Location $WorkingDirectory
        try {
            $output = & $FilePath @Arguments 2>&1
            $code = $LASTEXITCODE
        } catch {
            $output = @("ERROR: " + $_.Exception.Message)
            $code = 1
        } finally {
            Pop-Location
        }
        $watch.Stop()
        if ($null -eq $code) { $code = 1 }
        $text = ($output | Out-String)
        [IO.File]::WriteAllText($LogPath, $text, (New-Object System.Text.UTF8Encoding($false)))
        return [pscustomobject]@{
            exit_code = [int]$code
            duration_s = [math]::Round($watch.Elapsed.TotalSeconds, 2)
            log = $LogPath
        }
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
}

function Resolve-SigningStorePath {
    param([string]$StoreFile, [string]$AppDir)
    if ([string]::IsNullOrWhiteSpace($StoreFile)) { return '' }
    if ([IO.Path]::IsPathRooted($StoreFile)) { return $StoreFile }
    return (Join-Path $AppDir $StoreFile)
}

function Test-ReleaseSigningMaterial {
    param([Parameter(Mandatory = $true)][string]$CloneRoot)
    $appDir = Join-Path $CloneRoot 'client\android\app'
    $props = @{}
    $propsPath = $env:KEYSTORE_PROPERTIES
    if ($propsPath) {
        $resolved = $propsPath
        if (-not [IO.Path]::IsPathRooted($resolved)) { $resolved = Join-Path $appDir $resolved }
        if (Test-Path -LiteralPath $resolved) {
            foreach ($line in (Get-Content -LiteralPath $resolved -Encoding UTF8)) {
                $trim = ([string]$line).Trim()
                if (-not $trim -or $trim.StartsWith('#') -or $trim.StartsWith('!')) { continue }
                $idx = $trim.IndexOf('=')
                if ($idx -gt 0) {
                    $key = $trim.Substring(0, $idx).Trim()
                    $value = $trim.Substring($idx + 1).Trim()
                    $props[$key] = $value
                }
            }
        }
    }
    $storeFile = if ($env:KEYSTORE_FILE) { $env:KEYSTORE_FILE } else { [string]$props['storeFile'] }
    $storePassword = if ($env:KEYSTORE_PASSWORD) { $env:KEYSTORE_PASSWORD } else { [string]$props['storePassword'] }
    $keyAlias = if ($env:KEY_ALIAS) { $env:KEY_ALIAS } else { [string]$props['keyAlias'] }
    $keyPassword = if ($env:KEY_PASSWORD) { $env:KEY_PASSWORD } else { [string]$props['keyPassword'] }
    if (-not $storeFile -or -not $storePassword -or -not $keyAlias -or -not $keyPassword) { return $false }
    $resolvedStore = Resolve-SigningStorePath -StoreFile $storeFile -AppDir $appDir
    return (Test-Path -LiteralPath $resolvedStore)
}

function Find-ReleaseApk {
    param([Parameter(Mandatory = $true)][string]$CloneRoot)
    $dir = Join-Path $CloneRoot 'client\android\app\build\outputs\apk\release'
    foreach ($name in @('app-release.apk', 'app-release-unsigned.apk')) {
        $candidate = Join-Path $dir $name
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    if (Test-Path -LiteralPath $dir) {
        $candidate = Get-ChildItem -LiteralPath $dir -Filter '*.apk' -File -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -First 1
        if ($candidate) { return $candidate.FullName }
    }
    return ''
}

# ---------------------------------------------------------------------------
# Precheck
# ---------------------------------------------------------------------------
$startedAt = (Get-Date).ToString('o')
$gitState = $null
$precheckBlockers = @()
$precheckWarnings = @()
try {
    $gitState = Get-SimGateGitState -RepoRoot $RepoRoot
} catch {
    $precheckBlockers += ("not a git repository: " + $_.Exception.Message)
}
$commit = ''
$branch = ''
$clean = $false
if ($gitState) {
    $commit = $gitState.Commit
    $branch = $gitState.Branch
    $clean = $gitState.Clean
    if (-not $clean) { $precheckBlockers += ("candidate worktree is not clean: " + ($gitState.DirtyFiles -join '; ')) }
    if ($commit -notmatch '^[0-9a-f]{40}$') { $precheckBlockers += "commit is not a full 40-character SHA: $commit" }
}
if (-not (Test-Path -LiteralPath $Manifest)) { $precheckBlockers += "manifest not found: $Manifest" }

$JavaHome = Resolve-SimGateJavaHome -Explicit $JavaHome
$AndroidHome = Resolve-SimGateAndroidHome -Explicit $AndroidHome
$PythonExe = Resolve-SimGatePython -RepoRoot $RepoRoot
$PnpmExe = Resolve-SimGatePnpm
$NodeExe = Resolve-SimGateCommand -Name 'node.exe'
$UvExe = Resolve-SimGateCommand -Name 'uv.exe'
if (-not $UvExe) { $UvExe = Resolve-SimGateCommand -Name 'uv' }
if (-not $JavaHome) { $precheckBlockers += 'JAVA_HOME/java.exe not found' }
if (-not $AndroidHome) { $precheckBlockers += 'ANDROID_HOME not found' }
if (-not $PythonExe) { $precheckBlockers += 'python not found' }
if (-not $PnpmExe) { $precheckBlockers += 'pnpm not found' }
if (-not $NodeExe) { $precheckBlockers += 'node not found' }
if (-not $UvExe) { $precheckBlockers += 'uv not found' }

$precheckOk = ($precheckBlockers.Count -eq 0)
$precheck = [ordered]@{
    ok = $precheckOk
    clean = $clean
    commit = $commit
    blockers = @($precheckBlockers)
    warnings = @($precheckWarnings)
    java_home = $JavaHome
    android_home = $AndroidHome
    python = $PythonExe
    pnpm = $PnpmExe
    node = $NodeExe
    uv = $UvExe
}

try {
    $workspace = New-SimGateRunRoot -RepoRoot $RepoRoot -Commit $commit -Mode $Mode -RuntimeDir $RuntimeDir
} catch {
    Write-Host ("BLOCKED_ENV: " + $_.Exception.Message)
    exit 2
}
$runRoot = $workspace.Root
$logsDir = $workspace.Logs

$topology = [ordered]@{
    l0 = [ordered]@{ status = 'not_run'; exit_code = 0; duration_s = 0; reports = [ordered]@{}; logs = @() }
    l1 = [ordered]@{ status = 'not_run'; exit_code = 0; duration_s = 0; report = 'l1/pc/pc.json'; envelope = 'l1/pc/pc-run.json'; log = '' }
    l2 = [ordered]@{ status = 'not_run'; exit_code = 0; duration_s = 0; report = 'l2/device/device.json'; log = '' }
    release = [ordered]@{ status = 'not_run'; exit_code = 0; duration_s = 0; report = 'release/release-audit.json'; build_meta = 'release/build-meta.json'; log = ''; apk = ''; build_failed = $false; build_blocked = $false; error = '' }
}
$restoreInfo = [ordered]@{ complete = $true; pending = @(); source = ''; error = '' }
$runWarnings = @()
$runMeta = [ordered]@{
    schema_version = 1
    kind = 'v2-acceptance-run'
    run_id = $workspace.RunId
    commit = $commit
    short_commit = $(if ($commit.Length -ge 8) { $commit.Substring(0, 8) } else { $commit })
    branch = $branch
    mode = $Mode
    diagnostic_scenarios = @($diagnosticScenarios)
    scenario = $Scenario
    device_mode = $(if ($Mode -eq 'Release') { 'Release' } else { 'Quick' })
    started_at = $startedAt
    completed_at = ''
    runtime_dir = $runRoot
    repo_root = $RepoRoot
    manifest = $Manifest
    precheck = $precheck
    toolchain = @{}
    aborted = $false
    stages = $topology
    restore = $restoreInfo
    warnings = @()
}

function Save-RunMeta {
    $runMeta.stages = $topology
    $runMeta.restore = $restoreInfo
    $runMeta.warnings = @($runWarnings)
    Write-SimGateJson -Path (Join-Path $runRoot 'run.json') -Object $runMeta
}

function Invoke-FinalReport {
    $reportScript = Join-Path $RepoRoot 'scripts\sim-gate\report.py'
    $reportLog = Join-Path $logsDir 'report.log'
    $python = Resolve-SimGatePython -RepoRoot $RepoRoot
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $code = 3
    try {
        $watch = [System.Diagnostics.Stopwatch]::StartNew()
        $global:LASTEXITCODE = 0
        $output = & $python -B $reportScript --workspace $runRoot --manifest $Manifest 2>&1
        $code = $LASTEXITCODE
        $watch.Stop()
        if ($null -eq $code) { $code = 3 }
        [IO.File]::WriteAllText($reportLog, (($output | Out-String)), (New-Object System.Text.UTF8Encoding($false)))
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    Write-Host ("SIM-GATE {0} exit={1} reports={2}" -f $Mode, $code, $workspace.Reports)
    return [int]$code
}

if (-not $precheckOk) {
    $runMeta.aborted = $true
    $runMeta.completed_at = (Get-Date).ToString('o')
    $runMeta.toolchain = Get-SimGateToolchain -RepoRoot $RepoRoot -JavaHome $JavaHome -AndroidHome $AndroidHome
    Save-RunMeta
    if (-not (Test-Path -LiteralPath $Manifest)) {
        Write-Host ("BLOCKED_ENV: " + ($precheckBlockers -join '; '))
        exit 2
    }
    $code = Invoke-FinalReport
    exit $code
}

# ---------------------------------------------------------------------------
# Isolation + stages
# ---------------------------------------------------------------------------
$candidate = Join-Path $runRoot 'candidate'
try {
    [void](New-SimGateClone -RepoRoot $RepoRoot -Commit $commit -Destination $candidate)
} catch {
    $runMeta.aborted = $true
    $runMeta.precheck.ok = $false
    $runMeta.precheck.blockers = @($precheckBlockers) + @("candidate clone failed: " + $_.Exception.Message)
    $runMeta.completed_at = (Get-Date).ToString('o')
    Save-RunMeta
    $code = Invoke-FinalReport
    exit $code
}

$runMeta.toolchain = Get-SimGateToolchain -RepoRoot $RepoRoot -JavaHome $JavaHome -AndroidHome $AndroidHome
if ($JavaHome) { $env:JAVA_HOME = $JavaHome }
if ($AndroidHome) {
    $env:ANDROID_HOME = $AndroidHome
    $env:ANDROID_SDK_ROOT = $AndroidHome
}
$diagnostic = ($Mode -eq 'Diagnostic')
$deviceMode = if ($Mode -eq 'Release') { 'Release' } else { 'Quick' }
$restoreFailed = $false
$baseScripts = Join-Path $RepoRoot 'scripts'

if (-not $diagnostic) {
    $prepareLog = Join-Path $logsDir 'l0-prepare-node.log'
    $prepare = Invoke-CapturedCommand -FilePath $PnpmExe -Arguments @('--dir', 'client', 'install', '--frozen-lockfile', '--prefer-offline') -WorkingDirectory $candidate -LogPath $prepareLog
    if ($prepare.exit_code -ne 0) {
        $runMeta.aborted = $true
        $runMeta.precheck.ok = $false
        $runMeta.precheck.blockers = @($precheckBlockers) + @('candidate pnpm install failed')
        $topology.l0.status = 'blocked'
        $topology.l0.exit_code = 2
        $runMeta.completed_at = (Get-Date).ToString('o')
        Save-RunMeta
        $code = Invoke-FinalReport
        exit $code
    }
}

# L0 -----------------------------------------------------------------------
if ($diagnostic) {
    $topology.l0.status = 'skipped_by_mode'
} else {
    $topology.l0.status = 'running'
    Save-RunMeta
    $baseGates = @('G01','G02','G03','G04','G05','G06','G07','G08','G09','G10','G11','G12','G13','G14','G15','G16','G17','G18','G19','G20','G21','G22','G23','G24','G25','G26','G29','G30','G31')
    $parts = @(
        @{ key = 'base'; gates = ($baseGates -join ','); dir = 'base' },
        @{ key = 'g27'; gates = 'G27'; dir = 'g27' },
        @{ key = 'g28'; gates = 'G28'; dir = 'g28' }
    )
    $l0Duration = 0.0
    $l0Exit = 0
    $l0Logs = @()
    $l0Reports = [ordered]@{}
    foreach ($part in $parts) {
        $partDir = Join-Path (Join-Path $runRoot 'l0') $part.dir
        $logPath = Join-Path $logsDir ("l0-" + $part.key + ".log")
        $result = Invoke-CapturedScript -ScriptPath (Join-Path $baseScripts 'run_pre_device_gates.ps1') -ScriptArgs @(
            '-Gates', $part.gates, '-RuntimeDir', $partDir, '-ReportDir', $partDir, '-RepoRoot', $candidate
        ) -LogPath $logPath
        $l0Duration += $result.duration_s
        $l0Logs += $logPath
        if ($result.exit_code -ne 0) { $l0Exit = 1 }
        $l0Reports[$part.key] = ("l0/" + $part.dir + "/pre-device-gates-report.json")
    }
    $topology.l0.exit_code = $l0Exit
    $topology.l0.duration_s = [math]::Round($l0Duration, 2)
    $topology.l0.reports = $l0Reports
    $topology.l0.logs = $l0Logs
    $topology.l0.status = 'completed'
    Save-RunMeta
}

# L1 -----------------------------------------------------------------------
if ($diagnostic) {
    $topology.l1.status = 'skipped_by_mode'
} else {
    $topology.l1.status = 'running'
    Save-RunMeta
    $l1Run = Join-Path $runRoot 'l1\pc'
    $logPath = Join-Path $logsDir 'l1-pc.log'
    $result = Invoke-CapturedScript -ScriptPath (Join-Path $baseScripts 'run_sim_pc.ps1') -ScriptArgs @(
        '-Scenario', 'S01,S02,S03,S04,S05,S06', '-RuntimeDir', $l1Run
    ) -LogPath $logPath
    $topology.l1.exit_code = $result.exit_code
    $topology.l1.duration_s = $result.duration_s
    $topology.l1.log = $logPath
    $topology.l1.status = 'completed'
    Save-RunMeta
}

# L2 -----------------------------------------------------------------------
if ($diagnostic) {
    $scenarioArg = ($diagnosticScenarios -join ',')
} else {
    $scenarioArg = 'D01,D02,D03,D04,D05,D06'
}
$topology.l2.status = 'running'
Save-RunMeta
$l2Run = Join-Path $runRoot 'l2\device'
$l2Log = Join-Path $logsDir 'l2-device.log'
$l2Result = Invoke-CapturedScript -ScriptPath (Join-Path $baseScripts 'run_sim_device.ps1') -ScriptArgs @(
    '-Scenario', $scenarioArg, '-Mode', $deviceMode, '-RuntimeDir', $l2Run, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome
) -LogPath $l2Log
$topology.l2.exit_code = $l2Result.exit_code
$topology.l2.duration_s = $l2Result.duration_s
$topology.l2.log = $l2Log
$topology.l2.status = 'completed'
$deviceReportPath = Join-Path $l2Run 'device.json'
if (Test-Path -LiteralPath $deviceReportPath) {
    try {
        $deviceReport = Get-Content -LiteralPath $deviceReportPath -Encoding UTF8 -Raw | ConvertFrom-Json
        $restoreInfo.source = 'l2/device/device.json'
        $restoreInfo.complete = [bool]$deviceReport.restore_complete
        $pending = @()
        foreach ($scenario in @($deviceReport.scenarios)) {
            if ($scenario.restore_ok -eq $false) {
                foreach ($blocker in @($scenario.restore_blockers)) {
                    if ($null -ne $blocker) { $pending += [string]$blocker }
                }
            }
        }
        $restoreInfo.pending = @($pending)
    } catch {
        $restoreInfo.complete = $false
        $restoreInfo.error = ("device.json invalid: " + $_.Exception.Message)
    }
} else {
    $restoreInfo.complete = $true
    $runWarnings += 'device.json was not produced; restore state cannot be verified beyond the runtime log'
}
if ($topology.l2.exit_code -eq 4) { $restoreInfo.complete = $false }
if (-not $restoreInfo.complete) { $restoreFailed = $true }
Save-RunMeta

# R ------------------------------------------------------------------------
if ($diagnostic) {
    $topology.release.status = 'skipped_by_mode'
} elseif ($restoreFailed) {
    $topology.release.status = 'skipped_after_restore_failure'
    $runWarnings += 'release audit skipped because device restore failed'
} else {
    $topology.release.status = 'running'
    Save-RunMeta
    $releaseRoot = Join-Path $runRoot 'release'
    $src = Join-Path $releaseRoot 'src'
    $releaseWatch = [System.Diagnostics.Stopwatch]::StartNew()
    $buildSteps = @()
    $buildMetaPath = Join-Path $releaseRoot 'build-meta.json'
    $buildMeta = [ordered]@{
        schema_version = 1
        kind = 'release-build-meta'
        commit = $commit
        branch = $branch
        started_at = (Get-Date).ToString('o')
        generated_at = ''
        signing_material_present = $false
        build_steps = @()
        toolchain = $runMeta.toolchain
        java_home = $JavaHome
        android_home = $AndroidHome
    }
    $buildFailed = $false
    $buildBlocked = $false
    $buildError = ''
    $apkPath = ''
    $releaseExit = 0
    try {
        [void](New-SimGateClone -RepoRoot $RepoRoot -Commit $commit -Destination $src)
        $buildMeta.signing_material_present = Test-ReleaseSigningMaterial -CloneRoot $src
        $oldCapRelease = $env:CAP_RELEASE
        $env:CAP_RELEASE = '1'
        try {
            $stepDefs = @(
                @{ name = 'install'; exe = $PnpmExe; args = @('--dir', 'client', 'install', '--frozen-lockfile', '--prefer-offline'); cwd = $src; log = 'release-install.log' },
                @{ name = 'build-mobile'; exe = $PnpmExe; args = @('--dir', 'client', 'run', 'build:mobile'); cwd = $src; log = 'release-build-mobile.log' },
                @{ name = 'cap-sync'; exe = $PnpmExe; args = @('--dir', 'client', 'exec', 'cap', 'sync', 'android'); cwd = $src; log = 'release-cap-sync.log' }
            )
            foreach ($def in $stepDefs) {
                $logPath = Join-Path $logsDir $def.log
                $step = Invoke-CapturedCommand -FilePath $def.exe -Arguments $def.args -WorkingDirectory $def.cwd -LogPath $logPath
                $buildSteps += [ordered]@{ name = $def.name; exit_code = $step.exit_code; duration_s = $step.duration_s; log = $logPath }
                if ($step.exit_code -ne 0) {
                    if ($def.name -eq 'install') {
                        $buildBlocked = $true
                        $buildError = 'release dependency install failed'
                    } else {
                        $buildFailed = $true
                        $buildError = "release build step failed: " + $def.name
                    }
                    break
                }
            }
            if (-not $buildFailed) {
                $gradlew = Join-Path $src 'client\android\gradlew.bat'
                $logPath = Join-Path $logsDir 'release-assemble.log'
                $step = Invoke-CapturedCommand -FilePath $gradlew -Arguments @('assembleRelease', '--offline') -WorkingDirectory (Join-Path $src 'client\android') -LogPath $logPath
                $buildSteps += [ordered]@{ name = 'assembleRelease'; exit_code = $step.exit_code; duration_s = $step.duration_s; log = $logPath }
                if ($step.exit_code -ne 0) {
                    $buildFailed = $true
                    $buildError = 'assembleRelease failed'
                }
            }
        } finally {
            if ($null -eq $oldCapRelease) { Remove-Item Env:CAP_RELEASE -ErrorAction SilentlyContinue } else { $env:CAP_RELEASE = $oldCapRelease }
        }
        if (-not $buildFailed) {
            $apkPath = Find-ReleaseApk -CloneRoot $src
            if (-not $apkPath) {
                $buildFailed = $true
                $buildError = 'release APK not found after assembleRelease'
            }
        }
    } catch {
        if ($buildSteps.Count -eq 0) {
            $buildBlocked = $true
        } else {
            $buildFailed = $true
        }
        $buildError = $_.Exception.Message
    }
    $buildMeta.build_steps = $buildSteps
    $buildMeta.generated_at = (Get-Date).ToString('o')
    if ($apkPath) { $buildMeta['apk_path'] = $apkPath }
    Write-SimGateJson -Path $buildMetaPath -Object $buildMeta
    $auditOut = Join-Path $releaseRoot 'release-audit.json'
    if ($buildBlocked -or $buildFailed) {
        if ($buildBlocked) {
            $topology.release.build_blocked = $true
            $topology.release.exit_code = 2
            $releaseExit = 2
        } else {
            $topology.release.build_failed = $true
            $topology.release.exit_code = 1
            $releaseExit = 1
        }
        $topology.release.error = $buildError
        $runWarnings += $buildError
    } else {
        $auditLog = Join-Path $logsDir 'release-audit.log'
        $auditScript = Join-Path $baseScripts 'sim-gate\release_audit.py'
        $gradleFile = Join-Path $src 'client\android\app\build.gradle'
        $auditArgs = @(
            '-B', $auditScript, '--apk', $apkPath, '--manifest', $Manifest, '--out', $auditOut,
            '--commit', $commit, '--branch', $branch, '--build-meta', $buildMetaPath, '--build-gradle', $gradleFile
        )
        $previousErrorAction = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $auditCode = 3
        try {
            $watch = [System.Diagnostics.Stopwatch]::StartNew()
            $global:LASTEXITCODE = 0
            $auditOutput = & $PythonExe @auditArgs 2>&1
            $auditCode = $LASTEXITCODE
            $watch.Stop()
            if ($null -eq $auditCode) { $auditCode = 3 }
            [IO.File]::WriteAllText($auditLog, (($auditOutput | Out-String)), (New-Object System.Text.UTF8Encoding($false)))
        } finally {
            $ErrorActionPreference = $previousErrorAction
        }
        $topology.release.exit_code = [int]$auditCode
        $topology.release.log = $auditLog
        $topology.release.apk = $apkPath
        $releaseExit = [int]$auditCode
    }
    $releaseWatch.Stop()
    $topology.release.duration_s = [math]::Round($releaseWatch.Elapsed.TotalSeconds, 2)
    $topology.release.status = 'completed'
    Save-RunMeta
}

# Finalize -----------------------------------------------------------------
$runMeta.completed_at = (Get-Date).ToString('o')
Save-RunMeta
$finalCode = Invoke-FinalReport
exit $finalCode
