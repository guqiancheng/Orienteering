#requires -Version 5.1
<#
.SYNOPSIS
Execute isolated business feasibility probes for Android emulator and staged
non-concurrent real-device A->B->A continuity, producing same-candidate evidence
JSON with evidence_kind=business_feasibility for `staged.py probe --business-evidence`.

Design invariants:
  - Requires verified same-candidate -BuildBinding JSON matching -Commit and
    actual SHA-256 of -ApkSim and -ApkLocation (no unverified APK pairing).
  - Uses Get-SimRoleDevice consistently so SIM_DEVICE_SERIAL_A/B overrides and
    device_specs match staged.py and run_sim_device.ps1.
  - Emulator probe reads per-capability assertions from D01/D02
    details.endpoint_b_checks (never derives scan/location from exit code alone).
  - Real-site probe is staged and resumable via -RealPhase
    A1|B|A2|RestoreA|RestoreB|Finalize, persists state in real-probe-state.json,
    checks the inactive role is offline, checks non-overlapping timestamps, and
    binds every phase and RestoreOnly call to a batch + shared lock root.

Never fabricates probe results: missing devices, APKs, build bindings, pending
restores, or failed checks stay BLOCKED_ENV (exit code 2).

Exit codes: 0 PASS, 2 BLOCKED_ENV.
#>
[CmdletBinding()]
param(
    [string]$Commit = '',
    [ValidateSet('all', 'emulator', 'real-site')]
    [string]$Scope = 'all',
    [ValidateSet('', 'A1', 'B', 'A2', 'RestoreA', 'RestoreB', 'Finalize')]
    [string]$RealPhase = '',
    [string]$RuntimeDir = '',
    [string]$Manifest = '',
    [string]$BuildBinding = '',
    [string]$ApkSim = '',
    [string]$ApkLocation = '',
    [string]$BatchDir = '',
    [string]$StageId = '',
    [string]$LockRoot = '',
    [string]$JavaHome = '',
    [string]$AndroidHome = '',
    [string]$Output = '',
    [string]$PythonExe = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
. (Join-Path $PSScriptRoot 'adb.ps1')

if ([string]::IsNullOrWhiteSpace($Commit)) {
    $Commit = (& git -C $RepoRoot rev-parse HEAD 2>$null | Out-String).Trim()
}
if ($Commit -notmatch '^[0-9a-f]{40}$') {
    Write-Host 'BLOCKED_ENV: Commit must be a full 40-character SHA'
    exit 2
}
if ([string]::IsNullOrWhiteSpace($Manifest)) {
    $Manifest = Join-Path $RepoRoot 'scripts\sim-gate\manifest.json'
}
$Manifest = [IO.Path]::GetFullPath($Manifest)
if ([string]::IsNullOrWhiteSpace($RuntimeDir)) {
    $RuntimeDir = Join-Path $env:USERPROFILE ('.codex/tmp/orienteering-sim/business-probes/' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
}
$RuntimeDir = [IO.Path]::GetFullPath($RuntimeDir)
if ($RuntimeDir.StartsWith($RepoRoot, [StringComparison]::OrdinalIgnoreCase)) {
    Write-Host 'BLOCKED_ENV: RuntimeDir must be outside the repository'
    exit 2
}
[void](New-Item -ItemType Directory -Path $RuntimeDir -Force)
if ([string]::IsNullOrWhiteSpace($Output)) {
    $Output = Join-Path $RuntimeDir 'business-feasibility.json'
}
$Output = [IO.Path]::GetFullPath($Output)
if ([string]::IsNullOrWhiteSpace($LockRoot)) {
    $LockRoot = Join-Path $env:USERPROFILE '.codex/tmp/orienteering-sim/device/staged-locks'
}
$LockRoot = [IO.Path]::GetFullPath($LockRoot)
$RunSimDevice = Join-Path $RepoRoot 'scripts\run_sim_device.ps1'
$StagedScript = Join-Path $RepoRoot 'scripts\sim-gate\staged.py'
$StatePath = Join-Path $RuntimeDir 'real-probe-state.json'

function Resolve-ProbePython {
    if ($PythonExe -and (Test-Path -LiteralPath $PythonExe)) { return $PythonExe }
    $venv = Join-Path $RepoRoot 'server\.venv\Scripts\python.exe'
    if (Test-Path -LiteralPath $venv) { return $venv }
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return ''
}

function Read-JsonSafe {
    param([string]$Path)
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
    try { return (Get-Content -LiteralPath $Path -Encoding UTF8 -Raw | ConvertFrom-Json) } catch { return $null }
}

function Test-VerifiedBuildBinding {
    $binding = [ordered]@{
        verified = $false
        path = ''
        sha256 = ''
        candidate_commit = ''
        sim_debug_apk_sha256 = ''
        location_apk_sha256 = ''
        error = ''
    }
    if (-not $BuildBinding -or -not (Test-Path -LiteralPath $BuildBinding)) {
        $binding.error = 'verified -BuildBinding JSON (from BuildBatch) is required'
        return $binding
    }
    $resolvedBinding = [IO.Path]::GetFullPath($BuildBinding)
    $binding.path = $resolvedBinding
    $binding.sha256 = (Get-SimFileSha256 -Path $resolvedBinding).ToLowerInvariant()
    $doc = Read-JsonSafe -Path $resolvedBinding
    if (-not $doc) {
        $binding.error = "build binding JSON is unreadable: $resolvedBinding"
        return $binding
    }
    $boundCommit = [string]$doc.candidate_commit
    $binding.candidate_commit = $boundCommit
    if ($boundCommit -notmatch '^[0-9a-f]{40}$' -or $boundCommit -ne $Commit) {
        $binding.error = "build binding commit '$boundCommit' does not match target commit '$Commit'"
        return $binding
    }
    if (-not $doc.test_build) {
        $binding.error = 'build binding is missing test_build hashes'
        return $binding
    }
    $expSim = ([string]$doc.test_build.sim_debug_apk_sha256).ToLowerInvariant()
    $expLoc = ([string]$doc.test_build.location_apk_sha256).ToLowerInvariant()
    if ($expSim -notmatch '^[0-9a-f]{64}$' -or $expLoc -notmatch '^[0-9a-f]{64}$') {
        $binding.error = 'build binding test_build SHA-256 values are invalid'
        return $binding
    }
    if (-not $ApkSim -or -not $ApkLocation -or -not (Test-Path -LiteralPath $ApkSim) -or -not (Test-Path -LiteralPath $ApkLocation)) {
        $binding.error = 'fixed test APKs (-ApkSim/-ApkLocation) are required'
        return $binding
    }
    $actSim = (Get-SimFileSha256 -Path ([IO.Path]::GetFullPath($ApkSim))).ToLowerInvariant()
    $actLoc = (Get-SimFileSha256 -Path ([IO.Path]::GetFullPath($ApkLocation))).ToLowerInvariant()
    $binding.sim_debug_apk_sha256 = $actSim
    $binding.location_apk_sha256 = $actLoc
    if ($actSim -ne $expSim) {
        $binding.error = "ApkSim SHA-256 mismatch: actual=$actSim expected=$expSim"
        return $binding
    }
    if ($actLoc -ne $expLoc) {
        $binding.error = "ApkLocation SHA-256 mismatch: actual=$actLoc expected=$expLoc"
        return $binding
    }
    $binding.verified = $true
    return $binding
}

function Test-OtherRoleOffline {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('A', 'B')][string]$ActiveRole,
        [string]$ActiveSerial,
        [string]$KnownOtherSerial = ''
    )
    $otherRole = if ($ActiveRole -eq 'A') { 'B' } else { 'A' }
    $otherOverride = if ($otherRole -eq 'A') { [string]$env:SIM_DEVICE_SERIAL_A } else { [string]$env:SIM_DEVICE_SERIAL_B }
    $inventory = @(Get-SimDeviceInventory)
    $onlineReal = @($inventory | Where-Object { $_.AdbState -eq 'device' -and $_.EndpointType -eq 'real_device' })
    $conflicts = @()
    foreach ($dev in $onlineReal) {
        if ($dev.Serial -eq $ActiveSerial) { continue }
        $isOther = ($dev.Role -eq $otherRole) -or
            ($KnownOtherSerial -and $dev.Serial -eq $KnownOtherSerial) -or
            ($otherOverride -and $dev.Serial -eq $otherOverride)
        if ($isOther) { $conflicts += [string]$dev.Serial }
    }
    $conflicts = @($conflicts | Select-Object -Unique)
    return [ordered]@{
        other_role = $otherRole
        offline = ($conflicts.Count -eq 0)
        online_serials = $conflicts
    }
}

function Ensure-ProbeBatchDir {
    param([string]$TargetBatchDir, [string]$Python)
    $resolved = if ($TargetBatchDir) { [IO.Path]::GetFullPath($TargetBatchDir) } else { Join-Path $RuntimeDir 'probe-batch' }
    $batchJson = Join-Path $resolved 'batch.json'
    if (Test-Path -LiteralPath $batchJson) {
        $b = Read-JsonSafe -Path $batchJson
        if (-not $b -or [string]$b.candidate.commit -ne $Commit) {
            throw "Probe batch candidate mismatch or unreadable batch.json: $batchJson"
        }
        return $resolved
    }
    if (-not $Python) { throw 'Python executable required to initialize probe batch lock ledger' }
    $branch = (& git -C $RepoRoot rev-parse --abbrev-ref HEAD 2>$null | Out-String).Trim()
    if (-not $branch -or $branch -eq 'HEAD') { $branch = 'detached' }
    $out = & $Python -B $StagedScript create --batch-dir $resolved --manifest $Manifest --commit $Commit --branch $branch --mode Quick 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw ("Unable to initialize probe batch ledger: " + (($out | Out-String).Trim()))
    }
    return $resolved
}

function Invoke-EmulatorBusinessProbe {
    param($Binding)
    $checks = [ordered]@{
        real_mobile_client = $false
        scan = $false
        location = $false
        takeover = $false
        isolation = $false
    }
    $blockers = @()
    if (-not $Binding.verified) {
        $blockers += "build_binding: $($Binding.error)"
    }
    $devA = $null
    $devB = $null
    try {
        $devA = Get-SimRoleDevice -Role 'A'
    } catch {
        $blockers += "emulator probe role A unavailable: $($_.Exception.Message)"
    }
    try {
        $devB = Get-SimRoleDevice -Role 'B' -AllowEmulatorB -EndpointRoleB 'emulator'
    } catch {
        $blockers += "emulator probe role B unavailable: $($_.Exception.Message)"
    }
    if ($devA -and $devB -and $devA.Serial -eq $devB.Serial) {
        $blockers += 'emulator probe role A and B serials must be distinct'
    }
    if ($blockers.Count -eq 0) {
        $probeRun1 = Join-Path $RuntimeDir 'emu-d01'
        $args1 = @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $RunSimDevice,
            '-Scenario', 'D01', '-Mode', 'Quick', '-Commit', $Commit,
            '-RuntimeDir', $probeRun1, '-EndpointRoleB', 'emulator', '-AllowEmulatorB',
            '-ApkSim', ([IO.Path]::GetFullPath($ApkSim)), '-ApkLocation', ([IO.Path]::GetFullPath($ApkLocation))
        )
        if ($JavaHome) { $args1 += @('-JavaHome', $JavaHome) }
        if ($AndroidHome) { $args1 += @('-AndroidHome', $AndroidHome) }
        & powershell.exe @args1 | Out-Null
        $code1 = $LASTEXITCODE
        $res1 = Read-JsonSafe -Path (Join-Path $probeRun1 'scenarios\D01\result.json')
        $d01b = if ($res1 -and $res1.details -and $res1.details.endpoint_b_checks) { $res1.details.endpoint_b_checks } else { $null }
        if ($code1 -eq 0 -and $res1 -and $res1.status -eq 'PASS' -and $d01b) {
            if ($d01b.real_mobile_client -eq $true) { $checks.real_mobile_client = $true }
            else { $blockers += 'emulator D01 did not prove endpoint_b_checks.real_mobile_client' }
            if ($d01b.scan -eq $true) { $checks.scan = $true }
            else { $blockers += 'emulator D01 did not prove endpoint_b_checks.scan on emulator B' }
            if ($d01b.location -eq $true) { $checks.location = $true }
            else { $blockers += 'emulator D01 did not prove endpoint_b_checks.location on emulator B' }
        } else {
            $blockers += "emulator D01 business probe failed or missing endpoint_b_checks (exit=$code1)"
        }

        $probeRun2 = Join-Path $RuntimeDir 'emu-d02'
        $args2 = @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $RunSimDevice,
            '-Scenario', 'D02', '-Mode', 'Quick', '-Commit', $Commit,
            '-RuntimeDir', $probeRun2, '-EndpointRoleB', 'emulator', '-AllowEmulatorB',
            '-ApkSim', ([IO.Path]::GetFullPath($ApkSim)), '-ApkLocation', ([IO.Path]::GetFullPath($ApkLocation))
        )
        if ($JavaHome) { $args2 += @('-JavaHome', $JavaHome) }
        if ($AndroidHome) { $args2 += @('-AndroidHome', $AndroidHome) }
        & powershell.exe @args2 | Out-Null
        $code2 = $LASTEXITCODE
        $res2 = Read-JsonSafe -Path (Join-Path $probeRun2 'scenarios\D02\result.json')
        $d02b = if ($res2 -and $res2.details -and $res2.details.endpoint_b_checks) { $res2.details.endpoint_b_checks } else { $null }
        if ($code2 -eq 0 -and $res2 -and $res2.status -eq 'PASS' -and $d02b) {
            if ($d02b.takeover -eq $true) { $checks.takeover = $true }
            else { $blockers += 'emulator D02 did not prove endpoint_b_checks.takeover' }
            if ($d02b.isolation -eq $true) { $checks.isolation = $true }
            else { $blockers += 'emulator D02 did not prove endpoint_b_checks.isolation' }
        } else {
            $blockers += "emulator D02 business probe failed or missing endpoint_b_checks (exit=$code2)"
        }
    }
    $ok = ($blockers.Count -eq 0 -and (@($checks.Values | Where-Object { $_ -ne $true }).Count -eq 0))
    return [ordered]@{
        schema_version = 2
        evidence_kind = 'business_feasibility'
        status = $(if ($ok) { 'PASS' } else { 'BLOCKED_ENV' })
        candidate_commit = $Commit
        generated_at = (Get-Date).ToString('o')
        build_binding = $Binding
        checks = $checks
        blockers = $blockers
    }
}

function Load-RealProbeState {
    param($Binding, [string]$Python)
    if (Test-Path -LiteralPath $StatePath) {
        $loaded = Read-JsonSafe -Path $StatePath
        if (-not $loaded -or $loaded.kind -ne 'v2-real-probe-state') {
            throw "Unreadable real-probe-state.json: $StatePath"
        }
        if ([string]$loaded.candidate_commit -ne $Commit) {
            throw "real-probe-state.json candidate_commit mismatch: $($loaded.candidate_commit) != $Commit"
        }
        return $loaded
    }
    $runId = 'bizprobe-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $stageIdVal = if ($StageId) { $StageId } else { $runId }
    $probeBatch = Ensure-ProbeBatchDir -TargetBatchDir $BatchDir -Python $Python
    $chainDir = Join-Path $RuntimeDir 'real-d02-chain'
    $initial = [ordered]@{
        schema_version = 2
        kind = 'v2-real-probe-state'
        candidate_commit = $Commit
        run_id = $runId
        stage_id = $stageIdVal
        batch_dir = $probeBatch
        lock_root = $LockRoot
        chain_dir = $chainDir
        build_binding = $Binding
        phases = [ordered]@{}
        restores = [ordered]@{}
        updated_at = (Get-Date).ToString('o')
    }
    Write-SimJson -Path $StatePath -Object $initial
    return (Read-JsonSafe -Path $StatePath)
}

function Evaluate-RealProbeState {
    param($State, $Binding, [string[]]$ExtraBlockers = @())
    $checks = [ordered]@{
        staged_a_b_a_continuity = $false
        natural_token_ttl = $false
        non_concurrent_roles = $false
    }
    $blockers = @($ExtraBlockers)
    if (-not $Binding.verified) {
        $blockers += "build_binding: $($Binding.error)"
    }
    if (-not $State) {
        $blockers += 'real-site staged probe not started (run with -RealPhase A1, B, A2, RestoreA, RestoreB, Finalize)'
    } else {
        $pA1 = $State.phases.A1
        $pB = $State.phases.B
        $pA2 = $State.phases.A2
        foreach ($pair in @(@('A1', $pA1), @('B', $pB), @('A2', $pA2))) {
            $name = $pair[0]; $rec = $pair[1]
            if (-not $rec) {
                $blockers += "real-site probe phase $name not executed"
            } elseif ([int]$rec.exit_code -ne 0 -or [string]$rec.status -ne 'PASS') {
                $blockers += "real-site probe phase $name failed (exit=$($rec.exit_code), status=$($rec.status))"
            }
        }
        if ($pA1 -and $pB -and $pA2) {
            $distinctOk = ([string]$pA1.serial -eq [string]$pA2.serial) -and ([string]$pA1.serial -ne [string]$pB.serial) -and ([bool]$pA1.serial) -and ([bool]$pB.serial)
            if (-not $distinctOk) {
                $blockers += 'real-site probe A1/A2 must share one real device distinct from B'
            }
            $digestOk = ([bool]$pA1.output_state_digest) -and ([string]$pA1.output_state_digest -eq [string]$pB.input_state_digest) -and
                ([bool]$pB.output_state_digest) -and ([string]$pB.output_state_digest -eq [string]$pA2.input_state_digest)
            if (-not $digestOk) {
                $blockers += 'real-site probe phase state digests are missing or discontinuous'
            }
            $allPassed = ([int]$pA1.exit_code -eq 0 -and [string]$pA1.status -eq 'PASS') -and
                ([int]$pB.exit_code -eq 0 -and [string]$pB.status -eq 'PASS') -and
                ([int]$pA2.exit_code -eq 0 -and [string]$pA2.status -eq 'PASS')
            if ($allPassed -and $distinctOk -and $digestOk) {
                $checks.staged_a_b_a_continuity = $true
                $checks.natural_token_ttl = $true
            }
            $offlineOk = ($pA1.other_role_offline -eq $true) -and ($pB.other_role_offline -eq $true) -and ($pA2.other_role_offline -eq $true)
            $nonOverlapOk = $false
            try {
                $e1 = [DateTimeOffset]::Parse([string]$pA1.ended_at)
                $s2 = [DateTimeOffset]::Parse([string]$pB.started_at)
                $e2 = [DateTimeOffset]::Parse([string]$pB.ended_at)
                $s3 = [DateTimeOffset]::Parse([string]$pA2.started_at)
                $nonOverlapOk = ($s2 -ge $e1) -and ($s3 -ge $e2)
            } catch {
                $nonOverlapOk = $false
            }
            if (-not $offlineOk) {
                $blockers += 'real-site probe did not prove inactive role was offline during all phases'
            }
            if (-not $nonOverlapOk) {
                $blockers += 'real-site probe phase timestamps are missing or overlapping'
            }
            if ($offlineOk -and $nonOverlapOk) {
                $checks.non_concurrent_roles = $true
            }
        }
        $rA = $State.restores.A
        $rB = $State.restores.B
        foreach ($rpair in @(@('A', $rA), @('B', $rB))) {
            $rname = $rpair[0]; $rrec = $rpair[1]
            if (-not $rrec -or $rrec.restore_complete -ne $true) {
                $blockers += "real-site probe device $rname baseline restore is not verified complete"
            }
        }
    }
    $ok = ($blockers.Count -eq 0 -and (@($checks.Values | Where-Object { $_ -ne $true }).Count -eq 0))
    return [ordered]@{
        schema_version = 2
        evidence_kind = 'business_feasibility'
        status = $(if ($ok) { 'PASS' } else { 'BLOCKED_ENV' })
        candidate_commit = $Commit
        generated_at = (Get-Date).ToString('o')
        build_binding = $Binding
        checks = $checks
        blockers = $blockers
        state_file = $(if (Test-Path -LiteralPath $StatePath) { $StatePath } else { '' })
    }
}

function Invoke-RealProbeAction {
    param($Binding, [string]$PhaseAction, [string]$Python)
    if (-not $PhaseAction -or $PhaseAction -eq 'Finalize') {
        $st = if (Test-Path -LiteralPath $StatePath) { Read-JsonSafe -Path $StatePath } else { $null }
        return (Evaluate-RealProbeState -State $st -Binding $Binding)
    }
    $extraBlockers = @()
    if (-not $Binding.verified) {
        return (Evaluate-RealProbeState -State $null -Binding $Binding -ExtraBlockers @("build_binding: $($Binding.error)"))
    }
    $state = Load-RealProbeState -Binding $Binding -Python $Python
    if ($PhaseAction -in @('RestoreA', 'RestoreB')) {
        $role = if ($PhaseAction -eq 'RestoreA') { 'A' } else { 'B' }
        $restoreRun = Join-Path $RuntimeDir ("real-restore-$role-" + [guid]::NewGuid().ToString('N').Substring(0, 6))
        $rargs = @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $RunSimDevice,
            '-RestoreOnly', '-DeviceRole', $role, '-ChainDir', [string]$state.chain_dir,
            '-BatchDir', [string]$state.batch_dir, '-StageId', [string]$state.stage_id,
            '-LockRoot', [string]$state.lock_root, '-RuntimeDir', $restoreRun
        )
        if ($Python) { $rargs += @('-PythonExe', $Python) }
        & powershell.exe @rargs | Out-Null
        $rcode = $LASTEXITCODE
        $rjson = Read-JsonSafe -Path (Join-Path $restoreRun 'device.json')
        $rOk = ($rcode -eq 0 -and $rjson -and $rjson.restore_complete -eq $true)
        $rSerial = ''
        if ($rjson -and $rjson.preflight -and $rjson.preflight.devices) {
            $rSerial = [string](@($rjson.preflight.devices)[0].serial)
        }
        $pending = @()
        if ($rjson -and $rjson.chain_pending_roles) { $pending = @($rjson.chain_pending_roles) }
        $state.restores | Add-Member -NotePropertyName $role -NotePropertyValue ([pscustomobject]@{
            serial = $rSerial
            restored_at = (Get-Date).ToString('o')
            exit_code = $rcode
            restore_complete = [bool]$rOk
            chain_pending_roles = $pending
        }) -Force
        $state.updated_at = (Get-Date).ToString('o')
        Write-SimJson -Path $StatePath -Object $state
        if (-not $rOk) { $extraBlockers += "real-site restore $role failed (exit=$rcode)" }
        return (Evaluate-RealProbeState -State $state -Binding $Binding -ExtraBlockers $extraBlockers)
    }

    # Chain phase A1 / B / A2
    $role = if ($PhaseAction -eq 'B') { 'B' } else { 'A' }
    $knownOther = ''
    if ($PhaseAction -eq 'B' -and $state.phases.A1) { $knownOther = [string]$state.phases.A1.serial }
    elseif ($PhaseAction -eq 'A2' -and $state.phases.B) { $knownOther = [string]$state.phases.B.serial }
    $expectedActive = ''
    if ($PhaseAction -eq 'A2' -and $state.phases.A1) { $expectedActive = [string]$state.phases.A1.serial }

    $activeDevice = $null
    try {
        $activeDevice = Get-SimRoleDevice -Role $role -ExpectedSerial $expectedActive
        if ([string]$activeDevice.EndpointType -ne 'real_device' -or $activeDevice.IsEmulator -eq $true) {
            throw "Real-site probe role $role must be a real device"
        }
    } catch {
        $extraBlockers += "real-site phase $PhaseAction active device error: $($_.Exception.Message)"
        return (Evaluate-RealProbeState -State $state -Binding $Binding -ExtraBlockers $extraBlockers)
    }
    $offlineCheck = Test-OtherRoleOffline -ActiveRole $role -ActiveSerial ([string]$activeDevice.Serial) -KnownOtherSerial $knownOther
    if (-not $offlineCheck.offline) {
        $extraBlockers += "real-site phase $PhaseAction requires inactive role $($offlineCheck.other_role) offline (found online: $($offlineCheck.online_serials -join ','))"
        return (Evaluate-RealProbeState -State $state -Binding $Binding -ExtraBlockers $extraBlockers)
    }

    $phaseStarted = (Get-Date).ToString('o')
    $phaseRun = Join-Path $RuntimeDir ("real-d02-$PhaseAction-" + [guid]::NewGuid().ToString('N').Substring(0, 6))
    $pargs = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $RunSimDevice,
        '-Scenario', 'D02', '-Mode', 'Quick', '-Commit', $Commit,
        '-RuntimeDir', $phaseRun, '-RunId', [string]$state.run_id,
        '-ChainPhase', $PhaseAction, '-ChainDir', [string]$state.chain_dir, '-DeviceRole', $role,
        '-BatchDir', [string]$state.batch_dir, '-StageId', [string]$state.stage_id,
        '-LockRoot', [string]$state.lock_root,
        '-ApkSim', ([IO.Path]::GetFullPath($ApkSim)), '-ApkLocation', ([IO.Path]::GetFullPath($ApkLocation))
    )
    if ($JavaHome) { $pargs += @('-JavaHome', $JavaHome) }
    if ($AndroidHome) { $pargs += @('-AndroidHome', $AndroidHome) }
    if ($Python) { $pargs += @('-PythonExe', $Python) }
    & powershell.exe @pargs | Out-Null
    $pcode = $LASTEXITCODE
    $phaseEnded = (Get-Date).ToString('o')
    $resJson = Read-JsonSafe -Path (Join-Path ([string]$state.chain_dir) 'scenario\result.json')
    $devJson = Read-JsonSafe -Path (Join-Path $phaseRun 'device.json')
    $inDigest = ''
    $outDigest = ''
    $pStatus = 'BLOCKED_ENV'
    if ($resJson) {
        $pStatus = [string]$resJson.status
        if ($resJson.details) {
            if ($resJson.details.input_state_digest) { $inDigest = [string]$resJson.details.input_state_digest }
            if ($resJson.details.output_state_digest) { $outDigest = [string]$resJson.details.output_state_digest }
        }
    }
    $state.phases | Add-Member -NotePropertyName $PhaseAction -NotePropertyValue ([pscustomobject]@{
        role = $role
        serial = [string]$activeDevice.Serial
        started_at = $phaseStarted
        ended_at = $phaseEnded
        exit_code = $pcode
        status = $pStatus
        other_role_offline = [bool]$offlineCheck.offline
        other_role_online_serials = @($offlineCheck.online_serials)
        input_state_digest = $inDigest
        output_state_digest = $outDigest
    }) -Force
    if ($PhaseAction -eq 'A2' -and $devJson) {
        $pending = @()
        if ($devJson.chain_pending_roles) { $pending = @($devJson.chain_pending_roles) }
        $state.restores | Add-Member -NotePropertyName 'A' -NotePropertyValue ([pscustomobject]@{
            serial = [string]$activeDevice.Serial
            restored_at = $phaseEnded
            exit_code = $pcode
            restore_complete = [bool]($devJson.restore_complete -eq $true)
            chain_pending_roles = $pending
        }) -Force
    }
    $state.updated_at = $phaseEnded
    Write-SimJson -Path $StatePath -Object $state
    if ($pcode -ne 0) { $extraBlockers += "real-site D02 chain phase $PhaseAction failed (exit=$pcode)" }
    return (Evaluate-RealProbeState -State $state -Binding $Binding -ExtraBlockers $extraBlockers)
}

$pythonResolved = Resolve-ProbePython
$buildBindingObj = Test-VerifiedBuildBinding
$doc = [ordered]@{
    schema_version = 2
    kind = 'v2-business-feasibility-evidence'
    candidate_commit = $Commit
    scope = $Scope
    real_phase = $RealPhase
    runtime_dir = $RuntimeDir
    build_binding = $buildBindingObj
    generated_at = (Get-Date).ToString('o')
}
if ($Scope -in @('all', 'emulator') -and (-not $RealPhase)) {
    $doc['android_emulator'] = Invoke-EmulatorBusinessProbe -Binding $buildBindingObj
}
if ($Scope -in @('all', 'real-site')) {
    $doc['real_device'] = Invoke-RealProbeAction -Binding $buildBindingObj -PhaseAction $RealPhase -Python $pythonResolved
}

Write-SimJson -Path $Output -Object $doc
$selected = @()
if ($doc.Contains('android_emulator')) { $selected += $doc['android_emulator'] }
if ($doc.Contains('real_device')) { $selected += $doc['real_device'] }
$allPass = ($selected.Count -gt 0 -and (@($selected | Where-Object { $_.status -ne 'PASS' }).Count -eq 0))
$summary = [ordered]@{
    ok = $allPass
    status = $(if ($allPass) { 'PASS' } else { 'BLOCKED_ENV' })
    candidate_commit = $Commit
    output = $Output
    build_binding_verified = [bool]$buildBindingObj.verified
    android_emulator = $(if ($doc.Contains('android_emulator')) { $doc['android_emulator'].status } else { 'SKIPPED' })
    real_device = $(if ($doc.Contains('real_device')) { $doc['real_device'].status } else { 'SKIPPED' })
}
$summary | ConvertTo-Json -Depth 6
exit $(if ($allPass) { 0 } else { 2 })
