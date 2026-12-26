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
    $res = Invoke-SimAdbShell -Serial $Serial -Command "dumpsys window policy | grep -E 'showing=|inputRestricted=|occluded=' | head -6" -AllowFail
    $showing = $false
    $restricted = $false
    foreach ($line in ($res.StdOut -split "`n")) {
        $t = $line.Trim()
        if ($t -match '^showing=true') { $showing = $true }
        if ($t -match '^inputRestricted=true') { $restricted = $true }
    }
    return [pscustomobject]@{ Showing = $showing; InputRestricted = $restricted; Raw = $res.StdOut.Trim() }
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
        stay_on_while_plugged_in = $stayOn
        battery = Get-SimBatterySnapshot -Serial $Serial
        captured_at = (Get-Date).ToString('o')
    }
}

function Save-SimPowerState {
    param([string]$Serial, [string]$Path)
    Write-SimJson -Path $Path -Object (Get-SimPowerSnapshot -Serial $Serial)
}

function Set-SimBatteryUnplugged {
    param([string]$Serial)
    $before = Get-SimBatterySnapshot -Serial $Serial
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
    param([string]$Serial, $State = $null, [switch]$AttemptUnlock)
    $steps = @()
    $reset = Invoke-SimAdbShell -Serial $Serial -Command 'dumpsys battery reset' -AllowFail
    Start-Sleep -Milliseconds 500
    $battery = Get-SimBatterySnapshot -Serial $Serial
    $batteryOk = $reset.ExitCode -eq 0 -and $battery.raw -notmatch 'UPDATES STOPPED' -and
        $null -ne $battery.usb_powered -and $battery.usb_powered -eq $State.battery.usb_powered -and
        $battery.ac_powered -eq $State.battery.ac_powered -and $battery.wireless_powered -eq $State.battery.wireless_powered
    $steps += [ordered]@{ step = 'battery_reset'; ok = $batteryOk; battery = $battery }

    [void](Invoke-SimAdbShell -Serial $Serial -Command 'input keyevent KEYCODE_WAKEUP' -AllowFail)
    Start-Sleep -Milliseconds 900
    if (-not $AttemptUnlock) { $AttemptUnlock = $true }
    $keyguard = Get-SimKeyguardState -Serial $Serial
    if ($AttemptUnlock -and $keyguard.Showing) {
        [void](Invoke-SimAdbShell -Serial $Serial -Command 'input swipe 600 2300 600 400 120' -AllowFail)
        Start-Sleep -Milliseconds 900
        $keyguard = Get-SimKeyguardState -Serial $Serial
    }
    if ($AttemptUnlock -and $keyguard.Showing) {
        [void](Invoke-SimAdbShell -Serial $Serial -Command 'wm dismiss-keyguard' -AllowFail)
        Start-Sleep -Milliseconds 900
        $keyguard = Get-SimKeyguardState -Serial $Serial
    }
    $power = Get-SimDevicePowerState -Serial $Serial
    $awakeOk = [bool]$power.Awake
    $unlockedOk = -not $keyguard.Showing
    $steps += [ordered]@{
        step = 'wake_unlock'
        ok = ($awakeOk -and $unlockedOk)
        awake = $awakeOk
        keyguard_showing = $keyguard.Showing
    }
    if (-not $State.awake) {
        [void](Invoke-SimAdbShell -Serial $Serial -Command 'input keyevent KEYCODE_SLEEP')
        Start-Sleep -Milliseconds 900
        $awakeOk = -not (Get-SimDevicePowerState -Serial $Serial).Awake
    }
    $ok = $batteryOk -and $awakeOk -and $unlockedOk
    return [ordered]@{
        ok = $ok
        steps = $steps
        blockers = $(if ($ok) { @() } else {
            $list = @()
            if (-not $batteryOk) { $list += 'battery_reset_failed' }
            if (-not $awakeOk) { $list += 'screen_restore_failed' }
            if (-not $unlockedOk) { $list += 'keyguard_locked_manual_unlock_required' }
            $list
        })
    }
}
