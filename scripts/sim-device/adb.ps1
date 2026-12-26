#requires -Version 5.1
# Shared ADB helpers for SIM-DEVICE. Dot-source from sibling scripts:
#   . (Join-Path $PSScriptRoot 'adb.ps1')
# All helpers are read-mostly and never modify the formal package data.

function Get-SimDeviceSpecs {
    $defaults = @(
        @{ Role = 'A'; Label = 'Xiaomi 17 Ultra'; Models = @('25128PNA1C'); Products = @('nezha') },
        @{ Role = 'B'; Label = 'Xiaomi 12 Ultra'; Models = @('2203121C'); Products = @('thor') }
    )
    $manifestPath = Join-Path $PSScriptRoot '..\sim-gate\manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) { return $defaults }
    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
        $cfg = $manifest.staged_acceptance.device_specs
        if (-not $cfg) { return $defaults }
        $specs = @()
        foreach ($role in @('A', 'B')) {
            $entry = $cfg.$role
            $fallback = $defaults | Where-Object { $_.Role -eq $role } | Select-Object -First 1
            if ($entry) {
                $models = @($entry.models | Where-Object { $_ })
                $products = @($entry.products | Where-Object { $_ })
                $label = if ($entry.label) { [string]$entry.label } else { $fallback.Label }
                $specs += @{
                    Role = $role
                    Label = $label
                    Models = $(if ($models.Count) { $models } else { $fallback.Models })
                    Products = $(if ($products.Count) { $products } else { $fallback.Products })
                }
            } else {
                $specs += $fallback
            }
        }
        return $specs
    } catch {
        return $defaults
    }
}

$script:SimDeviceSpecs = @(Get-SimDeviceSpecs)

function Get-SimScreenSize {
    param([Parameter(Mandatory = $true)][string]$Serial)
    $res = Invoke-SimAdbShell -Serial $Serial -Command 'wm size' -AllowFail
    $text = $res.StdOut
    if ($text -match 'Override size:\s*(\d+)x(\d+)') {
        return @{ Width = [int]$Matches[1]; Height = [int]$Matches[2] }
    }
    if ($text -match 'Physical size:\s*(\d+)x(\d+)') {
        return @{ Width = [int]$Matches[1]; Height = [int]$Matches[2] }
    }
    return @{ Width = 1080; Height = 2400 }
}

function Invoke-SimSwipeUnlock {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [int]$DurationMs = 250
    )
    $size = Get-SimScreenSize -Serial $Serial
    $x = [int][Math]::Round($size.Width * 0.5)
    $y1 = [int][Math]::Round($size.Height * 0.8)
    $y2 = [int][Math]::Round($size.Height * 0.22)
    [void](Invoke-SimAdbShell -Serial $Serial -Command "input swipe $x $y1 $x $y2 $DurationMs" -AllowFail)
}

function Test-SimKeyguardSecure {
    param([string]$PolicyOutput)
    $hasTrue = ($PolicyOutput -match '(?m)^\s*(?:secure|isKeyguardSecure|mIsKeyguardSecure)=true\b')
    $hasFalse = ($PolicyOutput -match '(?m)^\s*(?:secure|isKeyguardSecure|mIsKeyguardSecure)=false\b')
    if ($hasTrue) { return $true }
    if ($hasFalse) { return $false }
    return $null
}

function Test-SimKeyguardFallbackSecurity {
    param(
        [string]$FallbackOutput,
        [int]$DefaultUserId = 0
    )
    $trustText = ''
    $lsText = ''
    if ($FallbackOutput -match '(?s)__TRUST__\s*(.*?)(?:__LOCKSETTINGS__|$)') {
        $trustText = [string]$Matches[1]
    }
    if ($FallbackOutput -match '(?s)__LOCKSETTINGS__\s*(.*)$') {
        $lsText = [string]$Matches[1]
    }

    # --- Parse dumpsys trust (read-only) ---
    $trustSecure = $null
    $trustConflict = $false
    $trustUserId = $DefaultUserId
    $trustLines = @($trustText -split "`r?`n")
    $userHeaders = @()
    for ($i = 0; $i -lt $trustLines.Count; $i++) {
        if ($trustLines[$i] -match '^\s*User\s+.*\(id=(\d+)') {
            $userHeaders += [pscustomobject]@{ Index = $i; Id = [int]$Matches[1]; Current = ($trustLines[$i] -match '\(current\)') }
        }
    }
    $selectedTrustLines = @()
    if ($userHeaders.Count -gt 0) {
        $currentHeaders = @($userHeaders | Where-Object { $_.Current })
        if ($currentHeaders.Count -eq 1) {
            $h = $currentHeaders[0]
            $trustUserId = $h.Id
            $nextIdx = $trustLines.Count
            foreach ($other in $userHeaders) {
                if ($other.Index -gt $h.Index -and $other.Index -lt $nextIdx) { $nextIdx = $other.Index }
            }
            $selectedTrustLines = @($trustLines[$h.Index..($nextIdx - 1)])
        } elseif ($currentHeaders.Count -gt 1) {
            $trustConflict = $true
            $selectedTrustLines = $trustLines
        } elseif ($userHeaders.Count -eq 1) {
            $trustUserId = $userHeaders[0].Id
            $selectedTrustLines = @($trustLines[$userHeaders[0].Index..($trustLines.Count - 1)])
        } else {
            # Multiple user blocks with no (current) marker: fail-closed if any reports locked.
            if ($trustText -match '(?i)(?<![A-Za-z])(?:deviceLocked|mDeviceLocked|isDeviceLocked)\s*=\s*(?:1|true)\b') {
                return [pscustomobject][ordered]@{ Secure = $true; Conflict = $false; Source = 'trust_any_user_locked' }
            }
            $selectedTrustLines = @()
        }
    } else {
        $selectedTrustLines = $trustLines
    }
    $trustSelected = ($selectedTrustLines -join "`n")
    $trustLockedTrue = ($trustSelected -match '(?i)(?<![A-Za-z])(?:deviceLocked|mDeviceLocked|isDeviceLocked)\s*=\s*(?:1|true)\b')
    $trustLockedFalse = ($trustSelected -match '(?i)(?<![A-Za-z])(?:deviceLocked|mDeviceLocked|isDeviceLocked)\s*=\s*(?:0|false)\b')
    $trustManaged = ($trustSelected -match '(?i)(?<![A-Za-z])(?:trustManaged|mTrustManaged)\s*=\s*(?:1|true)\b')
    if ($trustLockedTrue -and $trustLockedFalse) {
        $trustConflict = $true
    } elseif ($trustLockedTrue) {
        $trustSecure = $true
    } elseif ($trustLockedFalse -and -not $trustManaged) {
        $trustSecure = $false
    }

    # --- Parse dumpsys lock_settings (read-only) ---
    $lsSecure = $null
    $lsConflict = $false
    $lsLines = @($lsText -split "`r?`n")
    $lsHeaders = @()
    for ($i = 0; $i -lt $lsLines.Count; $i++) {
        if ($lsLines[$i] -match '^\s*User\s+(\d+)\s*:') {
            $lsHeaders += [pscustomobject]@{ Index = $i; Id = [int]$Matches[1] }
        }
    }
    $selectedLsLines = @()
    if ($lsHeaders.Count -gt 0) {
        $targetHeader = @($lsHeaders | Where-Object { $_.Id -eq $trustUserId })
        if ($targetHeader.Count -eq 1) {
            $lh = $targetHeader[0]
            $nextIdx = $lsLines.Count
            foreach ($other in $lsHeaders) {
                if ($other.Index -gt $lh.Index -and $other.Index -lt $nextIdx) { $nextIdx = $other.Index }
            }
            $selectedLsLines = @($lsLines[$lh.Index..($nextIdx - 1)])
        } else {
            $selectedLsLines = @()
        }
    } else {
        $selectedLsLines = $lsLines
    }
    $lsCredTrue = $false
    $lsCredFalse = $false
    $lsFactorFalseCount = 0
    foreach ($line in $selectedLsLines) {
        if ($line -match '(?i)\bcredential\s*type\s*:\s*([A-Z0-9_]+)\b') {
            if ($Matches[1].ToUpperInvariant() -eq 'NONE') { $lsCredFalse = $true }
            else { $lsCredTrue = $true }
        }
        if ($line -match '(?i)\bquality\s*:\s*(0x[0-9a-f]+|\d+)\b') {
            $rawQ = $Matches[1]
            $qVal = if ($rawQ.StartsWith('0x', [StringComparison]::OrdinalIgnoreCase)) { [Convert]::ToInt64($rawQ, 16) } else { [int64]$rawQ }
            if ($qVal -eq 0) { $lsCredFalse = $true } else { $lsCredTrue = $true }
        }
        if ($line -match '(?i)\b(?:isSecure|hasLockCredential)\s*[:=]\s*(true|false|1|0)\b') {
            if ($Matches[1].ToLowerInvariant() -in @('true', '1')) { $lsCredTrue = $true }
            else { $lsCredFalse = $true }
        }
        if ($line -match '(?i)\b(?:hasPassword|hasPattern|hasPin)\s*[:=]\s*(true|false|1|0)\b') {
            if ($Matches[1].ToLowerInvariant() -in @('true', '1')) { $lsCredTrue = $true }
            else { $lsFactorFalseCount++ }
        }
        if ($line -match '(?i)\bdevice\s+locked\s*[:=]\s*(?:true|1)\b') {
            $lsCredTrue = $true
        }
    }
    if ($lsCredTrue -and $lsCredFalse) {
        $lsConflict = $true
    } elseif ($lsCredTrue) {
        $lsSecure = $true
    } elseif ($lsCredFalse -or $lsFactorFalseCount -ge 3) {
        $lsSecure = $false
    }

    # --- Combine read-only evidence (strict fail-closed) ---
    if ($trustConflict -or $lsConflict) {
        return [pscustomobject][ordered]@{ Secure = $null; Conflict = $true; Source = 'conflict' }
    }
    if ($trustSecure -eq $true -and $lsSecure -eq $false) {
        return [pscustomobject][ordered]@{ Secure = $null; Conflict = $true; Source = 'conflict_trust_locked_ls_none' }
    }
    if ($trustSecure -eq $false -and $lsSecure -eq $true) {
        return [pscustomobject][ordered]@{ Secure = $null; Conflict = $true; Source = 'conflict_trust_unlocked_ls_secure' }
    }
    if ($trustSecure -eq $true -or $lsSecure -eq $true) {
        $src = if ($trustSecure -eq $true -and $lsSecure -eq $true) { 'trust+lock_settings' } elseif ($trustSecure -eq $true) { 'trust' } else { 'lock_settings' }
        return [pscustomobject][ordered]@{ Secure = $true; Conflict = $false; Source = $src }
    }
    if ($trustSecure -eq $false -and $lsSecure -eq $false) {
        return [pscustomobject][ordered]@{ Secure = $false; Conflict = $false; Source = 'trust+lock_settings' }
    }
    if ($trustSecure -eq $false) {
        return [pscustomobject][ordered]@{ Secure = $false; Conflict = $false; Source = 'trust' }
    }
    if ($lsSecure -eq $false) {
        return [pscustomobject][ordered]@{ Secure = $false; Conflict = $false; Source = 'lock_settings' }
    }
    $unknownSource = if ($trustManaged) { 'trust_managed' } else { 'unknown' }
    return [pscustomobject][ordered]@{ Secure = $null; Conflict = $false; Source = $unknownSource }
}

function Resolve-SimKeyguardSecurity {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [string]$PolicyOutput,
        [bool]$Showing = $true
    )
    $hasTrue = ($PolicyOutput -match '(?m)^\s*(?:secure|isKeyguardSecure|mIsKeyguardSecure)=true\b')
    $hasFalse = ($PolicyOutput -match '(?m)^\s*(?:secure|isKeyguardSecure|mIsKeyguardSecure)=false\b')
    if ($hasTrue -and $hasFalse) {
        return [pscustomobject][ordered]@{ Secure = $null; Conflict = $true; Source = 'policy_conflict' }
    }
    $secure = Test-SimKeyguardSecure -PolicyOutput $PolicyOutput
    if ($null -ne $secure) {
        return [pscustomobject][ordered]@{ Secure = $secure; Conflict = $false; Source = 'policy' }
    }
    if (-not $Showing) {
        return [pscustomobject][ordered]@{ Secure = $null; Conflict = $false; Source = 'policy' }
    }
    $fallbackCmd = "echo '__TRUST__'; dumpsys trust 2>/dev/null | head -40; echo '__LOCKSETTINGS__'; dumpsys lock_settings 2>/dev/null | grep -iE 'User [0-9]+|Credential type|Quality:|isSecure|hasLockCredential|hasPassword|hasPattern|hasPin|Device locked' | head -20"
    $fallback = Invoke-SimAdbShell -Serial $Serial -Command $fallbackCmd -AllowFail
    return Test-SimKeyguardFallbackSecurity -FallbackOutput ([string]$fallback.StdOut)
}

function Unlock-SimNonSecureKeyguard {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [int]$DurationMs = 250,
        [int]$MaxAttempts = 2
    )
    $attempts = 0
    $policyCmd = "dumpsys window policy | grep -E 'showing=|inputRestricted=|occluded=|secure=|isKeyguardSecure=|mIsKeyguardSecure=' | head -12"
    $power = Get-SimDevicePowerState -Serial $Serial
    $policy = Invoke-SimAdbShell -Serial $Serial -Command $policyCmd -AllowFail
    $showing = ($policy.StdOut -match '(?m)^\s*showing=true\b') -or [bool]$power.KeyguardShowing
    $restricted = ($policy.StdOut -match '(?m)^\s*inputRestricted=true\b')
    $secInfo = Resolve-SimKeyguardSecurity -Serial $Serial -PolicyOutput $policy.StdOut -Showing $showing
    $secure = $secInfo.Secure
    if (-not $power.Awake) {
        return [pscustomobject][ordered]@{
            ok = $false; blocked_reason = 'device_asleep'; attempts = 0
            awake = $false; keyguard_showing = $showing; input_restricted = $restricted; keyguard_secure = $secure; security_source = $secInfo.Source
        }
    }
    if (-not $showing) {
        return [pscustomobject][ordered]@{
            ok = $true; blocked_reason = ''; attempts = 0
            awake = $true; keyguard_showing = $false; input_restricted = $restricted; keyguard_secure = $secure; security_source = $secInfo.Source
        }
    }
    if ($secInfo.Conflict -or ($secure -eq $true) -or ($restricted -and $null -eq $secure)) {
        $reason = if ($secInfo.Conflict) { 'keyguard_security_conflict' } elseif ($secure -eq $true) { 'secure_keyguard' } else { 'secure_keyguard_input_restricted' }
        return [pscustomobject][ordered]@{
            ok = $false; blocked_reason = $reason; attempts = 0
            awake = $true; keyguard_showing = $true; input_restricted = $restricted; keyguard_secure = $secure; security_source = $secInfo.Source
        }
    }
    for ($i = 1; $i -le $MaxAttempts; $i++) {
        $attempts = $i
        $focusRes = Invoke-SimAdbShell -Serial $Serial -Command "dumpsys window windows | grep -E 'mCurrentFocus=' | head -1" -AllowFail
        $focus = [string]$focusRes.StdOut.Trim()
        if ($focus -match '(?i)Dialog|Alert|PermissionController|miui\.security|SecurityCenter') {
            return [pscustomobject][ordered]@{
                ok = $false; blocked_reason = 'unknown_popup_dialog'; attempts = $attempts
                awake = $true; keyguard_showing = $true; input_restricted = $restricted; keyguard_secure = $secure; security_source = $secInfo.Source; focus = $focus
            }
        }
        Invoke-SimSwipeUnlock -Serial $Serial -DurationMs $DurationMs
        Start-Sleep -Milliseconds 900
        $power = Get-SimDevicePowerState -Serial $Serial
        $policy = Invoke-SimAdbShell -Serial $Serial -Command $policyCmd -AllowFail
        $showing = ($policy.StdOut -match '(?m)^\s*showing=true\b') -or [bool]$power.KeyguardShowing
        $restricted = ($policy.StdOut -match '(?m)^\s*inputRestricted=true\b')
        $secInfo = Resolve-SimKeyguardSecurity -Serial $Serial -PolicyOutput $policy.StdOut -Showing $showing
        $secure = $secInfo.Secure
        if ($power.Awake -and -not $showing) {
            return [pscustomobject][ordered]@{
                ok = $true; blocked_reason = ''; attempts = $attempts
                awake = $true; keyguard_showing = $false; input_restricted = $restricted; keyguard_secure = $secure; security_source = $secInfo.Source
            }
        }
        if ($secInfo.Conflict -or ($secure -eq $true) -or ($restricted -and $null -eq $secure)) {
            $reason = if ($secInfo.Conflict) { 'keyguard_security_conflict' } elseif ($secure -eq $true) { 'secure_keyguard' } else { 'secure_keyguard_input_restricted' }
            return [pscustomobject][ordered]@{
                ok = $false; blocked_reason = $reason; attempts = $attempts
                awake = [bool]$power.Awake; keyguard_showing = $showing; input_restricted = $restricted; keyguard_secure = $secure; security_source = $secInfo.Source
            }
        }
    }
    return [pscustomobject][ordered]@{
        ok = $false; blocked_reason = 'keyguard_still_showing'; attempts = $attempts
        awake = [bool]$power.Awake; keyguard_showing = $showing; input_restricted = $restricted; keyguard_secure = $secure; security_source = $secInfo.Source
    }
}

function Assert-SimBatteryLevelGate {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [int]$MinLevel = 25
    )
    $readout = Get-SimBatteryReadout -Serial $Serial
    if ($readout.UpdatesStopped) {
        return [pscustomobject][ordered]@{
            ok = $false; code = 'BATTERY_UPDATES_STOPPED'
            reason = "Battery readout reports UPDATES STOPPED on $Serial"
            level = $readout.Level; min_level = $MinLevel; updates_stopped = $true; readout = $readout
        }
    }
    if (-not $readout.Readable -or $null -eq $readout.Level) {
        return [pscustomobject][ordered]@{
            ok = $false; code = 'BATTERY_LEVEL_UNKNOWN'
            reason = "Battery level unreadable on $Serial"
            level = $null; min_level = $MinLevel; updates_stopped = $false; readout = $readout
        }
    }
    if ([int]$readout.Level -lt $MinLevel) {
        return [pscustomobject][ordered]@{
            ok = $false; code = 'BATTERY_LEVEL_LOW'
            reason = "Battery level $($readout.Level)% is below required ${MinLevel}% on $Serial"
            level = [int]$readout.Level; min_level = $MinLevel; updates_stopped = $false; readout = $readout
        }
    }
    return [pscustomobject][ordered]@{
        ok = $true; code = ''; reason = ''
        level = [int]$readout.Level; min_level = $MinLevel; updates_stopped = $false; readout = $readout
    }
}

function Resolve-SimAdb {
    if ($env:SIM_ADB -and (Test-Path -LiteralPath $env:SIM_ADB)) { return $env:SIM_ADB }
    $roots = @()
    if ($env:ANDROID_HOME) { $roots += $env:ANDROID_HOME }
    if ($env:ANDROID_SDK_ROOT) { $roots += $env:ANDROID_SDK_ROOT }
    if ($env:LOCALAPPDATA) { $roots += (Join-Path $env:LOCALAPPDATA 'Android\Sdk') }
    foreach ($root in $roots) {
        if ([string]::IsNullOrWhiteSpace($root)) { continue }
        $candidate = Join-Path $root 'platform-tools\adb.exe'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    $cmd = Get-Command adb.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw 'adb not found: set SIM_ADB or ANDROID_HOME'
}

function ConvertTo-SimProcessArg {
    param([string]$Value)
    if ($null -eq $Value) { return '""' }
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
    $escaped = $Value -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

function Invoke-SimAdb {
    param(
        [string[]]$Arguments = @(),
        [string]$Serial = '',
        [int]$TimeoutMs = 120000,
        [switch]$AllowFail
    )
    $exe = Resolve-SimAdb
    $full = @()
    if ($Serial) { $full += @('-s', $Serial) }
    $full += $Arguments
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = (($full | ForEach-Object { ConvertTo-SimProcessArg $_ }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    [void]$p.Start()
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($TimeoutMs)) {
        try { $p.Kill() } catch {}
        if (-not $AllowFail) { throw "adb timed out ($TimeoutMs ms): $($full -join ' ')" }
        return [pscustomobject]@{ ExitCode = -1; StdOut = ''; StdErr = 'timeout'; Output = 'timeout' }
    }
    $p.WaitForExit()
    $stdout = $outTask.Result
    $stderr = $errTask.Result
    $code = $p.ExitCode
    $text = (($stdout + $stderr) -replace "`r`n", "`n").Trim()
    if ($code -ne 0 -and -not $AllowFail) {
        throw "adb failed ($code): $($full -join ' ')`n$text"
    }
    return [pscustomobject]@{
        ExitCode = $code
        StdOut = (($stdout -replace "`r`n", "`n"))
        StdErr = (($stderr -replace "`r`n", "`n"))
        Output = $text
    }
}

function Invoke-SimAdbShell {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [Parameter(Mandatory = $true)][string]$Command,
        [int]$TimeoutMs = 60000,
        [switch]$AllowFail
    )
    return Invoke-SimAdb -Serial $Serial -Arguments @('shell', $Command) -TimeoutMs $TimeoutMs -AllowFail:$AllowFail
}

function Get-SimDeviceInventory {
    $listing = Invoke-SimAdb -Arguments @('devices', '-l') -TimeoutMs 30000
    $devices = @()
    foreach ($line in ($listing.StdOut -split "`n")) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('List of devices') -or $trimmed.StartsWith('*')) { continue }
        $parts = $trimmed -split '\s+'
        if ($parts.Count -lt 2) { continue }
        $serial = $parts[0]
        $state = $parts[1]
        $meta = @{}
        for ($i = 2; $i -lt $parts.Count; $i++) {
            $kv = $parts[$i] -split ':', 2
            if ($kv.Count -eq 2) { $meta[$kv[0]] = $kv[1] }
        }
        $entry = [ordered]@{
            Serial = $serial
            AdbState = $state
            Product = $(if ($meta.ContainsKey('product')) { $meta['product'] } else { '' })
            Model = $(if ($meta.ContainsKey('model')) { $meta['model'] } else { '' })
            Device = $(if ($meta.ContainsKey('device')) { $meta['device'] } else { '' })
            Role = ''
            Label = ''
            AndroidRelease = ''
            Sdk = ''
            BootId = ''
            HardwareSerial = ''
            EndpointType = 'unknown'
            IsEmulator = $false
            HardwareMarkers = @{}
        }
        if ($state -eq 'device') {
            $props = Invoke-SimAdbShell -Serial $serial -Command 'getprop ro.product.model; getprop ro.product.name; getprop ro.build.version.release; getprop ro.build.version.sdk; getprop ro.boot.bootreason; getprop ro.build.display.id; getprop ro.kernel.qemu; getprop ro.boot.qemu; getprop ro.build.characteristics; getprop ro.serialno'
            $lines = @($props.StdOut -split "`n" | ForEach-Object { $_.Trim() })
            $qemuKernel = if ($lines.Count -ge 7) { $lines[6] } else { '' }
            $qemuBoot = if ($lines.Count -ge 8) { $lines[7] } else { '' }
            $characteristics = if ($lines.Count -ge 9) { $lines[8] } else { '' }
            $roSerialNo = if ($lines.Count -ge 10) { $lines[9] } else { '' }
            $entry.HardwareSerial = $roSerialNo
            $isEmulator = ($qemuKernel -eq '1') -or ($qemuBoot -eq '1') -or ($characteristics -match 'emulator') -or ($lines.Count -ge 2 -and $lines[1].StartsWith('sdk_'))
            $entry.HardwareMarkers = [ordered]@{
                ro_kernel_qemu = $qemuKernel
                ro_boot_qemu = $qemuBoot
                ro_build_characteristics = $characteristics
                is_emulator = [bool]$isEmulator
            }
            $entry.IsEmulator = [bool]$isEmulator
            $entry.EndpointType = $(if ($isEmulator) { 'android_emulator' } else { 'real_device' })
            if ($lines.Count -ge 4) {
                if ($lines[0]) { $entry.Model = $lines[0] }
                if ($lines[1]) { $entry.Product = $lines[1] }
                $entry.AndroidRelease = $lines[2]
                $entry.Sdk = $lines[3]
                if ($lines.Count -ge 6) { $entry.BootId = $lines[5] }
            }
            if ($isEmulator) {
                $entry.Label = 'Android Emulator'
            } else {
                foreach ($spec in $script:SimDeviceSpecs) {
                    if (($spec.Models -contains $entry.Model) -or ($spec.Products -contains $entry.Product)) {
                        $entry.Role = $spec.Role
                        $entry.Label = $spec.Label
                        break
                    }
                }
            }
        }
        $devices += [pscustomobject]$entry
    }
    return $devices
}

function Get-SimRoleDevice {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('A', 'B')]
        [string]$Role,
        [string]$ExpectedSerial = '',
        [switch]$AllowEmulatorB,
        [ValidateSet('', 'real', 'emulator')]
        [string]$EndpointRoleB = ''
    )
    $inventory = @(Get-SimDeviceInventory)
    $online = @($inventory | Where-Object { $_.AdbState -eq 'device' })
    $desc = ($inventory | ForEach-Object { "$($_.Serial):$($_.Model)[$($_.AdbState)]" }) -join ', '
    $overrideSerial = if ($Role -eq 'A') { [string]$env:SIM_DEVICE_SERIAL_A } else { [string]$env:SIM_DEVICE_SERIAL_B }
    $spec = $script:SimDeviceSpecs | Where-Object { $_.Role -eq $Role } | Select-Object -First 1
    $specLabel = if ($spec -and $spec.Label) { [string]$spec.Label } else { "role $Role" }
    if ($Role -eq 'A') {
        $roleA = @($online | Where-Object { $_.Role -eq 'A' -and $_.EndpointType -eq 'real_device' })
        if ($overrideSerial) {
            $bySerial = @($online | Where-Object { $_.Serial -eq $overrideSerial -and $_.EndpointType -eq 'real_device' })
            if ($bySerial.Count -ne 1) { throw "SIM_DEVICE_SERIAL_A=$overrideSerial is not an online real device; found: $desc" }
            $chosenA = $bySerial[0]
            $chosenA.Role = 'A'
            if (-not $chosenA.Label) { $chosenA.Label = $specLabel }
            if ($ExpectedSerial -and $chosenA.Serial -ne $ExpectedSerial) {
                throw "Device A serial mismatch: expected $ExpectedSerial, got $($chosenA.Serial)"
            }
            return $chosenA
        }
        if ($roleA.Count -ne 1) { throw "Expected exactly one real $specLabel (role A) online; found: $desc" }
        if ($ExpectedSerial -and $roleA[0].Serial -ne $ExpectedSerial) {
            throw "Device A serial mismatch: expected $ExpectedSerial, got $($roleA[0].Serial)"
        }
        return $roleA[0]
    }
    $roleB = @($online | Where-Object { $_.Role -eq 'B' -and $_.EndpointType -eq 'real_device' })
    $emulators = @($online | Where-Object { $_.EndpointType -eq 'android_emulator' })
    $chosenB = $null
    if ($EndpointRoleB -eq 'emulator') {
        if (-not $AllowEmulatorB) { throw 'Emulator role B requires -AllowEmulatorB' }
        if ($emulators.Count -ne 1) { throw "Expected exactly one online Android emulator for non-real role B; found $($emulators.Count)" }
        $chosenB = $emulators[0]
        $chosenB.Role = 'B'
        $chosenB.Label = 'Android Emulator'
    } elseif ($overrideSerial -and ($EndpointRoleB -ne 'emulator')) {
        $bySerial = @($online | Where-Object { $_.Serial -eq $overrideSerial -and $_.EndpointType -eq 'real_device' })
        if ($bySerial.Count -ne 1) { throw "SIM_DEVICE_SERIAL_B=$overrideSerial is not an online real device; found: $desc" }
        $chosenB = $bySerial[0]
        $chosenB.Role = 'B'
        if (-not $chosenB.Label) { $chosenB.Label = $specLabel }
    } elseif ($EndpointRoleB -eq 'real' -or (-not $AllowEmulatorB)) {
        if ($roleB.Count -ne 1) { throw "Expected exactly one real $specLabel (role B) online; found: $desc" }
        $chosenB = $roleB[0]
    } else {
        if ($roleB.Count -eq 1) {
            $chosenB = $roleB[0]
        } elseif ($roleB.Count -eq 0 -and $emulators.Count -eq 1) {
            $chosenB = $emulators[0]
            $chosenB.Role = 'B'
            $chosenB.Label = 'Android Emulator'
        } else {
            throw "Expected one real B phone or one Android emulator with -AllowEmulatorB; found: $desc"
        }
    }
    if ($ExpectedSerial -and $chosenB.Serial -ne $ExpectedSerial) {
        throw "Device B serial mismatch: expected $ExpectedSerial, got $($chosenB.Serial)"
    }
    return $chosenB
}

function Get-SimDevicePair {
    param(
        [string]$ExpectedSerialA = '',
        [string]$ExpectedSerialB = '',
        [switch]$AllowEmulatorB,
        [ValidateSet('', 'real', 'emulator')]
        [string]$EndpointRoleB = ''
    )
    $roleA = Get-SimRoleDevice -Role 'A' -ExpectedSerial $ExpectedSerialA
    $roleB = Get-SimRoleDevice -Role 'B' -ExpectedSerial $ExpectedSerialB -AllowEmulatorB:$AllowEmulatorB -EndpointRoleB $EndpointRoleB
    if ($roleA.Serial -eq $roleB.Serial) {
        throw "Device A and B must be distinct; both resolved to $($roleA.Serial)"
    }
    return @($roleA, $roleB)
}

function Get-SimHostLanIp {
    $virtualPattern = 'Mihomo|WSL|vEthernet|Hyper-V|Loopback|VPN|Tailscale|ZeroTier|Clash|Meta|VirtualBox|VMware|Docker|Npcap'
    $routes = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
        Where-Object { $_.NextHop -and $_.NextHop -ne '0.0.0.0' } |
        Sort-Object { $_.RouteMetric + $_.InterfaceMetric }
    foreach ($route in $routes) {
        $addrs = Get-NetIPAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
        foreach ($addr in $addrs) {
            if ($addr.IPAddress -like '127.*' -or $addr.IPAddress -like '169.254.*') { continue }
            if ($addr.IPAddress -like '198.18.*' -or $addr.IPAddress -like '198.19.*') { continue }
            if ($addr.InterfaceAlias -match $virtualPattern) { continue }
            return $addr.IPAddress
        }
    }
    $fallback = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object {
            $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and
            $_.IPAddress -notlike '198.18.*' -and $_.IPAddress -notlike '198.19.*' -and
            $_.InterfaceAlias -notmatch $virtualPattern
        } |
        Select-Object -First 1
    if ($fallback) { return $fallback.IPAddress }
    throw 'Unable to determine host LAN IPv4 address'
}

function Get-SimPackageDump {
    param([string]$Serial, [string]$Package)
    return (Invoke-SimAdbShell -Serial $Serial -Command "dumpsys package $Package" -TimeoutMs 60000).StdOut
}

function Get-SimPermissionStates {
    param([string]$Serial, [string]$Package)
    $dump = Get-SimPackageDump -Serial $Serial -Package $Package
    $declared = @{}
    $states = @{}
    $inRequested = $false
    foreach ($line in ($dump -split "`n")) {
        if ($line -match '^\s*requested permissions:') { $inRequested = $true; continue }
        if ($inRequested) {
            if ($line -match '^\s*install permissions:') { $inRequested = $false }
            elseif ($line -match '^\s+(android\.permission\.[A-Z0-9_]+)(:.*)?$') {
                $declared[$Matches[1]] = $true
            }
        }
        if ($line -match '^\s+(android\.permission\.[A-Z0-9_]+): granted=(true|false)') {
            $perm = $Matches[1]
            $granted = ($Matches[2] -eq 'true')
            $states[$perm] = $granted
            if (-not $declared.ContainsKey($perm)) { $declared[$perm] = $true }
        }
    }
    $result = [ordered]@{}
    foreach ($perm in ($declared.Keys | Sort-Object)) {
        $result[$perm] = [ordered]@{
            Declared = $true
            Granted = $(if ($states.ContainsKey($perm)) { [bool]$states[$perm] } else { $false })
        }
    }
    return $result
}

function Get-SimInstalledApk {
    param([string]$Serial, [string]$Package)
    $pathRes = Invoke-SimAdbShell -Serial $Serial -Command "pm path $Package" -AllowFail
    $path = ''
    foreach ($line in ($pathRes.StdOut -split "`n")) {
        $t = $line.Trim()
        if ($t.StartsWith('package:')) { $path = $t.Substring(8); break }
    }
    $info = [ordered]@{
        Package = $Package
        Installed = [bool]($path -and $pathRes.ExitCode -eq 0)
        Path = $path
        Sha256 = ''
        VersionName = ''
        VersionCode = ''
        FirstInstallTime = ''
        LastUpdateTime = ''
    }
    if (-not $info.Installed) { return [pscustomobject]$info }
    $hashRes = Invoke-SimAdbShell -Serial $Serial -Command "sha256sum '$path'" -AllowFail
    if ($hashRes.ExitCode -eq 0 -and $hashRes.StdOut -match '([0-9a-fA-F]{64})') {
        $info.Sha256 = $Matches[1].ToUpperInvariant()
    }
    $dump = Get-SimPackageDump -Serial $Serial -Package $Package
    if ($dump -match 'versionCode=(\d+)') { $info.VersionCode = $Matches[1] }
    if ($dump -match 'versionName=([^\s]+)') { $info.VersionName = $Matches[1] }
    if ($dump -match 'firstInstallTime=([^\n]+)') { $info.FirstInstallTime = $Matches[1].Trim() }
    if ($dump -match 'lastUpdateTime=([^\n]+)') { $info.LastUpdateTime = $Matches[1].Trim() }
    return [pscustomobject]$info
}

function Get-SimAppOpMode {
    param([string]$Serial, [string]$Package, [string]$Op)
    $res = Invoke-SimAdbShell -Serial $Serial -Command "appops get $Package $Op" -AllowFail
    $text = $res.Output
    foreach ($line in ($text -split "`n")) {
        if ($line -match '^[A-Z0-9_]+:\s*(allow|deny|ignore|foreground|default|errored)') {
            return $Matches[1]
        }
        if ($line -match 'Default mode:\s*(\w+)') {
            return ('default:' + $Matches[1])
        }
    }
    if ($text -match 'No operations') { return 'default:default' }
    return 'unknown'
}

function Get-SimDeviceNetworkState {
    param([string]$Serial)
    $res = Invoke-SimAdbShell -Serial $Serial -Command "printf 'wifi=%s\n' `$(settings get global wifi_on); printf 'airplane=%s\n' `$(settings get global airplane_mode_on); printf 'data=%s\n' `$(settings get global mobile_data); ip -4 addr show wlan0 2>/dev/null | grep 'inet ' || true; dumpsys connectivity | grep -m1 'Active default network' || true" -AllowFail
    $state = [ordered]@{ WifiOn = $null; AirplaneMode = $null; MobileData = $null; WlanIp = ''; ActiveNetwork = ''; Raw = $res.Output.Trim() }
    foreach ($line in ($res.Output -split "`n")) {
        if ($line -match '^wifi=(\d)') { $state.WifiOn = ($Matches[1] -eq '1') }
        elseif ($line -match '^airplane=(\d)') { $state.AirplaneMode = ($Matches[1] -eq '1') }
        elseif ($line -match '^data=(\d)') { $state.MobileData = ($Matches[1] -eq '1') }
        elseif ($line -match 'inet (\d+\.\d+\.\d+\.\d+)/') { $state.WlanIp = $Matches[1] }
        elseif ($line -match 'Active default network') { $state.ActiveNetwork = $line.Trim() }
    }
    return [pscustomobject]$state
}

function Get-SimDevicePowerState {
    param([string]$Serial)
    $res = Invoke-SimAdbShell -Serial $Serial -Command "dumpsys power | grep -E 'mWakefulness=|Display Power: state=' | head -4; dumpsys window | grep -E 'mDreamingLockscreen=|mShowingLockscreen=|isStatusBarKeyguard=' | head -6" -AllowFail
    $state = [ordered]@{ Awake = $false; DisplayState = ''; KeyguardShowing = $false; Raw = $res.Output.Trim() }
    foreach ($line in ($res.Output -split "`n")) {
        $t = $line.Trim()
        if ($t -match 'mWakefulness=(Awake|Asleep|Dozing|Dreaming)') { $state.Awake = ($Matches[1] -eq 'Awake') }
        if ($t -match 'Display Power: state=(\w+)') { $state.DisplayState = $Matches[1] }
        if ($t -match 'mDreamingLockscreen=true|mShowingLockscreen=true|isStatusBarKeyguard=true') { $state.KeyguardShowing = $true }
    }
    return [pscustomobject]$state
}

function Get-SimBatteryReadout {
    param([Parameter(Mandatory = $true)][string]$Serial)
    $res = Invoke-SimAdbShell -Serial $Serial -Command 'dumpsys battery' -AllowFail
    $raw = [string]$res.StdOut
    $updatesStopped = ($raw -match 'UPDATES STOPPED')
    $level = $null
    $ac = $null; $usb = $null; $wireless = $null
    foreach ($line in ($raw -split "`n")) {
        $t = $line.Trim()
        if ($t -match '^level:\s*(\d+)') { $level = [int]$Matches[1] }
        elseif ($t -match '^AC powered:\s*(true|false)') { $ac = ($Matches[1] -eq 'true') }
        elseif ($t -match '^USB powered:\s*(true|false)') { $usb = ($Matches[1] -eq 'true') }
        elseif ($t -match '^Wireless powered:\s*(true|false)') { $wireless = ($Matches[1] -eq 'true') }
    }
    return [pscustomobject][ordered]@{
        Level = $level
        AcPowered = $ac
        UsbPowered = $usb
        WirelessPowered = $wireless
        UpdatesStopped = [bool]$updatesStopped
        Readable = ($res.ExitCode -eq 0 -and $null -ne $level)
        Raw = $raw.Trim()
    }
}

function Get-SimFileSha256 {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $stream.Dispose(); $sha.Dispose() }
}

function Write-SimJson {
    param([string]$Path, $Object)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $json = $Object | ConvertTo-Json -Depth 12
    $part = $Path + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    [IO.File]::WriteAllText($part, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($part, $Path, ($part + '.bak')); [IO.File]::Delete($part + '.bak') }
    else { [IO.File]::Move($part, $Path) }
}
