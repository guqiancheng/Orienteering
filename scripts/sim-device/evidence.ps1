#requires -Version 5.1
# Device evidence collection for SIM-DEVICE. Writes only under SIM_DIR.
. (Join-Path $PSScriptRoot 'adb.ps1')
. (Join-Path $PSScriptRoot 'power.ps1')

function Invoke-SimAdbBinary {
    param([string]$Serial, [string[]]$Arguments, [string]$OutFile)
    $exe = Resolve-SimAdb
    $full = @('-s', $Serial) + $Arguments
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
    $errTask = $p.StandardError.ReadToEndAsync()
    $dir = Split-Path -Parent $OutFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $fs = [IO.File]::Create($OutFile)
    try { $p.StandardOutput.BaseStream.CopyTo($fs) } finally { $fs.Close() }
    if (-not $p.WaitForExit(60000)) {
        try { $p.Kill() } catch {}
        return [pscustomobject]@{ ExitCode = -1; StdErr = $errTask.Result }
    }
    $p.WaitForExit()
    return [pscustomobject]@{ ExitCode = $p.ExitCode; StdErr = $errTask.Result }
}

function Collect-SimDeviceEvidence {
    param(
        [Parameter(Mandatory = $true)][string]$Serial,
        [Parameter(Mandatory = $true)][string]$Role,
        [Parameter(Mandatory = $true)][string]$SimDir,
        [string]$Label = 'snapshot'
    )
    $dir = Join-Path $SimDir ('evidence\' + $Role + '-' + $Label)
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $files = @()

    $textDumps = @(
        @{ Name = 'battery.txt'; Cmd = 'dumpsys battery' },
        @{ Name = 'power.txt'; Cmd = 'dumpsys power' },
        @{ Name = 'window-policy.txt'; Cmd = 'dumpsys window policy' },
        @{ Name = 'connectivity.txt'; Cmd = 'dumpsys connectivity' },
        @{ Name = 'location.txt'; Cmd = 'dumpsys location' },
        @{ Name = 'activity-services.txt'; Cmd = 'dumpsys activity services com.orienteering.app.sim' },
        @{ Name = 'activity-services-location.txt'; Cmd = 'dumpsys activity services com.orienteering.sim.location' },
        @{ Name = 'package-sim.txt'; Cmd = 'dumpsys package com.orienteering.app.sim' },
        @{ Name = 'package-location.txt'; Cmd = 'dumpsys package com.orienteering.sim.location' },
        @{ Name = 'pid.txt'; Cmd = 'printf "sim="; pidof com.orienteering.app.sim; printf "location="; pidof com.orienteering.sim.location; true' },
        @{ Name = 'deviceidle.txt'; Cmd = 'dumpsys deviceidle | head -80' },
        @{ Name = 'proc-sim.txt'; Cmd = 'dumpsys activity processes | grep -E "ProcessRecord.*com.orienteering.app.sim|curProcState|frozen|mFrozen" | head -20; true' },
        @{ Name = 'logcat-tail.txt'; Cmd = 'logcat -d -t 400 | grep -E "SimFeed|TrackRecorder|NativeGps" | tail -200' },
        @{ Name = 'tracks-ls.txt'; Cmd = 'run-as com.orienteering.app.sim ls -l files/tracks 2>&1; true' }
    )
    foreach ($dump in $textDumps) {
        $res = Invoke-SimAdbShell -Serial $Serial -Command $dump.Cmd -AllowFail
        $path = Join-Path $dir $dump.Name
        $content = $res.StdOut
        if ($dump.Name -in @('battery.txt','power.txt','window-policy.txt','connectivity.txt','package-sim.txt','package-location.txt') -and
            ($res.ExitCode -ne 0 -or -not $content.Trim() -or $content -match 'Permission Denial|Unable to find package|Can.t find service')) {
            throw "Missing required $Role evidence: $($dump.Name)"
        }
        # Do not retain log messages containing credentials or form inputs,
        # while preserving Android logcat headers (timestamp, PID, TID, level, tag).
        if ($dump.Name -eq 'logcat-tail.txt') {
            $content = ($content -split "`n" | ForEach-Object {
                $line = $_.TrimEnd("`r")
                if ($line -match '^(\s*\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3}\s+\d+\s+\d+\s+[VDIWEFA]\s+[^:]+:\s*)(.*)$') {
                    $header = $Matches[1]
                    $body = $Matches[2]
                    if ($body -match 'token|bearer|authorization|password|pin|secret|takeover') {
                        return $null
                    }
                    return $header + ($body -replace '\b\d{4,6}\b', '[redacted]')
                }
                if ($line -match 'token|bearer|authorization|password|pin|secret|takeover') {
                    return $null
                }
                return ($line -replace '\b\d{4,6}\b', '[redacted]')
            } | Where-Object { $null -ne $_ }) -join "`n"
        }
        [IO.File]::WriteAllText($path, $content, (New-Object System.Text.UTF8Encoding($false)))
        $files += [ordered]@{ name = $dump.Name; size = (Get-Item $path).Length; sha256 = Get-SimFileSha256 -Path $path }
    }

    $shot = Join-Path $dir 'screenshot.png'
    $shotRes = Invoke-SimAdbBinary -Serial $Serial -Arguments @('exec-out', 'screencap', '-p') -OutFile $shot
    if ($shotRes.ExitCode -ne 0 -or -not (Test-Path $shot) -or (Get-Item $shot).Length -lt 8) {
        throw "Missing device screenshot: $Role/$Label"
    } else {
        $files += [ordered]@{ name = 'screenshot.png'; size = (Get-Item $shot).Length; sha256 = Get-SimFileSha256 -Path $shot }
    }

    # Pull native track files (binary safe) from the isolated test package.
    $trackNames = @()
    $ls = Invoke-SimAdbShell -Serial $Serial -Command "run-as com.orienteering.app.sim ls -1 files/tracks 2>/dev/null" -AllowFail
    foreach ($line in ($ls.StdOut -split "`n")) {
        $name = $line.Trim()
        if ($name) { $trackNames += $name }
    }
    foreach ($name in $trackNames) {
        $dest = Join-Path $dir ('tracks\' + $name)
        $pull = Invoke-SimAdbBinary -Serial $Serial -Arguments @('exec-out', 'run-as', 'com.orienteering.app.sim', 'cat', "files/tracks/$name") -OutFile $dest
        if ($pull.ExitCode -eq 0 -and (Test-Path $dest)) {
            $files += [ordered]@{ name = "tracks/$name"; size = (Get-Item $dest).Length; sha256 = Get-SimFileSha256 -Path $dest }
        }
    }

    # Pull independent location feed evidence.
    foreach ($feedName in @('feed.ndjson', 'feed-status.json')) {
        $dest = Join-Path $dir ('location\' + $feedName)
        $pull = Invoke-SimAdbBinary -Serial $Serial -Arguments @('exec-out', 'run-as', 'com.orienteering.sim.location', 'cat', "files/$feedName") -OutFile $dest
        if ($pull.ExitCode -ne 0 -or -not (Test-Path $dest) -or (Get-Item $dest).Length -eq 0) {
            if (Test-Path $dest) { Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue }
        } else {
            $files += [ordered]@{ name = "location/$feedName"; size = (Get-Item $dest).Length; sha256 = Get-SimFileSha256 -Path $dest }
        }
    }

    $summary = [ordered]@{
        kind = 'device-evidence'
        role = $Role
        serial = $Serial
        label = $Label
        captured_at = (Get-Date).ToString('o')
        power = Get-SimDevicePowerState -Serial $Serial
        keyguard = Get-SimKeyguardState -Serial $Serial
        battery = Get-SimBatterySnapshot -Serial $Serial
        network = Get-SimDeviceNetworkState -Serial $Serial
        track_files = $trackNames
        files = $files
        directory = $dir
    }
    Write-SimJson -Path (Join-Path $dir 'summary.json') -Object $summary
    return $summary
}
