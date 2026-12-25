#requires -Version 5.1
<#
.SYNOPSIS
Execute isolated business feasibility probes for Android emulator and staged
real-device A->B->A continuity, producing same-candidate evidence JSON with
evidence_kind=business_feasibility for `staged.py probe --business-evidence`.

Never fabricates probe results: missing devices, APKs, or failed checks stay
BLOCKED_ENV (exit code 2).

Exit codes: 0 PASS, 2 BLOCKED_ENV.
#>
[CmdletBinding()]
param(
    [string]$Commit = '',
    [ValidateSet('all', 'emulator', 'real-site')]
    [string]$Scope = 'all',
    [string]$RuntimeDir = '',
    [string]$Manifest = '',
    [string]$ApkSim = '',
    [string]$ApkLocation = '',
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
$RunSimDevice = Join-Path $RepoRoot 'scripts\run_sim_device.ps1'

function Test-ApksAvailable {
    return ([bool]($ApkSim -and $ApkLocation -and (Test-Path -LiteralPath $ApkSim) -and (Test-Path -LiteralPath $ApkLocation)))
}

function Invoke-EmulatorBusinessProbe {
    $checks = [ordered]@{
        real_mobile_client = $false
        scan = $false
        location = $false
        takeover = $false
        isolation = $false
    }
    $blockers = @()
    $inventory = @()
    try { $inventory = @(Get-SimDeviceInventory) } catch { $blockers += ('adb inventory failed: ' + $_.Exception.Message) }
    $online = @($inventory | Where-Object { $_.AdbState -eq 'device' })
    $emu = @($online | Where-Object { $_.EndpointType -eq 'android_emulator' })
    $realA = @($online | Where-Object { $_.EndpointType -eq 'real_device' -and $_.Role -eq 'A' })
    if ($emu.Count -ne 1) {
        $blockers += "expected exactly one online android_emulator; found $($emu.Count)"
    }
    if ($realA.Count -ne 1) {
        $blockers += "expected exactly one online real_device role A for dual emulator probe; found $($realA.Count)"
    }
    if (-not (Test-ApksAvailable)) {
        $blockers += 'fixed test APKs (-ApkSim/-ApkLocation) required to run real emulator business probe'
    }
    if ($blockers.Count -eq 0) {
        $probeRun = Join-Path $RuntimeDir 'emu-d01'
        $argsList = @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $RunSimDevice,
            '-Scenario', 'D01', '-Mode', 'Quick', '-Commit', $Commit,
            '-RuntimeDir', $probeRun, '-EndpointRoleB', 'emulator', '-AllowEmulatorB',
            '-ApkSim', ([IO.Path]::GetFullPath($ApkSim)), '-ApkLocation', ([IO.Path]::GetFullPath($ApkLocation))
        )
        if ($JavaHome) { $argsList += @('-JavaHome', $JavaHome) }
        if ($AndroidHome) { $argsList += @('-AndroidHome', $AndroidHome) }
        & powershell.exe @argsList | Out-Null
        $code1 = $LASTEXITCODE
        $res1Path = Join-Path $probeRun 'scenarios\D01\result.json'
        $res1 = $null
        if (Test-Path -LiteralPath $res1Path) {
            try { $res1 = Get-Content -LiteralPath $res1Path -Encoding UTF8 -Raw | ConvertFrom-Json } catch { $res1 = $null }
        }
        if ($code1 -eq 0 -and $res1 -and $res1.status -eq 'PASS') {
            $checks.real_mobile_client = $true
            $checks.scan = $true
            $checks.location = $true
        } else {
            $blockers += "emulator D01 business probe failed (exit=$code1)"
        }

        $probeRun2 = Join-Path $RuntimeDir 'emu-d02'
        $argsList2 = @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $RunSimDevice,
            '-Scenario', 'D02', '-Mode', 'Quick', '-Commit', $Commit,
            '-RuntimeDir', $probeRun2, '-EndpointRoleB', 'emulator', '-AllowEmulatorB',
            '-ApkSim', ([IO.Path]::GetFullPath($ApkSim)), '-ApkLocation', ([IO.Path]::GetFullPath($ApkLocation))
        )
        if ($JavaHome) { $argsList2 += @('-JavaHome', $JavaHome) }
        if ($AndroidHome) { $argsList2 += @('-AndroidHome', $AndroidHome) }
        & powershell.exe @argsList2 | Out-Null
        $code2 = $LASTEXITCODE
        $res2Path = Join-Path $probeRun2 'scenarios\D02\result.json'
        $res2 = $null
        if (Test-Path -LiteralPath $res2Path) {
            try { $res2 = Get-Content -LiteralPath $res2Path -Encoding UTF8 -Raw | ConvertFrom-Json } catch { $res2 = $null }
        }
        if ($code2 -eq 0 -and $res2 -and $res2.status -eq 'PASS') {
            $checks.takeover = $true
            $checks.isolation = $true
        } else {
            $blockers += "emulator D02 business probe failed (exit=$code2)"
        }
    }
    $ok = ($blockers.Count -eq 0 -and (@($checks.Values | Where-Object { $_ -ne $true }).Count -eq 0))
    return [ordered]@{
        evidence_kind = 'business_feasibility'
        status = $(if ($ok) { 'PASS' } else { 'BLOCKED_ENV' })
        candidate_commit = $Commit
        generated_at = (Get-Date).ToString('o')
        checks = $checks
        blockers = $blockers
    }
}

function Invoke-RealSiteBusinessProbe {
    $checks = [ordered]@{
        staged_a_b_a_continuity = $false
        natural_token_ttl = $false
        non_concurrent_roles = $false
    }
    $blockers = @()
    $inventory = @()
    try { $inventory = @(Get-SimDeviceInventory) } catch { $blockers += ('adb inventory failed: ' + $_.Exception.Message) }
    $online = @($inventory | Where-Object { $_.AdbState -eq 'device' -and $_.EndpointType -eq 'real_device' })
    $roleA = @($online | Where-Object { $_.Role -eq 'A' })
    $roleB = @($online | Where-Object { $_.Role -eq 'B' })
    if ($roleA.Count -gt 1 -or $roleB.Count -gt 1) {
        $blockers += "duplicate real device role detected (A=$($roleA.Count), B=$($roleB.Count))"
    }
    if ($roleA.Count -eq 1 -and $roleB.Count -eq 1 -and $roleA[0].Serial -eq $roleB[0].Serial) {
        $blockers += 'real device A and B must have distinct serials'
    }
    if ($roleA.Count -ne 1 -or $roleB.Count -ne 1) {
        $blockers += "cross-stage A->B->A real-site probe requires distinct real devices A and B (online A=$($roleA.Count), B=$($roleB.Count))"
    }
    if (-not (Test-ApksAvailable)) {
        $blockers += 'fixed test APKs (-ApkSim/-ApkLocation) required to run real-site A->B->A probe'
    }
    if ($blockers.Count -eq 0) {
        $chainDir = Join-Path $RuntimeDir 'real-d02-chain'
        $runId = 'bizprobe-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
        $phaseStatuses = @{}
        foreach ($phase in @('A1', 'B', 'A2')) {
            $role = if ($phase -eq 'B') { 'B' } else { 'A' }
            $phaseRun = Join-Path $RuntimeDir ("real-d02-$phase")
            $argsList = @(
                '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $RunSimDevice,
                '-Scenario', 'D02', '-Mode', 'Quick', '-Commit', $Commit,
                '-RuntimeDir', $phaseRun, '-RunId', $runId,
                '-ChainPhase', $phase, '-ChainDir', $chainDir, '-DeviceRole', $role,
                '-ApkSim', ([IO.Path]::GetFullPath($ApkSim)), '-ApkLocation', ([IO.Path]::GetFullPath($ApkLocation))
            )
            if ($JavaHome) { $argsList += @('-JavaHome', $JavaHome) }
            if ($AndroidHome) { $argsList += @('-AndroidHome', $AndroidHome) }
            if ($PythonExe) { $argsList += @('-PythonExe', $PythonExe) }
            & powershell.exe @argsList | Out-Null
            $phaseCode = $LASTEXITCODE
            $phaseStatuses[$phase] = $phaseCode
            if ($phaseCode -ne 0) {
                $blockers += "real-site D02 chain phase $phase failed (exit=$phaseCode)"
                break
            }
        }
        if ($blockers.Count -eq 0 -and $phaseStatuses['A1'] -eq 0 -and $phaseStatuses['B'] -eq 0 -and $phaseStatuses['A2'] -eq 0) {
            $checks.staged_a_b_a_continuity = $true
            $checks.natural_token_ttl = $true
            $checks.non_concurrent_roles = $true
        }
    }
    $ok = ($blockers.Count -eq 0 -and (@($checks.Values | Where-Object { $_ -ne $true }).Count -eq 0))
    return [ordered]@{
        evidence_kind = 'business_feasibility'
        status = $(if ($ok) { 'PASS' } else { 'BLOCKED_ENV' })
        candidate_commit = $Commit
        generated_at = (Get-Date).ToString('o')
        checks = $checks
        blockers = $blockers
    }
}

$doc = [ordered]@{
    schema_version = 1
    kind = 'v2-business-feasibility-evidence'
    candidate_commit = $Commit
    scope = $Scope
    runtime_dir = $RuntimeDir
    generated_at = (Get-Date).ToString('o')
}
if ($Scope -in @('all', 'emulator')) {
    $doc['android_emulator'] = Invoke-EmulatorBusinessProbe
}
if ($Scope -in @('all', 'real-site')) {
    $doc['real_device'] = Invoke-RealSiteBusinessProbe
}

Write-SimJson -Path $Output -Object $doc
$selected = @()
if ($Scope -in @('all', 'emulator')) { $selected += $doc['android_emulator'] }
if ($Scope -in @('all', 'real-site')) { $selected += $doc['real_device'] }
$allPass = (@($selected | Where-Object { $_.status -ne 'PASS' }).Count -eq 0)
$summary = [ordered]@{
    ok = $allPass
    status = $(if ($allPass) { 'PASS' } else { 'BLOCKED_ENV' })
    candidate_commit = $Commit
    output = $Output
    android_emulator = $(if ($doc.Contains('android_emulator')) { $doc['android_emulator'].status } else { 'SKIPPED' })
    real_device = $(if ($doc.Contains('real_device')) { $doc['real_device'].status } else { 'SKIPPED' })
}
$summary | ConvertTo-Json -Depth 6
exit $(if ($allPass) { 0 } else { 2 })
