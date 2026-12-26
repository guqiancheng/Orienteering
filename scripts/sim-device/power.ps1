#requires -Version 5.1
# Battery/screen/lock helpers for SIM-DEVICE. Never modifies the security lock.
. (Join-Path $PSScriptRoot 'adb.ps1')

function Get-SimBatterySnapshot {
    param([string]$Serial)
    $res = Invoke-SimAdbShell -Serial $Serial -Command 'dumpsys battery' -AllowFail
    $battery = [ordered]@{
        ac_powered = $null
        usb_powered = $null
        wireless_powered = $null
        status = $null
        level = $null
        updates_stopped = ($res.StdOut -match 'UPDATES STOPPED')
        raw = $res.StdOut.Trim()
    }
    foreach ($line in ($res.StdOut -split "`n")) {
        $t = $line.Trim()
        if ($t -match '^AC powered: (true|false)') { $battery.ac_powered = ($Matches[1] -eq 'true') }
        elseif ($t -match '^USB powered: (true|false)') { $battery.usb_powered = ($Matches[1] -eq 'true') }
        elseif ($t -match '^Wireless powered: (true|false)') { $battery.wireless_powered = ($Matches[1] -eq 'true') }
        elseif ($t -match '^status: (\d+)') { $battery.status = [int]$Matches[1] }
        elseif ($t -match '^level: (\d+)') { $battery.level = [int]$Matches[1] }
    }
    return [pscustomobject]$battery
}

function Get-SimKeyguardState {
    param([string]$Serial)
    $res = Invoke-SimAdbShell -Serial $Serial -Command "dumpsys window policy | grep -E 'showing=|inputRestricted=|occluded=|secure=|isKeyguardSecure=|mIsKeyguardSecure=' | head -12" -AllowFail
    $showing = $false
    $restricted = $false
    foreach ($line in ($res.StdOut -split "`n")) {
        $t = $line.Trim()
        if ($t -match '^showing=true\b') { $showing = $true }
        if ($t -match '^inputRestricted=true\b') { $restricted = $true }
    }
    $secInfo = Resolve-SimKeyguardSecurity -Serial $Serial -PolicyOutput $res.StdOut -Showing $showing
    return [pscustomobject]@{ Showing = $showing; InputRestricted = $restricted; Secure = $secInfo.Secure; SecuritySource = $secInfo.Source; SecurityConflict = [bool]$secInfo.Conflict; Raw = $res.StdOut.Trim() }
}

function Get-SimPowerSnapshot {
    param([string]$Serial)
    $power = Get-SimDevicePowerState -Serial $Serial
    $keyguard = Get-SimKeyguardState -Serial $Serial
    $stayOn = (Invoke-SimAdbShell -Serial $Serial -Command 'settings get global stay_on_while_plugged_in' -AllowFail).StdOut.Trim()
    [void](Invoke-SimAdbShell -Serial $Serial -Command 'dumpsys deviceidle get deep' -AllowFail)
    return [ordered]@{
        serial = $Serial
        awake = $power.Awake
        display_state = $power.DisplayState
        keyguard_showing = $keyguard.Showing
        input_restricted = $keyguard.InputRestricted
        keyguard_secure = $keyguard.Secure
        stay_on_while_plugged_in = $stayOn
        battery = Get-SimBatterySnapshot -Serial $Serial
        captured_at = (Get-Date).ToString('o')
    }
}

function Save-SimPowerState {
    param([string]$Serial, [string]$Path)
    Write-SimJson -Path $Path -Object (Get-SimPowerSnapshot -Serial $Serial)
}

function Test-SimBatteryGate {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [int]$MinLevel = 25
    )
    return Assert-SimBatteryLevelGate -Serial $Serial -MinLevel $MinLevel
}

function Get-SimStayOnWhilePluggedIn {
    param([Parameter(Mandatory = $true)][string]$Serial)
    return (Invoke-SimAdbShell -Serial $Serial -Command 'settings get global stay_on_while_plugged_in' -AllowFail).StdOut.Trim()
}

function Set-SimStayOnWhilePluggedIn {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [Parameter(Mandatory = $true)][string]$Value
    )
    if ($Value -eq 'null' -or [string]::IsNullOrWhiteSpace($Value)) {
        [void](Invoke-SimAdbShell -Serial $Serial -Command 'settings delete global stay_on_while_plugged_in' -AllowFail)
        $expected = 'null'
    } else {
        [void](Invoke-SimAdbShell -Serial $Serial -Command "settings put global stay_on_while_plugged_in $Value" -AllowFail)
        $expected = $Value
    }
    Start-Sleep -Milliseconds 180
    $actual = Get-SimStayOnWhilePluggedIn -Serial $Serial
    $ok = ($actual -eq $expected) -or ($expected -eq 'null' -and [string]::IsNullOrWhiteSpace($actual))
    return [ordered]@{ ok = $ok; expected = $expected; actual = $actual }
}

function Restore-SimStayOnWhilePluggedIn {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [string]$SavedValue = ''
    )
    $target = if ([string]::IsNullOrWhiteSpace($SavedValue)) { 'null' } else { $SavedValue.Trim() }
    if ($target -ne 'null' -and $target -notmatch '^\d+$') {
        return [ordered]@{ ok = $false; expected = $target; actual = (Get-SimStayOnWhilePluggedIn -Serial $Serial); reason = 'invalid_saved_stay_on_bitmask' }
    }
    return Set-SimStayOnWhilePluggedIn -Serial $Serial -Value $target
}

function Restore-SimBatteryRealPower {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        $State = $null
    )
    $reset = Invoke-SimAdbShell -Serial $Serial -Command 'dumpsys battery reset' -AllowFail
    Start-Sleep -Milliseconds 500
    $battery = Get-SimBatterySnapshot -Serial $Serial
    $batteryOk = ($reset.ExitCode -eq 0) -and (-not $battery.updates_stopped) -and ($battery.raw -notmatch 'UPDATES STOPPED') -and
        ($null -ne $battery.usb_powered)
    if ($null -ne $State -and $null -ne $State.battery) {
        # Only verify real power flags match baseline; battery percentage is NOT required to roll back.
        $batteryOk = $batteryOk -and
            ($battery.usb_powered -eq $State.battery.usb_powered) -and
            ($battery.ac_powered -eq $State.battery.ac_powered) -and
            ($battery.wireless_powered -eq $State.battery.wireless_powered)
    }
    return [ordered]@{ ok = $batteryOk; battery = $battery }
}

function Set-SimBatteryUnplugged {
    param(
        [string]$Serial,
        [int]$MinLevel = 25
    )
    $gate = Test-SimBatteryGate -Serial $Serial -MinLevel $MinLevel
    $before = Get-SimBatterySnapshot -Serial $Serial
    if (-not $gate.ok) {
        return [ordered]@{ ok = $false; code = $gate.code; reason = $gate.reason; before = $before; after = $null }
    }
    [void](Invoke-SimAdbShell -Serial $Serial -Command 'dumpsys battery unplug' -AllowFail)
    Start-Sleep -Milliseconds 800
    $after = Get-SimBatterySnapshot -Serial $Serial
    $ok = ($after.ac_powered -eq $false -and $after.usb_powered -eq $false -and $after.wireless_powered -eq $false)
    return [ordered]@{ ok = $ok; before = $before; after = $after }
}

function Set-SimScreenLocked {
    param([string]$Serial)
    $before = Get-SimPowerSnapshot -Serial $Serial
    [void](Invoke-SimAdbShell -Serial $Serial -Command 'input keyevent KEYCODE_SLEEP' -AllowFail)
    $deadline = (Get-Date).AddSeconds(8)
    $off = $false
    $after = $null
    do {
        Start-Sleep -Milliseconds 500
        $after = Get-SimPowerSnapshot -Serial $Serial
        $off = (-not $after.awake) -and $after.keyguard_showing
    } while (-not $off -and (Get-Date) -lt $deadline)
    return [ordered]@{ ok = $off; before = $before; after = $after }
}

function Show-SimOverKeyguard {
    param([string]$Serial)
    $res = Invoke-SimAdbShell -Serial $Serial -Command 'am start -n com.orienteering.app.sim/com.orienteering.app.sim.SimInputInstaller -f 0x00080000' -AllowFail
    return $res.Output
}

function Restore-SimPowerState {
    param(
        [string]$Serial,
        $State = $null,
        [switch]$AttemptUnlock,
        [switch]$SkipBatteryReset,
        [switch]$SkipStayOnRestore
    )
    $steps = @()
    $blockers = @()
    $batteryOk = $true
    if (-not $SkipBatteryReset) {
        $batRes = Restore-SimBatteryRealPower -Serial $Serial -State $State
        $batteryOk = [bool]$batRes.ok
        $steps += [ordered]@{ step = 'battery_reset'; ok = $batteryOk; battery = $batRes.battery }
        if (-not $batteryOk) { $blockers += 'battery_reset_failed' }
    }

    $stayOnOk = $true
    if (-not $SkipStayOnRestore -and $null -ne $State -and ($State.PSObject.Properties.Name -contains 'stay_on_while_plugged_in')) {
        $stayRes = Restore-SimStayOnWhilePluggedIn -Serial $Serial -SavedValue ([string]$State.stay_on_while_plugged_in)
        $stayOnOk = [bool]$stayRes.ok
        $steps += [ordered]@{ step = 'stay_on_while_plugged_in'; ok = $stayOnOk; expected = $stayRes.expected; actual = $stayRes.actual }
        if (-not $stayOnOk) { $blockers += 'stay_on_restore_failed' }
    }

    $baselineAwake = ($null -eq $State) -or [bool]$State.awake
    $baselineKeyguardShowing = ($null -ne $State) -and ($State.PSObject.Properties.Name -contains 'keyguard_showing') -and [bool]$State.keyguard_showing

    if (-not $baselineAwake) {
        # Baseline screen state was asleep: restore screen-off directly and verify !awake.
        # Do not misreport RESTORE_FAILED for keyguard_showing when restoring an asleep baseline.
        $curPower = Get-SimDevicePowerState -Serial $Serial
        if ($curPower.Awake) {
            [void](Invoke-SimAdbShell -Serial $Serial -Command 'input keyevent KEYCODE_SLEEP' -AllowFail)
            Start-Sleep -Milliseconds 900
        }
        $afterPower = Get-SimDevicePowerState -Serial $Serial
        $awakeOk = (-not $afterPower.Awake)
        $steps += [ordered]@{
            step = 'restore_screen_asleep'
            ok = $awakeOk
            expected_awake = $false
            actual_awake = [bool]$afterPower.Awake
        }
        if (-not $awakeOk) { $blockers += 'screen_restore_failed' }
        $ok = $batteryOk -and $stayOnOk -and $awakeOk
        return [ordered]@{ ok = $ok; steps = $steps; blockers = $blockers }
    }

    [void](Invoke-SimAdbShell -Serial $Serial -Command 'input keyevent KEYCODE_WAKEUP' -AllowFail)
    Start-Sleep -Milliseconds 900
    if (-not $AttemptUnlock) { $AttemptUnlock = $true }
    $unlockDetail = $null
    $keyguard = Get-SimKeyguardState -Serial $Serial
    if ($AttemptUnlock -and $keyguard.Showing -and -not $baselineKeyguardShowing) {
        $unlockDetail = Unlock-SimNonSecureKeyguard -Serial $Serial -DurationMs 250 -MaxAttempts 2
        $keyguard = Get-SimKeyguardState -Serial $Serial
    }
    $power = Get-SimDevicePowerState -Serial $Serial
    $awakeOk = [bool]$power.Awake
    $unlockedOk = $baselineKeyguardShowing -or (-not $keyguard.Showing)
    $steps += [ordered]@{
        step = 'wake_unlock'
        ok = ($awakeOk -and $unlockedOk)
        awake = $awakeOk
        keyguard_showing = $keyguard.Showing
        blocked_reason = $(if ($unlockDetail) { [string]$unlockDetail.blocked_reason } else { '' })
    }
    if (-not $awakeOk) { $blockers += 'screen_restore_failed' }
    if (-not $unlockedOk) {
        $blockers += $(if ($unlockDetail -and $unlockDetail.blocked_reason -eq 'unknown_popup_dialog') {
            'unknown_popup_dialog_manual_action_required'
        } else {
            'keyguard_locked_manual_unlock_required'
        })
    }
    $ok = $batteryOk -and $stayOnOk -and $awakeOk -and $unlockedOk
    return [ordered]@{ ok = $ok; steps = $steps; blockers = $blockers }
}
