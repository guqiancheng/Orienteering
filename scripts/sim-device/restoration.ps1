#requires -Version 5.1
# State snapshot and restoration for SIM-DEVICE. Every scenario saves state first
# and restores battery, network, location, test authorizations, forwards, services
# and isolated test data in finally. Unfinished restoration writes a restore
# manifest and blocks the run.
. (Join-Path $PSScriptRoot 'adb.ps1')
. (Join-Path $PSScriptRoot 'network.ps1')
. (Join-Path $PSScriptRoot 'power.ps1')

$script:SimPackageName = 'com.orienteering.app.sim'
$script:SimLocationPackageName = 'com.orienteering.sim.location'

function Normalize-SimAppOpMode {
    param([string]$Mode)
    if ([string]::IsNullOrWhiteSpace($Mode)) { return 'default' }
    if ($Mode.StartsWith('default')) { return 'default' }
    return $Mode
}

function Save-SimDeviceState {
    param([string]$Serial, [string]$Role, [string]$Path)
    $state = [ordered]@{
        kind = 'device-state'
        role = $Role
        serial = $Serial
        saved_at = (Get-Date).ToString('o')
        permissions = [ordered]@{
            sim = Get-SimPermissionStates -Serial $Serial -Package $script:SimPackageName
            location = Get-SimPermissionStates -Serial $Serial -Package $script:SimLocationPackageName
        }
        appops = [ordered]@{
            sim_mock_location = Get-SimAppOpMode -Serial $Serial -Package $script:SimPackageName -Op 'android:mock_location'
            sim_schedule_exact_alarm = Get-SimAppOpMode -Serial $Serial -Package $script:SimPackageName -Op 'SCHEDULE_EXACT_ALARM'
            location_mock_location = Get-SimAppOpMode -Serial $Serial -Package $script:SimLocationPackageName -Op 'android:mock_location'
        }
        network = Get-SimNetworkSnapshot -Serial $Serial
        power = Get-SimPowerSnapshot -Serial $Serial
        adb_reverse = @(Get-SimAdbReverseEntries -Serial $Serial)
        adb_forward = @((Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--list') -AllowFail).StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -like "$Serial*" })
    }
    Write-SimJson -Path $Path -Object $state
    return $state
}

function Restore-SimPermissionMap {
    param([string]$Serial, [string]$Package, $SavedPermissions)
    $results = @()
    if ($null -eq $SavedPermissions) { return $results }
    for ($pass = 1; $pass -le 3; $pass++) {
        $current = Get-SimPermissionStates -Serial $Serial -Package $Package
        $pending = $false
        foreach ($prop in $SavedPermissions.PSObject.Properties) {
            $fullPerm = $prop.Name
            $want = [bool]$prop.Value.Granted
            $have = $false
            if ($current.Contains($fullPerm)) { $have = [bool]$current[$fullPerm].Granted }
            if ($have -eq $want) { continue }
            $pending = $true
            if ($want) {
                [void](Invoke-SimAdbShell -Serial $Serial -Command "pm grant $Package $fullPerm" -AllowFail)
            } else {
                [void](Invoke-SimAdbShell -Serial $Serial -Command "pm revoke $Package $fullPerm" -AllowFail)
            }
        }
        Start-Sleep -Milliseconds 450
        if (-not $pending) { break }
    }
    $final = Get-SimPermissionStates -Serial $Serial -Package $Package
    foreach ($prop in $SavedPermissions.PSObject.Properties) {
        $fullPerm = $prop.Name
        $want = [bool]$prop.Value.Granted
        $have = $false
        if ($final.Contains($fullPerm)) { $have = [bool]$final[$fullPerm].Granted }
        $results += [ordered]@{ permission = $fullPerm; expected = $want; actual = $have; ok = ($want -eq $have) }
    }
    return $results
}

function Restore-SimAppOps {
    param([string]$Serial, $SavedAppOps)
    $results = @()
    $specs = @(
        @{ Key = 'sim_mock_location'; Package = $script:SimPackageName; Op = 'android:mock_location' },
        @{ Key = 'sim_schedule_exact_alarm'; Package = $script:SimPackageName; Op = 'SCHEDULE_EXACT_ALARM' },
        @{ Key = 'location_mock_location'; Package = $script:SimLocationPackageName; Op = 'android:mock_location' }
    )
    foreach ($spec in $specs) {
        $wantRaw = ''
        if ($null -ne $SavedAppOps) { $wantRaw = [string]$SavedAppOps.($spec.Key) }
        if ([string]::IsNullOrWhiteSpace($wantRaw)) { continue }
        $want = Normalize-SimAppOpMode -Mode $wantRaw
        $modeToSet = $want
        if ($want -eq 'default') { $modeToSet = 'default' }
        [void](Invoke-SimAdbShell -Serial $Serial -Command "appops set $($spec.Package) $($spec.Op) $modeToSet" -AllowFail)
        Start-Sleep -Milliseconds 180
        $actualRaw = Get-SimAppOpMode -Serial $Serial -Package $spec.Package -Op $spec.Op
        $actual = Normalize-SimAppOpMode -Mode $actualRaw
        $results += [ordered]@{ key = $spec.Key; expected = $want; actual = $actual; ok = ($want -eq $actual) }
    }
    return $results
}

function Restore-SimAdbForwards {
    param([string]$Serial, $SavedForwardLines)
    $current = @((Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--list') -AllowFail).StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -like "$Serial*" })
    foreach ($line in $current) {
        if ($SavedForwardLines -contains $line) { continue }
        $parts = $line -split '\s+'
        if ($parts.Count -ge 2 -and $parts[1] -like 'tcp:*') {
            [void](Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--remove', $parts[1]) -AllowFail)
        }
    }
    foreach ($line in @($SavedForwardLines)) {
        if ($current -contains $line) { continue }
        $parts = $line -split '\s+'
        if ($parts.Count -ge 3 -and $parts[1] -like 'tcp:*') {
            [void](Invoke-SimAdb -Serial $Serial -Arguments @('forward', $parts[1], $parts[2]) -AllowFail)
        }
    }
    $after = @((Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--list') -AllowFail).StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -like "$Serial*" })
    $ok = (($after -join "`n") -eq (@($SavedForwardLines) -join "`n"))
    return [ordered]@{ ok = $ok; expected = @($SavedForwardLines); actual = $after }
}

function Restore-SimAdbReverses {
    param([string]$Serial, $SavedReverseLines)
    $current = @(Get-SimAdbReverseEntries -Serial $Serial)
    foreach ($line in $current) {
        if ($SavedReverseLines -contains $line) { continue }
        $parts = $line -split '\s+'
        if ($parts.Count -ge 2 -and $parts[1] -like 'tcp:*') {
            [void](Invoke-SimAdb -Serial $Serial -Arguments @('reverse', '--remove', $parts[1]) -AllowFail)
        }
    }
    $after = @(Get-SimAdbReverseEntries -Serial $Serial)
    $ok = (($after -join "`n") -eq (@($SavedReverseLines) -join "`n"))
    return [ordered]@{ ok = $ok; expected = @($SavedReverseLines); actual = $after }
}

function Restore-SimDeviceState {
    param(
        [string]$Serial,
        [string]$Role,
        [string]$StatePath,
        [string]$SimDir,
        [switch]$SkipDataClear
    )
    $state = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
    $steps = @()
    $blockers = @()

    # 1. Stop independent feed gracefully (removes its test provider) and terminate both test apps.
    [void](Invoke-SimAdbShell -Serial $Serial -Command "am start -n $($script:SimLocationPackageName)/.FeedController -a $($script:SimLocationPackageName).STOP" -AllowFail)
    Start-Sleep -Milliseconds 900
    [void](Invoke-SimAdbShell -Serial $Serial -Command "am force-stop $($script:SimLocationPackageName); am force-stop $($script:SimPackageName)" -AllowFail)
    Start-Sleep -Milliseconds 400
    $pids = (Invoke-SimAdbShell -Serial $Serial -Command "printf 'sim='; pidof $($script:SimPackageName); printf 'location='; pidof $($script:SimLocationPackageName); true" -AllowFail).Output.Trim()
    $stopped = ($pids -notmatch 'sim=\d' -and $pids -notmatch 'location=\d')
    $steps += [ordered]@{ step = 'stop_services'; ok = $stopped; detail = $pids }
    if (-not $stopped) { $blockers += 'test_services_still_running' }

    # 2. Clear isolated test data, then restore runtime permissions and app-ops to the saved baseline.
    if (-not $SkipDataClear) {
        foreach ($pkg in @($script:SimPackageName, $script:SimLocationPackageName)) {
            $clear = Invoke-SimAdbShell -Serial $Serial -Command "pm clear $pkg" -AllowFail
            $ok = ($clear.Output -match 'Success')
            $steps += [ordered]@{ step = "clear_$pkg"; ok = $ok; detail = $clear.Output.Trim() }
            if (-not $ok) { $blockers += "clear_failed:$pkg" }
        }
    }
    $simPerm = @(Restore-SimPermissionMap -Serial $Serial -Package $script:SimPackageName -SavedPermissions $state.permissions.sim)
    $locPerm = @(Restore-SimPermissionMap -Serial $Serial -Package $script:SimLocationPackageName -SavedPermissions $state.permissions.location)
    foreach ($entry in $simPerm) {
        $steps += [ordered]@{ step = "sim_permission:$($entry.permission)"; ok = $entry.ok; expected = $entry.expected; actual = $entry.actual }
        if (-not $entry.ok) { $blockers += "sim_permission_restore_failed:$($entry.permission)" }
    }
    foreach ($entry in $locPerm) {
        $steps += [ordered]@{ step = "location_permission:$($entry.permission)"; ok = $entry.ok; expected = $entry.expected; actual = $entry.actual }
        if (-not $entry.ok) { $blockers += "location_permission_restore_failed:$($entry.permission)" }
    }
    $appOps = @(Restore-SimAppOps -Serial $Serial -SavedAppOps $state.appops)
    foreach ($entry in $appOps) {
        $steps += [ordered]@{ step = "appop:$($entry.key)"; ok = $entry.ok; expected = $entry.expected; actual = $entry.actual }
        if (-not $entry.ok) { $blockers += "appop_restore_failed:$($entry.key)" }
    }

    # 3. Remove test forwards/reverses and keep only the saved baseline.
    $forward = Restore-SimAdbForwards -Serial $Serial -SavedForwardLines @($state.adb_forward)
    $steps += [ordered]@{ step = 'adb_forward'; ok = $forward.ok; expected = $forward.expected; actual = $forward.actual }
    if (-not $forward.ok) { $blockers += 'adb_forward_restore_failed' }
    $reverse = Restore-SimAdbReverses -Serial $Serial -SavedReverseLines @($state.adb_reverse)
    $steps += [ordered]@{ step = 'adb_reverse'; ok = $reverse.ok; expected = $reverse.expected; actual = $reverse.actual }
    if (-not $reverse.ok) { $blockers += 'adb_reverse_restore_failed' }

    # 4. Network back online to the saved baseline.
    $online = Set-SimDeviceOnline -Serial $Serial -Snapshot $state.network
    $steps += [ordered]@{ step = 'network'; ok = $online.ok; detail = $online.after }
    if (-not $online.ok) { $blockers += 'network_restore_failed' }

    # 5. Battery reset and screen awake/unlocked.
    $power = Restore-SimPowerState -Serial $Serial -State $state.power -AttemptUnlock
    foreach ($entry in $power.steps) { $steps += $entry }
    foreach ($b in $power.blockers) { $blockers += $b }

    # 6. Verify no lingering mock test provider label.
    $locDump = (Invoke-SimAdbShell -Serial $Serial -Command "dumpsys location | grep -c 'gps provider \[mock\]'" -AllowFail).StdOut.Trim()
    $providerClear = ($locDump -eq '0')
    $steps += [ordered]@{ step = 'mock_provider_cleared'; ok = $providerClear; detail = $locDump }
    if (-not $providerClear) { $blockers += 'mock_provider_still_registered' }

    $ok = ($blockers.Count -eq 0)
    $report = [ordered]@{
        kind = 'restore'
        role = $Role
        serial = $Serial
        restored_at = (Get-Date).ToString('o')
        ok = $ok
        blockers = $blockers
        steps = $steps
    }
    Write-SimJson -Path (Join-Path $SimDir ("restore-$Role.json")) -Object $report
    if (-not $ok) {
        Write-SimJson -Path (Join-Path $SimDir 'restore-manifest.json') -Object ([ordered]@{
            kind = 'restore-manifest'
            generated_at = (Get-Date).ToString('o')
            complete = $false
            pending = @($blockers | ForEach-Object { [ordered]@{ role = $Role; serial = $Serial; item = $_ } })
        })
    }
    return $report
}
