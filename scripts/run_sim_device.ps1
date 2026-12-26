#requires -Version 5.1
<#
.SYNOPSIS
SIM-DEVICE orchestrator: clone the clean commit into an external runtime, build
the isolated simDebug + location feed APKs, run preflight, serve a fresh LAN
backend per scenario, execute D01-D06 on the two matched Xiaomi phones and
restore device state in finally.

Exit codes: 0 PASS, 1 NEEDS_FIX, 2 BLOCKED_ENV, 3 INVALID_EVIDENCE, 4 RESTORE_FAILED.
This is local simulation evidence; formal release still requires SIM-GATE.
#>
[CmdletBinding()]
param(
    [string]$Scenario = 'D01,D02,D03,D04,D05,D06',
    [ValidateSet('Quick', 'Release')]
    [string]$Mode = 'Quick',
    [string]$RuntimeDir = '',
    [string]$JavaHome = '',
    [string]$AndroidHome = '',
    [string]$Commit = '',
    [ValidateSet('', 'A', 'B')]
    [string]$DeviceRole = '',
    [ValidateSet('', 'A1', 'B', 'A2')]
    [string]$ChainPhase = '',
    [string]$ChainDir = '',
    [ValidateSet('', 'real', 'emulator')]
    [string]$EndpointRoleB = '',
    [switch]$AllowEmulatorB,
    [string]$ApkSim = '',
    [string]$ApkLocation = '',
    [string]$RunId = '',
    [string]$BatchDir = '',
    [string]$StageId = '',
    [string]$LockRoot = '',
    [switch]$RestoreOnly,
    [switch]$RestoreStage,
    [string]$BaselineDir = '',
    [string]$LeaseId = '',
    [int]$LeasePid = 0,
    [string]$LeaseStartTime = '',
    [int]$D04DurationS = 120,
    [string]$PythonExe = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if ($Commit) {
    if ($Commit -notmatch '^[0-9a-f]{40}$') {
        Write-Host 'BLOCKED_ENV: Commit must be a full 40-character SHA'
        exit 2
    }
    & git -C $root cat-file -e ($Commit + '^{commit}') 2>$null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "BLOCKED_ENV: commit not found in repository: $Commit"
        exit 2
    }
    $commit = $Commit
} else {
    if (git -C $root status --porcelain) {
        Write-Host 'BLOCKED_ENV: use a clean commit before running run_sim_device.ps1'
        exit 2
    }
    $commit = (git -C $root rev-parse HEAD).Trim()
}
if ([string]::IsNullOrWhiteSpace($RuntimeDir)) {
    $RuntimeDir = Join-Path $env:USERPROFILE ('.codex/tmp/orienteering-sim/device/' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
}
$run = [IO.Path]::GetFullPath($RuntimeDir)
if ($run.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $run)) {
    Write-Host 'BLOCKED_ENV: RuntimeDir must be a new directory outside the repository'
    exit 2
}
$ids = @($Scenario.Split(',') | ForEach-Object { $_.Trim().ToUpperInvariant() } | Where-Object { $_ })
$validIds = @('D01', 'D02', 'D03', 'D04', 'D05', 'D06')
foreach ($id in $ids) {
    if ($validIds -notcontains $id) {
        Write-Host "BLOCKED_ENV: invalid scenario $id"
        exit 2
    }
}
if (-not $ids.Count -or $ids.Count -ne @($ids | Select-Object -Unique).Count) {
    Write-Host 'BLOCKED_ENV: duplicate scenario selection'
    exit 2
}

New-Item -ItemType Directory -Path $run -Force | Out-Null
$src = Join-Path $run 'src'
$runId = $(if ($RunId) { $RunId } else { Split-Path -Leaf $run })
$chainMode = [bool]$ChainPhase
$chainRoot = ''
if ($RestoreStage) {
    if (-not $DeviceRole) { Write-Host 'BLOCKED_ENV: -RestoreStage requires -DeviceRole A or B'; exit 2 }
    if (-not $BatchDir -or -not $StageId) { Write-Host 'BLOCKED_ENV: -RestoreStage requires -BatchDir and -StageId'; exit 2 }
    if (-not $BaselineDir) { Write-Host 'BLOCKED_ENV: -RestoreStage requires -BaselineDir'; exit 2 }
    $baselineFull = [IO.Path]::GetFullPath($BaselineDir)
    if ($baselineFull.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
        Write-Host 'BLOCKED_ENV: BaselineDir must be outside the repository'
        exit 2
    }
} elseif ($RestoreOnly) {
    if (-not $DeviceRole) { Write-Host 'BLOCKED_ENV: -RestoreOnly requires -DeviceRole A or B'; exit 2 }
    if (-not $ChainDir) { Write-Host 'BLOCKED_ENV: -RestoreOnly requires -ChainDir'; exit 2 }
    $chainRoot = [IO.Path]::GetFullPath($ChainDir)
    if ($chainRoot.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
        Write-Host 'BLOCKED_ENV: ChainDir must be outside the repository'
        exit 2
    }
    $chainMode = $true
} elseif ($chainMode) {
    if (-not $ChainDir) {
        Write-Host 'BLOCKED_ENV: -ChainPhase requires -ChainDir'
        exit 2
    }
    if ($ChainPhase -in @('B', 'A2')) {
        if ($Scenario.Trim().ToUpperInvariant() -ne 'D02') { Write-Host 'BLOCKED_ENV: -ChainPhase is only supported for D02'; exit 2 }
    }
    $chainRoot = [IO.Path]::GetFullPath($ChainDir)
    if ($chainRoot.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
        Write-Host 'BLOCKED_ENV: ChainDir must be outside the repository'
        exit 2
    }
    if (-not (Test-Path -LiteralPath $chainRoot)) { New-Item -ItemType Directory -Path $chainRoot -Force | Out-Null }
}
if ($DeviceRole -and ($Scenario.Trim().ToUpperInvariant() -notin @('D03', 'D04', 'D05', 'D06')) -and -not $chainMode) {
    Write-Host 'BLOCKED_ENV: -DeviceRole single-device staged mode is only supported for staged D03/D04/D05/D06 or D02 chain phases'
    exit 2
}
$effectiveLeaseId = $(if ($LeaseId) { $LeaseId } else { [guid]::NewGuid().ToString('N') })
$selfPid = [int]$PID
$selfStartTime = (Get-Process -Id $selfPid).StartTime.ToUniversalTime().ToString('o')
$summary = [ordered]@{
    schema_version = 1
    run_id = $runId
    commit = $commit
    mode = $Mode
    kind = 'sim-device-run'
    release_eligible = $false
    generated_at = (Get-Date).ToString('o')
    completed_at = ''
    runtime_dir = $run
    stage_role = $DeviceRole
    chain_phase = $ChainPhase
    endpoint_role_b = $EndpointRoleB
    lease = [ordered]@{ lease_id = $effectiveLeaseId; pid = $selfPid; process_start_time = $selfStartTime }
    lan_health = @()
    build = $null
    scenarios = @()
    preflight = $null
    restore_complete = $true
    exit_code = 2
}
$overall = 2

function Restore-ChainDevice {
    param($Device, [string]$Phase)
    $result = Restore-SimPair $baselineDir @($Device) -PreserveOtherPending
    $summary.restore_complete = [bool]$result.targets_complete
    $summary['chain_manifest_complete'] = [bool]$result.complete
    $summary['chain_pending_roles'] = @($result.pending | ForEach-Object { $_.role } | Where-Object { $_ } | Select-Object -Unique)
    $states = [ordered]@{}
    foreach ($key in @('A','B')) {
        if ($key -in $summary.chain_pending_roles) { $states[$key] = 'pending_restore' }
        elseif (Test-Path -LiteralPath (Join-Path $baselineDir "state-$key.json")) { $states[$key] = 'complete' }
    }
    Write-SimJson (Join-Path $chainRoot 'pending-state.json') ([ordered]@{
        kind = 'v2-d02-pending'
        chain_phase = $Phase
        restored_role = $Device.Role
        device_restore = $states
        pending_roles = $summary.chain_pending_roles
        pending_resume = $false
        restore_complete = [bool]$result.complete
        updated_at = (Get-Date).ToString('o')
    })
    return $result
}

function Write-Summary {
    param([int]$ExitCode)
    $summary.exit_code = $ExitCode
    $summary.completed_at = (Get-Date).ToString('o')
    $json = $summary | ConvertTo-Json -Depth 14
    [IO.File]::WriteAllText((Join-Path $run 'device.json'), $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Resolve-ToolPath {
    param([string]$Explicit, [string]$EnvName, [string[]]$Candidates, [string]$Display)
    if ($Explicit -and (Test-Path -LiteralPath $Explicit)) { return $Explicit }
    $fromEnv = [Environment]::GetEnvironmentVariable($EnvName)
    if ($fromEnv -and (Test-Path -LiteralPath $fromEnv)) { return $fromEnv }
    foreach ($candidate in $Candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    throw "$Display not found"
}

function Wait-BackendHealth {
    param([string]$Url, [int]$TimeoutSec = 40)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -UseBasicParsing -Uri "$Url/health" -TimeoutSec 2
            if ($resp.StatusCode -eq 200) { return $true }
        } catch {}
        Start-Sleep -Milliseconds 350
    }
    return $false
}

function Start-SimBackend {
    param(
        [string]$Python,
        [string]$ServerDir,
        [string]$DataDir,
        [string]$DbPath,
        [string]$PublicBaseUrl,
        [string]$AdminPassword,
        [string]$AppSecretKey = '',
        [string]$LogPrefix
    )
    $effectiveSecretKey = if ($AppSecretKey) { $AppSecretKey } else { [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N') }
    $envMap = @{
        DATA_DIR = $DataDir
        DATABASE_URL = 'sqlite:///' + ($DbPath -replace '\\', '/')
        APP_SECRET_KEY = $effectiveSecretKey
        CORS_ORIGINS = '*'
        ADMIN_PASSWORD = $AdminPassword
        PUBLIC_BASE_URL = $PublicBaseUrl
        PYTHONUTF8 = '1'
        PYTHONDONTWRITEBYTECODE = '1'
    }
    foreach ($key in $envMap.Keys) { [Environment]::SetEnvironmentVariable($key, $envMap[$key], 'Process') }
    try {
        $migrate = Start-Process -FilePath $Python -ArgumentList @('-B', '-m', 'alembic', 'upgrade', 'head') -WorkingDirectory $ServerDir -NoNewWindow -Wait -PassThru -RedirectStandardOutput ($LogPrefix + '-alembic.log') -RedirectStandardError ($LogPrefix + '-alembic.err')
        if ($migrate.ExitCode -ne 0) { throw "alembic upgrade failed ($($migrate.ExitCode))" }
        $proc = Start-Process -FilePath $Python -ArgumentList @('-B', '-m', 'uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', '18663', '--no-access-log') -WorkingDirectory $ServerDir -NoNewWindow -PassThru -RedirectStandardOutput ($LogPrefix + '.log') -RedirectStandardError ($LogPrefix + '.err')
    } finally {
        foreach ($key in $envMap.Keys) { [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
    }
    return $proc
}

$journalDir = Join-Path $env:USERPROFILE '.codex/tmp/orienteering-sim/device'
$journal = Join-Path $journalDir 'pending-restore.json'
$locksDir = Join-Path $journalDir 'locks'
$leases = @()
$armed = $false
$stagedLockActive = $false
$stagedLockRoot = ''
$stagedBatchId = ''
$stagedScript = ''
$stagedLocks = @()
$chainPreserveState = $false
$phaseStarted = $false
$chainBaselineAttempted = $false
$chainId = ''
$python = ''
$baselineDir = $(if ($chainMode) { Join-Path $chainRoot 'baseline' } else { '' })
try {
    New-Item -ItemType Directory -Path $run -Force | Out-Null
    . (Join-Path $PSScriptRoot 'sim-device/restoration.ps1')
    [void][IO.Directory]::CreateDirectory($journalDir)
    [void][IO.Directory]::CreateDirectory($locksDir)
    $stagedLockActive = [bool]($BatchDir -and $StageId)
    $stagedScript = Join-Path $root 'scripts\sim-gate\staged.py'
    $stagedBatchId = ''
    $stagedKnownDevices = @{}
    $batchJsonPath = ''
    if ($BatchDir) {
        $batchJsonPath = Join-Path ([IO.Path]::GetFullPath($BatchDir)) 'batch.json'
        if (Test-Path -LiteralPath $batchJsonPath) {
            $batchMeta = Get-Content -LiteralPath $batchJsonPath -Encoding UTF8 -Raw | ConvertFrom-Json
            $stagedBatchId = [string]$batchMeta.batch_id
            foreach ($entry in @($batchMeta.devices)) {
                if ($entry -and $entry.role) { $stagedKnownDevices[[string]$entry.role] = $entry }
            }
        } elseif ($stagedLockActive) {
            throw "Staged lock requires batch.json: $batchJsonPath"
        }
    }
    do {
    if ($chainMode) {
        $leases += Open-SimChainLock $chainRoot 'phase.lock'
        $cursorPath = Join-Path $chainRoot 'phase.json'
        $cursor = $null
        if (Test-Path -LiteralPath $cursorPath) {
            $cursor = Get-Content -LiteralPath $cursorPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if (-not $cursor -or -not $cursor.lease_id -or $cursor.batch_id -ne $stagedBatchId -or $cursor.stage_id -ne $StageId -or $cursor.batch_dir -ne $BatchDir -or $cursor.lock_root -ne $LockRoot) {
                throw 'D02 chain ownership mismatch'
            }
        }
        if ($RestoreOnly) {
            $summary.restore_complete = $false
            $overall = 4
        } else {
            if ($Scenario -ne 'D02') { throw 'D02 chain requires D02 only' }
            $action = Get-SimChainAction $cursor $ChainPhase
            if ($cursor -and ($cursor.run_id -ne $runId -or $cursor.commit -ne $commit -or $cursor.mode -ne $Mode)) {
                throw 'D02 chain identity mismatch'
            }
            if ($action -eq 'replay') {
                Assert-SimBaseline $baselineDir $cursor A
                if ($ChainPhase -ne 'A1') { Assert-SimBaseline $baselineDir $cursor B }
                $prior = $cursor.receipts.$ChainPhase
                if (-not $prior -or (Get-SimFileSha256 $ApkSim) -ne $cursor.sim -or (Get-SimFileSha256 $ApkLocation) -ne $cursor.location) {
                    throw 'D02 repeat requires identical fixed artifacts and a successful receipt'
                }
                $summary = Get-Content -LiteralPath $prior -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($summary.exit_code -ne 0 -or $summary.run_id -ne $runId -or $summary.chain_phase -ne $ChainPhase) { throw 'Invalid phase receipt' }
                $overall = 0
                break
            }
        }
    }
    if ($RestoreStage) {
        $summary.restore_complete = $false
        $summary['restore_stage'] = $true
        $overall = 4
        $baselineFull = [IO.Path]::GetFullPath($BaselineDir)
        $statePath = Join-Path $baselineFull "state-$DeviceRole.json"
        if (-not (Test-Path -LiteralPath $statePath)) { throw "Stage restore baseline missing: $statePath" }
        $saved = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if (-not $saved.serial -or $saved.role -ne $DeviceRole) { throw 'Stage restore baseline identity mismatch' }
        $activeDevice = Get-SimRoleDevice -Role $DeviceRole -ExpectedSerial ([string]$saved.serial)
        if ([string]$activeDevice.EndpointType -ne 'real_device' -or $activeDevice.IsEmulator -eq $true) {
            throw "RestoreStage device $DeviceRole must be a real device"
        }
        $python = $PythonExe
        if (-not $python) {
            $cmdPy = Get-Command python -ErrorAction SilentlyContinue
            if ($cmdPy) { $python = $cmdPy.Source }
        }
        if (-not $python) { throw 'Python executable required for RestoreStage transaction' }
        $stagedLockRoot = if ($LockRoot) { [IO.Path]::GetFullPath($LockRoot) } else { Join-Path $journalDir 'staged-locks' }
        $safeRestoreSerial = ([string]$activeDevice.Serial) -replace '[^A-Za-z0-9_.-]', '_'
        $restoreOsLockPath = Join-Path $locksDir ("device-$safeRestoreSerial.lock")
        try {
            $leases += [IO.File]::Open($restoreOsLockPath, 'OpenOrCreate', 'ReadWrite', 'None')
        } catch {
            $overall = 2
            throw "Device $($activeDevice.Serial) is locked by another stage/batch ($restoreOsLockPath)"
        }
        $txBaseArgs = @(
            '-B', $stagedScript, 'restore-stage',
            '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)),
            '--manifest', (Join-Path $root 'scripts\sim-gate\manifest.json'),
            '--stage-id', $StageId,
            '--role', $DeviceRole,
            '--serial', [string]$activeDevice.Serial,
            '--baseline-dir', $baselineFull,
            '--lock-root', $stagedLockRoot,
            '--lease-id', $effectiveLeaseId
        )
        if ($LeasePid -gt 0) { $txBaseArgs += @('--pid', [string]$LeasePid) }
        if ($LeaseStartTime) { $txBaseArgs += @('--process-start-time', $LeaseStartTime) }
        $preTxArgs = $txBaseArgs + @('--prepare-only')
        $preOut = & $python @preTxArgs 2>&1
        $preCode = $LASTEXITCODE
        if ($preCode -ne 0) {
            $preMsg = ($preOut | Out-String).Trim()
            $summary['restore_stage_result'] = $preMsg
            $overall = $(if ($preCode -eq 2) { 2 } else { 4 })
            throw "RestoreStage preflight rejected before touching device: $preMsg"
        }
        $recovery = $null
        $restorePairError = ''
        try {
            $recovery = Restore-SimPair $baselineFull @($activeDevice) $journal -PreserveOtherPending
        } catch {
            $restorePairError = $_.Exception.Message
            $txFailArgs = @($txBaseArgs + @('--restore-failed', '--detail', ("RestoreStage exception for ${DeviceRole}: $restorePairError")))
            try {
                $txFailOut = & $python @txFailArgs 2>&1
                $summary['restore_stage_result'] = ($txFailOut | Out-String).Trim()
            } catch {
                $summary['restore_stage_audit_error'] = $_.Exception.Message
            }
            $summary.restore_complete = $false
            $summary['restore_error'] = $restorePairError
            $overall = 4
            throw
        }
        $txArgs = @($txBaseArgs)
        if (-not $recovery.targets_complete) { $txArgs += @('--restore-failed', '--detail', ('RestoreStage failed for ' + $DeviceRole)) }
        $txOut = & $python @txArgs 2>&1
        $txCode = $LASTEXITCODE
        $summary.restore_complete = [bool]($recovery.targets_complete -and $txCode -eq 0)
        $summary['restore_stage_result'] = ($txOut | Out-String).Trim()
        $overall = $(if ($summary.restore_complete) { 0 } else { 4 })
        Write-Host ("RESTORE_STAGE {0} stage={1} role={2}" -f $(if ($overall -eq 0) { 'PASS' } else { 'RESTORE_FAILED' }), $StageId, $DeviceRole)
        break
    }
    if (-not $chainMode) {
        if (Test-Path -LiteralPath $journal) {
            $overall = 4
            $summary.restore_complete = $false
            $previous = Get-Content -LiteralPath $journal -Encoding UTF8 -Raw | ConvertFrom-Json
            if (-not $previous.complete) {
                $existingEntries = @($previous.pending | Where-Object { $_ })
                if ($DeviceRole) {
                    $otherEntries = @($existingEntries | Where-Object {
                        $er = $(if ($_.PSObject.Properties.Name -contains 'role' -and $_.role) { [string]$_.role } else { [string]$_.Role })
                        $er -and ($er -ne $DeviceRole)
                    })
                    if ($otherEntries.Count -gt 0) {
                        $otherRoles = (@($otherEntries | ForEach-Object {
                            if ($_.PSObject.Properties.Name -contains 'role' -and $_.role) { [string]$_.role } else { [string]$_.Role }
                        }) | Select-Object -Unique) -join ','
                        throw "Pending restoration includes other device role(s) ($otherRoles); restore before single-device stage $DeviceRole"
                    }
                    $pendingRestorePair = @(Get-SimRoleDevice -Role $DeviceRole)
                } else {
                    $pendingRestorePair = @(Get-SimDevicePair)
                }
                $pendLeases = @()
                try {
                    foreach ($pendDev in @($pendingRestorePair | Where-Object { $_ -and $_.Serial })) {
                        $safePend = ([string]$pendDev.Serial) -replace '[^A-Za-z0-9_.-]', '_'
                        $pendLockPath = Join-Path $locksDir ("device-$safePend.lock")
                        try {
                            $pendLeases += [IO.File]::Open($pendLockPath, 'OpenOrCreate', 'ReadWrite', 'None')
                        } catch {
                            $overall = 2
                            throw "Device $($pendDev.Serial) is locked by another stage/batch ($pendLockPath)"
                        }
                    }
                    $recoveryOutDir = Join-Path $run 'pending-recovery'
                    $recovery = Restore-SimPair $previous.directory $pendingRestorePair $journal -PreserveOtherPending:([bool]$DeviceRole) -OutputDir $recoveryOutDir
                    if (-not $recovery.complete) {
                        $failDesc = (@($recovery.pending | ForEach-Object { "$($_.role)=$((@($_.items) -join ','))" }) -join '; ')
                        throw "Pending restoration failed ($failDesc)"
                    }
                } finally {
                    foreach ($pendLease in $pendLeases) { if ($pendLease) { $pendLease.Dispose() } }
                }
            }
            $summary.restore_complete = $true
            $overall = 2
        }
    }
    if ($RestoreOnly) {
        $chainId = if ($cursor) { $cursor.lease_id } else { 'D02-A-B-A' }
        $summary['restore_only'] = $true
        $summary['chain_manifest_complete'] = $false
        $summary['chain_pending_roles'] = @()
        $statePath = Join-Path $baselineDir "state-$DeviceRole.json"
        if (-not (Test-Path -LiteralPath $statePath)) { throw "D02 chain baseline state missing: $statePath" }
        $chainStatePath = Join-Path $chainRoot 'chain.json'
        $existingChain = $null
        if (Test-Path -LiteralPath $chainStatePath) {
            $existingChain = Get-Content -LiteralPath $chainStatePath -Encoding UTF8 -Raw | ConvertFrom-Json
        }
        $expectedSerial = ''
        if ($stagedKnownDevices.ContainsKey($DeviceRole)) { $expectedSerial = [string]$stagedKnownDevices[$DeviceRole].serial }
        if (-not $expectedSerial -and $existingChain) {
            $expectedSerial = $(if ($DeviceRole -eq 'A') { [string]$existingChain.serial_a } else { [string]$existingChain.serial_b })
        }
        $saved = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if (-not $saved.serial -or $saved.role -ne $DeviceRole -or ($expectedSerial -and $expectedSerial -ne $saved.serial)) {
            throw 'D02 restore baseline identity mismatch'
        }
        if ($cursor) {
            Assert-SimBaseline $baselineDir $cursor $DeviceRole
            $cursor.status = 'recovering'
            Write-SimJson $cursorPath $cursor
        }
        $activeDevice = Get-SimRoleDevice -Role $DeviceRole -ExpectedSerial $saved.serial
        if ([string]$activeDevice.EndpointType -ne 'real_device' -or $activeDevice.IsEmulator -eq $true) {
            throw "Restore-only staged device $DeviceRole must be a real device"
        }
        $safe = ([string]$activeDevice.Serial) -replace '[^A-Za-z0-9_.-]', '_'
        $lockPath = Join-Path $locksDir ("device-$safe.lock")
        try {
            $leases += [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
        } catch {
            $overall = 2
            throw "Device $($activeDevice.Serial) is locked by another stage/batch ($lockPath)"
        }
        $python = $PythonExe
        if (-not $python) {
            $cmdPy = Get-Command python -ErrorAction SilentlyContinue
            if ($cmdPy) { $python = $cmdPy.Source }
        }
        $stagedLockRoot = if ($LockRoot) { [IO.Path]::GetFullPath($LockRoot) } else { Join-Path $journalDir 'staged-locks' }
        if ($stagedLockActive) {
            if (-not $python) { throw 'Python executable required for staged restore-only lock updates' }
            if (-not (Test-Path -LiteralPath $stagedLockRoot)) { [void](New-Item -ItemType Directory -Path $stagedLockRoot -Force) }
            $lockArgs = @('-B', $stagedScript, 'lock-acquire', '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)), '--role', $DeviceRole, '--serial', [string]$activeDevice.Serial, '--endpoint-type', 'real_device', '--stage-id', $StageId, '--lock-root', $stagedLockRoot, '--chain-id', $chainId, '--restore-only')
            $lockOut = & $python @lockArgs 2>&1
            if ($LASTEXITCODE -ne 0) { throw ("Staged device lock refused for ${DeviceRole}/$($activeDevice.Serial): " + (($lockOut | Out-String).Trim())) }
            $stagedLocks += [pscustomobject]@{ role = $DeviceRole; serial = [string]$activeDevice.Serial; endpoint_type = 'real_device' }
        }
        $recovery = Restore-ChainDevice $activeDevice 'restore-only'
        $pendingRoles = $summary.chain_pending_roles
        $summary.preflight = [ordered]@{
            devices = @([ordered]@{
                role = $DeviceRole
                serial = [string]$activeDevice.Serial
                model = [string]$activeDevice.Model
                android_release = [string]$activeDevice.AndroidRelease
                sdk = [string]$activeDevice.Sdk
                endpoint_type = 'real_device'
                is_emulator = $false
                hardware_markers = $activeDevice.HardwareMarkers
            })
        }
        $overall = $(if ($recovery.targets_complete) { 0 } else { 4 })
        Write-Host ("RESTORE_ONLY {0} role={1} target_ok={2} manifest_complete={3} pending={4}" -f $(if ($overall -eq 0) { 'PASS' } else { 'RESTORE_FAILED' }), $DeviceRole, $recovery.targets_complete, $recovery.complete, ($pendingRoles -join ','))
        break
    }
    & git clone --quiet --local --no-hardlinks --no-checkout $root $src
    if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
    & git -C $src checkout --detach --quiet $commit
    if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
    $head = (& git -C $src rev-parse HEAD).Trim()
    if ($head -ne $commit) { throw "clone HEAD mismatch: $head != $commit" }

    $env:JAVA_HOME = Resolve-ToolPath -Explicit $JavaHome -EnvName 'JAVA_HOME' -Candidates @('C:/Users/Administrator/.jdks/ms-21.0.10') -Display 'JAVA_HOME'
    $androidRoot = Resolve-ToolPath -Explicit $AndroidHome -EnvName 'ANDROID_HOME' -Candidates @((Join-Path $env:LOCALAPPDATA 'Android\Sdk')) -Display 'ANDROID_HOME'
    $env:ANDROID_HOME = $androidRoot
    $env:ANDROID_SDK_ROOT = $androidRoot

    $serverDir = Join-Path $src 'server'
    $clientDir = Join-Path $src 'client'
    $androidDir = Join-Path $clientDir 'android'
    $buildLog = Join-Path $run 'build.log'
    function Invoke-Step {
        param([string]$File, [string[]]$Arguments, [string]$WorkDir)
        $resolved = $File
        if (-not (Test-Path -LiteralPath $File)) {
            $cmd = $null
            foreach ($candidate in @(($File + '.cmd'), ($File + '.exe'), $File)) {
                $found = Get-Command $candidate -ErrorAction SilentlyContinue
                if ($found -and $found.Source -and ($found.Source -notlike '*.ps1')) { $cmd = $found; break }
            }
            if (-not $cmd) { $cmd = Get-Command $File -ErrorAction SilentlyContinue }
            if ($cmd) { $resolved = $cmd.Source }
        }
        $argString = (($Arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' ')
        $p = Start-Process -FilePath $resolved -ArgumentList $argString -WorkingDirectory $WorkDir -NoNewWindow -PassThru -RedirectStandardOutput ($buildLog + '.out') -RedirectStandardError ($buildLog + '.err')
        # PS 5.1: without -Wait the Process object only caches ExitCode when its handle is read before exit.
        $null = $p.Handle
        $p.WaitForExit()
        $out = ''
        if (Test-Path ($buildLog + '.out')) { $out += [IO.File]::ReadAllText($buildLog + '.out') }
        if (Test-Path ($buildLog + '.err')) { $out += [IO.File]::ReadAllText($buildLog + '.err') }
        [IO.File]::AppendAllText($buildLog, "`n===== $resolved $argString (exit $($p.ExitCode)) =====`n$out", (New-Object System.Text.UTF8Encoding($false)))
        if ($p.ExitCode -ne 0) { throw "Command failed ($($p.ExitCode)): $resolved $argString" }
    }

    Invoke-Step -File 'uv' -Arguments @('sync', '--directory', $serverDir, '--frozen') -WorkDir $src
    Invoke-Step -File 'pnpm' -Arguments @('--dir', $clientDir, 'install', '--frozen-lockfile', '--prefer-offline') -WorkDir $src
    $usingFixedApks = [bool]($ApkSim -and $ApkLocation -and (Test-Path -LiteralPath $ApkSim) -and (Test-Path -LiteralPath $ApkLocation))
    if ($usingFixedApks) {
        $apkSim = [IO.Path]::GetFullPath($ApkSim)
        $apkLocation = [IO.Path]::GetFullPath($ApkLocation)
    } else {
        Invoke-Step -File 'pnpm' -Arguments @('--dir', $clientDir, 'run', 'build:mobile') -WorkDir $src
        Invoke-Step -File 'pnpm' -Arguments @('--dir', $clientDir, 'exec', 'cap', 'sync', 'android') -WorkDir $src
        $gradlew = Join-Path $androidDir 'gradlew.bat'
        Invoke-Step -File $gradlew -Arguments @('assembleSimDebug', 'assembleSimDebugAndroidTest', '--offline') -WorkDir $androidDir
        Invoke-Step -File $gradlew -Arguments @('-p', (Join-Path $src 'tools\sim-location'), 'assembleDebug', '--offline') -WorkDir $androidDir
        $apkSim = Join-Path $androidDir 'app\build\outputs\apk\simDebug\app-simDebug.apk'
        $apkLocation = Join-Path $src 'tools\sim-location\app\build\outputs\apk\debug\app-debug.apk'
    }
    if (-not (Test-Path $apkSim) -or -not (Test-Path $apkLocation)) { throw 'Built APKs not found' }
    $actualSimSha = (Get-SimFileSha256 -Path $apkSim).ToLowerInvariant()
    $actualLocSha = (Get-SimFileSha256 -Path $apkLocation).ToLowerInvariant()
    $verifiedAgainstBatch = $false
    $bindingSource = ''
    if ($usingFixedApks -and $BatchDir) {
        $batchBindPath = Join-Path ([IO.Path]::GetFullPath($BatchDir)) 'batch.json'
        if (Test-Path -LiteralPath $batchBindPath) {
            $batchBind = Get-Content -LiteralPath $batchBindPath -Encoding UTF8 -Raw | ConvertFrom-Json
            if ($batchBind.candidate -and $batchBind.candidate.commit -and ([string]$batchBind.candidate.commit -ne $commit)) {
                throw "Fixed APK batch candidate mismatch: batch=$($batchBind.candidate.commit) != run=$commit"
            }
            if ($batchBind.build -and $batchBind.build.status -eq 'fixed' -and $batchBind.build.test_build) {
                $expSim = ([string]$batchBind.build.test_build.sim_debug_apk_sha256).ToLowerInvariant()
                $expLoc = ([string]$batchBind.build.test_build.location_apk_sha256).ToLowerInvariant()
                if (-not $expSim -or -not $expLoc -or $actualSimSha -ne $expSim -or $actualLocSha -ne $expLoc) {
                    throw "Fixed APK SHA-256 mismatch against batch binding: sim=$actualSimSha(exp $expSim) loc=$actualLocSha(exp $expLoc)"
                }
                $verifiedAgainstBatch = $true
                $bindingSource = $batchBindPath
            }
        }
    }
    $summary.build = [ordered]@{
        source = $(if ($usingFixedApks) { 'fixed_binding' } else { 'built_from_commit' })
        sim_debug_apk_sha256 = $actualSimSha
        location_apk_sha256 = $actualLocSha
        commit = $commit
        verified_against_batch = $verifiedAgainstBatch
        binding_source = $bindingSource
    }
    $python = Join-Path $serverDir '.venv\Scripts\python.exe'

    # Staged metadata: persistent device identity registry, chain state lookup, single-role mode.
    $stagedScript = Join-Path $src 'scripts\sim-gate\staged.py'
    if ($chainMode) {
        if ($cursor) {
            if ($cursor.sim -ne $actualSimSha -or $cursor.location -ne $actualLocSha) {
                throw 'D02 APK changed'
            }
            Assert-SimBaseline $baselineDir $cursor A
            if ($ChainPhase -eq 'A2') { Assert-SimBaseline $baselineDir $cursor B }
        } else {
            if (Test-Path -LiteralPath $baselineDir) { throw 'D02 existing baseline requires recovery' }
            $cursor = [pscustomobject]@{
                run_id = $runId; commit = $commit; mode = $Mode; batch_id = $stagedBatchId
                batch_dir = $BatchDir; stage_id = $StageId; lock_root = $LockRoot
                sim = $actualSimSha; location = $actualLocSha; baselines = [pscustomobject]@{}
                lease_id = [guid]::NewGuid().ToString('N')
                receipts = [pscustomobject]@{}; phase = ''; status = ''
            }
        }
    }
    $stagedSingleRole = ''
    if ($chainMode) { $stagedSingleRole = if ($ChainPhase -eq 'B') { 'B' } else { 'A' } }
    elseif ($DeviceRole) { $stagedSingleRole = $DeviceRole }
    if ($chainMode) { $chainId = $cursor.lease_id }
    $chainStatePath = $(if ($chainMode) { Join-Path $chainRoot 'chain.json' } else { '' })
    $existingChain = $null
    if ($chainMode -and (Test-Path -LiteralPath $chainStatePath)) {
        try { $existingChain = Get-Content -LiteralPath $chainStatePath -Encoding UTF8 -Raw | ConvertFrom-Json } catch { throw "D02 chain state unreadable: $chainStatePath" }
    }

    # Preflight: match devices (real pair, or real A + marked non-real emulator B when allowed),
    # install/verify APKs, grant & re-verify permissions. Staged single-role phases (D04 A|B,
    # D02 A1|B|A2) only connect the active role; the other role must match the persisted batch
    # identity and never the same serial.
    $preflightDir = Join-Path $run 'preflight'
    $discoveredDevices = @()
    if ($stagedSingleRole) {
        $role = $stagedSingleRole
        if (($role -eq 'B') -and ($EndpointRoleB -eq 'emulator')) { throw 'Single-role staged device B must be a real device' }
        $expectedSerial = ''
        if ($stagedKnownDevices.ContainsKey($role)) { $expectedSerial = [string]$stagedKnownDevices[$role].serial }
        if (-not $expectedSerial -and $existingChain) {
            $expectedSerial = $(if ($role -eq 'A') { [string]$existingChain.serial_a } else { [string]$existingChain.serial_b })
        }
        $activeDevice = Get-SimRoleDevice -Role $role -ExpectedSerial $expectedSerial
        if ([string]$activeDevice.EndpointType -ne 'real_device' -or $activeDevice.IsEmulator -eq $true) { throw "Single-role staged device $role must be a real device" }
        $discoveredDevices = @($activeDevice)
        $otherRole = $(if ($role -eq 'A') { 'B' } else { 'A' })
        $otherSerial = ''
        $otherModel = ''
        $otherRelease = ''
        $otherSdk = ''
        $otherType = 'real_device'
        $otherEmu = $false
        if ($stagedKnownDevices.ContainsKey($otherRole)) {
            $known = $stagedKnownDevices[$otherRole]
            $otherSerial = [string]$known.serial
            $otherModel = [string]$known.model
            $otherRelease = [string]$known.android_release
            $otherSdk = [string]$known.sdk
            if ($known.endpoint_type) { $otherType = [string]$known.endpoint_type }
            if ($known.is_emulator -eq $true) { $otherEmu = $true }
        }
        if (-not $otherSerial -and $existingChain) {
            $otherSerial = $(if ($otherRole -eq 'A') { [string]$existingChain.serial_a } else { [string]$existingChain.serial_b })
        }
        if ($otherSerial -and ($otherSerial -eq [string]$activeDevice.Serial)) {
            throw "Device identity mismatch: role $role and role $otherRole share serial $otherSerial"
        }
        $otherSpec = $script:SimDeviceSpecs | Where-Object { $_.Role -eq $otherRole } | Select-Object -First 1
        $otherEntry = [pscustomobject]@{
            Serial = $otherSerial
            Role = $otherRole
            Label = $(if ($otherSpec -and $otherSpec.Label) { [string]$otherSpec.Label } else { "role $otherRole" })
            Model = $otherModel
            Product = ''
            AndroidRelease = $otherRelease
            Sdk = $otherSdk
            BootId = ''
            EndpointType = $otherType
            IsEmulator = $otherEmu
            HardwareMarkers = @{}
            Persisted = $true
        }
        $pair = if ($role -eq 'A') { @($activeDevice, $otherEntry) } else { @($otherEntry, $activeDevice) }
    } else {
        $pair = @(Get-SimDevicePair -AllowEmulatorB:($AllowEmulatorB -and -not $chainMode) -EndpointRoleB $EndpointRoleB)
        $discoveredDevices = @($pair)
    }
    if ($stagedLockActive) {
        foreach ($dev in $discoveredDevices) {
            if (-not $dev -or -not $dev.Serial) { continue }
            if ([string]$dev.EndpointType -ne 'real_device' -or $dev.IsEmulator -eq $true) { continue }
            $regArgs = @('-B', $stagedScript, 'register-device', '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)), '--role', [string]$dev.Role, '--serial', [string]$dev.Serial, '--endpoint-type', 'real_device', '--model', ([string]$dev.Model), '--android-release', ([string]$dev.AndroidRelease), '--sdk', ([string]$dev.Sdk), '--is-emulator', 'false')
            $regOut = & $python @regArgs 2>&1
            if ($LASTEXITCODE -ne 0) { throw ("Device identity rejected: " + (($regOut | Out-String).Trim())) }
        }
    }
    $activeRoles = @('A', 'B')
    if ($stagedSingleRole) { $activeRoles = @($stagedSingleRole) }

    # Per-device locks: acquire before touching any active device (state snapshot, preflight,
    # APK install). Standard staged runs also own the batch-local lock record in the shared
    # staged lock root so locks and pending restoration are auditable across stages/batches.
    foreach ($role in $activeRoles) {
        $lockSerial = [string](@($pair | Where-Object { $_.Role -eq $role })[0].Serial)
        if (-not $lockSerial) { throw "Missing device serial for active role $role" }
        $safe = $lockSerial -replace '[^A-Za-z0-9_.-]', '_'
        $lockPath = Join-Path $locksDir ("device-$safe.lock")
        try {
            $lease = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
            $leases += $lease
        } catch {
            $overall = 2
            throw "Device $lockSerial is locked by another stage/batch ($lockPath)"
        }
    }
    # Shared pending-restoration block: any active device left pending by an earlier staged chain
    # phase (or failed restore) is refused unless this is the same batch continuing the same chain.
    $pendingRestoreRoots = @()
    if ($LockRoot) { $pendingRestoreRoots += [IO.Path]::GetFullPath($LockRoot) }
    $pendingRestoreRoots += (Join-Path $journalDir 'staged-locks')
    $pendingRestoreRoots = @($pendingRestoreRoots | Select-Object -Unique)
    foreach ($role in $activeRoles) {
        $phone = @($pair | Where-Object { $_.Role -eq $role })[0]
        if (-not $phone -or -not $phone.Serial) { continue }
        $safeSerial = ([string]$phone.Serial) -replace '[^A-Za-z0-9_.-]', '_'
        foreach ($pendRoot in $pendingRestoreRoots) {
            $restoreFile = Join-Path $pendRoot ("restore-$safeSerial.json")
            if (-not (Test-Path -LiteralPath $restoreFile)) { continue }
            $restoreRec = $null
            try { $restoreRec = Get-Content -LiteralPath $restoreFile -Encoding UTF8 -Raw | ConvertFrom-Json } catch { throw "Pending restore journal unreadable for $($phone.Serial): $restoreFile" }
            if ($restoreRec.pending_restore -eq $true) {
                $continuation = ($stagedLockActive -and $ChainPhase -eq 'A2' -and $restoreRec.pending_resume -eq $true -and ([string]$restoreRec.batch_id -eq $stagedBatchId) -and ([string]$restoreRec.chain_id -eq $chainId))
                if (-not $continuation) {
                    throw "Device $($phone.Serial) has pending restoration from batch $($restoreRec.batch_id); restore before reuse"
                }
            }
        }
    }
    $stagedLockRoot = ''
    $stagedLocks = @()
    if ($stagedLockActive) {
        $stagedLockRoot = if ($LockRoot) { [IO.Path]::GetFullPath($LockRoot) } else { Join-Path $journalDir 'staged-locks' }
        if (-not (Test-Path -LiteralPath $stagedLockRoot)) { [void](New-Item -ItemType Directory -Path $stagedLockRoot -Force) }
        foreach ($role in $activeRoles) {
            $phone = @($pair | Where-Object { $_.Role -eq $role })[0]
            $endpointType = $(if ($phone.EndpointType) { [string]$phone.EndpointType } else { 'real_device' })
            $lockArgs = @('-B', $stagedScript, 'lock-acquire', '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)), '--role', $role, '--serial', [string]$phone.Serial, '--endpoint-type', $endpointType, '--stage-id', $StageId, '--lock-root', $stagedLockRoot, '--lease-id', $effectiveLeaseId, '--pid', [string]$selfPid, '--process-start-time', $selfStartTime)
            if ($chainId) { $lockArgs += @('--chain-id', $chainId) }
            $lockOut = & $python @lockArgs 2>&1
            if ($LASTEXITCODE -ne 0) { throw ("Staged device lock refused for ${role}/${($phone.Serial)}: " + (($lockOut | Out-String).Trim())) }
            # Re-verify device identity and read-only ro.serialno after acquiring the lock.
            $recheck = Get-SimRoleDevice -Role $role -ExpectedSerial ([string]$phone.Serial)
            $recheckRo = $(if ($recheck.PSObject.Properties.Name -contains 'HardwareSerial') { [string]$recheck.HardwareSerial } else { '' })
            $stagedLocks += [pscustomobject]@{ role = $role; serial = [string]$phone.Serial; ro_serialno = $recheckRo; endpoint_type = $endpointType }
        }
    }

    if ($chainMode) {
        if (-not (Test-Path -LiteralPath $baselineDir)) { New-Item -ItemType Directory -Path $baselineDir -Force | Out-Null }
        $phone = $activeDevice
        if ($ChainPhase -eq 'A2') { $summary.restore_complete = $false }
        $manifestPath = Join-Path $baselineDir 'restore-manifest.json'
        $pending = @()
        if ($ChainPhase -ne 'A1') {
            $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $pending = @($manifest.pending)
            foreach ($key in $cursor.baselines.PSObject.Properties.Name) {
                $original = Get-Content -LiteralPath (Join-Path $baselineDir "state-$key.json") -Raw -Encoding UTF8 | ConvertFrom-Json
                if (-not ($pending | Where-Object { $_.role -eq $key -and $_.serial -eq $original.serial })) {
                    throw "D02 pending baseline missing for $key"
                }
            }
        }
        if ($ChainPhase -ne 'A2') {
            $statePath = Join-Path $baselineDir "state-$stagedSingleRole.json"
            if (Test-Path -LiteralPath $statePath) { throw 'D02 cannot overwrite original baseline' }
            [void](Save-SimDeviceState $phone.Serial $phone.Role $statePath)
            $cursor.baselines | Add-Member -NotePropertyName $stagedSingleRole -NotePropertyValue (Get-SimFileSha256 $statePath)
            $pending += [ordered]@{ role = $phone.Role; serial = $phone.Serial }
            Write-SimJson $manifestPath ([ordered]@{ kind = 'restore-manifest'; directory = $baselineDir; complete = $false; pending = $pending })
        }
        $cursor.phase = $ChainPhase
        $cursor.status = 'running'
        Write-SimJson $cursorPath $cursor
        $phaseStarted = $true
        if ($ChainPhase -in @('A1', 'B')) {
            $chainPreserveState = $true
            if ($stagedLockActive) {
                foreach ($lockInfo in $stagedLocks) {
                    $pendArgs = @('-B', $stagedScript, 'restore-pending', '--lock-root', $stagedLockRoot, '--serial', $lockInfo.serial, '--batch-id', $stagedBatchId, '--stage-id', $StageId, '--detail', 'D02 chain phase deferred apply', '--pending-resume', '--chain-id', $chainId)
                    $pendOut = & $python @pendArgs 2>&1
                    if ($LASTEXITCODE -ne 0) { throw ("Unable to persist deferred restore state: " + (($pendOut | Out-String).Trim())) }
                    $batchPendArgs = @('-B', $stagedScript, 'batch-restore-pending', '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)), '--serial', $lockInfo.serial, '--role', $lockInfo.role, '--detail', 'D02 chain phase deferred apply')
                    $batchPendOut = & $python @batchPendArgs 2>&1
                    if ($LASTEXITCODE -ne 0) { throw ("Unable to persist batch deferred restore state: " + (($batchPendOut | Out-String).Trim())) }
                }
            }
        }
    } else {
        foreach ($role in $activeRoles) {
            $phone = @($pair | Where-Object { $_.Role -eq $role })[0]
            [void](Save-SimDeviceState $phone.Serial $phone.Role (Join-Path $run "state-$($phone.Role).json"))
        }
        $statePair = @($pair | Where-Object { $activeRoles -contains $_.Role })
        $initial = @{ kind = 'restore-manifest'; directory = $run; complete = $false; pending = @($statePair | Select-Object Role,Serial) }
        Write-SimJson (Join-Path $run 'restore-manifest.json') $initial
        Write-SimJson $journal $initial
        $armed = $true
    }
    $preflightOnlyRole = $stagedSingleRole
    $preflightArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $src 'scripts\sim-device\preflight.ps1'), '-SimDir', $preflightDir, '-ApkSim', $apkSim, '-ApkLocation', $apkLocation, '-Install', '-JsonOnly')
    $preflightArgs += @('-BaselineDir', $(if ($chainMode) { $baselineDir } else { $run }))
    if ($pair[0].Serial) { $preflightArgs += @('-ExpectedSerialA', [string]$pair[0].Serial) }
    if ($pair[1].Serial) { $preflightArgs += @('-ExpectedSerialB', [string]$pair[1].Serial) }
    if ($AllowEmulatorB) { $preflightArgs += '-AllowEmulatorB' }
    if ($EndpointRoleB) { $preflightArgs += @('-EndpointRoleB', $EndpointRoleB) }
    if ($preflightOnlyRole) { $preflightArgs += @('-OnlyRole', $preflightOnlyRole) }
    if ($ChainPhase -eq 'A2') { $preflightArgs += '-PreserveNetworkState' }
    & powershell @preflightArgs | Out-Null
    $preflightCode = $LASTEXITCODE
    $preflightJsonPath = Join-Path $preflightDir 'preflight.json'
    if (Test-Path $preflightJsonPath) {
        $summary.preflight = Get-Content -LiteralPath $preflightJsonPath -Encoding UTF8 -Raw | ConvertFrom-Json
    }
    if ($preflightCode -ne 0) { $overall = 2; throw 'Preflight blocked (see preflight.json)' }
    $lanIp = [string]$summary.preflight.host_lan_ip
    $preflightDevices = @($summary.preflight.devices)
    $deviceA = @($preflightDevices | Where-Object { $_.role -eq 'A' })[0]
    $deviceB = @($preflightDevices | Where-Object { $_.role -eq 'B' })[0]
    if (-not $deviceA -and $pair[0].Serial) {
        $p = $pair[0]
        $deviceA = [pscustomobject]@{ role = 'A'; serial = [string]$p.Serial; model = $p.Model; android_release = $p.AndroidRelease; sdk = $p.Sdk; endpoint_type = $p.EndpointType; is_emulator = [bool]$p.IsEmulator; hardware_markers = $p.HardwareMarkers }
    }
    if (-not $deviceB -and $pair[1].Serial) {
        $p = $pair[1]
        $deviceB = [pscustomobject]@{ role = 'B'; serial = [string]$p.Serial; model = $p.Model; android_release = $p.AndroidRelease; sdk = $p.Sdk; endpoint_type = $p.EndpointType; is_emulator = [bool]$p.IsEmulator; hardware_markers = $p.HardwareMarkers }
    }
    # Record actual endpoints; single-role staged phases only touch the active role.
    if ($stagedSingleRole) {
        $summary.preflight.devices = @(@($deviceA, $deviceB) | Where-Object { $_ -and $_.role -eq $stagedSingleRole })
    } else {
        $summary.preflight.devices = @($deviceA, $deviceB)
    }
    $serialA = $(if ($deviceA) { [string]$deviceA.serial } else { '' })
    $serialB = $(if ($deviceB) { [string]$deviceB.serial } else { '' })
    $baseUrl = "http://${lanIp}:18663"

    $chainAdminPassword = [guid]::NewGuid().ToString('N')
    $chainSecretKey = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
    if ($chainMode) {
        if ($ChainPhase -eq 'A1') {
            if (-not $serialA) { throw 'D02 chain phase A1 requires device A serial' }
            if ($serialB -and $serialB -eq $serialA) { throw 'D02 chain devices A/B must be distinct' }
            $chainState = [ordered]@{
                kind = 'v2-d02-chain'
                chain_id = 'D02-A-B-A'
                run_id = $runId
                commit = $commit
                mode = $Mode
                admin_password = $chainAdminPassword
                app_secret_key = $chainSecretKey
                base_url = $baseUrl
                serial_a = $serialA
                serial_b = $serialB
                baseline_dir = $baselineDir
                created_at = (Get-Date).ToString('o')
            }
            Write-SimJson $chainStatePath $chainState
        } else {
            if (-not (Test-Path -LiteralPath $chainStatePath)) { throw "D02 chain state missing: $chainStatePath" }
            $chainState = Get-Content -LiteralPath $chainStatePath -Encoding UTF8 -Raw | ConvertFrom-Json
            if ($chainState.run_id -ne $runId -or $chainState.commit -ne $commit -or $chainState.mode -ne $Mode -or [string]$chainState.serial_a -ne $serialA -or $chainState.base_url -ne $baseUrl) {
                throw 'D02 chain continuity mismatch (run/commit/mode/devices/backend changed)'
            }
            if ($ChainPhase -eq 'B') {
                if (-not $serialB) { throw 'D02 chain phase B requires device B serial' }
                $storedB = [string]$chainState.serial_b
                if ($storedB -and $storedB -ne $serialB) { throw 'D02 chain continuity mismatch (device B changed)' }
                if ($serialB -eq [string]$chainState.serial_a) { throw 'D02 chain devices A/B must be distinct' }
                if (-not $storedB) {
                    $chainState.serial_b = $serialB
                    Write-SimJson $chainStatePath $chainState
                }
            } else {
                if (-not [string]$chainState.serial_b) { throw 'D02 chain state device B missing; run chain phase B first' }
                if ([string]$chainState.serial_b -ne $serialB) { throw 'D02 chain continuity mismatch (device B changed)' }
                if ([string]$chainState.serial_b -eq [string]$chainState.serial_a) { throw 'D02 chain devices A/B must be distinct' }
            }
            $chainAdminPassword = [string]$chainState.admin_password
            if (-not [string]$chainState.app_secret_key) { throw 'D02 chain state missing app_secret_key; restart chain from A1' }
            $chainSecretKey = [string]$chainState.app_secret_key
        }
    }

    . (Join-Path $src 'scripts\sim-device\adb.ps1')
    . (Join-Path $src 'scripts\sim-device\restoration.ps1')

    $overall = 0
    $anyRestoreFailed = $false
    $anyNeedsFix = $false
    $anyBlocked = $false
    $anyInvalid = $false
    $scenarioSummaries = @()
    $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if (-not $nodeExe) { throw 'node.exe not found' }
    $runner = Join-Path $src 'client\tests\e2e\sim-device\device-runner.ts'

    foreach ($id in $ids) {
        if ($chainMode) {
            $scenarioDir = Join-Path $chainRoot 'scenario'
            $dataDir = Join-Path $chainRoot 'data'
        } else {
            $scenarioDir = Join-Path $run ("scenarios\" + $id)
            $dataDir = Join-Path $scenarioDir 'data'
        }
        New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
        New-Item -ItemType Directory -Path $scenarioDir -Force | Out-Null
        $dbPath = Join-Path $dataDir 'app.db'
        $adminPassword = $(if ($chainMode) { $chainAdminPassword } else { [guid]::NewGuid().ToString('N') })

        $stateA = Join-Path $scenarioDir 'state-A.json'
        $stateB = Join-Path $scenarioDir 'state-B.json'
        $backend = $null
        $nodeCode = 3
        $runnerResult = $null
        $errorText = ''
        try {
            if (-not $chainMode) {
                foreach ($role in $activeRoles) {
                    $roleSerial = $(if ($role -eq 'A') { $serialA } else { $serialB })
                    $roleState = $(if ($role -eq 'A') { $stateA } else { $stateB })
                    $null = Save-SimDeviceState -Serial $roleSerial -Role $role -Path $roleState
                }
            }
            $backend = Start-SimBackend -Python $python -ServerDir $serverDir -DataDir $dataDir -DbPath $dbPath -PublicBaseUrl $baseUrl -AdminPassword $adminPassword -AppSecretKey $(if ($chainMode) { $chainSecretKey } else { '' }) -LogPrefix (Join-Path $scenarioDir ('backend-' + $(if ($ChainPhase) { $ChainPhase } else { 'run' })))
            if (-not (Wait-BackendHealth -Url "http://127.0.0.1:18663" -TimeoutSec 45)) {
                throw 'Backend did not become healthy'
            }
            $probeSerials = @($activeRoles | ForEach-Object { if ($_ -eq 'A') { $serialA } else { $serialB } })
            if ($ChainPhase -ne 'A2') {
                $healthChecks = @()
                foreach ($roleName in $activeRoles) {
                    $serial = $(if ($roleName -eq 'A') { $serialA } else { $serialB })
                    $lanProbe = Invoke-SimAdbShell -Serial $serial -Command "curl -s -m 5 '$baseUrl/health'" -AllowFail
                    $serverInstanceId = ''
                    try {
                        $healthObj = $lanProbe.Output | ConvertFrom-Json
                        if ($healthObj -and $healthObj.server_instance_id) { $serverInstanceId = [string]$healthObj.server_instance_id }
                    } catch {}
                    $healthOk = ($lanProbe.ExitCode -eq 0 -and $lanProbe.Output -match '"status":"ok"')
                    $healthChecks += [ordered]@{
                        role = $roleName
                        serial = $serial
                        url = "$baseUrl/health"
                        ok = $healthOk
                        exit_code = $lanProbe.ExitCode
                        server_instance_id = $serverInstanceId
                    }
                    if (-not $healthOk) {
                        $summary.lan_health = $healthChecks
                        throw "Device $serial cannot reach LAN backend $baseUrl; check TCP 18663 and LAN isolation"
                    }
                }
                $summary.lan_health = $healthChecks
            }
            $env:VITE_TARGET = 'web'
            $env:VITE_API_PROXY_TARGET = 'http://127.0.0.1:18663'
            $env:SIM_SCENARIO_DIR = $scenarioDir
            $env:SIM_DB_PATH = $dbPath
            $env:SIM_SERVER_URL = $baseUrl
            $env:SIM_SERIAL_A = $serialA
            $env:SIM_SERIAL_B = $serialB
            $env:SIM_PYTHON = $python
            $env:SIM_ADMIN_PASSWORD = $adminPassword
            $env:SIM_RUN_ID = $(if ($RunId -or $chainMode) { $runId } else { $runId + '-' + $id })
            $env:SIM_COMMIT = $commit
            $env:SIM_STAGE_ROLE = $(if ($DeviceRole) { $DeviceRole } elseif ($chainMode) { $stagedSingleRole } else { '' })
            $env:SIM_D02_PHASE = $ChainPhase
            $env:SIM_CHAIN_DIR = $chainRoot
            $env:SIM_D04_DURATION_S = [string]([Math]::Max(120, $D04DurationS))
            $env:SIM_CDP_FORWARDS_FILE = $(if ($chainMode -and $baselineDir) { Join-Path $baselineDir 'cdp-forwards.json' } else { Join-Path $scenarioDir 'cdp-forwards.json' })
            $env:SIM_MIN_BATTERY_LEVEL = '25'
            $env:SIM_ENDPOINT_TYPE_A = $(if ($deviceA -and $deviceA.endpoint_type) { [string]$deviceA.endpoint_type } else { 'real_device' })
            $env:SIM_ENDPOINT_TYPE_B = $(if ($deviceB -and $deviceB.endpoint_type) { [string]$deviceB.endpoint_type } else { 'real_device' })
            $env:SIM_COVERAGE_SCRIPT = (Join-Path $src 'scripts\sim-device\track_coverage.py')
            $env:PYTHONUTF8 = '1'
            $env:PYTHONDONTWRITEBYTECODE = '1'
            Push-Location $clientDir
            try {
                & $nodeExe $runner $id $Mode
                $nodeCode = $LASTEXITCODE
            } finally {
                Pop-Location
            }
        } catch {
            $errorText = $_.Exception.Message
            if ($nodeCode -eq 3) { $nodeCode = 2 }
        } finally {
            if ($null -ne $backend) {
                try {
                    if (-not $backend.HasExited) {
                        & taskkill /PID $backend.Id /T /F | Out-Null
                    }
                } catch {}
            }
            if ($chainMode) {
                if ($ChainPhase -eq 'A2') {
                    $chainBaselineAttempted = $true
                    $recovery = Restore-ChainDevice $activeDevice 'A2'
                    $pendingRoles = $summary.chain_pending_roles
                    $recovery = [pscustomobject]@{
                        complete = [bool]$recovery.targets_complete
                        manifest_complete = [bool]$recovery.complete
                        pending = @($recovery.failed_targets)
                        chain_pending_roles = $pendingRoles
                    }
                } else {
                    $pendingPath = Join-Path $chainRoot 'pending-state.json'
                    $activeSerial = $(if ($ChainPhase -eq 'B') { $serialB } else { $serialA })
                    Write-SimJson $pendingPath ([ordered]@{ kind = 'v2-d02-pending'; chain_phase = $ChainPhase; active_serial = $activeSerial; pending_resume = $true; restore_complete = $false; note = 'app data and device state preserved for next staged phase'; updated_at = (Get-Date).ToString('o') })
                    $summary.restore_complete = $false
                    $recovery = [pscustomobject]@{ complete = $true; pending = @(); deferred_restore = $true }
                }
            } else {
                $restorePair = $pair
                if ($DeviceRole) { $restorePair = @($pair | Where-Object { $_.Role -eq $DeviceRole }) }
                $recovery = Restore-SimPair $scenarioDir $restorePair -PreserveOtherPending:([bool]$DeviceRole)
            }
        }

        $resultPath = Join-Path $scenarioDir 'result.json'
        if (Test-Path -LiteralPath $resultPath) {
            try { $runnerResult = Get-Content -LiteralPath $resultPath -Encoding UTF8 -Raw | ConvertFrom-Json } catch { $runnerResult = $null }
        }
        $restoreOk = $recovery.complete
        $status = 'INVALID_EVIDENCE'
        if ($runnerResult) {
            $codes = @('PASS','NEEDS_FIX','BLOCKED_ENV','INVALID_EVIDENCE')
            if ($nodeCode -in 0,1,2,3 -and $codes[$nodeCode] -eq $runnerResult.status -and
                $runnerResult.commit -eq $commit -and $runnerResult.scenario -eq $id -and
                $runnerResult.mode -eq $Mode -and $runnerResult.run_id -eq $env:SIM_RUN_ID -and
                (-not $chainMode -or $runnerResult.details.chain_phase -eq $ChainPhase)) {
                $status = [string]$runnerResult.status
            }
        }
        elseif ($nodeCode -eq 2) { $status = 'BLOCKED_ENV' }
        if (-not $restoreOk) {
            $status = 'RESTORE_FAILED'
            $anyRestoreFailed = $true
            $summary.restore_complete = $false
        }
        if ($status -eq 'NEEDS_FIX') { $anyNeedsFix = $true }
        elseif ($status -eq 'BLOCKED_ENV') { $anyBlocked = $true }
        elseif ($status -eq 'INVALID_EVIDENCE') { $anyInvalid = $true }

        $entry = [ordered]@{
            scenario = $id
            mode = $Mode
            status = $status
            passed = $(if ($runnerResult) { [int]$runnerResult.passed } else { 0 })
            failed = $(if ($status -eq 'PASS') { 0 } else { [Math]::Max(1, [int]$runnerResult.failed) })
            skipped = $(if ($runnerResult) { [int]$runnerResult.skipped } else { 0 })
            assertion_ids = $(if ($runnerResult) { @($runnerResult.assertion_ids) } else { @() })
            duration_s = $(if ($runnerResult) { $runnerResult.duration_s } else { 0 })
            evidence = $scenarioDir
            error = $(if ($runnerResult -and $runnerResult.error) { [string]$runnerResult.error } elseif ($errorText) { $errorText } else { $null })
            restore_ok = $restoreOk
            restore_blockers = @($recovery.pending)
            device_role = $DeviceRole
            chain_phase = $ChainPhase
            endpoint_sources = @($activeRoles | ForEach-Object {
                $epObj = $(if ($_ -eq 'A') { $deviceA } else { $deviceB })
                [ordered]@{
                    role = [string]$epObj.role
                    serial = [string]$epObj.serial
                    model = [string]$epObj.model
                    endpoint_type = $(if ($epObj.endpoint_type) { [string]$epObj.endpoint_type } else { 'real_device' })
                    is_emulator = [bool]$epObj.is_emulator
                }
            })
        }
        $scenarioSummaries += [pscustomobject]$entry
        $summary.scenarios = $scenarioSummaries
        Write-Summary -ExitCode 4
        Write-Host ("{0} {1} passed={2} failed={3} duration_s={4} restore={5}" -f $id, $status, $entry.passed, $entry.failed, $entry.duration_s, $restoreOk)
        if (-not $restoreOk) { break }
    }

    if ($anyRestoreFailed) { $overall = 4 }
    elseif ($anyNeedsFix) { $overall = 1 }
    elseif ($anyBlocked) { $overall = 2 }
    elseif ($anyInvalid) { $overall = 3 }
    else { $overall = 0 }
    } while ($false)
} catch {
    $msg = $_.Exception.Message
    $summary | Add-Member -NotePropertyName error -NotePropertyValue $msg -Force
    if ($overall -eq 0 -or $overall -eq 2) { $overall = 2 }
    Write-Host "Run blocked: $msg"
} finally {
    if ($armed) {
        try {
            $finalPair = $pair
            if ($DeviceRole) { $finalPair = @($pair | Where-Object { $_.Role -eq $DeviceRole }) }
            $finalRestore = Restore-SimPair $run $finalPair $journal -PreserveOtherPending:([bool]$DeviceRole)
            $targetsOk = [bool]$finalRestore.targets_complete
            $manifestOk = [bool]$finalRestore.complete
            $summary['restore_targets_complete'] = $targetsOk
            $summary['restore_manifest_complete'] = $manifestOk
            $summary['restore_failed_targets'] = @($finalRestore.failed_targets)
            $summary['restore_pending'] = @($finalRestore.pending)
            $summary['restore_manifest_path'] = (Join-Path $run 'restore-manifest.json')
            if (-not $targetsOk -or (-not $DeviceRole -and -not $manifestOk)) {
                $failDetails = @($finalRestore.pending | ForEach-Object {
                    $r = if ($_.role) { [string]$_.role } else { [string]$_.Role }
                    $its = (@($_.items | Where-Object { $_ }) -join ',')
                    if ($its) { "${r}:${its}" } else { $r }
                }) -join '; '
                if ($failDetails) { throw "Original device state not restored ($failDetails)" }
                throw 'Original device state not restored'
            }
            if (-not $anyRestoreFailed -and $manifestOk -and $targetsOk) {
                $summary.restore_complete = $true
            }
        } catch {
            $summary.restore_complete = $false
            $summary['restore_error'] = $_.Exception.Message
            $overall = 4
        }
    }
    if ($phaseStarted -and $ChainPhase -eq 'A2' -and -not $chainBaselineAttempted -and $baselineDir -and $stagedLocks.Count -gt 0 -and (Test-Path -LiteralPath (Join-Path $baselineDir 'state-A.json'))) {
        try {
            $finalRestore = Restore-ChainDevice $activeDevice 'A2'
            if (-not $finalRestore.targets_complete) { throw 'D02 chain baseline state not restored for active role' }
            $summary.restore_complete = $true
        } catch {
            $summary.restore_complete = $false
            $summary['restore_error'] = $_.Exception.Message
            $overall = 4
        }
    }
    if ($stagedLockActive -and $stagedLocks.Count -gt 0) {
        $deferredChainLocks = [bool](-not $RestoreOnly -and $chainMode -and $chainPreserveState -and ($ChainPhase -in @('A1', 'B')))
        if ($deferredChainLocks) {
            $summary.restore_complete = $false
            $summary['deferred_restore'] = $true
        }
        $restoreOkForLocks = [bool]$summary.restore_complete
        foreach ($lockInfo in $stagedLocks) {
            try {
                $lockOk = $true
                if ($deferredChainLocks) {
                    $restoreArgs = @('-B', $stagedScript, 'restore-pending', '--lock-root', $stagedLockRoot, '--serial', $lockInfo.serial, '--batch-id', $stagedBatchId, '--stage-id', $StageId, '--detail', 'D02 chain phase deferred restore pending', '--pending-resume', '--chain-id', $chainId)
                } elseif ($restoreOkForLocks) {
                    $restoreArgs = @('-B', $stagedScript, 'restore-complete', '--lock-root', $stagedLockRoot, '--serial', $lockInfo.serial, '--batch-id', $stagedBatchId, '--stage-id', $StageId)
                } else {
                    $pendDetail = if ($summary.Contains('restore_error') -and $summary['restore_error']) { [string]$summary['restore_error'] } else { 'run_sim_device restore incomplete' }
                    $restoreArgs = @('-B', $stagedScript, 'restore-pending', '--lock-root', $stagedLockRoot, '--serial', $lockInfo.serial, '--batch-id', $stagedBatchId, '--stage-id', $StageId, '--detail', $pendDetail)
                }
                $null = & $python @restoreArgs 2>&1
                if ($LASTEXITCODE -ne 0) { throw "staged restore journal update failed ($LASTEXITCODE)" }
                $releaseArgs = @('-B', $stagedScript, 'lock-release', '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)), '--serial', $lockInfo.serial, '--stage-id', $StageId, '--lock-root', $stagedLockRoot)
                $null = & $python @releaseArgs 2>&1
                if ($LASTEXITCODE -ne 0) { throw "staged lock release failed ($LASTEXITCODE)" }
                $batchAction = if ($restoreOkForLocks) { 'batch-restore-complete' } else { 'batch-restore-pending' }
                $batchArgs = @('-B', $stagedScript, $batchAction, '--batch-dir', ([IO.Path]::GetFullPath($BatchDir)), '--serial', $lockInfo.serial, '--role', $lockInfo.role)
                if (-not $restoreOkForLocks) { $batchArgs += @('--detail', 'D02 deferred or incomplete device restoration') }
                $null = & $python @batchArgs 2>&1
                if ($LASTEXITCODE -ne 0) { throw "batch restore journal update failed ($LASTEXITCODE)" }
            } catch {
                $lockOk = $false
                $summary.restore_complete = $false
                $summary['staged_lock_error'] = $_.Exception.Message
                $overall = 4
            }
            $lockInfo | Add-Member -NotePropertyName released -NotePropertyValue ([bool]$lockOk) -Force
        }
        $summary['device_locks'] = @($stagedLocks | ForEach-Object { [ordered]@{ role = $_.role; serial = $_.serial; endpoint_type = $_.endpoint_type; released = $_.released } })
    }
    try {
        Write-Summary -ExitCode $overall
        if ($phaseStarted -and $overall -eq 0) {
            $cursor.status = 'complete'
            $cursor.receipts | Add-Member -NotePropertyName $ChainPhase -NotePropertyValue (Join-Path $run 'device.json')
            Write-SimJson $cursorPath $cursor
        }
    } finally {
        foreach ($lease in $leases) { if ($lease) { $lease.Dispose() } }
    }
}
exit $overall
