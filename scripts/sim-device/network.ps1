#requires -Version 5.1
# Network state save/restore and offline toggles for SIM-DEVICE (standard toggles only).
. (Join-Path $PSScriptRoot 'adb.ps1')

function Get-SimAdbReverseEntries {
    param([string]$Serial)
    $res = Invoke-SimAdb -Serial $Serial -Arguments @('reverse', '--list')
    return @($res.StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

function Get-SimNetworkSnapshot {
    param([string]$Serial)
    $state = Get-SimDeviceNetworkState -Serial $Serial
    return [ordered]@{
        serial = $Serial
        wifi_on = $state.WifiOn
        airplane_mode_on = $state.AirplaneMode
        mobile_data = $state.MobileData
        wlan_ip = $state.WlanIp
        active_network = $state.ActiveNetwork
        adb_reverse = @(Get-SimAdbReverseEntries -Serial $Serial)
        captured_at = (Get-Date).ToString('o')
    }
}

function Save-SimNetworkState {
    param([string]$Serial, [string]$Path)
    Write-SimJson -Path $Path -Object (Get-SimNetworkSnapshot -Serial $Serial)
}

function Assert-SimNoAdbReverse {
    param([string]$Serial)
    $entries = @(Get-SimAdbReverseEntries -Serial $Serial)
    if ($entries.Count -gt 0) {
        throw "adb reverse must be empty (business traffic uses real LAN): $($entries -join ', ')"
    }
}

function Set-SimDeviceOffline {
    param([string]$Serial)
    $before = Get-SimNetworkSnapshot -Serial $Serial
    Assert-SimNoAdbReverse -Serial $Serial
    [void](Invoke-SimAdbShell -Serial $Serial -Command 'cmd connectivity airplane-mode enable; svc wifi disable; svc data disable' -AllowFail)
    $deadline = (Get-Date).AddSeconds(15)
    $after = $null
    $routeCount = -1
    $offline = $false
    do {
        Start-Sleep -Milliseconds 500
        $after = Get-SimNetworkSnapshot -Serial $Serial
        $activeOff = (-not $after.active_network) -or ($after.active_network -match 'none')
        $offline = ($after.airplane_mode_on -eq $true) -and (-not $after.wlan_ip) -and $activeOff
    } while (-not $offline -and (Get-Date) -lt $deadline)
    $ping = (Invoke-SimAdbShell -Serial $Serial -Command 'ping -c 1 -W 1 223.5.5.5 2>&1 | tail -2' -AllowFail).Output.Trim()
    return [ordered]@{
        ok = $offline
        before = $before
        after = $after
        default_route_count = $routeCount
        ping_output = $ping
        proof = [ordered]@{
            airplane_mode_on = $after.airplane_mode_on
            wifi_on = $after.wifi_on
            wlan_ip = $after.wlan_ip
            default_route_count = $routeCount
            active_network = $after.active_network
            adb_reverse_count = @($after.adb_reverse).Count
        }
    }
}

function Set-SimDeviceOnline {
    param([string]$Serial, $Snapshot = $null)
    $wifiWanted = $true
    $dataWanted = $false
    if ($null -ne $Snapshot) {
        if ($null -ne $Snapshot.wifi_on) { $wifiWanted = [bool]$Snapshot.wifi_on }
        if ($null -ne $Snapshot.mobile_data) { $dataWanted = [bool]$Snapshot.mobile_data }
    }
    $airplane = $null -ne $Snapshot -and $Snapshot.airplane_mode_on
    $commands = @('cmd connectivity airplane-mode ' + $(if ($airplane) { 'enable' } else { 'disable' }))
    $commands += 'svc wifi ' + $(if ($wifiWanted) { 'enable' } else { 'disable' })
    $commands += 'svc data ' + $(if ($dataWanted) { 'enable' } else { 'disable' })
    [void](Invoke-SimAdbShell -Serial $Serial -Command ($commands -join '; ') -AllowFail)
    $deadline = (Get-Date).AddSeconds(25)
    $after = $null
    $routeCount = 0
    $online = $false
    do {
        Start-Sleep -Milliseconds 700
        $after = Get-SimNetworkSnapshot -Serial $Serial
        $activeLine = (Invoke-SimAdbShell -Serial $Serial -Command "dumpsys connectivity | grep -m1 'Active default network' || true" -AllowFail).Output.Trim()
        $after.active_network = $activeLine
        $routeCount = $(if ($activeLine -match 'Active default network:\s*(\d+)') { [int]$Matches[1] } else { 0 })
        $wifiOk = ($after.wifi_on -eq $wifiWanted) -and (-not $wifiWanted -or -not $Snapshot.wlan_ip -or [bool]$after.wlan_ip)
        $needRoute = $null -eq $Snapshot -or $Snapshot.active_network -match 'Active default network:\s*\d+'
        $online = ($after.airplane_mode_on -eq $airplane) -and $wifiOk -and ($after.mobile_data -eq $dataWanted) -and
            (-not $needRoute -or $activeLine -match 'Active default network:\s*\d+')
    } while (-not $online -and (Get-Date) -lt $deadline)
    return [ordered]@{
        ok = $online
        after = $after
        default_route_count = $routeCount
    }
}
