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

function Test-SimVipValue {
    param($State, [string]$Key, $Expected = $null)
    return ($State.supported -is [bool] -and $State.supported -and
        $State.parse_ok -is [bool] -and $State.parse_ok -and $State.$Key -is [bool] -and
        ($null -eq $Expected -or $State.$Key -eq $Expected))
}

function Test-SimVipBaseline {
    param($State, [string]$Key, [string]$Package)
    $installed = $State.installed.$Package
    return ($installed -is [bool] -and (-not $installed -or (Test-SimVipValue $State.ssru_vip $Key)))
}

function Get-SimSsruVipState {
    param([Parameter(Mandatory = $true)][string]$Serial)
    $ssruProbe = (Invoke-SimAdbShell $Serial 'cmd ssru help' -AllowFail).Output
    $supported = ($ssruProbe -match 'set-vip')
    $dump = $null
    if ($supported) {
        $dump = Invoke-SimAdbShell $Serial 'cmd ssru dump' -AllowFail
        if ($dump.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($dump.Output) -or $dump.Output -match '(?i)Unknown command') {
            $dump = Invoke-SimAdbShell $Serial 'dumpsys ssru' -AllowFail
        }
    }
    return ConvertFrom-SimVipDump $supported $dump
}

function ConvertFrom-SimVipDump {
    param([bool]$Supported, $DumpRes)
    $state = [ordered]@{ supported = $Supported; sim = $null; location = $null; parse_ok = $true; raw = '' }
    if (-not $Supported) { return $state }
    $dumpText = $dumpRes.Output
    $state.raw = $dumpText
    if ($dumpRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($dumpText)) {
        $state.parse_ok = $false
        $state.sim = 'unknown'
        $state.location = 'unknown'
        return $state
    }
    $hasTempVips = ($dumpText -match '(?im)^\s*(?:TempVIPs|TempProtectedAppArray)\s*:\s*\{([^\}]*)\}')
    $tempVipsBody = if ($hasTempVips) { [string]$Matches[1] } else { '' }
    $hasVipSection = ($dumpText -match '(?im)\bvip\b\s*[:\[]|vip\s+list|vip\s+apps|vip\s+packages')
    foreach ($key in @('sim', 'location')) {
        $pkg = if ($key -eq 'sim') { $script:SimPackageName } else { $script:SimLocationPackageName }
        if ($dumpText -match "(?i)$([regex]::Escape($pkg)).{0,80}\bvip\b\s*[:=]\s*(true|false|1|0)\b") {
            $state[$key] = ($Matches[1] -in @('true', '1'))
        } elseif ($hasTempVips) {
            if ($tempVipsBody -match "(?i)$([regex]::Escape($pkg))(?![\w.])\s*[:=]\s*(true|false|1|0)\b") {
                $state[$key] = ($Matches[1] -in @('true', '1'))
            } else {
                $state[$key] = ($tempVipsBody -match "(?i)$([regex]::Escape($pkg))(?![\w.])")
            }
        } elseif ($dumpText -match "(?im)^\s*vip(?:\s+(?:list|apps|packages))?\s*[:\[].*\b$([regex]::Escape($pkg))(?![\w.])") {
            $state[$key] = $true
        } elseif ($hasVipSection -and $dumpText -notmatch [regex]::Escape($pkg)) {
            $state[$key] = $false
        } else {
            $state[$key] = 'unknown'
            $state.parse_ok = $false
        }
    }
    return $state
}

function Open-SimChainLock {
    param([string]$Directory, [string]$Name)
    return [IO.File]::Open((Join-Path $Directory $Name), 'OpenOrCreate', 'ReadWrite', 'None')
}

function Assert-SimBaseline {
    param([string]$Directory, $Cursor, [string]$Role)
    $path = Join-Path $Directory "state-$Role.json"
    if (-not $Cursor.baselines.$Role -or (Get-SimFileSha256 $path) -ne $Cursor.baselines.$Role) {
        throw "D02 missing or changed baseline $Role"
    }
}

# A chain owns one durable cursor. A started but uncommitted phase can only be recovered.
function Get-SimChainAction {
    param($Cursor, [string]$Phase)
    if ($Cursor -and $Cursor.status -ne 'complete') { throw 'D02 interrupted or recovering; restore only' }
    $order = @('A1', 'B', 'A2')
    $done = if ($Cursor) { [array]::IndexOf($order, [string]$Cursor.phase) } else { -1 }
    $requested = [array]::IndexOf($order, $Phase)
    if (($Cursor -and $done -lt 0) -or $requested -lt 0 -or $requested -gt ($done + 1)) {
        throw "D02 out of order: $Phase"
    }
    if ($requested -le $done) { return 'replay' }
    return 'start'
}

function Save-SimDeviceState {
    param([string]$Serial, [string]$Role, [string]$Path)
    $apps = @{}
    foreach ($pkg in @($script:SimPackageName, $script:SimLocationPackageName)) {
        $apps[$pkg] = (Invoke-SimAdbShell $Serial "pm list packages $pkg").StdOut.Trim() -split "`r?`n" -contains "package:$pkg"
    }
    $state = [ordered]@{
        kind = 'device-state'
        role = $Role
        serial = $Serial
        saved_at = (Get-Date).ToString('o')
        installed = $apps
        location_enabled = (Invoke-SimAdbShell $Serial 'cmd location is-location-enabled').StdOut.Trim()
        permissions = [ordered]@{
            sim = Get-SimPermissionStates -Serial $Serial -Package $script:SimPackageName
            location = Get-SimPermissionStates -Serial $Serial -Package $script:SimLocationPackageName
        }
        appops = [ordered]@{
            sim_mock_location = Get-SimAppOpMode -Serial $Serial -Package $script:SimPackageName -Op 'android:mock_location'
            sim_schedule_exact_alarm = Get-SimAppOpMode -Serial $Serial -Package $script:SimPackageName -Op 'SCHEDULE_EXACT_ALARM'
            sim_run_any_in_background = Get-SimAppOpMode -Serial $Serial -Package $script:SimPackageName -Op 'RUN_ANY_IN_BACKGROUND'
            location_mock_location = Get-SimAppOpMode -Serial $Serial -Package $script:SimLocationPackageName -Op 'android:mock_location'
            location_run_any_in_background = Get-SimAppOpMode -Serial $Serial -Package $script:SimLocationPackageName -Op 'RUN_ANY_IN_BACKGROUND'
        }
        deviceidle = [ordered]@{
            sim = [bool]((Invoke-SimAdbShell $Serial 'dumpsys deviceidle whitelist' -AllowFail).Output -match "(?m)^(?:user,)?$([regex]::Escape($script:SimPackageName)),")
            location = [bool]((Invoke-SimAdbShell $Serial 'dumpsys deviceidle whitelist' -AllowFail).Output -match "(?m)^(?:user,)?$([regex]::Escape($script:SimLocationPackageName)),")
        }
        ssru_vip = $null
        notification_wake = (Invoke-SimAdbShell $Serial 'settings get system wakeup_for_keyguard_notification' -AllowFail).StdOut.Trim()
        network = Get-SimNetworkSnapshot -Serial $Serial
        power = Get-SimPowerSnapshot -Serial $Serial
        adb_reverse = @(Get-SimAdbReverseEntries -Serial $Serial)
        adb_forward = @((Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--list')).StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -like "$Serial*" })
    }
    foreach ($key in @('sim','location')) {
        $pkg = if ($key -eq 'sim') { $script:SimPackageName } else { $script:SimLocationPackageName }
        if (-not $apps[$pkg]) {
            $state.permissions[$key] = $null
            foreach ($op in @($state.appops.Keys)) {
                if ($op.StartsWith($key + '_')) { $state.appops[$op] = $null }
            }
        }
    }
    $ssruState = Get-SimSsruVipState -Serial $Serial
    $state.ssru_vip = $ssruState
    $ssruUnknown = $ssruState.supported -and (
        -not (Test-SimVipBaseline $state sim $script:SimPackageName) -or
        -not (Test-SimVipBaseline $state location $script:SimLocationPackageName))
    if ($ssruUnknown -or $state.appops.Values -contains 'unknown' -or $state.location_enabled -notin @('true','false') -or
        $null -eq $state.network.mobile_data -or $null -eq $state.network.airplane_mode_on -or $null -eq $state.network.wifi_on -or
        $null -eq $state.power.battery.usb_powered -or $state.power.battery.raw -match 'UPDATES STOPPED') {
        throw "Incomplete or simulated baseline for $Role"
    }
    Write-SimJson -Path $Path -Object $state
    return $state
}

function Restore-SimPermissionMap {
    param([string]$Serial, [string]$Package, $SavedPermissions)
    $results = @()
    if ($null -eq $SavedPermissions) { return $results }
    for ($pass = 1; $pass -le 6; $pass++) {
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
        Start-Sleep -Milliseconds 600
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
        @{ Key = 'sim_run_any_in_background'; Package = $script:SimPackageName; Op = 'RUN_ANY_IN_BACKGROUND' },
        @{ Key = 'location_mock_location'; Package = $script:SimLocationPackageName; Op = 'android:mock_location' },
        @{ Key = 'location_run_any_in_background'; Package = $script:SimLocationPackageName; Op = 'RUN_ANY_IN_BACKGROUND' }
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
    $current = @((Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--list')).StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -like "$Serial*" })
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
    $after = @((Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--list')).StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -like "$Serial*" })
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
    if ($state.serial -ne $Serial -or $state.role -ne $Role -or $state.kind -ne 'device-state') { throw 'Baseline identity mismatch' }
    if ((Invoke-SimAdb -Serial $Serial -Arguments @('get-state')).StdOut.Trim() -ne 'device') { throw 'Device disconnected' }
    $steps = @()
    $blockers = @()

    # 1. Stop independent feed gracefully (removes its test provider) and terminate both test apps.
    [void](Invoke-SimAdbShell -Serial $Serial -Command "am start -n $($script:SimLocationPackageName)/.FeedController -a $($script:SimLocationPackageName).STOP" -AllowFail)
    Start-Sleep -Milliseconds 1200
    [void](Invoke-SimAdbShell -Serial $Serial -Command "am force-stop $($script:SimLocationPackageName); am force-stop $($script:SimPackageName)" -AllowFail)
    Start-Sleep -Milliseconds 400
    $pids = (Invoke-SimAdbShell -Serial $Serial -Command "printf 'sim='; pidof $($script:SimPackageName); printf 'location='; pidof $($script:SimLocationPackageName); true" -AllowFail).Output.Trim()
    $stopped = $pids -match '^sim=location=$'
    $steps += [ordered]@{ step = 'stop_services'; ok = $stopped; detail = $pids }
    if (-not $stopped) { $blockers += 'test_services_still_running' }

    # MIUI rejects pm grant/revoke while the screen is off or locked. Wake and clear any
    # non-secure keyguard before restoring permissions; Restore-SimPowerState reapplies the
    # saved screen and battery baseline afterwards.
    $preRestorePower = Get-SimDevicePowerState -Serial $Serial
    if (-not $preRestorePower.Awake) {
        [void](Invoke-SimAdbShell -Serial $Serial -Command 'input keyevent KEYCODE_WAKEUP' -AllowFail)
        Start-Sleep -Milliseconds 900
    }
    if ($Serial) {
        $preRestoreKeyguard = Get-SimKeyguardState -Serial $Serial
        if ($preRestoreKeyguard.Showing) {
            [void](Invoke-SimAdbShell -Serial $Serial -Command 'input swipe 600 2300 600 400 120' -AllowFail)
            Start-Sleep -Milliseconds 900
            $preRestoreKeyguard = Get-SimKeyguardState -Serial $Serial
        }
        if ($preRestoreKeyguard.Showing) {
            [void](Invoke-SimAdbShell -Serial $Serial -Command 'wm dismiss-keyguard' -AllowFail)
            Start-Sleep -Milliseconds 900
        }
    }

    # 2. Clear isolated test data, then restore runtime permissions and app-ops to the saved baseline.
    if (-not $SkipDataClear) {
        foreach ($pkg in @($script:SimPackageName, $script:SimLocationPackageName)) {
            if ($state.installed.$pkg -eq $false) {
                # Only remove an isolated package installed by this run.
                if ((Invoke-SimAdbShell $Serial "pm list packages $pkg").StdOut -match "(?m)^package:$([regex]::Escape($pkg))\s*$") {
                    [void](Invoke-SimAdb -Serial $Serial -Arguments @('uninstall', $pkg))
                    if ((Invoke-SimAdbShell $Serial "pm list packages $pkg").StdOut.Trim()) { $blockers += "remove_failed:$pkg" }
                }
                continue
            }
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
    foreach ($key in @('sim', 'location')) {
        $pkg = if ($key -eq 'sim') { $script:SimPackageName } else { $script:SimLocationPackageName }
        if ($state.installed.$pkg -eq $false) { continue }
        $wantWhitelisted = $false
        if ($null -ne $state.deviceidle) { $wantWhitelisted = [bool]$state.deviceidle.$key }
        $wlNow = (Invoke-SimAdbShell $Serial 'dumpsys deviceidle whitelist' -AllowFail).Output
        $isWhitelisted = [bool]($wlNow -match "(?m)^(?:user,)?$([regex]::Escape($pkg)),")
        if ($isWhitelisted -ne $wantWhitelisted) {
            $verb = if ($wantWhitelisted) { '+' } else { '-' }
            [void](Invoke-SimAdbShell $Serial "dumpsys deviceidle whitelist $verb$pkg" -AllowFail)
            Start-Sleep -Milliseconds 250
        }
        $wlAfter = (Invoke-SimAdbShell $Serial 'dumpsys deviceidle whitelist' -AllowFail).Output
        $isAfter = [bool]($wlAfter -match "(?m)^(?:user,)?$([regex]::Escape($pkg)),")
        $steps += [ordered]@{ step = "deviceidle_whitelist:$key"; ok = ($isAfter -eq $wantWhitelisted); expected = $wantWhitelisted; actual = $isAfter }
        if ($isAfter -ne $wantWhitelisted) { $blockers += "deviceidle_whitelist_restore_failed:$key" }
    }
    if ($null -ne $state.ssru_vip -and $state.ssru_vip.supported -eq $true) {
        foreach ($key in @('sim', 'location')) {
            $pkg = if ($key -eq 'sim') { $script:SimPackageName } else { $script:SimLocationPackageName }
            if ($state.installed.$pkg -is [bool] -and -not $state.installed.$pkg) { continue }
            $wantRaw = $state.ssru_vip.$key
            if (-not (Test-SimVipValue $state.ssru_vip $key)) {
                $steps += [ordered]@{ step = "ssru_vip:$key"; ok = $false; expected = $wantRaw; actual = 'unknown'; detail = 'saved ssru VIP baseline is unknown' }
                $blockers += "ssru_vip_restore_failed:$key"
                continue
            }
            $valStr = if ($wantRaw) { 'true' } else { 'false' }
            $ssruRes = Invoke-SimAdbShell -Serial $Serial -Command "cmd ssru set-vip 0 $pkg $valStr" -AllowFail
            Start-Sleep -Milliseconds 200
            $afterVipState = Get-SimSsruVipState -Serial $Serial
            $actualVip = $afterVipState.$key
            $ssruOk = ($ssruRes.ExitCode -eq 0 -and (Test-SimVipValue $afterVipState $key $wantRaw))
            $steps += [ordered]@{ step = "ssru_vip:$key"; ok = $ssruOk; expected = $wantRaw; actual = $actualVip; cmd_exit = $ssruRes.ExitCode; detail = $ssruRes.Output.Trim() }
            if (-not $ssruOk) { $blockers += "ssru_vip_restore_failed:$key" }
        }
    }
    if ($state.notification_wake -match '^[01]$') {
        [void](Invoke-SimAdbShell $Serial "settings put system wakeup_for_keyguard_notification $($state.notification_wake)" -AllowFail)
        Start-Sleep -Milliseconds 200
        $wakeAfter = (Invoke-SimAdbShell $Serial 'settings get system wakeup_for_keyguard_notification' -AllowFail).Output.Trim()
        $steps += [ordered]@{ step = 'notification_wake'; ok = ($wakeAfter -eq $state.notification_wake); expected = $state.notification_wake; actual = $wakeAfter }
        if ($wakeAfter -ne $state.notification_wake) { $blockers += 'notification_wake_restore_failed' }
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

    # 6. Verify no lingering mock test provider label (LocationManager may clear it asynchronously).
    $locDump = '1'
    $providerDeadline = (Get-Date).AddSeconds(8)
    do {
        $locDump = (Invoke-SimAdbShell -Serial $Serial -Command "dumpsys location | grep -c 'gps provider \[mock\]'" -AllowFail).StdOut.Trim()
        if ($locDump -eq '0') { break }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $providerDeadline)
    $providerClear = ($locDump -eq '0') -and ((Invoke-SimAdbShell $Serial 'cmd location is-location-enabled').StdOut.Trim() -eq $state.location_enabled)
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
    return $report
}

# A durable pointer is written before preflight. A new invocation replays
# original snapshots, even after process death or a disconnected second phone.
# When -PreserveOtherPending is set, only entries matching $Pair are updated so
# a single-device staged run never clears another device's pending restoration.
function Restore-SimPair {
    param(
        [string]$Directory,
        $Pair,
        [string]$Journal,
        [switch]$PreserveOtherPending
    )
    $manifestPath = Join-Path $Directory 'restore-manifest.json'
    $existingPending = @()
    if ($PreserveOtherPending) {
        $sourceManifest = $null
        if ($Journal -and (Test-Path -LiteralPath $Journal)) {
            $sourceManifest = Get-Content -LiteralPath $Journal -Encoding UTF8 -Raw | ConvertFrom-Json
        }
        if (-not $sourceManifest -and (Test-Path -LiteralPath $manifestPath)) {
            $sourceManifest = Get-Content -LiteralPath $manifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
        }
        if ($sourceManifest -and $sourceManifest.pending) {
            $existingPending = @($sourceManifest.pending)
        }
    }
    $targetKeys = @{}
    foreach ($device in @($Pair)) {
        if (-not $device) { continue }
        $r = [string]$device.Role
        $s = [string]$device.Serial
        $targetKeys["$r|$s"] = $true
        if ($r) { $targetKeys["role:$r"] = $true }
    }
    $pending = @()
    if ($PreserveOtherPending) {
        foreach ($entry in $existingPending) {
            if (-not $entry) { continue }
            $er = $(if ($entry.PSObject.Properties.Name -contains 'role' -and $entry.role) { [string]$entry.role } else { [string]$entry.Role })
            $es = $(if ($entry.PSObject.Properties.Name -contains 'serial' -and $entry.serial) { [string]$entry.serial } else { [string]$entry.Serial })
            if ($targetKeys.ContainsKey("$er|$es") -or ($es -eq '' -and $er -and $targetKeys.ContainsKey("role:$er"))) { continue }
            $kept = [ordered]@{ role = $er; serial = $es }
            if ($entry.PSObject.Properties.Name -contains 'items' -and $null -ne $entry.items) {
                $kept['items'] = @($entry.items)
            }
            $pending += $kept
        }
    }
    $failedTargets = @()
    $restoredTargets = @()
    foreach ($device in @($Pair)) {
        if (-not $device) { continue }
        $role = [string]$device.Role
        $serial = [string]$device.Serial
        try {
            $report = Restore-SimDeviceState -Serial $serial -Role $role -StatePath (Join-Path $Directory "state-$role.json") -SimDir $Directory
            if ($report.ok) {
                $restoredTargets += [ordered]@{ role = $role; serial = $serial }
                continue
            }
            $items = @($report.blockers)
        } catch { $items = @($_.Exception.Message) }
        $failed = [ordered]@{ role = $role; serial = $serial; items = $items }
        $failedTargets += $failed
        $pending += $failed
    }
    $result = [ordered]@{
        kind = 'restore-manifest'
        directory = $Directory
        complete = ($pending.Count -eq 0)
        targets_complete = ($failedTargets.Count -eq 0)
        restored = $restoredTargets
        failed_targets = $failedTargets
        pending = $pending
    }
    Write-SimJson $manifestPath $result
    if ($Journal) { Write-SimJson $Journal $result }
    return $result
}
