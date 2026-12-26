#requires -Version 5.1
<#
.SYNOPSIS
SIM-DEVICE preflight: match both Xiaomi phones, install/verify the two test apps,
grant runtime permissions with standard pm/appops commands and re-verify the real
granted state. Never touches the formal com.orienteering.app package data or the
system security lock.

Exit codes: 0 ready, 2 BLOCKED_ENV (missing device/install blocked/permission denied/...).
#>
[CmdletBinding()]
param(
    [string]$SimDir = '',
    [string]$ApkSim = '',
    [string]$ApkLocation = '',
    [switch]$Install,
    [switch]$ForceInstall,
    [string]$BaselineDir = '',
    [switch]$NoGrant,
    [string]$ExpectedSerialA = '',
    [string]$ExpectedSerialB = '',
    [switch]$AllowEmulatorB,
    [ValidateSet('', 'real', 'emulator')]
    [string]$EndpointRoleB = '',
    [ValidateSet('', 'A', 'B')]
    [string]$OnlyRole = '',
    [switch]$PreserveNetworkState,
    [switch]$JsonOnly
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'restoration.ps1')
# Standalone diagnostics must not change the devices. Single-role staged preflight only
# requires the active role's expected serial; dual preflight keeps requiring both roles.
$expectedSerials = @()
if ($OnlyRole -eq 'A') { $expectedSerials = @($ExpectedSerialA) }
elseif ($OnlyRole -eq 'B') { $expectedSerials = @($ExpectedSerialB) }
else { $expectedSerials = @($ExpectedSerialA, $ExpectedSerialB) }
$expectedReady = (@($expectedSerials | Where-Object { [string]::IsNullOrWhiteSpace([string]$_) }).Count -eq 0)
$managed = [bool]($Install -and $expectedReady -and $BaselineDir -and
    (Test-Path -LiteralPath (Join-Path $BaselineDir 'restore-manifest.json')))
if (-not $managed) {
    if ($Install -or $ForceInstall) { throw 'Use run_sim_device.ps1 for managed installation' }
    $NoGrant = $true
}

if ([string]::IsNullOrWhiteSpace($SimDir)) {
    $SimDir = Join-Path $env:TEMP ('orienteering-sim-device\preflight-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
}
$SimDir = [IO.Path]::GetFullPath($SimDir)
New-Item -ItemType Directory -Path $SimDir -Force | Out-Null

$SimPackage = 'com.orienteering.app.sim'
$LocationPackage = 'com.orienteering.sim.location'
$FormalPackage = 'com.orienteering.app'
$SimPermissions = @('ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'POST_NOTIFICATIONS', 'CAMERA')
$LocationPermissions = @('ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'POST_NOTIFICATIONS')

$startedAt = (Get-Date).ToString('o')
$result = [ordered]@{
    kind = 'preflight'
    generated_at = $startedAt
    sim_dir = $SimDir
    ok = $false
    exit_code = 2
    install_requested = [bool]$Install
    devices = @()
    blockers = @()
    host_lan_ip = ''
}
$originalState = [ordered]@{
    kind = 'preflight-original-state'
    generated_at = $startedAt
    devices = @()
}

function Add-PreflightBlocker {
    param($Device, [string]$Code, [string]$Message)
    $entry = [ordered]@{ code = $Code; message = $Message }
    if ($null -ne $Device) {
        $entry.device = $Device.role
        $entry.message = "[$($Device.serial)] $Message"
        $Device.blockers += [pscustomobject]$entry
    }
    $script:result.blockers += [pscustomobject]$entry
}

try {
    $script:result.host_lan_ip = Get-SimHostLanIp
} catch {
    Add-PreflightBlocker $null 'HOST_IP_UNAVAILABLE' $_.Exception.Message
}

$pair = $null
try {
    if ($OnlyRole) {
        $expectedForRole = $(if ($OnlyRole -eq 'A') { $ExpectedSerialA } else { $ExpectedSerialB })
        $pair = @(Get-SimRoleDevice -Role $OnlyRole -ExpectedSerial $expectedForRole -AllowEmulatorB:$AllowEmulatorB -EndpointRoleB $EndpointRoleB)
    } else {
        $pair = @(Get-SimDevicePair -ExpectedSerialA $ExpectedSerialA -ExpectedSerialB $ExpectedSerialB -AllowEmulatorB:$AllowEmulatorB -EndpointRoleB $EndpointRoleB)
    }
} catch {
    Add-PreflightBlocker $null 'DEVICE_PAIR_UNAVAILABLE' $_.Exception.Message
}

if ($null -ne $pair) {
    foreach ($device in $pair) {
        if ($OnlyRole -and $device.Role -ne $OnlyRole) { continue }
        $deviceDir = Join-Path $SimDir ('preflight\' + $device.Role)
        New-Item -ItemType Directory -Path $deviceDir -Force | Out-Null
        $dev = [ordered]@{
            role = $device.Role
            label = $device.Label
            serial = $device.Serial
            ro_serialno = $(if ($device.PSObject.Properties.Name -contains 'HardwareSerial') { [string]$device.HardwareSerial } else { '' })
            model = $device.Model
            product = $device.Product
            android_release = $device.AndroidRelease
            sdk = $device.Sdk
            endpoint_type = $device.EndpointType
            is_emulator = [bool]$device.IsEmulator
            hardware_markers = $device.HardwareMarkers
            webview = ''
            formal_package = $null
            battery = $null
            packages = [ordered]@{}
            appops = [ordered]@{}
            run_as_ok = $false
            adb_reverse = @()
            network = $null
            power = $null
            blockers = @()
        }
        $orig = [ordered]@{
            role = $device.Role
            serial = $device.Serial
            permissions = [ordered]@{}
            appops = [ordered]@{}
            network = $null
            power = $null
        }

        try {
            # Environment facts and real battery gate (>=25%, no UPDATES STOPPED, readable level).
            $webviewRes = Invoke-SimAdbShell -Serial $device.Serial -Command "dumpsys webviewupdate | grep -i 'Current WebView package' | head -1" -AllowFail
            $dev.webview = $webviewRes.Output.Trim()
            $batGate = Assert-SimBatteryLevelGate -Serial $device.Serial -MinLevel 25
            $batRead = $batGate.readout
            $dev.battery = [ordered]@{
                level = $batRead.Level
                updates_stopped = [bool]$batRead.UpdatesStopped
                ac_powered = $batRead.AcPowered
                usb_powered = $batRead.UsbPowered
                wireless_powered = $batRead.WirelessPowered
                readable = [bool]$batRead.Readable
                gate_ok = [bool]$batGate.ok
                gate_code = [string]$batGate.code
            }
            if (-not $batGate.ok -and $device.EndpointType -ne 'android_emulator') {
                Add-PreflightBlocker $dev $batGate.code $batGate.reason
            }

            # Formal package must stay installed with its data untouched (read-only inspection).
            $formal = Get-SimInstalledApk -Serial $device.Serial -Package $FormalPackage
            $formalDataDir = (Invoke-SimAdbShell -Serial $device.Serial -Command "pm path $FormalPackage" -AllowFail).Output.Trim()
            $dev.formal_package = [ordered]@{
                installed = [bool]$formal.Installed
                path = $formal.Path
                version_name = $formal.VersionName
                version_code = $formal.VersionCode
                first_install_time = $formal.FirstInstallTime
                last_update_time = $formal.LastUpdateTime
            }
            if (-not $formal.Installed -and $device.EndpointType -ne 'android_emulator') {
                Add-PreflightBlocker $dev 'FORMAL_PACKAGE_MISSING' "Formal package $FormalPackage is not installed on $($device.Serial)"
            }

            # MIUI can reject pm grant while the device is asleep/locked: wake and dismiss a non-secure keyguard first.
            $prePower = Get-SimDevicePowerState -Serial $device.Serial
            if ($managed -and -not $prePower.Awake) {
                [void](Invoke-SimAdbShell -Serial $device.Serial -Command "input keyevent KEYCODE_WAKEUP" -AllowFail)
                Start-Sleep -Milliseconds 800
                $prePower = Get-SimDevicePowerState -Serial $device.Serial
            }
            if ($managed -and $prePower.Awake -and $prePower.KeyguardShowing) {
                $unlockPre = Unlock-SimNonSecureKeyguard -Serial $device.Serial -DurationMs 250 -MaxAttempts 2
                if (-not $unlockPre.ok -and $unlockPre.blocked_reason -eq 'unknown_popup_dialog') {
                    Add-PreflightBlocker $dev 'UNKNOWN_POPUP_DIALOG' "Unknown dialog blocking keyguard on $($device.Serial): $($unlockPre.focus)"
                }
            }

            # Test packages: verify hash, optionally install from local APK with adb install -r.
            $packageSpecs = @(
                @{ Key = 'sim'; Package = $SimPackage; Apk = $ApkSim; Perms = $SimPermissions },
                @{ Key = 'location'; Package = $LocationPackage; Apk = $ApkLocation; Perms = $LocationPermissions }
            )
            foreach ($spec in $packageSpecs) {
                $pkg = $spec.Package
                $expectedSha = ''
                if ($spec.Apk) {
                    if (-not (Test-Path -LiteralPath $spec.Apk)) {
                        Add-PreflightBlocker $dev 'APK_NOT_FOUND' "APK not found for $pkg : $($spec.Apk)"
                    } else {
                        $expectedSha = Get-SimFileSha256 -Path $spec.Apk
                    }
                }
                $before = Get-SimInstalledApk -Serial $device.Serial -Package $pkg
                $needInstall = (-not $before.Installed) -or $ForceInstall -or ($Install -and $expectedSha -and ($before.Sha256 -ne $expectedSha))
                $installedNow = $false
                $installOutput = ''
                if ($managed -and $needInstall) {
                    if (-not $spec.Apk -or -not (Test-Path -LiteralPath $spec.Apk)) {
                        Add-PreflightBlocker $dev 'APK_REQUIRED' "$pkg is missing on device and no APK was supplied"
                    } else {
                        $installRes = Invoke-SimAdb -Serial $device.Serial -Arguments @('install', '-r', $spec.Apk) -TimeoutMs 300000 -AllowFail
                        $installOutput = $installRes.Output
                        $installedNow = $true
                        if ($installRes.ExitCode -ne 0 -or ($installRes.Output -notmatch 'Success')) {
                            $code = 'INSTALL_FAILED'
                            if ($installRes.Output -match 'INSTALL_FAILED_USER_RESTRICTED') { $code = 'INSTALL_BLOCKED_USER_RESTRICTED' }
                            elseif ($installRes.Output -match 'INSTALL_FAILED_UPDATE_INCOMPATIBLE') { $code = 'INSTALL_SIGNATURE_MISMATCH' }
                            Add-PreflightBlocker $dev $code "adb install -r $pkg failed: $($installRes.Output)"
                        }
                    }
                }
                if ($installedNow) { Start-Sleep -Milliseconds 1000 }
                $after = Get-SimInstalledApk -Serial $device.Serial -Package $pkg
                $pkgInfo = [ordered]@{
                    installed = [bool]$after.Installed
                    path = $after.Path
                    sha256 = $after.Sha256
                    expected_sha256 = $expectedSha
                    version_name = $after.VersionName
                    version_code = $after.VersionCode
                    first_install_time = $after.FirstInstallTime
                    last_update_time = $after.LastUpdateTime
                    installed_now = $installedNow
                    install_output = $installOutput
                    permissions = [ordered]@{}
                }
                if ($installedNow -and $after.Installed -and $expectedSha -and ($after.Sha256 -ne $expectedSha)) {
                    Add-PreflightBlocker $dev 'INSTALLED_HASH_MISMATCH' "$pkg installed sha256 $($after.Sha256) != APK $expectedSha"
                }
                if ($after.Installed -and -not $after.Sha256) {
                    Add-PreflightBlocker $dev 'INSTALLED_HASH_UNKNOWN' "Unable to compute installed sha256 for $pkg"
                }
                $dev.packages[$spec.Key] = $pkgInfo
                $orig.permissions[$spec.Key] = Get-SimPermissionStates -Serial $device.Serial -Package $pkg

                # Standard runtime permission grants + independent verification of granted=true.
                # Re-check in convergence passes because MIUI may settle async after pm grant.
                if ($after.Installed -and -not $NoGrant) {
                    for ($pass = 1; $pass -le 5; $pass++) {
                        $current = Get-SimPermissionStates -Serial $device.Serial -Package $pkg
                        $missing = @()
                        foreach ($perm in $spec.Perms) {
                            $fullPerm = "android.permission.$perm"
                            $declared = $false
                            if ($current.Contains($fullPerm)) { $declared = [bool]$current[$fullPerm].Declared }
                            if (-not $declared) {
                                if ($pass -eq 1) { Add-PreflightBlocker $dev 'PERMISSION_NOT_DECLARED' "$pkg does not declare $fullPerm" }
                                continue
                            }
                            if (-not $current[$fullPerm].Granted) { $missing += $fullPerm }
                        }
                        if ($missing.Count -eq 0) {
                            if ($pass -ge 2) { break }
                            Start-Sleep -Milliseconds 550
                            continue
                        }
                        foreach ($fullPerm in $missing) {
                            $grantRes = Invoke-SimAdbShell -Serial $device.Serial -Command "pm grant $pkg $fullPerm" -AllowFail
                            if ($grantRes.ExitCode -ne 0 -or $grantRes.Output) {
                                $dev.packages[$spec.Key]['grant_error'] = "$fullPerm -> $($grantRes.Output)"
                            }
                        }
                        Start-Sleep -Milliseconds 550
                    }
                }
                Start-Sleep -Milliseconds 500
                $finalStates = Get-SimPermissionStates -Serial $device.Serial -Package $pkg
                foreach ($perm in $spec.Perms) {
                    $fullPerm = "android.permission.$perm"
                    $state = [ordered]@{ declared = $false; granted = $false }
                    if ($finalStates.Contains($fullPerm)) {
                        $state.declared = [bool]$finalStates[$fullPerm].Declared
                        $state.granted = [bool]$finalStates[$fullPerm].Granted
                    }
                    $pkgInfo.permissions[$perm] = $state
                    if ($after.Installed -and $state.declared -and -not $state.granted) {
                        Add-PreflightBlocker $dev 'PERMISSION_NOT_GRANTED' "$pkg $fullPerm is still granted=false"
                    }
                }

                # run-as availability (needed for isolated evidence collection).
                $runAs = Invoke-SimAdbShell -Serial $device.Serial -Command "run-as $pkg id" -AllowFail
                if ($spec.Key -eq 'sim') {
                    $dev.run_as_ok = ($runAs.ExitCode -eq 0 -and $runAs.Output -match 'uid=')
                    if (-not $dev.run_as_ok) { Add-PreflightBlocker $dev 'RUN_AS_UNAVAILABLE' "run-as $pkg failed: $($runAs.Output)" }
                }
            }

            # AppOps: mock location source (independent location app) + exact alarm for the SIM app.
            $orig.appops['sim_mock_location'] = Get-SimAppOpMode -Serial $device.Serial -Package $SimPackage -Op 'android:mock_location'
            $orig.appops['sim_schedule_exact_alarm'] = Get-SimAppOpMode -Serial $device.Serial -Package $SimPackage -Op 'SCHEDULE_EXACT_ALARM'
            $orig.appops['location_mock_location'] = Get-SimAppOpMode -Serial $device.Serial -Package $LocationPackage -Op 'android:mock_location'
            if (-not $NoGrant) {
                [void](Invoke-SimAdbShell -Serial $device.Serial -Command "appops set $LocationPackage android:mock_location allow" -AllowFail)
                [void](Invoke-SimAdbShell -Serial $device.Serial -Command "appops set $SimPackage SCHEDULE_EXACT_ALARM allow" -AllowFail)
                # The app under test must never be the mock-location provider itself; only the independent feed app injects.
                [void](Invoke-SimAdbShell -Serial $device.Serial -Command "appops set $SimPackage android:mock_location default" -AllowFail)
                Start-Sleep -Milliseconds 250
            }
            $dev.appops = [ordered]@{
                sim_mock_location = Get-SimAppOpMode -Serial $device.Serial -Package $SimPackage -Op 'android:mock_location'
                sim_schedule_exact_alarm = Get-SimAppOpMode -Serial $device.Serial -Package $SimPackage -Op 'SCHEDULE_EXACT_ALARM'
                location_mock_location = Get-SimAppOpMode -Serial $device.Serial -Package $LocationPackage -Op 'android:mock_location'
            }
            if ($dev.appops.location_mock_location -ne 'allow') {
                Add-PreflightBlocker $dev 'LOCATION_MOCK_APPOP_DENIED' "appops mock_location for $LocationPackage is '$($dev.appops.location_mock_location)'"
            }
            if ($dev.appops.sim_schedule_exact_alarm -ne 'allow') {
                Add-PreflightBlocker $dev 'EXACT_ALARM_APPOP_DENIED' "SCHEDULE_EXACT_ALARM for $SimPackage is '$($dev.appops.sim_schedule_exact_alarm)'"
            }
            if ($dev.appops.sim_mock_location -eq 'allow') {
                Add-PreflightBlocker $dev 'SIM_APP_IS_MOCK_PROVIDER' "$SimPackage unexpectedly holds mock_location=allow"
            }

            # Battery unrestricted for both test packages (equivalent to MIUI "无限制"):
            # allow background activity and keep them in the Doze whitelist. Re-applied after
            # every install because MIUI resets per-app battery policy on reinstall.
            foreach ($pkg in @($SimPackage, $LocationPackage)) {
                $key = if ($pkg -eq $SimPackage) { 'sim' } else { 'location' }
                $orig.appops["${key}_run_any_in_background"] = Get-SimAppOpMode -Serial $device.Serial -Package $pkg -Op 'RUN_ANY_IN_BACKGROUND'
                $wlBefore = (Invoke-SimAdbShell -Serial $device.Serial -Command 'dumpsys deviceidle whitelist' -AllowFail).Output
                $orig.appops["${key}_deviceidle_whitelist"] = [bool]($wlBefore -match "(?m)^(?:user,)?$([regex]::Escape($pkg)),")
            }
            if (-not $NoGrant) {
                foreach ($pkg in @($SimPackage, $LocationPackage)) {
                    [void](Invoke-SimAdbShell -Serial $device.Serial -Command "appops set $pkg RUN_ANY_IN_BACKGROUND allow" -AllowFail)
                    [void](Invoke-SimAdbShell -Serial $device.Serial -Command "dumpsys deviceidle whitelist +$pkg" -AllowFail)
                }
                Start-Sleep -Milliseconds 250
            }
            $wlAfter = (Invoke-SimAdbShell -Serial $device.Serial -Command 'dumpsys deviceidle whitelist' -AllowFail).Output
            $dev.battery_unrestricted = [ordered]@{
                sim_run_any_in_background = Get-SimAppOpMode -Serial $device.Serial -Package $SimPackage -Op 'RUN_ANY_IN_BACKGROUND'
                location_run_any_in_background = Get-SimAppOpMode -Serial $device.Serial -Package $LocationPackage -Op 'RUN_ANY_IN_BACKGROUND'
                sim_deviceidle_whitelisted = [bool]($wlAfter -match "(?m)^(?:user,)?$([regex]::Escape($SimPackage)),")
                location_deviceidle_whitelisted = [bool]($wlAfter -match "(?m)^(?:user,)?$([regex]::Escape($LocationPackage)),")
            }
            if ($dev.battery_unrestricted.sim_run_any_in_background -ne 'allow' -or -not $dev.battery_unrestricted.sim_deviceidle_whitelisted) {
                Add-PreflightBlocker $dev 'BATTERY_UNRESTRICTED_FAILED' "Unable to set battery unrestricted for ${SimPackage}: appop=$($dev.battery_unrestricted.sim_run_any_in_background) whitelist=$($dev.battery_unrestricted.sim_deviceidle_whitelisted)"
            }

            # HyperOS 4 (Android 17) GTO/Ssru location optimization drops an app's gps/network
            # registrations on the outdoor->indoor transition (right after screen off), even for a
            # foreground service with unrestricted battery. Mark both test packages as Ssru VIP so
            # the isolated feed and recorder keep receiving locations during the lock-screen window.
            $ssru = [ordered]@{ supported = $false; sim_vip = $false; location_vip = $false; detail = '' }
            $ssruProbe = Invoke-SimAdbShell -Serial $device.Serial -Command 'cmd ssru help' -AllowFail
            if ($ssruProbe.Output -match 'set-vip') {
                $ssru.supported = $true
                if (-not $NoGrant) {
                    $snapshot = Join-Path $BaselineDir "state-$($device.Role).json"
                    $saved = Get-Content -LiteralPath $snapshot -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($saved.serial -ne $device.Serial -or $saved.role -ne $device.Role -or
                        -not (Test-SimVipBaseline $saved sim $SimPackage) -or
                        -not (Test-SimVipBaseline $saved location $LocationPackage)) {
                        throw 'SSRU VIP baseline unavailable for installed package'
                    }
                    $simVip = Invoke-SimAdbShell -Serial $device.Serial -Command "cmd ssru set-vip 0 $SimPackage true" -AllowFail
                    $locVip = Invoke-SimAdbShell -Serial $device.Serial -Command "cmd ssru set-vip 0 $LocationPackage true" -AllowFail
                    $ssru.sim_vip = ($simVip.ExitCode -eq 0 -and $simVip.Output -match 'VIP status set to true')
                    $ssru.location_vip = ($locVip.ExitCode -eq 0 -and $locVip.Output -match 'VIP status set to true')
                    $ssru.detail = ($simVip.Output.Trim() + ' | ' + $locVip.Output.Trim())
                    if (-not $ssru.sim_vip -or -not $ssru.location_vip) {
                        Add-PreflightBlocker $dev 'SSRU_VIP_FAILED' "Unable to set Ssru VIP for test packages: $($ssru.detail)"
                    }
                }
            }
            $dev.ssru_vip = $ssru

            # Lock-screen notification wake: with wakeup_for_keyguard_notification=1 an incoming
            # message (e.g. WeChat) turns the screen on during D04's lock window and breaks the
            # continuous lock proof. Disable it for the run; Restore-SimDeviceState writes the
            # value saved in state-<role>.json back at the end.
            $wakeBefore = (Invoke-SimAdbShell -Serial $device.Serial -Command 'settings get system wakeup_for_keyguard_notification' -AllowFail).Output.Trim()
            if (-not $NoGrant) {
                [void](Invoke-SimAdbShell -Serial $device.Serial -Command 'settings put system wakeup_for_keyguard_notification 0' -AllowFail)
                Start-Sleep -Milliseconds 200
            }
            $wakeAfter = (Invoke-SimAdbShell -Serial $device.Serial -Command 'settings get system wakeup_for_keyguard_notification' -AllowFail).Output.Trim()
            $dev.notification_wake = [ordered]@{
                original = $wakeBefore
                value = $wakeAfter
            }
            if (-not $NoGrant -and $wakeAfter -ne '0' -and $device.EndpointType -ne 'android_emulator') {
                Add-PreflightBlocker $dev 'NOTIFICATION_WAKE_NOT_DISABLED' "Unable to disable lock-screen notification wake: wakeup_for_keyguard_notification=$wakeAfter"
            }

            # No adb reverse tunnel: business traffic must use the real LAN.
            $reverseRes = Invoke-SimAdb -Serial $device.Serial -Arguments @('reverse', '--list') -AllowFail
            $reverseEntries = @($reverseRes.StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
            $dev.adb_reverse = $reverseEntries
            if ($reverseEntries.Count -gt 0) {
                Add-PreflightBlocker $dev 'ADB_REVERSE_PRESENT' "adb reverse entries must be removed before SIM run: $($reverseEntries -join ', ')"
            }

            # Screen/keyguard preconditions: wake via keyevent and swipe non-secure keyguard only.
            # 小米机型从息屏恢复可能耗时数秒，单次 KEYCODE_WAKEUP 会误报 DEVICE_ASLEEP，改为限时轮询。
            $power = Get-SimDevicePowerState -Serial $device.Serial
            if ($managed -and -not $power.Awake) {
                $wakeDeadline = (Get-Date).AddSeconds(10)
                do {
                    [void](Invoke-SimAdbShell -Serial $device.Serial -Command "input keyevent KEYCODE_WAKEUP" -AllowFail)
                    Start-Sleep -Milliseconds 900
                    $power = Get-SimDevicePowerState -Serial $device.Serial
                } while (-not $power.Awake -and (Get-Date) -lt $wakeDeadline)
            }
            if ($managed -and $power.Awake -and $power.KeyguardShowing) {
                $unlockRes = Unlock-SimNonSecureKeyguard -Serial $device.Serial -DurationMs 250 -MaxAttempts 2
                if (-not $unlockRes.ok -and $unlockRes.blocked_reason -eq 'unknown_popup_dialog') {
                    Add-PreflightBlocker $dev 'UNKNOWN_POPUP_DIALOG' "Unknown dialog blocking keyguard on $($device.Serial): $($unlockRes.focus)"
                }
                $power = Get-SimDevicePowerState -Serial $device.Serial
            }
            $dev.power = $power
            $orig.power = $power
            if (-not $power.Awake) {
                Add-PreflightBlocker $dev 'DEVICE_ASLEEP' "Device $($device.Serial) is not awake after KEYCODE_WAKEUP"
            }
            if ($power.KeyguardShowing) {
                Add-PreflightBlocker $dev 'DEVICE_LOCKED' "Device $($device.Serial) is locked with a secure keyguard; unlock once before the run (security lock is never modified)"
            }

            # Baseline network online on the same LAN subnet as the host (standard toggles only).
            # In D02 A2 (-PreserveNetworkState), keep airplane mode / offline state intact.
            $net = Get-SimDeviceNetworkState -Serial $device.Serial
            $orig.network = $net
            if (-not $PreserveNetworkState) {
                if ($net.AirplaneMode -eq $true) {
                    [void](Invoke-SimAdbShell -Serial $device.Serial -Command "cmd connectivity airplane-mode disable" -AllowFail)
                    Start-Sleep -Milliseconds 1200
                }
                if ($net.WifiOn -eq $false) {
                    [void](Invoke-SimAdbShell -Serial $device.Serial -Command "svc wifi enable" -AllowFail)
                    Start-Sleep -Milliseconds 2500
                }
                $net = Get-SimDeviceNetworkState -Serial $device.Serial
            }
            $dev.network = $net
            if ($PreserveNetworkState) {
                # Intentionally offline for chain continuity; online recovery is verified in scenario.
            } elseif ($net.AirplaneMode -eq $true -or $net.WifiOn -ne $true -or ($device.EndpointType -ne 'android_emulator' -and -not $net.WlanIp)) {
                Add-PreflightBlocker $dev 'NETWORK_NOT_READY' "Device $($device.Serial) baseline network is not ready (airplane=$($net.AirplaneMode), wifi=$($net.WifiOn), ip=$($net.WlanIp))"
            } elseif ($script:result.host_lan_ip -and $device.EndpointType -ne 'android_emulator') {
                $hostParts = $script:result.host_lan_ip.Split('.')
                $devParts = $net.WlanIp.Split('.')
                if ($hostParts.Count -eq 4 -and $devParts.Count -eq 4 -and ($hostParts[0..2] -join '.') -ne ($devParts[0..2] -join '.')) {
                    Add-PreflightBlocker $dev 'LAN_SUBNET_MISMATCH' "Device IP $($net.WlanIp) is not in host subnet $($script:result.host_lan_ip)/24"
                }
            }

            # Raw evidence dumps for local audit (never committed).
            $rawDumps = @(
                @{ Name = 'package-sim.txt'; Cmd = "dumpsys package $SimPackage" },
                @{ Name = 'package-location.txt'; Cmd = "dumpsys package $LocationPackage" },
                @{ Name = 'package-formal.txt'; Cmd = "dumpsys package $FormalPackage" },
                @{ Name = 'battery.txt'; Cmd = 'dumpsys battery' },
                @{ Name = 'power.txt'; Cmd = 'dumpsys power' },
                @{ Name = 'network.txt'; Cmd = 'dumpsys connectivity' }
            )
            foreach ($dump in $rawDumps) {
                $res = Invoke-SimAdbShell -Serial $device.Serial -Command $dump.Cmd -AllowFail
                [IO.File]::WriteAllText((Join-Path $deviceDir $dump.Name), $res.StdOut, (New-Object System.Text.UTF8Encoding($false)))
            }
        } catch {
            Add-PreflightBlocker $dev 'PREFLIGHT_ERROR' $_.Exception.Message
        }

        $script:result.devices += [pscustomobject]$dev
        $originalState.devices += [pscustomobject]$orig
    }
}

$uniqueBlockers = @()
$seen = @{}
foreach ($b in $script:result.blockers) {
    $key = "$($b.code)|$($b.message)"
    if (-not $seen.ContainsKey($key)) { $seen[$key] = $true; $uniqueBlockers += $b }
}
$script:result.blockers = $uniqueBlockers
$expectedDeviceCount = $(if ($OnlyRole) { 1 } else { 2 })
$script:result.ok = ($uniqueBlockers.Count -eq 0 -and @($script:result.devices).Count -eq $expectedDeviceCount)
$script:result.exit_code = $(if ($script:result.ok) { 0 } else { 2 })

Write-SimJson -Path (Join-Path $SimDir 'preflight.json') -Object $script:result
Write-SimJson -Path (Join-Path $SimDir 'preflight-state.json') -Object $originalState

if (-not $JsonOnly) {
    $summary = [ordered]@{
        ok = $script:result.ok
        exit_code = $script:result.exit_code
        sim_dir = $SimDir
        host_lan_ip = $script:result.host_lan_ip
        blockers = @($script:result.blockers | ForEach-Object { "$($_.code): $($_.message)" })
        devices = @($script:result.devices | ForEach-Object {
            [ordered]@{
                role = $_.role
                serial = $_.serial
                model = $_.model
                android = $_.android_release
                endpoint_type = $_.endpoint_type
                is_emulator = $_.is_emulator
                hardware_markers = $_.hardware_markers
                sim_sha256 = $_.packages.sim.sha256
                location_sha256 = $_.packages.location.sha256
                permissions = $_.packages.sim.permissions
                appops = $_.appops
                network = $_.network
                blockers = @($_.blockers | ForEach-Object { $_.code })
            }
        })
    }
    $summary | ConvertTo-Json -Depth 10
}
exit $script:result.exit_code
