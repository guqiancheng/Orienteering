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
        $actual = 'unknown'
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            [void](Invoke-SimAdbShell -Serial $Serial -Command "appops set $($spec.Package) $($spec.Op) $want" -AllowFail)
            Start-Sleep -Milliseconds (180 + ($attempt - 1) * 150)
            $actualRaw = Get-SimAppOpMode -Serial $Serial -Package $spec.Package -Op $spec.Op
            $actual = Normalize-SimAppOpMode -Mode $actualRaw
            if ($want -eq $actual) { break }
        }
        $results += [ordered]@{ key = $spec.Key; expected = $want; actual = $actual; ok = ($want -eq $actual) }
    }
    return $results
}

function Get-SimOwnedForwardManifestPaths {
    param([string]$SimDir)
    if ([string]::IsNullOrWhiteSpace($SimDir) -or -not (Test-Path -LiteralPath $SimDir)) { return @() }
    $found = @()
    $direct = Join-Path $SimDir 'cdp-forwards.json'
    if (Test-Path -LiteralPath $direct) { $found += [IO.Path]::GetFullPath($direct) }
    foreach ($pattern in @(
        (Join-Path $SimDir '*\cdp-forwards.json'),
        (Join-Path $SimDir 'scenarios\*\cdp-forwards.json')
    )) {
        foreach ($item in @(Get-ChildItem -Path $pattern -File -ErrorAction SilentlyContinue)) {
            $found += $item.FullName
        }
    }
    return @($found | Select-Object -Unique)
}

function Restore-SimAdbForwards {
    param(
        [string]$Serial,
        $SavedForwardLines,
        [string]$OwnedForwardsPath = '',
        [string[]]$OwnedForwardsPaths = @(),
        [string]$RunId = ''
    )
    $current = @((Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--list')).StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -like "$Serial*" })
    $removed = @()
    $skippedAbsent = @()
    $skippedForeign = @()
    $ownedByKey = [ordered]@{}
    $candidatePaths = @()
    if ($OwnedForwardsPath) { $candidatePaths += $OwnedForwardsPath }
    foreach ($p in @($OwnedForwardsPaths)) { if ($p) { $candidatePaths += $p } }
    $candidatePaths = @($candidatePaths | Select-Object -Unique)
    foreach ($manifestPath in $candidatePaths) {
        if (-not (Test-Path -LiteralPath $manifestPath)) { continue }
        try {
            $manifest = Get-Content -LiteralPath $manifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
            if ($manifest -and $manifest.entries) {
                foreach ($entry in @($manifest.entries)) {
                    if (-not $entry -or ([string]$entry.serial -ne $Serial)) { continue }
                    if ($RunId -and $entry.run_id -and ([string]$entry.run_id -ne $RunId)) { continue }
                    $key = "$([string]$entry.serial)|$([int]$entry.local_port)"
                    $ownedByKey[$key] = $entry
                }
            }
        } catch {
            $skippedForeign += [ordered]@{ reason = 'owned_manifest_unreadable'; path = $manifestPath }
        }
    }
    $ownedEntries = @($ownedByKey.Values)
    $ownedTargets = @()
    foreach ($entry in $ownedEntries) {
        $port = [int]$entry.local_port
        $portToken = "tcp:$port"
        $pidVal = [int]$entry.pid
        $expectedRemote = [string]$entry.remote_socket
        $canonicalRemote = "localabstract:webview_devtools_remote_$pidVal"
        if ($pidVal -le 0 -or $expectedRemote -ne $canonicalRemote) {
            $skippedForeign += [ordered]@{ port = $portToken; expected = $expectedRemote; reason = 'invalid_or_ambiguous_ownership' }
            continue
        }
        $matchLine = $current | Where-Object {
            $parts = $_ -split '\s+'
            $parts.Count -ge 3 -and $parts[0] -eq $Serial -and $parts[1] -eq $portToken
        } | Select-Object -First 1
        if (-not $matchLine) {
            $skippedAbsent += $portToken
            continue
        }
        $observedParts = $matchLine -split '\s+'
        $observedRemote = [string]$observedParts[2]
        if ($observedRemote -ne $expectedRemote) {
            $skippedForeign += [ordered]@{ port = $portToken; expected = $expectedRemote; observed = $observedRemote; reason = 'port_reused_by_other_target' }
            continue
        }
        $ownedTargets += [pscustomobject]@{ Port = $portToken; Remote = $expectedRemote }
        $rmRes = Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--remove', $portToken) -AllowFail
        if ($rmRes.ExitCode -eq 0) { $removed += "$portToken -> $expectedRemote" }
        else { $skippedForeign += [ordered]@{ port = $portToken; expected = $expectedRemote; reason = "remove_exit_$($rmRes.ExitCode)" } }
    }
    foreach ($line in @($SavedForwardLines)) {
        if (-not $line) { continue }
        if ($current -contains $line) { continue }
        $parts = $line -split '\s+'
        if ($parts.Count -ge 3 -and $parts[1] -like 'tcp:*') {
            $occupied = $current | Where-Object {
                $cp = $_ -split '\s+'
                $cp.Count -ge 3 -and $cp[0] -eq $Serial -and $cp[1] -eq $parts[1]
            } | Select-Object -First 1
            if (-not $occupied) {
                [void](Invoke-SimAdb -Serial $Serial -Arguments @('forward', $parts[1], $parts[2]) -AllowFail)
            }
        }
    }
    $after = @((Invoke-SimAdb -Serial $Serial -Arguments @('forward', '--list')).StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -like "$Serial*" })
    $savedPresent = $true
    foreach ($line in @($SavedForwardLines)) {
        if ($line -and ($after -notcontains $line)) { $savedPresent = $false }
    }
    $ownedStillBound = $false
    foreach ($t in $ownedTargets) {
        $still = $after | Where-Object {
            $ap = $_ -split '\s+'
            $ap.Count -ge 3 -and $ap[0] -eq $Serial -and $ap[1] -eq $t.Port -and $ap[2] -eq $t.Remote
        } | Select-Object -First 1
        if ($still) { $ownedStillBound = $true }
    }
    $ok = ($savedPresent -and -not $ownedStillBound)
    return [ordered]@{
        ok = $ok
        expected = @($SavedForwardLines)
        actual = $after
        removed = $removed
        skipped_absent = $skippedAbsent
        skipped_foreign = $skippedForeign
    }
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
        [string]$OutDir = '',
        [switch]$SkipDataClear
    )
    $state = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
    if ($state.serial -ne $Serial -or $state.role -ne $Role -or $state.kind -ne 'device-state') { throw 'Baseline identity mismatch' }
    if ((Invoke-SimAdb -Serial $Serial -Arguments @('get-state')).StdOut.Trim() -ne 'device') { throw 'Device disconnected' }
    $steps = @()
    $blockers = @()

    # Strict restoration order:
    # 1. Business completion (stop services & verify mock provider cleared)
    [void](Invoke-SimAdbShell -Serial $Serial -Command "am start -n $($script:SimLocationPackageName)/.FeedController -a $($script:SimLocationPackageName).STOP" -AllowFail)
    Start-Sleep -Milliseconds 1200
    [void](Invoke-SimAdbShell -Serial $Serial -Command "am force-stop $($script:SimLocationPackageName); am force-stop $($script:SimPackageName)" -AllowFail)
    Start-Sleep -Milliseconds 400
    $pids = (Invoke-SimAdbShell -Serial $Serial -Command "printf 'sim='; pidof $($script:SimPackageName); printf 'location='; pidof $($script:SimLocationPackageName); true" -AllowFail).Output.Trim()
    $stopped = $pids -match '^sim=location=$'
    $steps += [ordered]@{ step = 'stop_services'; ok = $stopped; detail = $pids }
    if (-not $stopped) { $blockers += 'test_services_still_running' }

    # 2. Restore real battery power (no percentage rollback required)
    $batRes = Restore-SimBatteryRealPower -Serial $Serial -State $state.power
    $steps += [ordered]@{ step = 'battery_reset'; ok = $batRes.ok; battery = $batRes.battery }
    if (-not $batRes.ok) { $blockers += 'battery_reset_failed' }

    # 3. Restore network and test permissions (wake/non-secure swipe only if needed for MIUI pm grant/revoke)
    $preRestorePower = Get-SimDevicePowerState -Serial $Serial
    if (-not $preRestorePower.Awake) {
        [void](Invoke-SimAdbShell -Serial $Serial -Command 'input keyevent KEYCODE_WAKEUP' -AllowFail)
        Start-Sleep -Milliseconds 900
        $preRestorePower = Get-SimDevicePowerState -Serial $Serial
    }
    if ($Serial -and $preRestorePower.Awake) {
        $preRestoreKeyguard = Get-SimKeyguardState -Serial $Serial
        if ($preRestoreKeyguard.Showing) {
            $preUnlock = Unlock-SimNonSecureKeyguard -Serial $Serial -DurationMs 250 -MaxAttempts 2
            if (-not $preUnlock.ok -and $preUnlock.blocked_reason) {
                $steps += [ordered]@{ step = 'pre_restore_unlock'; ok = $false; blocked_reason = $preUnlock.blocked_reason }
            }
        }
    }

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

    # Owned CDP forward recycling (never delete unrelated forwards) & adb reverse cleanup
    $ownedForwardsPaths = @(Get-SimOwnedForwardManifestPaths -SimDir $SimDir)
    $forward = Restore-SimAdbForwards -Serial $Serial -SavedForwardLines @($state.adb_forward) -OwnedForwardsPaths $ownedForwardsPaths
    $steps += [ordered]@{ step = 'adb_forward'; ok = $forward.ok; expected = $forward.expected; actual = $forward.actual; removed = $forward.removed; skipped_absent = $forward.skipped_absent; skipped_foreign = $forward.skipped_foreign }
    if (-not $forward.ok) { $blockers += 'adb_forward_restore_failed' }
    $reverse = Restore-SimAdbReverses -Serial $Serial -SavedReverseLines @($state.adb_reverse)
    $steps += [ordered]@{ step = 'adb_reverse'; ok = $reverse.ok; expected = $reverse.expected; actual = $reverse.actual }
    if (-not $reverse.ok) { $blockers += 'adb_reverse_restore_failed' }

    # Network back online to the saved baseline.
    $online = Set-SimDeviceOnline -Serial $Serial -Snapshot $state.network
    $steps += [ordered]@{ step = 'network'; ok = $online.ok; detail = $online.after }
    if (-not $online.ok) { $blockers += 'network_restore_failed' }

    # 4. Restore auxiliary settings (deviceidle, ssru VIP, notification_wake; global DND untouched)
    foreach ($key in @('sim', 'location')) {
        $pkg = if ($key -eq 'sim') { $script:SimPackageName } else { $script:SimLocationPackageName }
        if ($state.installed.$pkg -eq $false) { continue }
        $wantWhitelisted = $false
        if ($null -ne $state.deviceidle) { $wantWhitelisted = [bool]$state.deviceidle.$key }
        $isAfter = $null
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            $wlNow = (Invoke-SimAdbShell $Serial 'dumpsys deviceidle whitelist' -AllowFail).Output
            $isWhitelisted = [bool]($wlNow -match "(?m)^(?:user,)?$([regex]::Escape($pkg)),")
            if ($isWhitelisted -eq $wantWhitelisted) {
                $isAfter = $isWhitelisted
                break
            }
            $verb = if ($wantWhitelisted) { '+' } else { '-' }
            [void](Invoke-SimAdbShell $Serial "dumpsys deviceidle whitelist $verb$pkg" -AllowFail)
            Start-Sleep -Milliseconds (250 + ($attempt - 1) * 200)
            $wlAfter = (Invoke-SimAdbShell $Serial 'dumpsys deviceidle whitelist' -AllowFail).Output
            $isAfter = [bool]($wlAfter -match "(?m)^(?:user,)?$([regex]::Escape($pkg)),")
            if ($isAfter -eq $wantWhitelisted) { break }
        }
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
            $ssruRes = $null
            $actualVip = 'unknown'
            $ssruOk = $false
            for ($attempt = 1; $attempt -le 3; $attempt++) {
                $ssruRes = Invoke-SimAdbShell -Serial $Serial -Command "cmd ssru set-vip 0 $pkg $valStr" -AllowFail
                Start-Sleep -Milliseconds (200 + ($attempt - 1) * 250)
                $afterVipState = Get-SimSsruVipState -Serial $Serial
                $actualVip = $afterVipState.$key
                $ssruOk = ($ssruRes.ExitCode -eq 0 -and (Test-SimVipValue $afterVipState $key $wantRaw))
                if ($ssruOk) { break }
            }
            $steps += [ordered]@{ step = "ssru_vip:$key"; ok = $ssruOk; expected = $wantRaw; actual = $actualVip; cmd_exit = $ssruRes.ExitCode; detail = $ssruRes.Output.Trim() }
            if (-not $ssruOk) { $blockers += "ssru_vip_restore_failed:$key" }
        }
    }
    if ($state.notification_wake -match '^[01]$') {
        $wakeAfter = ''
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            [void](Invoke-SimAdbShell $Serial "settings put system wakeup_for_keyguard_notification $($state.notification_wake)" -AllowFail)
            Start-Sleep -Milliseconds (200 + ($attempt - 1) * 150)
            $wakeAfter = (Invoke-SimAdbShell $Serial 'settings get system wakeup_for_keyguard_notification' -AllowFail).Output.Trim()
            if ($wakeAfter -eq $state.notification_wake) { break }
        }
        $steps += [ordered]@{ step = 'notification_wake'; ok = ($wakeAfter -eq $state.notification_wake); expected = $state.notification_wake; actual = $wakeAfter }
        if ($wakeAfter -ne $state.notification_wake) { $blockers += 'notification_wake_restore_failed' }
    }

    # 5. Restore original stay_on_while_plugged_in bitmask
    $savedStayOn = if ($state.power -and ($state.power.PSObject.Properties.Name -contains 'stay_on_while_plugged_in')) { [string]$state.power.stay_on_while_plugged_in } else { '' }
    $stayRes = Restore-SimStayOnWhilePluggedIn -Serial $Serial -SavedValue $savedStayOn
    $steps += [ordered]@{ step = 'stay_on_while_plugged_in'; ok = $stayRes.ok; expected = $stayRes.expected; actual = $stayRes.actual }
    if (-not $stayRes.ok) { $blockers += 'stay_on_restore_failed' }

    # 6. Restore original screen awake/asleep state (battery & stay_on already restored above)
    $power = Restore-SimPowerState -Serial $Serial -State $state.power -AttemptUnlock -SkipBatteryReset -SkipStayOnRestore
    foreach ($entry in $power.steps) { $steps += $entry }
    foreach ($b in $power.blockers) { $blockers += $b }

    # 7. Final readback verification (mock provider cleared + battery/stay_on/screen readback)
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

    $finalBat = Get-SimBatterySnapshot -Serial $Serial
    $finalStay = Get-SimStayOnWhilePluggedIn -Serial $Serial
    $finalPower = Get-SimDevicePowerState -Serial $Serial
    $finalBatOk = (-not $finalBat.updates_stopped) -and ($null -ne $finalBat.usb_powered) -and ($finalBat.usb_powered -eq $state.power.battery.usb_powered) -and ($finalBat.ac_powered -eq $state.power.battery.ac_powered) -and ($finalBat.wireless_powered -eq $state.power.battery.wireless_powered)
    $finalStayExpected = if ([string]::IsNullOrWhiteSpace($savedStayOn)) { 'null' } else { $savedStayOn.Trim() }
    $finalStayOk = ($finalStay -eq $finalStayExpected) -or ($finalStayExpected -eq 'null' -and [string]::IsNullOrWhiteSpace($finalStay))
    $finalAwakeOk = ([bool]$finalPower.Awake -eq [bool]$state.power.awake)
    $finalOk = $finalBatOk -and $finalStayOk -and $finalAwakeOk
    $steps += [ordered]@{
        step = 'final_readback'
        ok = $finalOk
        battery_ok = $finalBatOk
        stay_on_ok = $finalStayOk
        stay_on_expected = $finalStayExpected
        stay_on_actual = $finalStay
        awake_ok = $finalAwakeOk
        awake_expected = [bool]$state.power.awake
        awake_actual = [bool]$finalPower.Awake
    }
    if (-not $finalBatOk) { $blockers += 'final_readback_battery_mismatch' }
    if (-not $finalStayOk) { $blockers += 'final_readback_stay_on_mismatch' }
    if (-not $finalAwakeOk) { $blockers += 'final_readback_screen_mismatch' }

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
    $reportOutDir = if ([string]::IsNullOrWhiteSpace($OutDir)) { $SimDir } else { $OutDir }
    Write-SimJson -Path (Join-Path $reportOutDir ("restore-$Role.json")) -Object $report
    return $report
}

# A durable pointer is written before preflight. A new invocation replays
# original snapshots, even after process death or a disconnected second phone.
# When -PreserveOtherPending is set, only entries matching $Pair are updated so
# a single-device staged run never clears another device's pending restoration.
# When -OutputDir is set, baselines are still read from $Directory while new
# restore-*.json and restore-manifest.json artifacts are written to $OutputDir
# so an earlier failed attempt's forensic files are never overwritten.
function Restore-SimPair {
    param(
        [string]$Directory,
        $Pair,
        [string]$Journal,
        [switch]$PreserveOtherPending,
        [string]$OutputDir = ''
    )
    $reportDir = if ([string]::IsNullOrWhiteSpace($OutputDir)) { $Directory } else { $OutputDir }
    $sourceManifestPath = Join-Path $Directory 'restore-manifest.json'
    $manifestPath = Join-Path $reportDir 'restore-manifest.json'
    $existingPending = @()
    if ($PreserveOtherPending) {
        $sourceManifest = $null
        if ($Journal -and (Test-Path -LiteralPath $Journal)) {
            $sourceManifest = Get-Content -LiteralPath $Journal -Encoding UTF8 -Raw | ConvertFrom-Json
        }
        if (-not $sourceManifest -and (Test-Path -LiteralPath $sourceManifestPath)) {
            $sourceManifest = Get-Content -LiteralPath $sourceManifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
        }
        if (-not $sourceManifest -and $manifestPath -ne $sourceManifestPath -and (Test-Path -LiteralPath $manifestPath)) {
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
            $report = Restore-SimDeviceState -Serial $serial -Role $role -StatePath (Join-Path $Directory "state-$role.json") -SimDir $Directory -OutDir $reportDir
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
