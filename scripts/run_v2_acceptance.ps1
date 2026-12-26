#requires -Version 5.1
<#
.SYNOPSIS
Staged V2 acceptance orchestrator (docs/testing/v2-staged-acceptance-plan.md).

The former one-shot full Release suite execution/signoff entry has been removed.
A formal batch pre-declares every mandatory item (G01-G31, S01-S06, D01-D06,
R01-R03). Each item is executed, validated and archived as its own immutable
stage package; failed or invalid items are retested individually. Aggregation
only adopts pre-declared stages of the same batch and requires fixed candidate,
build, signature, device and evidence bindings.

Actions:
  Probe        read-only emulator + staged real-site feasibility probe
  CreateBatch  create a new isolated batch root and pre-declared item plan
  BuildBatch   freeze fixed test APKs + formal release APK/signature binding
  RunItem      execute one item/stage part (D04 -DeviceRole, D02 -ChainPhase)
  RestoreChainRole restore one pending D02 chain device baseline (A or B) and seal D02 once all roles restore
  PauseBatch   bounded pause with continuity snapshot
  ResumeBatch  resume only when batch identity/continuity matches
  Finalize     mark batch finalized and write aggregate reports
  Status       read-only aggregate summary (writes nothing)
  Legacy       read-only parse historical run directory (never a formal pass)

Exit codes: 0 PASS, 1 NEEDS_FIX, 2 BLOCKED_ENV, 3 INVALID_EVIDENCE, 4 RESTORE_FAILED.
#>
[CmdletBinding()]
param(
    [ValidateSet('Probe', 'CreateBatch', 'BuildBatch', 'RunItem', 'RunAll', 'RestoreChainRole', 'RestoreStage', 'PauseBatch', 'ResumeBatch', 'Finalize', 'Status', 'Legacy')]
    [string]$Action = 'Status',
    [string]$BatchDir = '',
    [ValidateSet('', 'G01', 'G02', 'G03', 'G04', 'G05', 'G06', 'G07', 'G08', 'G09', 'G10', 'G11', 'G12', 'G13', 'G14', 'G15', 'G16', 'G17', 'G18', 'G19', 'G20', 'G21', 'G22', 'G23', 'G24', 'G25', 'G26', 'G27', 'G28', 'G29', 'G30', 'G31', 'S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'D01', 'D02', 'D03', 'D04', 'D05', 'D06', 'R01', 'R02', 'R03')]
    [string]$Item = '',
    [ValidateSet('', 'A', 'B')]
    [string]$DeviceRole = '',
    [ValidateSet('', 'A1', 'B', 'A2')]
    [string]$ChainPhase = '',
    [ValidateSet('', 'real', 'emulator')]
    [string]$EndpointRoleB = '',
    [ValidateSet('Release', 'Quick')]
    [string]$BatchMode = 'Release',
    [ValidateSet('dual_online', 'staged_single')]
    [string]$ExecutionMode = 'dual_online',
    [ValidateSet('Full', 'DeviceFast')]
    [string]$Profile = 'Full',
    [string]$Only = '',
    [switch]$Resume,
    [switch]$FailFast,
    [string]$StageId = '',
    [string]$BaselineDir = '',
    [string]$LeaseId = '',
    [int]$LeasePid = 0,
    [string]$LeaseStartTime = '',
    [string]$RuntimeDir = '',
    [string]$ProbeFile = '',
    [string]$BusinessEvidence = '',
    [ValidateSet('all', 'emulator', 'real-site', 'dual-online')]
    [string]$Scope = 'all',
    [string]$Reason = '',
    [string]$Continuity = '',
    [string]$Approvals = '',
    [string]$LegacyRunDir = '',
    [string]$JavaHome = '',
    [string]$AndroidHome = '',
    [string]$Manifest = '',
    [string]$Commit = '',
    [switch]$AllowEmulatorB,
    [switch]$Retest
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
. (Join-Path $PSScriptRoot 'sim-gate\workspace.ps1')

if ([string]::IsNullOrWhiteSpace($Manifest)) {
    $Manifest = Join-Path $RepoRoot 'scripts\sim-gate\manifest.json'
}
$Manifest = [IO.Path]::GetFullPath($Manifest)
$StagedScript = Join-Path $RepoRoot 'scripts\sim-gate\staged.py'
$PythonExe = Resolve-SimGatePython -RepoRoot $RepoRoot
$JavaHome = Resolve-SimGateJavaHome -Explicit $JavaHome
$AndroidHome = Resolve-SimGateAndroidHome -Explicit $AndroidHome
if ($JavaHome) { $env:JAVA_HOME = $JavaHome }
if ($AndroidHome) {
    $env:ANDROID_HOME = $AndroidHome
    $env:ANDROID_SDK_ROOT = $AndroidHome
}
$PnpmExe = Resolve-SimGatePnpm
$StagedLockRoot = Join-Path $env:USERPROFILE '.codex/tmp/orienteering-sim/device/staged-locks'
if (-not $PythonExe) { Write-Host 'BLOCKED_ENV: python not found'; exit 2 }
if (-not (Test-Path -LiteralPath $Manifest)) { Write-Host "BLOCKED_ENV: manifest not found: $Manifest"; exit 2 }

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
            $output = @('ERROR: ' + $_.Exception.Message)
            $code = 1
        } finally {
            Pop-Location
        }
        $watch.Stop()
        if ($null -eq $code) { $code = 1 }
        $text = ($output | Out-String)
        $parent = Split-Path -Parent $LogPath
        if ($parent -and -not (Test-Path -LiteralPath $parent)) { [void](New-Item -ItemType Directory -Path $parent -Force) }
        [IO.File]::WriteAllText($LogPath, $text, (New-Object System.Text.UTF8Encoding($false)))
        return [pscustomobject]@{ exit_code = [int]$code; duration_s = [math]::Round($watch.Elapsed.TotalSeconds, 2); log = $LogPath; text = $text }
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
}

function Invoke-ScriptFile {
    param([string]$ScriptPath, [string[]]$ScriptArgs = @(), [string]$LogPath)
    return Invoke-CapturedCommand -FilePath 'powershell.exe' -Arguments (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath) + $ScriptArgs) -WorkingDirectory $RepoRoot -LogPath $LogPath
}

function Invoke-StagedCli {
    param([string[]]$Arguments = @(), [string]$LogPath = '', [switch]$Quiet)
    $log = if ($LogPath) { $LogPath } else { Join-Path ([IO.Path]::GetTempPath()) ('staged-' + [guid]::NewGuid().ToString('N') + '.log') }
    $result = Invoke-CapturedCommand -FilePath $PythonExe -Arguments (@('-B', $StagedScript) + $Arguments) -WorkingDirectory $RepoRoot -LogPath $log
    $json = $null
    try { $json = $result.text | ConvertFrom-Json } catch { $json = $null }
    if (-not $Quiet) { Write-Host $result.text }
    return [pscustomobject]@{ exit_code = $result.exit_code; json = $json; text = $result.text; log = $log }
}

function Get-BatchInfo {
    if ([string]::IsNullOrWhiteSpace($BatchDir)) { throw 'BatchDir is required' }
    $root = [IO.Path]::GetFullPath($BatchDir)
    $batchJson = Join-Path $root 'batch.json'
    if (-not (Test-Path -LiteralPath $batchJson)) { throw "batch.json missing: $batchJson" }
    $batch = Get-Content -LiteralPath $batchJson -Encoding UTF8 -Raw | ConvertFrom-Json
    return [pscustomobject]@{ Root = $root; Json = $batch }
}

function Read-JsonFile {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try { return (Get-Content -LiteralPath $Path -Encoding UTF8 -Raw | ConvertFrom-Json) } catch { return $null }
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
                if ($idx -gt 0) { $props[$trim.Substring(0, $idx).Trim()] = $trim.Substring($idx + 1).Trim() }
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
    param([string]$CloneRoot)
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

function Get-FixedTestBuild {
    param($Batch)
    if ($Batch.Json.build -and $Batch.Json.build.status -eq 'fixed' -and $Batch.Json.build.test_build) {
        return [ordered]@{
            sim_debug_apk_sha256 = [string]$Batch.Json.build.test_build.sim_debug_apk_sha256
            location_apk_sha256 = [string]$Batch.Json.build.test_build.location_apk_sha256
        }
    }
    return $null
}

function Get-DeviceEndpointsFromPreflight {
    param($Preflight)
    $endpoints = @()
    foreach ($dev in @($Preflight.devices)) {
        if (-not $dev) { continue }
        $isEmu = $false
        if ($null -ne $dev.is_emulator) { $isEmu = [bool]$dev.is_emulator }
        $type = [string]$dev.endpoint_type
        if (-not $type) { $type = if ($isEmu) { 'android_emulator' } else { 'real_device' } }
        $endpoints += [ordered]@{
            role = [string]$dev.role
            serial = [string]$dev.serial
            model = [string]$dev.model
            android_release = [string]$dev.android_release
            sdk = [string]$dev.sdk
            endpoint_type = $type
            is_emulator = $isEmu
            hardware_markers = [ordered]@{
                is_emulator = $isEmu
                ro_kernel_qemu = $(if ($dev.hardware_markers -and $dev.hardware_markers.ro_kernel_qemu) { [string]$dev.hardware_markers.ro_kernel_qemu } else { '' })
            }
        }
    }
    return $endpoints
}

function Test-TcpPortFree {
    param([int]$Port)
    if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
        $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
        return ($listeners.Count -eq 0)
    }
    $lines = @(& netstat -ano 2>$null | Where-Object { ([string]$_) -match (':{0}\s+.*LISTENING' -f $Port) })
    return ($lines.Count -eq 0)
}

function Wait-PortsRecovered {
    param([int[]]$Ports, [int]$TimeoutSec = 20)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    do {
        $busy = @($Ports | Where-Object { -not (Test-TcpPortFree -Port $_) })
        if ($busy.Count -eq 0) { return $true }
        if ((Get-Date) -ge $deadline) { return $false }
        Start-Sleep -Milliseconds 500
    } while ($true)
}

function Get-StagePorts {
    param([string]$ItemId)
    if ($ItemId -match '^G') { return @(18543, 15543) }
    if ($ItemId -match '^S') { return @(15663, 15661, 15662, 18661, 18662) }
    if ($ItemId -eq 'D01') { return @(18663, 15663) }
    if ($ItemId -match '^D') { return @(18663) }
    return @()
}

function Get-SceneEvidenceFiles {
    param([string]$ScenarioDir)
    $files = @()
    foreach ($name in @('result.json', 'lock-proof.json', 'native-snapshot.ndjson', 'injection.ndjson', 'server-segments.json', 'coverage_A.json', 'coverage_B.json', 'cdp-forwards.json')) {
        $candidate = Join-Path $ScenarioDir $name
        if (Test-Path -LiteralPath $candidate) { $files += $candidate }
    }
    $evidenceDir = Join-Path $ScenarioDir 'evidence'
    if (Test-Path -LiteralPath $evidenceDir) {
        $files += @(Get-ChildItem -LiteralPath $evidenceDir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    }
    return $files
}

# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------
if ($Action -eq 'Legacy') {
    if ([string]::IsNullOrWhiteSpace($LegacyRunDir)) { Write-Host 'BLOCKED_ENV: Legacy requires -LegacyRunDir'; exit 2 }
    $r = Invoke-StagedCli -Arguments @('legacy', '--run-dir', $LegacyRunDir.Trim())
    exit $r.exit_code
}

if ($Action -eq 'Probe') {
    if ([string]::IsNullOrWhiteSpace($RuntimeDir)) {
        $RuntimeDir = Join-Path $env:USERPROFILE ('.codex/tmp/orienteering-sim/probes/' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
    }
    $out = Join-Path ([IO.Path]::GetFullPath($RuntimeDir)) 'probe.json'
    $arguments = @('probe', '--manifest', $Manifest, '--scope', $Scope, '--output', $out)
    if ($AndroidHome) { $arguments += @('--android-home', $AndroidHome) }
    if ($BusinessEvidence) { $arguments += @('--business-evidence', ([IO.Path]::GetFullPath($BusinessEvidence))) }
    if ($Commit) { $arguments += @('--commit', $Commit.Trim()) }
    $r = Invoke-StagedCli -Arguments $arguments
    if ($BatchDir -and $r.exit_code -eq 0) {
        $attached = Invoke-StagedCli -Arguments @('set-probe', '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)), '--probe', $out) -Quiet
        if ($attached.exit_code -ne 0) { Write-Host $attached.text; exit $attached.exit_code }
    }
    exit $r.exit_code
}

if ($Action -eq 'CreateBatch') {
    if ([string]::IsNullOrWhiteSpace($BatchDir)) { Write-Host 'BLOCKED_ENV: CreateBatch requires -BatchDir'; exit 2 }
    $gitState = $null
    try { $gitState = Get-SimGateGitState -RepoRoot $RepoRoot } catch { Write-Host ('BLOCKED_ENV: ' + $_.Exception.Message); exit 2 }
    if (-not $gitState.Clean) { Write-Host ('BLOCKED_ENV: candidate worktree is not clean: ' + ($gitState.DirtyFiles -join '; ')); exit 2 }
    if ($gitState.Commit -notmatch '^[0-9a-f]{40}$') { Write-Host 'BLOCKED_ENV: commit is not a full 40-character SHA'; exit 2 }
    if ($Commit -and $Commit -ne $gitState.Commit) { Write-Host "BLOCKED_ENV: -Commit $Commit is not the clean HEAD $($gitState.Commit)"; exit 2 }
    $arguments = @('create', '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)), '--manifest', $Manifest, '--commit', $gitState.Commit, '--branch', $gitState.Branch, '--mode', $BatchMode, '--execution-mode', $ExecutionMode)
    if ($ProbeFile) { $arguments += @('--probe', ([IO.Path]::GetFullPath($ProbeFile))) }
    if ($Approvals) { $arguments += @('--approvals', $Approvals) }
    $r = Invoke-StagedCli -Arguments $arguments
    exit $r.exit_code
}

if ($Action -eq 'BuildBatch') {
    $batch = Get-BatchInfo
    $commit = [string]$batch.Json.candidate.commit
    $branch = [string]$batch.Json.candidate.branch
    $buildRoot = Join-Path $batch.Root 'build'
    $logsDir = Join-Path $buildRoot 'logs'
    [void](New-Item -ItemType Directory -Path $logsDir -Force)
    $src = Join-Path $buildRoot 'src'
    $buildMetaPath = Join-Path $buildRoot 'build-meta.json'
    $buildMeta = [ordered]@{
        schema_version = 1
        kind = 'release-build-meta'
        commit = $commit
        branch = $branch
        started_at = (Get-Date).ToString('o')
        generated_at = ''
        signing_material_present = $false
        build_steps = @()
        toolchain = @{}
        java_home = $JavaHome
        android_home = $AndroidHome
    }
    try {
        if (-not $PnpmExe) { throw 'pnpm not found' }
        if (-not $JavaHome) { throw 'JAVA_HOME not found' }
        if (-not $AndroidHome) { throw 'ANDROID_HOME not found' }
        [void](New-SimGateClone -RepoRoot $RepoRoot -Commit $commit -Destination $src)
        $buildMeta.signing_material_present = Test-ReleaseSigningMaterial -CloneRoot $src
        $steps = @()
        $oldCapRelease = $env:CAP_RELEASE
        try {
            $defs = @(
                @{ name = 'install'; exe = $PnpmExe; args = @('--dir', 'client', 'install', '--frozen-lockfile', '--prefer-offline'); cwd = $src },
                @{ name = 'build-mobile'; exe = $PnpmExe; args = @('--dir', 'client', 'run', 'build:mobile'); cwd = $src },
                @{ name = 'cap-sync'; exe = $PnpmExe; args = @('--dir', 'client', 'exec', 'cap', 'sync', 'android'); cwd = $src }
            )
            foreach ($def in $defs) {
                $step = Invoke-CapturedCommand -FilePath $def.exe -Arguments $def.args -WorkingDirectory $def.cwd -LogPath (Join-Path $logsDir ($def.name + '.log'))
                $steps += [ordered]@{ name = $def.name; exit_code = $step.exit_code; duration_s = $step.duration_s; log = $step.log }
                if ($step.exit_code -ne 0) { throw "build step failed: $($def.name)" }
            }
            $androidDir = Join-Path $src 'client\android'
            $gradlew = Join-Path $androidDir 'gradlew.bat'
            $simDebug = Invoke-CapturedCommand -FilePath $gradlew -Arguments @('assembleSimDebug', 'assembleSimDebugAndroidTest', '--offline', '--no-daemon') -WorkingDirectory $androidDir -LogPath (Join-Path $logsDir 'assemble-sim-debug.log')
            $steps += [ordered]@{ name = 'assembleSimDebug'; exit_code = $simDebug.exit_code; duration_s = $simDebug.duration_s; log = $simDebug.log }
            if ($simDebug.exit_code -ne 0) { throw 'assembleSimDebug failed' }
            $loc = Invoke-CapturedCommand -FilePath $gradlew -Arguments @('-p', (Join-Path $src 'tools\sim-location'), 'assembleDebug', '--offline', '--no-daemon') -WorkingDirectory $androidDir -LogPath (Join-Path $logsDir 'assemble-location.log')
            $steps += [ordered]@{ name = 'assembleLocation'; exit_code = $loc.exit_code; duration_s = $loc.duration_s; log = $loc.log }
            if ($loc.exit_code -ne 0) { throw 'location feed assemble failed' }
            $env:CAP_RELEASE = '1'
            $relMobile = Invoke-CapturedCommand -FilePath $PnpmExe -Arguments @('--dir', 'client', 'run', 'build:mobile') -WorkingDirectory $src -LogPath (Join-Path $logsDir 'release-build-mobile.log')
            $steps += [ordered]@{ name = 'release-build-mobile'; exit_code = $relMobile.exit_code; duration_s = $relMobile.duration_s; log = $relMobile.log }
            if ($relMobile.exit_code -ne 0) { throw 'release build:mobile failed' }
            $relSync = Invoke-CapturedCommand -FilePath $PnpmExe -Arguments @('--dir', 'client', 'exec', 'cap', 'sync', 'android') -WorkingDirectory $src -LogPath (Join-Path $logsDir 'release-cap-sync.log')
            $steps += [ordered]@{ name = 'release-cap-sync'; exit_code = $relSync.exit_code; duration_s = $relSync.duration_s; log = $relSync.log }
            if ($relSync.exit_code -ne 0) { throw 'release cap sync failed' }
            $rel = Invoke-CapturedCommand -FilePath $gradlew -Arguments @('assembleRelease', '--offline', '--no-daemon') -WorkingDirectory $androidDir -LogPath (Join-Path $logsDir 'assemble-release.log')
            $steps += [ordered]@{ name = 'assembleRelease'; exit_code = $rel.exit_code; duration_s = $rel.duration_s; log = $rel.log }
            if ($rel.exit_code -ne 0) { throw 'assembleRelease failed' }
        } finally {
            if ($null -eq $oldCapRelease) { Remove-Item Env:CAP_RELEASE -ErrorAction SilentlyContinue } else { $env:CAP_RELEASE = $oldCapRelease }
        }
        $apkSimSrc = Join-Path $androidDir 'app\build\outputs\apk\simDebug\app-simDebug.apk'
        $apkLocationSrc = Join-Path $src 'tools\sim-location\app\build\outputs\apk\debug\app-debug.apk'
        $apkReleaseSrc = Find-ReleaseApk -CloneRoot $src
        if (-not (Test-Path -LiteralPath $apkSimSrc) -or -not (Test-Path -LiteralPath $apkLocationSrc) -or -not $apkReleaseSrc) { throw 'Built APKs not found' }
        $artifactsDir = Join-Path $buildRoot 'artifacts'
        [void](New-Item -ItemType Directory -Path $artifactsDir -Force)
        $apkSim = Join-Path $artifactsDir 'app-simDebug.apk'
        $apkLocation = Join-Path $artifactsDir 'location-debug.apk'
        $apkRelease = Join-Path $artifactsDir 'app-release.apk'
        Copy-Item -LiteralPath $apkSimSrc -Destination $apkSim -Force
        Copy-Item -LiteralPath $apkLocationSrc -Destination $apkLocation -Force
        Copy-Item -LiteralPath $apkReleaseSrc -Destination $apkRelease -Force
        $buildMeta.build_steps = $steps
        $toolchain = [ordered]@{}
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $gitVer = (& git --version 2>$null | Select-Object -First 1)
            if ($gitVer) { $toolchain['git'] = ([string]$gitVer).Trim() }
            $pyVer = (& $PythonExe --version 2>&1 | Select-Object -First 1)
            if ($pyVer) { $toolchain['python'] = ([string]$pyVer).Trim() }
            $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
            if ($nodeCmd) {
                $nodeVer = (& $nodeCmd.Source --version 2>$null | Select-Object -First 1)
                if ($nodeVer) { $toolchain['node'] = ([string]$nodeVer).Trim() }
            }
            $pnpmVer = (& $PnpmExe --version 2>$null | Select-Object -First 1)
            if ($pnpmVer) { $toolchain['pnpm'] = ([string]$pnpmVer).Trim() }
            $javaExe = Join-Path $JavaHome 'bin\java.exe'
            if (Test-Path -LiteralPath $javaExe) {
                $javaVer = (& $javaExe -version 2>&1 | Select-Object -First 1)
                if ($javaVer) { $toolchain['java'] = ([string]$javaVer).Trim() }
            }
            $gradleProps = Join-Path $src 'client\android\gradle\wrapper\gradle-wrapper.properties'
            if (Test-Path -LiteralPath $gradleProps) {
                $gwLine = Get-Content -LiteralPath $gradleProps | Where-Object { $_ -match 'distributionUrl=' } | Select-Object -First 1
                if ($gwLine -match 'gradle-([0-9][0-9A-Za-z._-]*)-') { $toolchain['gradle'] = $Matches[1] }
            }
        } finally {
            $ErrorActionPreference = $prevEap
        }
        $buildMeta.toolchain = $toolchain
        $buildMeta.generated_at = (Get-Date).ToString('o')
        $buildMeta['apk_path'] = $apkRelease
        Write-SimGateJson -Path $buildMetaPath -Object $buildMeta
        $auditOut = Join-Path $buildRoot 'release-audit.json'
        $gradleFile = Join-Path $src 'client\android\app\build.gradle'
        $auditScript = Join-Path $RepoRoot 'scripts\sim-gate\release_audit.py'
        $audit = Invoke-CapturedCommand -FilePath $PythonExe -Arguments @('-B', $auditScript, '--apk', $apkRelease, '--manifest', $Manifest, '--out', $auditOut, '--commit', $commit, '--branch', $branch, '--build-meta', $buildMetaPath, '--build-gradle', $gradleFile) -WorkingDirectory $RepoRoot -LogPath (Join-Path $logsDir 'release-audit.log')
        $auditData = Read-JsonFile $auditOut
        if (-not $auditData) { Write-Host 'BLOCKED_ENV: release audit produced no report'; exit 2 }
        $testBuild = [ordered]@{
            sim_debug_apk_sha256 = (Get-SimGateSha256 -Path $apkSim).ToLowerInvariant()
            location_apk_sha256 = (Get-SimGateSha256 -Path $apkLocation).ToLowerInvariant()
        }
        $releaseBinding = [ordered]@{
            apk_sha256 = [string]$auditData.apk.sha256
            signature_verified = [bool]$auditData.signature.verified
            certificates_sha256 = @($auditData.signature.certificates_sha256)
            version_code = [string]$auditData.apk.version_code
            version_name = [string]$auditData.apk.version_name
            binding_digest = [string]$auditData.binding_digest
        }
        $bindingObj = [ordered]@{
            candidate_commit = $commit
            test_build = $testBuild
            release = $releaseBinding
            artifacts = [ordered]@{
                sim_apk = $apkSim
                location_apk = $apkLocation
                release_apk = $apkRelease
                build_meta = $buildMetaPath
                release_audit = $auditOut
            }
        }
        $bindingPath = Join-Path $buildRoot 'build-binding.json'
        Write-SimGateJson -Path $bindingPath -Object $bindingObj
        $fixed = Invoke-StagedCli -Arguments @('fix-build', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--build-json', $bindingPath)
        exit $audit.exit_code
    } catch {
        $buildMeta.generated_at = (Get-Date).ToString('o')
        try { Write-SimGateJson -Path $buildMetaPath -Object $buildMeta } catch {}
        $blockedPath = Join-Path $buildRoot 'build-blocked.json'
        Write-SimGateJson -Path $blockedPath -Object ([ordered]@{ schema_version = 1; kind = 'v2-staged-build-blocked'; commit = $commit; error = $_.Exception.Message; at = (Get-Date).ToString('o') })
        Write-Host ('BLOCKED_ENV: BuildBatch failed: ' + $_.Exception.Message)
        exit 2
    }
}

if ($Action -eq 'PauseBatch') {
    $batch = Get-BatchInfo
    $args = @('pause', '--batch-dir', $batch.Root, '--reason', $Reason)
    if ($Continuity) { $args += @('--continuity', $Continuity) }
    $r = Invoke-StagedCli -Arguments $args
    exit $r.exit_code
}

if ($Action -eq 'ResumeBatch') {
    $batch = Get-BatchInfo
    $args = @('resume', '--batch-dir', $batch.Root, '--manifest', $Manifest)
    if ($Continuity) { $args += @('--continuity', $Continuity) }
    $r = Invoke-StagedCli -Arguments $args
    exit $r.exit_code
}

if ($Action -eq 'Finalize') {
    $batch = Get-BatchInfo
    [void](Invoke-StagedCli -Arguments @('finalize', '--batch-dir', $batch.Root) -Quiet)
    $r = Invoke-StagedCli -Arguments @('aggregate', '--batch-dir', $batch.Root, '--manifest', $Manifest) -LogPath (Join-Path $batch.Root 'logs\aggregate.log')
    exit $r.exit_code
}

if ($Action -eq 'Status') {
    $batch = Get-BatchInfo
    $r = Invoke-StagedCli -Arguments @('aggregate', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--no-write', '--summary-only')
    exit $r.exit_code
}

function Get-D02RecoverySnapshot {
    param(
        [string]$ChainRoot,
        $DualInfo,
        [bool]$DualPortsBlocked
    )
    $dualRestoreOk = $true
    if (-not $DualInfo -or $DualInfo.restore_complete -eq $false -or $DualPortsBlocked) { $dualRestoreOk = $false }
    $dualEndpoints = @()
    if ($DualInfo -and $DualInfo.preflight) {
        $dualEndpoints = @(Get-DeviceEndpointsFromPreflight -Preflight $DualInfo.preflight)
    }
    $baselineDir = Join-Path $ChainRoot 'baseline'
    $manifest = Read-JsonFile (Join-Path $baselineDir 'restore-manifest.json')
    $chainMeta = Read-JsonFile (Join-Path $ChainRoot 'chain.json')
    $chainPendingRoles = @()
    if ($manifest -and $manifest.pending) {
        foreach ($entry in @($manifest.pending)) {
            if (-not $entry) { continue }
            $er = $(if ($entry.PSObject.Properties.Name -contains 'role' -and $entry.role) { [string]$entry.role } else { [string]$entry.Role })
            if ($er) { $chainPendingRoles += $er }
        }
    }
    $chainRoles = @()
    if ($chainMeta) {
        if ($chainMeta.serial_a) { $chainRoles += [pscustomobject]@{ role = 'A'; serial = [string]$chainMeta.serial_a } }
        if ($chainMeta.serial_b) { $chainRoles += [pscustomobject]@{ role = 'B'; serial = [string]$chainMeta.serial_b } }
    }
    $chainRoleOk = @{}
    foreach ($cr in $chainRoles) {
        $roleReport = Read-JsonFile (Join-Path $baselineDir ("restore-$($cr.role).json"))
        $ok = ($roleReport -and $roleReport.ok -eq $true -and ($chainPendingRoles -notcontains $cr.role))
        $chainRoleOk[$cr.role] = $ok
        if (-not $ok -and ($chainPendingRoles -notcontains $cr.role)) {
            $chainPendingRoles += $cr.role
        }
    }
    $chainPendingRoles = @($chainPendingRoles | Select-Object -Unique)
    $byKey = [ordered]@{}
    foreach ($ep in $dualEndpoints) {
        if (-not $ep -or -not $ep.serial) { continue }
        $key = ([string]$ep.role + '|' + [string]$ep.serial)
        $byKey[$key] = [ordered]@{ role = [string]$ep.role; serial = [string]$ep.serial; restore_complete = [bool]$dualRestoreOk }
    }
    foreach ($cr in $chainRoles) {
        $key = ($cr.role + '|' + $cr.serial)
        $ok = [bool]$chainRoleOk[$cr.role]
        if ($byKey.Contains($key)) {
            $byKey[$key].restore_complete = ([bool]$byKey[$key].restore_complete -and $ok)
        } else {
            $byKey[$key] = [ordered]@{ role = $cr.role; serial = $cr.serial; restore_complete = $ok }
        }
    }
    $recoveryDevices = @($byKey.Values)
    $allRestored = ($dualRestoreOk -and $chainPendingRoles.Count -eq 0 -and ($chainRoles.Count -eq 2))
    return [pscustomobject]@{
        dual_restore_ok = $dualRestoreOk
        dual_endpoints = $dualEndpoints
        chain_pending_roles = $chainPendingRoles
        recovery_devices = $recoveryDevices
        all_restored = $allRestored
    }
}

function Save-StageMetaAndCompleteFor {
    param(
        $Batch,
        [string]$StageId,
        [string]$ScratchDir,
        [string]$LogsDir,
        [string]$ItemName,
        $Meta
    )
    $metaPath = Join-Path $ScratchDir ('meta-' + [guid]::NewGuid().ToString('N') + '.json')
    Write-SimGateJson -Path $metaPath -Object $Meta
    $complete = Invoke-StagedCli -Arguments @('complete', '--batch-dir', $Batch.Root, '--manifest', $Manifest, '--stage-id', $StageId, '--meta', $metaPath) -LogPath (Join-Path $LogsDir ("complete-" + $ItemName + '.log'))
    return $complete.exit_code
}

if ($Action -eq 'RestoreChainRole') {
    $batch = Get-BatchInfo
    if ($Item -ne 'D02') { Write-Host 'BLOCKED_ENV: RestoreChainRole only supports -Item D02'; exit 2 }
    if (-not $DeviceRole) { Write-Host 'BLOCKED_ENV: RestoreChainRole requires -DeviceRole A or B'; exit 2 }
    $openStages = @($batch.Json.stages | Where-Object { $_ -and $_.item -eq 'D02' -and $_.status -in @('IN_PROGRESS', 'PAUSED') })
    if ($openStages.Count -eq 0) { Write-Host 'BLOCKED_ENV: no open D02 stage awaiting chain baseline restore'; exit 2 }
    $stageRec = $openStages[-1]
    if ($stageRec.status -eq 'PAUSED') { Write-Host 'BLOCKED_ENV: D02 stage is PAUSED; resume batch first'; exit 2 }
    $stageId = [string]$stageRec.stage_id
    $stageDir = Join-Path $batch.Root ('stages\' + $stageId)
    $scratch = Join-Path $batch.Root ('scratch\' + $stageId)
    $logsRoot = Join-Path $batch.Root 'logs'
    [void](New-Item -ItemType Directory -Path $logsRoot -Force)
    $chainRoot = Join-Path $scratch 'chain'
    $restoreRun = Join-Path $scratch ('restore-' + $DeviceRole + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
    $rargs = @('-RestoreOnly', '-DeviceRole', $DeviceRole, '-ChainDir', $chainRoot, '-BatchDir', $batch.Root, '-StageId', $stageId, '-LockRoot', $StagedLockRoot, '-RuntimeDir', $restoreRun, '-PythonExe', $PythonExe)
    $res = Invoke-ScriptFile -ScriptPath (Join-Path $RepoRoot 'scripts\run_sim_device.ps1') -ScriptArgs $rargs -LogPath (Join-Path $logsRoot ("D02-restore-" + $DeviceRole + '.log'))
    $restoreDeviceJson = Read-JsonFile (Join-Path $restoreRun 'device.json')
    $roleOk = ($res.exit_code -eq 0 -and $restoreDeviceJson -and $restoreDeviceJson.restore_complete -eq $true)
    $dualInfo = Read-JsonFile (Join-Path $scratch 'dual-device.json')
    $dualPortsBlocked = (Test-Path -LiteralPath (Join-Path $scratch 'dual-ports.json'))
    $snap = Get-D02RecoverySnapshot -ChainRoot $chainRoot -DualInfo $dualInfo -DualPortsBlocked $dualPortsBlocked
    $stageJson = Read-JsonFile (Join-Path $stageDir 'stage.json')
    $awaitPath = Join-Path $chainRoot 'awaiting-stage-close.json'
    if ($snap.all_restored -and (Test-Path -LiteralPath $awaitPath)) {
        $commit = [string]$batch.Json.candidate.commit
        $mode = [string]$batch.Json.mode
        $fixedTest = Get-FixedTestBuild -Batch $batch
        $meta = [ordered]@{
            commit = $commit; mode = $mode
            started_at = $(if ($stageJson -and $stageJson.started_at) { [string]$stageJson.started_at } else { (Get-Date).ToString('o') })
            completed_at = (Get-Date).ToString('o')
            tool_version = [string]$batch.Json.tool_version
            build = [ordered]@{ candidate_commit = $commit; test_build = $fixedTest }
            device_endpoints = $snap.dual_endpoints
            recovery = [ordered]@{ complete = $true; pending = @(); devices = $snap.recovery_devices }
        }
        $closeExit = Save-StageMetaAndCompleteFor -Batch $batch -StageId $stageId -ScratchDir $scratch -LogsDir $logsRoot -ItemName 'D02' -Meta $meta
        if ($res.exit_code -ne 0 -and $closeExit -eq 0) { $closeExit = $res.exit_code }
        exit $closeExit
    }
    if (-not $roleOk) {
        Write-Host ("RESTORE_FAILED: D02 chain role {0} baseline restore incomplete (pending={1})" -f $DeviceRole, ($snap.chain_pending_roles -join ','))
        exit 4
    }
    Write-Host ("D02 chain role {0} restored; awaiting remaining roles: {1}" -f $DeviceRole, ($snap.chain_pending_roles -join ','))
    exit 0
}

if ($Action -eq 'RestoreStage') {
    $batch = Get-BatchInfo
    if (-not $DeviceRole) { Write-Host 'BLOCKED_ENV: RestoreStage requires -DeviceRole A or B'; exit 2 }
    if (-not $StageId) { Write-Host 'BLOCKED_ENV: RestoreStage requires -StageId'; exit 2 }
    if (-not $BaselineDir) { Write-Host 'BLOCKED_ENV: RestoreStage requires -BaselineDir'; exit 2 }
    $logsRoot = Join-Path $batch.Root 'logs'
    [void](New-Item -ItemType Directory -Path $logsRoot -Force)
    $restoreRun = Join-Path $batch.Root ('scratch\restore-' + $StageId + '-' + $DeviceRole + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
    $rargs = @('-RestoreStage', '-DeviceRole', $DeviceRole, '-BatchDir', $batch.Root, '-StageId', $StageId, '-BaselineDir', $BaselineDir, '-LockRoot', $StagedLockRoot, '-RuntimeDir', $restoreRun, '-PythonExe', $PythonExe)
    if ($LeaseId) { $rargs += @('-LeaseId', $LeaseId) }
    if ($LeasePid -gt 0) { $rargs += @('-LeasePid', [string]$LeasePid) }
    if ($LeaseStartTime) { $rargs += @('-LeaseStartTime', $LeaseStartTime) }
    $res = Invoke-ScriptFile -ScriptPath (Join-Path $RepoRoot 'scripts\run_sim_device.ps1') -ScriptArgs $rargs -LogPath (Join-Path $logsRoot ("restore-stage-" + $StageId + '-' + $DeviceRole + '.log'))
    Write-Host $res.text
    exit $res.exit_code
}

if ($Action -eq 'RunAll') {
    if ([string]::IsNullOrWhiteSpace($BatchDir)) { Write-Host 'BLOCKED_ENV: RunAll requires -BatchDir'; exit 2 }
    $batchRoot = [IO.Path]::GetFullPath($BatchDir)
    $manifestObj = Read-JsonFile $Manifest
    $d04Duration = 120
    if ($manifestObj -and $manifestObj.staged_acceptance -and $manifestObj.staged_acceptance.d04 -and $manifestObj.staged_acceptance.d04.duration_s) {
        $d04Duration = [int]$manifestObj.staged_acceptance.d04.duration_s
    }
    $effectiveMode = if ($Profile -eq 'DeviceFast') { 'Quick' } else { $BatchMode }
    if (-not $Resume) {
        $probeScope = if ($ExecutionMode -eq 'dual_online') { 'dual-online' } else { $Scope }
        $probeOut = Join-Path ([IO.Path]::GetTempPath()) ('v2-runall-probe-' + [guid]::NewGuid().ToString('N') + '.json')
        try {
            $probeArgs = @('probe', '--manifest', $Manifest, '--scope', $probeScope, '--output', $probeOut)
            if ($AndroidHome) { $probeArgs += @('--android-home', $AndroidHome) }
            if ($BusinessEvidence) { $probeArgs += @('--business-evidence', ([IO.Path]::GetFullPath($BusinessEvidence))) }
            if ($Commit) { $probeArgs += @('--commit', $Commit.Trim()) }
            $pr = Invoke-StagedCli -Arguments $probeArgs
            if ($pr.exit_code -ne 0) { exit $pr.exit_code }
            $createArgs = @('-Action', 'CreateBatch', '-BatchDir', $batchRoot, '-BatchMode', $effectiveMode, '-ExecutionMode', $ExecutionMode, '-ProbeFile', $probeOut)
            if ($Commit) { $createArgs += @('-Commit', $Commit) }
            if ($Approvals) { $createArgs += @('-Approvals', $Approvals) }
            $cr = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs $createArgs -LogPath (Join-Path ([IO.Path]::GetTempPath()) ('runall-create-' + [guid]::NewGuid().ToString('N') + '.log'))
            Write-Host $cr.text
            if ($cr.exit_code -ne 0) { exit $cr.exit_code }
        } finally {
            if (Test-Path -LiteralPath $probeOut) { Remove-Item -LiteralPath $probeOut -Force -ErrorAction SilentlyContinue }
        }
        $br = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs @('-Action', 'BuildBatch', '-BatchDir', $batchRoot, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome, '-Manifest', $Manifest) -LogPath (Join-Path $batchRoot 'logs\runall-build.log')
        Write-Host $br.text
        if ($br.exit_code -ne 0) { exit $br.exit_code }
    }
    $batch = Get-BatchInfo
    if ($batch.Json.finalized -eq $true) {
        Write-Host 'INVALID_EVIDENCE: batch is already finalized; cannot RunAll -Resume'
        exit 3
    }
    $batchExecMode = if ($batch.Json.execution_profile -and $batch.Json.execution_profile.execution_mode) { [string]$batch.Json.execution_profile.execution_mode } else { 'staged_single' }
    $allItems = @()
    if ($Profile -eq 'DeviceFast') {
        $allItems = @('D01', 'D02', 'D03', 'D04', 'D05', 'D06')
    } elseif ($manifestObj -and $manifestObj.required) {
        $allItems += @($manifestObj.required.gates)
        $allItems += @($manifestObj.required.stories)
        $allItems += @($manifestObj.required.device_scenarios)
        $allItems += @($manifestObj.required.release_checks)
    }
    $selectedItems = $allItems
    if ($Only) {
        $requested = @($Only.Split(',') | ForEach-Object { $_.Trim().ToUpperInvariant() } | Where-Object { $_ })
        if (-not $requested.Count) { Write-Host 'BLOCKED_ENV: -Only list is empty'; exit 2 }
        $selectedItems = @($requested | Select-Object -Unique)
        $statusPre = Invoke-StagedCli -Arguments @('aggregate', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--no-write', '--summary-only') -Quiet
        if ($statusPre.json -and $statusPre.json.items) {
            foreach ($ri in $selectedItems) {
                $st = [string]$statusPre.json.items.$ri.status
                if ($st -eq 'PASS') {
                    Write-Host "INVALID_EVIDENCE: -Only rejects already PASS item $ri"
                    exit 3
                }
            }
        }
    }
    $statusNow = Invoke-StagedCli -Arguments @('aggregate', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--no-write', '--summary-only') -Quiet
    $worstExit = 0
    foreach ($it in $selectedItems) {
        if ($Resume -and -not $Only -and $statusNow.json -and $statusNow.json.items) {
            if ([string]$statusNow.json.items.$it.status -eq 'PASS') { continue }
        }
        $itExit = 0
        if ($it -eq 'D04') {
            $planRes = Invoke-StagedCli -Arguments @('d04-resume-plan', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--lock-root', $StagedLockRoot) -Quiet
            $planAction = if ($planRes.json) { [string]$planRes.json.action } else { 'BLOCKED_ENV' }
            if ($planAction -eq 'ALREADY_PASSED') { continue }
            if ($planAction -in @('RUN_A', 'RUN_B')) {
                if ($planAction -eq 'RUN_A') {
                    $ra = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs @('-Action', 'RunItem', '-BatchDir', $batch.Root, '-Item', 'D04', '-DeviceRole', 'A', '-Manifest', $Manifest, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome) -LogPath (Join-Path $batch.Root 'logs\runall-D04-A.log')
                    $itExit = $ra.exit_code
                }
                if ($itExit -eq 0) {
                    $rb = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs @('-Action', 'RunItem', '-BatchDir', $batch.Root, '-Item', 'D04', '-DeviceRole', 'B', '-Manifest', $Manifest, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome) -LogPath (Join-Path $batch.Root 'logs\runall-D04-B.log')
                    $itExit = $rb.exit_code
                }
            } elseif ($planAction -eq 'READY_TO_COMPLETE') {
                $rc = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs @('-Action', 'RunItem', '-BatchDir', $batch.Root, '-Item', 'D04', '-DeviceRole', 'B', '-Manifest', $Manifest) -LogPath (Join-Path $batch.Root 'logs\runall-D04-complete.log')
                $itExit = $rc.exit_code
            } elseif ($planAction -in @('INVALID_EVIDENCE', 'HALF_ARCHIVED', 'PART_FAILED')) {
                $closeStageId = if ($planRes.json) { [string]$planRes.json.stage_id } else { '' }
                $firstIssue = if ($planRes.json -and $planRes.json.issues -and @($planRes.json.issues).Count -gt 0) { @($planRes.json.issues)[0] } else { $null }
                $closeVerdict = 'INVALID_EVIDENCE'
                if ($planAction -eq 'PART_FAILED') {
                    $lvl = if ($firstIssue -and $firstIssue.level) { [string]$firstIssue.level } else { 'NEEDS_FIX' }
                    $closeVerdict = $(if ($lvl -in @('PASS', 'NEEDS_FIX', 'BLOCKED_ENV', 'INVALID_EVIDENCE', 'RESTORE_FAILED', 'SKIPPED')) { $lvl } else { 'NEEDS_FIX' })
                }
                $closeCode = if ($firstIssue -and $firstIssue.code) { [string]$firstIssue.code } else { $planAction }
                $closeMsg = if ($planRes.json -and $planRes.json.reason) { [string]$planRes.json.reason } else { $planAction }
                if ($closeStageId) {
                    [void](Invoke-StagedCli -Arguments @('close-attempt', '--batch-dir', $batch.Root, '--stage-id', $closeStageId, '--lifecycle-state', 'FAILED', '--verdict', $closeVerdict, '--code', $closeCode, '--message', $closeMsg) -Quiet)
                }
                if ($planAction -eq 'PART_FAILED' -and $closeVerdict -ne 'RESTORE_FAILED') {
                    $ra = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs @('-Action', 'RunItem', '-BatchDir', $batch.Root, '-Item', 'D04', '-DeviceRole', 'A', '-Manifest', $Manifest, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome) -LogPath (Join-Path $batch.Root 'logs\runall-D04-A.log')
                    $itExit = $ra.exit_code
                    if ($itExit -eq 0) {
                        $rb = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs @('-Action', 'RunItem', '-BatchDir', $batch.Root, '-Item', 'D04', '-DeviceRole', 'B', '-Manifest', $Manifest, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome) -LogPath (Join-Path $batch.Root 'logs\runall-D04-B.log')
                        $itExit = $rb.exit_code
                    }
                } else {
                    Write-Host ("D04 resume closed open attempt: action={0} stage={1} verdict={2} reason={3}" -f $planAction, $closeStageId, $closeVerdict, $closeMsg)
                    $itExit = $(if ($closeVerdict -eq 'RESTORE_FAILED') { 4 } elseif ($planAction -in @('INVALID_EVIDENCE', 'HALF_ARCHIVED')) { 3 } else { 2 })
                }
            } else {
                Write-Host ("D04 resume blocked by 9-level plan: action={0} reason={1}" -f $planAction, $(if ($planRes.json) { $planRes.json.reason } else { $planRes.text }))
                $itExit = $(if ($planAction -eq 'RESTORE_REQUIRED') { 4 } else { 2 })
            }
        } elseif ($it -eq 'D02' -and $batchExecMode -ne 'dual_online') {
            foreach ($ph in @('A1', 'B', 'A2')) {
                $rp = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs @('-Action', 'RunItem', '-BatchDir', $batch.Root, '-Item', 'D02', '-ChainPhase', $ph, '-Manifest', $Manifest, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome) -LogPath (Join-Path $batch.Root ("logs\runall-D02-" + $ph + '.log'))
                $itExit = $rp.exit_code
                if ($itExit -ne 0) { break }
            }
        } else {
            $riArgs = @('-Action', 'RunItem', '-BatchDir', $batch.Root, '-Item', $it, '-Manifest', $Manifest, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome)
            if ($AllowEmulatorB -and $batchExecMode -ne 'dual_online') { $riArgs += '-AllowEmulatorB' }
            if ($EndpointRoleB -and $batchExecMode -ne 'dual_online') { $riArgs += @('-EndpointRoleB', $EndpointRoleB) }
            $rr = Invoke-ScriptFile -ScriptPath $PSCommandPath -ScriptArgs $riArgs -LogPath (Join-Path $batch.Root ("logs\runall-" + $it + '.log'))
            $itExit = $rr.exit_code
        }
        if ($itExit -ne 0) {
            if ($itExit -gt $worstExit) { $worstExit = $itExit }
            if ($FailFast) { break }
        }
    }
    if ($Profile -eq 'DeviceFast') {
        $df = Invoke-StagedCli -Arguments @('device-fast-report', '--batch-dir', $batch.Root, '--manifest', $Manifest) -LogPath (Join-Path $batch.Root 'logs\device-fast-report.log')
        exit $df.exit_code
    }
    if ([string]$batch.Json.mode -eq 'Release') {
        $pre = Invoke-StagedCli -Arguments @('aggregate', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--no-write', '--summary-only') -Quiet
        if ($pre.exit_code -eq 0 -and $pre.json -and $pre.json.counts.items.passed -eq 46 -and @($pre.json.issues).Count -eq 0) {
            [void](Invoke-StagedCli -Arguments @('finalize', '--batch-dir', $batch.Root) -Quiet)
            $fin = Invoke-StagedCli -Arguments @('aggregate', '--batch-dir', $batch.Root, '--manifest', $Manifest) -LogPath (Join-Path $batch.Root 'logs\aggregate.log')
            exit $fin.exit_code
        }
    }
    $stFinal = Invoke-StagedCli -Arguments @('aggregate', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--no-write', '--summary-only')
    if ($worstExit -ne 0) { exit $worstExit }
    exit $stFinal.exit_code
}

# ---------------------------------------------------------------------------
# RunItem: one independently executed/archived item stage (or staged sub-run)
# ---------------------------------------------------------------------------
$batch = Get-BatchInfo
$batchExecMode = if ($batch.Json.execution_profile -and $batch.Json.execution_profile.execution_mode) { [string]$batch.Json.execution_profile.execution_mode } else { 'staged_single' }
$d02Mode = if ($batch.Json.execution_profile -and $batch.Json.execution_profile.d02_mode) { [string]$batch.Json.execution_profile.d02_mode } else { 'staged_chain' }
if ([string]::IsNullOrWhiteSpace($Item)) { Write-Host 'BLOCKED_ENV: RunItem requires exactly one -Item'; exit 2 }
if ($Item -notmatch '^(G\d{2}|S\d{2}|D\d{2}|R\d{2})$') { Write-Host 'BLOCKED_ENV: full-suite/multi-item execution is not supported; pass one Item'; exit 2 }
if ($Item -eq 'D04' -and -not $DeviceRole) { Write-Host 'BLOCKED_ENV: D04 requires -DeviceRole A or B (staged per-device execution)'; exit 2 }
if ($Item -eq 'D02' -and $d02Mode -ne 'dual_direct' -and -not $ChainPhase) { Write-Host 'BLOCKED_ENV: D02 requires -ChainPhase A1, B or A2 (staged A->B->A chain)'; exit 2 }
if ($Item -eq 'D02' -and $d02Mode -eq 'dual_direct' -and $ChainPhase) { Write-Host 'INVALID_EVIDENCE: dual_online D02 dual_direct rejects -ChainPhase'; exit 3 }
if ($batchExecMode -eq 'dual_online' -and $Item -match '^D' -and ($AllowEmulatorB -or $EndpointRoleB -eq 'emulator')) {
    Write-Host 'INVALID_EVIDENCE: dual_online batch forbids non-real emulator endpoints'
    exit 3
}
$commit = [string]$batch.Json.candidate.commit
$mode = [string]$batch.Json.mode
$branch = [string]$batch.Json.candidate.branch
$logsRoot = Join-Path $batch.Root 'logs'
[void](New-Item -ItemType Directory -Path $logsRoot -Force)

if ($Retest) { Write-Host 'INFO: retesting a failed/invalid item creates the next attempt in the same batch; PASS items are never retested' }
$stagePorts = @(Get-StagePorts -ItemId $Item)
foreach ($port in $stagePorts) {
    if (-not (Test-TcpPortFree -Port $port)) {
        Write-Host ("BLOCKED_ENV: stage port {0} is already in use; ports must be exclusive per staged item" -f $port)
        exit 2
    }
}
$beginArgs = @('begin', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--item', $Item)
$begin = Invoke-StagedCli -Arguments $beginArgs -LogPath (Join-Path $logsRoot ("begin-" + $Item + '.log'))
if ($begin.exit_code -ne 0 -or -not $begin.json -or -not $begin.json.stage_id) { exit $begin.exit_code }
$stageId = [string]$begin.json.stage_id
$stageDir = Join-Path $batch.Root ('stages\' + $stageId)
$evidenceDir = Join-Path $stageDir 'evidence'
$scratch = Join-Path $batch.Root ('scratch\' + $stageId)
[void](New-Item -ItemType Directory -Path $scratch -Force)
$startedAt = (Get-Date).ToString('o')
$itemExit = 0

function Save-StageMetaAndComplete {
    param($Meta)
    $metaPath = Join-Path $scratch ('meta-' + [guid]::NewGuid().ToString('N') + '.json')
    Write-SimGateJson -Path $metaPath -Object $Meta
    $complete = Invoke-StagedCli -Arguments @('complete', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--stage-id', $stageId, '--meta', $metaPath) -LogPath (Join-Path $logsRoot ("complete-" + $Item + '.log'))
    return $complete.exit_code
}

function Add-StagePartViaCli {
    param($PartObject)
    $partPath = Join-Path $scratch ('part-' + [guid]::NewGuid().ToString('N') + '.json')
    Write-SimGateJson -Path $partPath -Object $PartObject
    $res = Invoke-StagedCli -Arguments @('add-part', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--stage-id', $stageId, '--part-json', $partPath) -LogPath (Join-Path $logsRoot ("part-" + $Item + '.log'))
    return $res.exit_code
}

if ($Item.StartsWith('G')) {
    $clone = Join-Path $scratch 'src'
    [void](New-SimGateClone -RepoRoot $RepoRoot -Commit $commit -Destination $clone)
    $runDir = Join-Path $scratch 'l0'
    $reportDir = Join-Path $scratch 'l0report'
    $g = Invoke-ScriptFile -ScriptPath (Join-Path $RepoRoot 'scripts\run_pre_device_gates.ps1') -ScriptArgs @('-Gates', $Item, '-RuntimeDir', $runDir, '-ReportDir', $reportDir, '-RepoRoot', $clone) -LogPath (Join-Path $logsRoot ("l0-" + $Item + '.log'))
    $portsOk = Wait-PortsRecovered -Ports $stagePorts -TimeoutSec 20
    $report = Join-Path $reportDir 'pre-device-gates-report.json'
    if (Test-Path -LiteralPath $report) {
        [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
        Copy-Item -LiteralPath $report -Destination (Join-Path $evidenceDir 'pre-device-gates-report.json') -Force
    }
    $meta = [ordered]@{
        commit = $commit
        mode = $mode
        started_at = $startedAt
        completed_at = (Get-Date).ToString('o')
        tool_version = [string]$batch.Json.tool_version
        recovery = [ordered]@{ complete = $portsOk; pending = $(if ($portsOk) { @() } else { @('stage ports not released after item') }) }
    }
    $itemExit = Save-StageMetaAndComplete -Meta $meta
    if (-not $portsOk) { $itemExit = 4 }
    elseif ($g.exit_code -ne 0 -and $itemExit -eq 0) { $itemExit = $g.exit_code }
    exit $itemExit
}

if ($Item.StartsWith('S')) {
    $runDir = Join-Path $scratch 'l1'
    $l1 = Invoke-ScriptFile -ScriptPath (Join-Path $RepoRoot 'scripts\run_sim_pc.ps1') -ScriptArgs @('-Scenario', $Item, '-RuntimeDir', $runDir, '-Commit', $commit) -LogPath (Join-Path $logsRoot ("l1-" + $Item + '.log'))
    $portsOk = Wait-PortsRecovered -Ports $stagePorts -TimeoutSec 20
    $pcPath = Join-Path $runDir 'pc.json'
    $envelopePath = Join-Path $runDir 'pc-run.json'
    if (Test-Path -LiteralPath $pcPath) {
        [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
        $pc = Read-JsonFile $pcPath
        foreach ($story in @($pc.stories)) {
            if (-not $story) { continue }
            $sid = [string]$story.scenario
            $srcEvidence = [string]$story.evidence
            $destEvidence = Join-Path $evidenceDir $sid
            if ($srcEvidence -and (Test-Path -LiteralPath $srcEvidence)) {
                if (Test-Path -LiteralPath $destEvidence) { Remove-Item -LiteralPath $destEvidence -Recurse -Force }
                Copy-Item -LiteralPath $srcEvidence -Destination $destEvidence -Recurse -Force
            }
            $story.evidence = 'evidence/' + $sid
        }
        Write-SimGateJson -Path (Join-Path $evidenceDir 'pc.json') -Object $pc
        if (Test-Path -LiteralPath $envelopePath) {
            $envelopeObj = Read-JsonFile $envelopePath
            if ($envelopeObj) {
                $envelopeObj.report_path = 'evidence/pc.json'
                Write-SimGateJson -Path (Join-Path $evidenceDir 'pc-run.json') -Object $envelopeObj
            }
        }
    }
    $meta = [ordered]@{
        commit = $commit
        mode = $mode
        started_at = $startedAt
        completed_at = (Get-Date).ToString('o')
        tool_version = [string]$batch.Json.tool_version
        recovery = [ordered]@{ complete = $portsOk; pending = $(if ($portsOk) { @() } else { @('stage ports not released after item') }) }
    }
    $itemExit = Save-StageMetaAndComplete -Meta $meta
    if (-not $portsOk) { $itemExit = 4 }
    elseif ($l1.exit_code -ne 0 -and $itemExit -eq 0) { $itemExit = $l1.exit_code }
    exit $itemExit
}

if ($Item.StartsWith('D')) {
    $fixedTest = Get-FixedTestBuild -Batch $batch
    if ($null -eq $fixedTest) {
        $meta = [ordered]@{
            commit = $commit; mode = $mode; started_at = $startedAt; completed_at = (Get-Date).ToString('o')
            tool_version = [string]$batch.Json.tool_version
            blocked = 'fixed test build binding missing; run BuildBatch first'
            recovery = [ordered]@{ complete = $true; pending = @() }
        }
        [void](Save-StageMetaAndComplete -Meta $meta)
        Write-Host 'BLOCKED_ENV: fixed test build binding missing; run BuildBatch first'
        exit 2
    }
    $artifacts = $batch.Json.build.artifacts
    $apkSim = [string]$artifacts.sim_apk
    $apkLocation = [string]$artifacts.location_apk
    if (-not (Test-Path -LiteralPath $apkSim) -or -not (Test-Path -LiteralPath $apkLocation)) {
        $meta = [ordered]@{
            commit = $commit; mode = $mode; started_at = $startedAt; completed_at = (Get-Date).ToString('o')
            tool_version = [string]$batch.Json.tool_version
            blocked = 'fixed test APKs missing on disk'
            recovery = [ordered]@{ complete = $true; pending = @() }
        }
        [void](Save-StageMetaAndComplete -Meta $meta)
        Write-Host 'BLOCKED_ENV: fixed test APKs missing on disk'
        exit 2
    }
    $baseDeviceArgs = @('-Mode', $mode, '-Commit', $commit, '-JavaHome', $JavaHome, '-AndroidHome', $AndroidHome, '-ApkSim', $apkSim, '-ApkLocation', $apkLocation)
    $stagedDeviceArgs = $baseDeviceArgs + @('-BatchDir', $batch.Root, '-StageId', $stageId, '-LockRoot', $StagedLockRoot)
    $dualDeviceArgs = $baseDeviceArgs
    if ($AllowEmulatorB -or $EndpointRoleB -eq 'emulator') { $dualDeviceArgs += '-AllowEmulatorB' }
    if ($EndpointRoleB) { $dualDeviceArgs += @('-EndpointRoleB', $EndpointRoleB) }
    $dualDeviceArgs += @('-BatchDir', $batch.Root, '-StageId', $stageId, '-LockRoot', $StagedLockRoot)

    if ($Item -eq 'D04') {
        $manifestObjD04 = Read-JsonFile $Manifest
        $d04Duration = 120
        if ($manifestObjD04 -and $manifestObjD04.staged_acceptance -and $manifestObjD04.staged_acceptance.d04 -and $manifestObjD04.staged_acceptance.d04.duration_s) {
            $d04Duration = [int]$manifestObjD04.staged_acceptance.d04.duration_s
        }
        $planPre = Invoke-StagedCli -Arguments @('d04-resume-plan', '--batch-dir', $batch.Root, '--manifest', $Manifest, '--lock-root', $StagedLockRoot) -Quiet
        $planAct = if ($planPre.json) { [string]$planPre.json.action } else { '' }
        if ($planAct -in @('INVALID_EVIDENCE', 'HALF_ARCHIVED', 'PART_FAILED')) {
            $closeStageId = if ($planPre.json) { [string]$planPre.json.stage_id } else { '' }
            $firstIssue = if ($planPre.json -and $planPre.json.issues -and @($planPre.json.issues).Count -gt 0) { @($planPre.json.issues)[0] } else { $null }
            $closeVerdict = 'INVALID_EVIDENCE'
            if ($planAct -eq 'PART_FAILED') {
                $lvl = if ($firstIssue -and $firstIssue.level) { [string]$firstIssue.level } else { 'NEEDS_FIX' }
                $closeVerdict = $(if ($lvl -in @('PASS', 'NEEDS_FIX', 'BLOCKED_ENV', 'INVALID_EVIDENCE', 'RESTORE_FAILED', 'SKIPPED')) { $lvl } else { 'NEEDS_FIX' })
            }
            $closeCode = if ($firstIssue -and $firstIssue.code) { [string]$firstIssue.code } else { $planAct }
            $closeMsg = if ($planPre.json -and $planPre.json.reason) { [string]$planPre.json.reason } else { $planAct }
            if ($closeStageId) {
                [void](Invoke-StagedCli -Arguments @('close-attempt', '--batch-dir', $batch.Root, '--stage-id', $closeStageId, '--lifecycle-state', 'FAILED', '--verdict', $closeVerdict, '--code', $closeCode, '--message', $closeMsg) -Quiet)
            }
            Write-Host ("D04 closed open attempt per 9-level resume plan: action={0} stage={1} verdict={2} reason={3}" -f $planAct, $closeStageId, $closeVerdict, $closeMsg)
            exit $(if ($closeVerdict -eq 'RESTORE_FAILED') { 4 } elseif ($planAct -in @('INVALID_EVIDENCE', 'HALF_ARCHIVED')) { 3 } else { 1 })
        }
        if ($planAct -in @('BLOCKED_ENV', 'RESTORE_REQUIRED')) {
            Write-Host ("D04 blocked by 9-level resume plan: action={0} reason={1}" -f $planAct, $planPre.json.reason)
            exit $(if ($planAct -eq 'RESTORE_REQUIRED') { 4 } else { 2 })
        }
        $res = $null
        if ($planAct -ne 'READY_TO_COMPLETE') {
            $runDir = Join-Path $scratch ('device-' + $DeviceRole)
            $dargs = $stagedDeviceArgs + @('-Scenario', 'D04', '-RuntimeDir', $runDir, '-DeviceRole', $DeviceRole, '-D04DurationS', [string]$d04Duration)
            $res = Invoke-ScriptFile -ScriptPath (Join-Path $RepoRoot 'scripts\run_sim_device.ps1') -ScriptArgs $dargs -LogPath (Join-Path $logsRoot ("D04-" + $DeviceRole + '.log'))
            $portsOk = Wait-PortsRecovered -Ports $stagePorts -TimeoutSec 20
            $scenarioDir = Join-Path $runDir 'scenarios\D04'
            $deviceJson = Read-JsonFile (Join-Path $runDir 'device.json')
            $resultJson = Read-JsonFile (Join-Path $scenarioDir 'result.json')
            $files = [ordered]@{}
            $scenarioPrefix = $scenarioDir.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
            foreach ($path in @(Get-SceneEvidenceFiles -ScenarioDir $scenarioDir)) {
                $rel = $path.Substring($scenarioPrefix.Length).Replace('\', '/')
                $files[('evidence/device-' + $DeviceRole + '/' + $rel)] = $path
            }
            $deviceRunJsonPath = Join-Path $runDir 'device.json'
            if (Test-Path -LiteralPath $deviceRunJsonPath) {
                $files[('evidence/device-' + $DeviceRole + '/device-run.json')] = $deviceRunJsonPath
            }
            $endpoint = $null
            $endpoints = @(Get-DeviceEndpointsFromPreflight -Preflight $deviceJson.preflight)
            $endpoint = @($endpoints | Where-Object { $_.role -eq $DeviceRole })[0]
            $restoreOk = $portsOk
            $scenarioEntry = $null
            if ($deviceJson) {
                if ($deviceJson.restore_complete -eq $false) { $restoreOk = $false }
                $scenarioEntry = @($deviceJson.scenarios | Where-Object { $_.scenario -eq 'D04' })[0]
                if ($scenarioEntry -and $scenarioEntry.restore_ok -eq $false) { $restoreOk = $false }
            }
            if ($endpoint -and $endpoint.serial) {
                if (-not $restoreOk) {
                    [void](Invoke-StagedCli -Arguments @('batch-restore-pending', '--batch-dir', $batch.Root, '--serial', [string]$endpoint.serial, '--role', $DeviceRole, '--detail', 'D04 device restore failed') -Quiet)
                } else {
                    [void](Invoke-StagedCli -Arguments @('batch-restore-complete', '--batch-dir', $batch.Root, '--serial', [string]$endpoint.serial, '--role', $DeviceRole) -Quiet)
                }
            }
            $part = [ordered]@{
                id = $DeviceRole
                kind = 'device'
                role = $DeviceRole
                result = ('evidence/device-' + $DeviceRole + '/result.json')
                files = $files
                meta = [ordered]@{
                    started_at = $(if ($resultJson -and $resultJson.started_at) { [string]$resultJson.started_at } else { $startedAt })
                    ended_at = (Get-Date).ToString('o')
                    result_status = $(if ($resultJson -and $resultJson.status) { [string]$resultJson.status } else { '' })
                    restore_complete = $restoreOk
                    endpoint = $endpoint
                }
            }
            $partCode = Add-StagePartViaCli -PartObject $part
            if ($partCode -ne 0) { exit $partCode }
        }
        $stageJson = Read-JsonFile (Join-Path $stageDir 'stage.json')
        $doneRoles = @($stageJson.parts | Where-Object { $_.kind -eq 'device' } | ForEach-Object { $_.id })
        if ($doneRoles -contains 'A' -and $doneRoles -contains 'B') {
            # Assemble endpoints and recovery strictly from archived stage evidence (zero scratch dependency).
            $allEndpoints = @()
            foreach ($role in @('A', 'B')) {
                $archivedDj = Read-JsonFile (Join-Path $stageDir ('evidence\device-' + $role + '\device-run.json'))
                if ($archivedDj -and $archivedDj.preflight) {
                    $allEndpoints += @(Get-DeviceEndpointsFromPreflight -Preflight $archivedDj.preflight | Where-Object { $_.role -eq $role })
                } else {
                    $matchedEp = @($stageJson.parts | Where-Object { $_.id -eq $role })[0]
                    if ($matchedEp -and $matchedEp.meta -and $matchedEp.meta.endpoint) { $allEndpoints += $matchedEp.meta.endpoint }
                }
            }
            $recoveryDevices = @()
            foreach ($ep in $allEndpoints) {
                $partRestore = $true
                $matched = @($stageJson.parts | Where-Object { $_.id -eq $ep.role })[0]
                if ($matched -and $matched.meta -and $matched.meta.restore_complete -eq $false) { $partRestore = $false }
                $recoveryDevices += [ordered]@{ role = $ep.role; serial = $ep.serial; restore_complete = $partRestore }
            }
            $allRestoreOk = (@($recoveryDevices | Where-Object { $_.restore_complete -eq $false }).Count -eq 0)
            $meta = [ordered]@{
                commit = $commit; mode = $mode; started_at = $(if ($stageJson.started_at) { [string]$stageJson.started_at } else { $startedAt }); completed_at = (Get-Date).ToString('o')
                tool_version = [string]$batch.Json.tool_version
                build = [ordered]@{ candidate_commit = $commit; test_build = $fixedTest }
                device_endpoints = $allEndpoints
                recovery = [ordered]@{ complete = $allRestoreOk; pending = $(if ($allRestoreOk) { @() } else { @('device restore failed') }); devices = $recoveryDevices }
            }
            $itemExit = Save-StageMetaAndComplete -Meta $meta
            if ($res -and $res.exit_code -ne 0 -and $itemExit -eq 0) { $itemExit = $res.exit_code }
            exit $itemExit
        }
        Write-Host ("D04 {0} part archived; awaiting remaining device stage in same batch" -f $DeviceRole)
        if ($res -and $res.exit_code -ne 0) { exit $res.exit_code }
        exit 0
    }

    if ($Item -eq 'D02' -and $d02Mode -ne 'dual_direct') {
        $chainRoot = Join-Path $scratch 'chain'
        if ($ChainPhase -eq 'A1') {
            $dualRun = Join-Path $scratch 'dual'
            $dualArgs = $dualDeviceArgs + @('-Scenario', 'D02', '-RuntimeDir', $dualRun, '-RunId', ($stageId + '-D02'))
            $dualRes = Invoke-ScriptFile -ScriptPath (Join-Path $RepoRoot 'scripts\run_sim_device.ps1') -ScriptArgs $dualArgs -LogPath (Join-Path $logsRoot 'D02-dual.log')
            $dualPortsOk = Wait-PortsRecovered -Ports $stagePorts -TimeoutSec 20
            $dualScenario = Join-Path $dualRun 'scenarios\D02'
            if (Test-Path -LiteralPath (Join-Path $dualScenario 'result.json')) {
                [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
                Copy-Item -LiteralPath (Join-Path $dualScenario 'result.json') -Destination (Join-Path $evidenceDir 'result.json') -Force
            }
            $dualDeviceJson = Read-JsonFile (Join-Path $dualRun 'device.json')
            if ($dualDeviceJson) {
                Write-SimGateJson -Path (Join-Path $scratch 'dual-device.json') -Object $dualDeviceJson
                if (Test-Path -LiteralPath (Join-Path $dualRun 'device.json')) {
                    Copy-Item -LiteralPath (Join-Path $dualRun 'device.json') -Destination (Join-Path $evidenceDir 'dual-device.json') -Force
                }
            }
            if (-not $dualPortsOk) {
                Write-SimGateJson -Path (Join-Path $scratch 'dual-ports.json') -Object ([ordered]@{ ports_recovered = $false; at = (Get-Date).ToString('o') })
            }
            if ($dualRes.exit_code -ne 0) {
                $dualRestoreOk = [bool]($dualPortsOk -and (-not $dualDeviceJson -or $dualDeviceJson.restore_complete -ne $false))
                $dualMeta = [ordered]@{
                    commit = $commit; mode = $mode; started_at = $startedAt; completed_at = (Get-Date).ToString('o')
                    tool_version = [string]$batch.Json.tool_version
                    build = [ordered]@{ candidate_commit = $commit; test_build = $fixedTest }
                    device_endpoints = @(Get-DeviceEndpointsFromPreflight -Preflight $dualDeviceJson.preflight)
                    recovery = [ordered]@{ complete = $dualRestoreOk; pending = $(if ($dualRestoreOk) { @() } else { @('D02 dual run failed or ports not released') }) }
                }
                $closeExit = Save-StageMetaAndComplete -Meta $dualMeta
                Write-Host ("D02 dual run failed (exit={0}); aborting staged A1/B/A2 chain" -f $dualRes.exit_code)
                exit $(if ($dualRes.exit_code -ne 0) { $dualRes.exit_code } else { $closeExit })
            }
        }
        $phaseRole = if ($ChainPhase -eq 'B') { 'B' } else { 'A' }
        $phaseRun = Join-Path $scratch ('phase-' + $ChainPhase)
        $dargs = $stagedDeviceArgs + @('-Scenario', 'D02', '-RuntimeDir', $phaseRun, '-RunId', ($stageId + '-D02'), '-ChainPhase', $ChainPhase, '-ChainDir', $chainRoot, '-DeviceRole', $phaseRole)
        $res = Invoke-ScriptFile -ScriptPath (Join-Path $RepoRoot 'scripts\run_sim_device.ps1') -ScriptArgs $dargs -LogPath (Join-Path $logsRoot ("D02-" + $ChainPhase + '.log'))
        $portsOk = Wait-PortsRecovered -Ports $stagePorts -TimeoutSec 20
        $sharedScenario = Join-Path $chainRoot 'scenario'
        $resultPath = Join-Path $sharedScenario 'result.json'
        if (-not (Test-Path -LiteralPath $resultPath)) {
            $itemExit = 3
        } else {
            $result = Read-JsonFile $resultPath
            $inputDigest = ''
            $outputDigest = ''
            if ($result -and $result.details) {
                if ($result.details.input_state_digest) { $inputDigest = [string]$result.details.input_state_digest }
                if ($result.details.output_state_digest) { $outputDigest = [string]$result.details.output_state_digest }
            }
            $deviceJson = Read-JsonFile (Join-Path $phaseRun 'device.json')
            $phaseEndpoints = @(Get-DeviceEndpointsFromPreflight -Preflight $deviceJson.preflight)
            $phaseEndpoint = @($phaseEndpoints | Where-Object { $_.role -eq $phaseRole })[0]
            $phaseRestoreOk = $portsOk
            if (-not $deviceJson -or $deviceJson.restore_complete -eq $false) { $phaseRestoreOk = $false }
            $phaseScenarioEntry = $null
            if ($deviceJson) { $phaseScenarioEntry = @($deviceJson.scenarios | Where-Object { $_.scenario -eq 'D02' })[0] }
            if ($phaseScenarioEntry -and $phaseScenarioEntry.restore_ok -eq $false) { $phaseRestoreOk = $false }
            $relTarget = ('evidence/chain/' + $ChainPhase + '/result.json')
            $phaseFiles = [ordered]@{ $relTarget = $resultPath }
            $phaseDeviceJsonPath = Join-Path $phaseRun 'device.json'
            if (Test-Path -LiteralPath $phaseDeviceJsonPath) { $phaseFiles[('evidence/chain/' + $ChainPhase + '/device-run.json')] = $phaseDeviceJsonPath }
            $pendingPath = Join-Path $chainRoot 'pending-state.json'
            if (Test-Path -LiteralPath $pendingPath) { $phaseFiles[('evidence/chain/' + $ChainPhase + '/pending-state.json')] = $pendingPath }
            if ($ChainPhase -eq 'A1' -and (Test-Path -LiteralPath (Join-Path $chainRoot 'chain.json'))) {
                $chainMeta = Read-JsonFile (Join-Path $chainRoot 'chain.json')
                if ($chainMeta) {
                    $redacted = [ordered]@{}
                    foreach ($key in @('kind', 'chain_id', 'run_id', 'commit', 'mode', 'base_url', 'serial_a', 'serial_b', 'created_at')) {
                        if ($chainMeta.PSObject.Properties.Name -contains $key) { $redacted[$key] = $chainMeta.$key }
                    }
                    Write-SimGateJson -Path (Join-Path $evidenceDir 'chain-continuity.json') -Object $redacted
                }
            }
            $part = [ordered]@{
                id = $ChainPhase
                kind = 'phase'
                role = $phaseRole
                result = $relTarget
                files = $phaseFiles
                meta = [ordered]@{
                    chain_id = $(if ($result -and $result.chain_id) { [string]$result.chain_id } else { 'D02-A-B-A' })
                    input_state_digest = $inputDigest
                    output_state_digest = $outputDigest
                    endpoint = $phaseEndpoint
                    started_at = $startedAt
                    ended_at = (Get-Date).ToString('o')
                    restore_complete = $(if ($ChainPhase -eq 'A2') { $phaseRestoreOk } else { $portsOk })
                }
            }
            $partCode = Add-StagePartViaCli -PartObject $part
            if ($partCode -ne 0) { exit $partCode }
            if ($ChainPhase -eq 'A2') {
                $dualInfo = Read-JsonFile (Join-Path $scratch 'dual-device.json')
                $dualPortsBlocked = (Test-Path -LiteralPath (Join-Path $scratch 'dual-ports.json'))
                $snap = Get-D02RecoverySnapshot -ChainRoot $chainRoot -DualInfo $dualInfo -DualPortsBlocked $dualPortsBlocked
                $awaitPath = Join-Path $chainRoot 'awaiting-stage-close.json'
                if ($snap.all_restored) {
                    $stageJson = Read-JsonFile (Join-Path $stageDir 'stage.json')
                    $meta = [ordered]@{
                        commit = $commit; mode = $mode; started_at = $(if ($stageJson -and $stageJson.started_at) { [string]$stageJson.started_at } else { $startedAt }); completed_at = (Get-Date).ToString('o')
                        tool_version = [string]$batch.Json.tool_version
                        build = [ordered]@{ candidate_commit = $commit; test_build = $fixedTest }
                        device_endpoints = $snap.dual_endpoints
                        recovery = [ordered]@{ complete = $true; pending = @(); devices = $snap.recovery_devices }
                    }
                    $itemExit = Save-StageMetaAndComplete -Meta $meta
                } else {
                    Write-SimGateJson -Path $awaitPath -Object ([ordered]@{
                        kind = 'v2-d02-awaiting-restore'
                        stage_id = $stageId
                        pending_roles = $snap.chain_pending_roles
                        dual_restore_ok = $snap.dual_restore_ok
                        at = (Get-Date).ToString('o')
                    })
                    if (-not $phaseRestoreOk) {
                        $itemExit = 4
                        Write-Host ("RESTORE_FAILED: D02 A2 restore incomplete for active role {0}; pending chain roles: {1}" -f $phaseRole, ($snap.chain_pending_roles -join ','))
                    } else {
                        Write-Host ("D02 A2 completed; awaiting independent chain baseline restore via -Action RestoreChainRole -Item D02 -DeviceRole {0}" -f ($snap.chain_pending_roles -join ','))
                    }
                }
            }
        }
        if ($res.exit_code -ne 0 -and $itemExit -eq 0) { $itemExit = $res.exit_code }
        exit $itemExit
    }

    # D01/D03/D05/D06 single stage
    $runDir = Join-Path $scratch 'device'
    $singleArgs = $stagedDeviceArgs
    if ($Item -eq 'D01') {
        $singleArgs = $baseDeviceArgs
        if ($AllowEmulatorB -or $EndpointRoleB -eq 'emulator') { $singleArgs += '-AllowEmulatorB' }
        if ($EndpointRoleB) { $singleArgs += @('-EndpointRoleB', $EndpointRoleB) }
        $singleArgs += @('-BatchDir', $batch.Root, '-StageId', $stageId, '-LockRoot', $StagedLockRoot)
    } elseif ($DeviceRole -and $Item -in @('D03', 'D05', 'D06')) {
        $singleArgs += @('-DeviceRole', $DeviceRole)
    }
    $dargs = $singleArgs + @('-Scenario', $Item, '-RuntimeDir', $runDir)
    $res = Invoke-ScriptFile -ScriptPath (Join-Path $RepoRoot 'scripts\run_sim_device.ps1') -ScriptArgs $dargs -LogPath (Join-Path $logsRoot ($Item + '.log'))
    $portsOk = Wait-PortsRecovered -Ports $stagePorts -TimeoutSec 20
    $scenarioDir = Join-Path $runDir ('scenarios\' + $Item)
    $deviceJson = Read-JsonFile (Join-Path $runDir 'device.json')
    if (Test-Path -LiteralPath (Join-Path $scenarioDir 'result.json')) {
        [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
        Copy-Item -LiteralPath (Join-Path $scenarioDir 'result.json') -Destination (Join-Path $evidenceDir 'result.json') -Force
    }
    if (Test-Path -LiteralPath (Join-Path $runDir 'device.json')) {
        [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
        Copy-Item -LiteralPath (Join-Path $runDir 'device.json') -Destination (Join-Path $evidenceDir 'device-run.json') -Force
    }
    if (Test-Path -LiteralPath (Join-Path $scenarioDir 'cdp-forwards.json')) {
        [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
        Copy-Item -LiteralPath (Join-Path $scenarioDir 'cdp-forwards.json') -Destination (Join-Path $evidenceDir 'cdp-forwards.json') -Force
    }
    if ($Item -eq 'D02') {
        $d02BizPath = Join-Path $scenarioDir 'd02-direct-evidence.json'
        if (Test-Path -LiteralPath $d02BizPath) {
            [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
            Copy-Item -LiteralPath $d02BizPath -Destination (Join-Path $evidenceDir 'd02-direct-evidence.json') -Force
        }
        foreach ($rName in @('restore-A.json', 'restore-B.json')) {
            $rSrc = Join-Path $scenarioDir $rName
            if (Test-Path -LiteralPath $rSrc) {
                [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
                Copy-Item -LiteralPath $rSrc -Destination (Join-Path $evidenceDir $rName) -Force
            }
        }
    }
    $endpoints = @(Get-DeviceEndpointsFromPreflight -Preflight $deviceJson.preflight)
    $restoreOk = $portsOk
    if ($deviceJson -and $deviceJson.restore_complete -eq $false) { $restoreOk = $false }
    $scenarioEntry = $null
    if ($deviceJson) { $scenarioEntry = @($deviceJson.scenarios | Where-Object { $_.scenario -eq $Item })[0] }
    if ($scenarioEntry -and $scenarioEntry.restore_ok -eq $false) { $restoreOk = $false }
    foreach ($ep in $endpoints) {
        if (-not $ep -or -not $ep.serial) { continue }
        if (-not $restoreOk) {
            [void](Invoke-StagedCli -Arguments @('batch-restore-pending', '--batch-dir', $batch.Root, '--serial', [string]$ep.serial, '--role', [string]$ep.role, '--detail', ($Item + ' restore failed')) -Quiet)
        } else {
            [void](Invoke-StagedCli -Arguments @('batch-restore-complete', '--batch-dir', $batch.Root, '--serial', [string]$ep.serial, '--role', [string]$ep.role) -Quiet)
        }
    }
    $recoveryDevices = @($endpoints | ForEach-Object { [ordered]@{ role = $_.role; serial = $_.serial; restore_complete = $restoreOk } })
    $meta = [ordered]@{
        commit = $commit; mode = $mode; started_at = $startedAt; completed_at = (Get-Date).ToString('o')
        tool_version = [string]$batch.Json.tool_version
        build = [ordered]@{ candidate_commit = $commit; test_build = $fixedTest }
        device_endpoints = $endpoints
        recovery = [ordered]@{ complete = $restoreOk; pending = $(if ($restoreOk) { @() } else { @('device restore failed') }); devices = $recoveryDevices }
    }
    $itemExit = Save-StageMetaAndComplete -Meta $meta
    if ($res.exit_code -ne 0 -and $itemExit -eq 0) { $itemExit = $res.exit_code }
    exit $itemExit
}

if ($Item.StartsWith('R')) {
    $artifacts = $batch.Json.build.artifacts
    if ($batch.Json.build.status -ne 'fixed' -or -not $artifacts -or -not $artifacts.release_apk -or -not (Test-Path -LiteralPath ([string]$artifacts.release_apk))) {
        $meta = [ordered]@{
            commit = $commit; mode = $mode; started_at = $startedAt; completed_at = (Get-Date).ToString('o')
            tool_version = [string]$batch.Json.tool_version
            blocked = 'fixed release APK/signature build binding missing; run BuildBatch first'
            recovery = [ordered]@{ complete = $true; pending = @() }
        }
        [void](Save-StageMetaAndComplete -Meta $meta)
        Write-Host 'BLOCKED_ENV: fixed release APK/signature build binding missing; run BuildBatch first'
        exit 2
    }
    $clone = Join-Path $scratch 'src'
    [void](New-SimGateClone -RepoRoot $RepoRoot -Commit $commit -Destination $clone)
    [void](New-Item -ItemType Directory -Path $evidenceDir -Force)
    $stageApk = Join-Path $evidenceDir ($Item + '-app-release.apk')
    Copy-Item -LiteralPath ([string]$artifacts.release_apk) -Destination $stageApk -Force
    $auditOut = Join-Path $evidenceDir 'release-audit.json'
    $buildMetaSrc = [string]$artifacts.build_meta
    $gradleFile = Join-Path $clone 'client\android\app\build.gradle'
    $auditScript = Join-Path $RepoRoot 'scripts\sim-gate\release_audit.py'
    $audit = Invoke-CapturedCommand -FilePath $PythonExe -Arguments @('-B', $auditScript, '--apk', $stageApk, '--manifest', $Manifest, '--out', $auditOut, '--commit', $commit, '--branch', $branch, '--build-meta', $buildMetaSrc, '--build-gradle', $gradleFile) -WorkingDirectory $RepoRoot -LogPath (Join-Path $logsRoot ("release-audit-" + $Item + '.log'))
    $auditData = Read-JsonFile $auditOut
    $releaseMeta = $null
    if ($auditData) {
        $releaseMeta = [ordered]@{
            apk_sha256 = [string]$auditData.apk.sha256
            signature_verified = [bool]$auditData.signature.verified
            certificates_sha256 = @($auditData.signature.certificates_sha256)
            version_code = [string]$auditData.apk.version_code
            version_name = [string]$auditData.apk.version_name
            binding_digest = [string]$auditData.binding_digest
        }
    }
    $meta = [ordered]@{
        commit = $commit; mode = $mode; started_at = $startedAt; completed_at = (Get-Date).ToString('o')
        tool_version = [string]$batch.Json.tool_version
        build = [ordered]@{ candidate_commit = $commit; release = $releaseMeta }
        recovery = [ordered]@{ complete = $true; pending = @() }
    }
    $itemExit = Save-StageMetaAndComplete -Meta $meta
    if ($audit.exit_code -ne 0 -and $itemExit -eq 0) { $itemExit = $audit.exit_code }
    exit $itemExit
}

Write-Host "BLOCKED_ENV: unsupported item $Item"
exit 2
