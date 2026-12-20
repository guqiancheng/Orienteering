#requires -Version 5.1
<#
.SYNOPSIS
SIM-DEVICE orchestrator: clone the clean commit into an external runtime, build
the isolated simDebug + location feed APKs, run preflight, serve a fresh LAN
backend per scenario, execute D01-D06 on the two matched Xiaomi phones and
restore device state in finally.

Exit codes: 0 PASS, 1 NEEDS_FIX, 2 BLOCKED_ENV, 3 INVALID_EVIDENCE, 4 RESTORE_FAILED.
This is local simulation evidence; formal release still requires SIM-GATE.
#>
[CmdletBinding()]
param(
    [string]$Scenario = 'D01,D02,D03,D04,D05,D06',
    [ValidateSet('Quick', 'Release')]
    [string]$Mode = 'Quick',
    [string]$RuntimeDir = '',
    [string]$JavaHome = '',
    [string]$AndroidHome = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (git -C $root status --porcelain) {
    Write-Host 'BLOCKED_ENV: use a clean commit before running run_sim_device.ps1'
    exit 2
}
$commit = (git -C $root rev-parse HEAD).Trim()
if ([string]::IsNullOrWhiteSpace($RuntimeDir)) {
    $RuntimeDir = Join-Path $env:USERPROFILE ('.codex/tmp/orienteering-sim/device/' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
}
$run = [IO.Path]::GetFullPath($RuntimeDir)
if ($run.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $run)) {
    Write-Host 'BLOCKED_ENV: RuntimeDir must be a new directory outside the repository'
    exit 2
}
$ids = @($Scenario.Split(',') | ForEach-Object { $_.Trim().ToUpperInvariant() } | Where-Object { $_ })
$validIds = @('D01', 'D02', 'D03', 'D04', 'D05', 'D06')
foreach ($id in $ids) {
    if ($validIds -notcontains $id) {
        Write-Host "BLOCKED_ENV: invalid scenario $id"
        exit 2
    }
}
if (-not $ids.Count -or $ids.Count -ne @($ids | Select-Object -Unique).Count) {
    Write-Host 'BLOCKED_ENV: duplicate scenario selection'
    exit 2
}

New-Item -ItemType Directory -Path $run -Force | Out-Null
$src = Join-Path $run 'src'
$runId = Split-Path -Leaf $run
$summary = [ordered]@{
    schema_version = 1
    run_id = $runId
    commit = $commit
    mode = $Mode
    kind = 'sim-device-run'
    release_eligible = $false
    generated_at = (Get-Date).ToString('o')
    completed_at = ''
    runtime_dir = $run
    scenarios = @()
    preflight = $null
    restore_complete = $true
    exit_code = 2
}
$overall = 2

function Write-Summary {
    param([int]$ExitCode)
    $summary.exit_code = $ExitCode
    $summary.completed_at = (Get-Date).ToString('o')
    $json = $summary | ConvertTo-Json -Depth 14
    [IO.File]::WriteAllText((Join-Path $run 'device.json'), $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Resolve-ToolPath {
    param([string]$Explicit, [string]$EnvName, [string[]]$Candidates, [string]$Display)
    if ($Explicit -and (Test-Path -LiteralPath $Explicit)) { return $Explicit }
    $fromEnv = [Environment]::GetEnvironmentVariable($EnvName)
    if ($fromEnv -and (Test-Path -LiteralPath $fromEnv)) { return $fromEnv }
    foreach ($candidate in $Candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    throw "$Display not found"
}

function Wait-BackendHealth {
    param([string]$Url, [int]$TimeoutSec = 40)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -UseBasicParsing -Uri "$Url/health" -TimeoutSec 2
            if ($resp.StatusCode -eq 200) { return $true }
        } catch {}
        Start-Sleep -Milliseconds 350
    }
    return $false
}

function Start-SimBackend {
    param(
        [string]$Python,
        [string]$ServerDir,
        [string]$DataDir,
        [string]$DbPath,
        [string]$PublicBaseUrl,
        [string]$AdminPassword,
        [string]$LogPrefix
    )
    $envMap = @{
        DATA_DIR = $DataDir
        DATABASE_URL = 'sqlite:///' + ($DbPath -replace '\\', '/')
        APP_SECRET_KEY = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
        CORS_ORIGINS = '*'
        ADMIN_PASSWORD = $AdminPassword
        PUBLIC_BASE_URL = $PublicBaseUrl
        PYTHONUTF8 = '1'
        PYTHONDONTWRITEBYTECODE = '1'
    }
    foreach ($key in $envMap.Keys) { [Environment]::SetEnvironmentVariable($key, $envMap[$key], 'Process') }
    try {
        $migrate = Start-Process -FilePath $Python -ArgumentList @('-B', '-m', 'alembic', 'upgrade', 'head') -WorkingDirectory $ServerDir -NoNewWindow -Wait -PassThru -RedirectStandardOutput ($LogPrefix + '-alembic.log') -RedirectStandardError ($LogPrefix + '-alembic.err')
        if ($migrate.ExitCode -ne 0) { throw "alembic upgrade failed ($($migrate.ExitCode))" }
        $proc = Start-Process -FilePath $Python -ArgumentList @('-B', '-m', 'uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', '18663', '--no-access-log') -WorkingDirectory $ServerDir -NoNewWindow -PassThru -RedirectStandardOutput ($LogPrefix + '.log') -RedirectStandardError ($LogPrefix + '.err')
    } finally {
        foreach ($key in $envMap.Keys) { [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
    }
    return $proc
}

$journalDir = Join-Path $env:USERPROFILE '.codex/tmp/orienteering-sim/device'
$journal = Join-Path $journalDir 'pending-restore.json'
$lease = $null
$armed = $false
try {
    New-Item -ItemType Directory -Path $run -Force | Out-Null
    . (Join-Path $PSScriptRoot 'sim-device/restoration.ps1')
    [void][IO.Directory]::CreateDirectory($journalDir)
    $lease = [IO.File]::Open((Join-Path $journalDir 'pair.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    if (Test-Path -LiteralPath $journal) {
        $overall = 4
        $summary.restore_complete = $false
        $previous = Get-Content -LiteralPath $journal -Encoding UTF8 -Raw | ConvertFrom-Json
        if (-not $previous.complete) {
            $recovery = Restore-SimPair $previous.directory @(Get-SimDevicePair) $journal
            if (-not $recovery.complete) { throw 'Pending restoration failed' }
        }
        $summary.restore_complete = $true
        $overall = 2
    }
    & git clone --quiet --local --no-hardlinks --no-checkout $root $src
    if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
    & git -C $src checkout --detach --quiet $commit
    if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
    $head = (& git -C $src rev-parse HEAD).Trim()
    if ($head -ne $commit) { throw "clone HEAD mismatch: $head != $commit" }

    $env:JAVA_HOME = Resolve-ToolPath -Explicit $JavaHome -EnvName 'JAVA_HOME' -Candidates @('C:/Users/Administrator/.jdks/ms-21.0.10') -Display 'JAVA_HOME'
    $androidRoot = Resolve-ToolPath -Explicit $AndroidHome -EnvName 'ANDROID_HOME' -Candidates @((Join-Path $env:LOCALAPPDATA 'Android\Sdk')) -Display 'ANDROID_HOME'
    $env:ANDROID_HOME = $androidRoot
    $env:ANDROID_SDK_ROOT = $androidRoot

    $serverDir = Join-Path $src 'server'
    $clientDir = Join-Path $src 'client'
    $androidDir = Join-Path $clientDir 'android'
    $buildLog = Join-Path $run 'build.log'
    function Invoke-Step {
        param([string]$File, [string[]]$Arguments, [string]$WorkDir)
        $resolved = $File
        if (-not (Test-Path -LiteralPath $File)) {
            $cmd = $null
            foreach ($candidate in @(($File + '.cmd'), ($File + '.exe'), $File)) {
                $found = Get-Command $candidate -ErrorAction SilentlyContinue
                if ($found -and $found.Source -and ($found.Source -notlike '*.ps1')) { $cmd = $found; break }
            }
            if (-not $cmd) { $cmd = Get-Command $File -ErrorAction SilentlyContinue }
            if ($cmd) { $resolved = $cmd.Source }
        }
        $argString = (($Arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' ')
        $p = Start-Process -FilePath $resolved -ArgumentList $argString -WorkingDirectory $WorkDir -NoNewWindow -PassThru -RedirectStandardOutput ($buildLog + '.out') -RedirectStandardError ($buildLog + '.err')
        # PS 5.1: without -Wait the Process object only caches ExitCode when its handle is read before exit.
        $null = $p.Handle
        $p.WaitForExit()
        $out = ''
        if (Test-Path ($buildLog + '.out')) { $out += [IO.File]::ReadAllText($buildLog + '.out') }
        if (Test-Path ($buildLog + '.err')) { $out += [IO.File]::ReadAllText($buildLog + '.err') }
        [IO.File]::AppendAllText($buildLog, "`n===== $resolved $argString (exit $($p.ExitCode)) =====`n$out", (New-Object System.Text.UTF8Encoding($false)))
        if ($p.ExitCode -ne 0) { throw "Command failed ($($p.ExitCode)): $resolved $argString" }
    }

    Invoke-Step -File 'uv' -Arguments @('sync', '--directory', $serverDir, '--frozen') -WorkDir $src
    Invoke-Step -File 'pnpm' -Arguments @('--dir', $clientDir, 'install', '--frozen-lockfile', '--prefer-offline') -WorkDir $src
    Invoke-Step -File 'pnpm' -Arguments @('--dir', $clientDir, 'run', 'build:mobile') -WorkDir $src
    Invoke-Step -File 'pnpm' -Arguments @('--dir', $clientDir, 'exec', 'cap', 'sync', 'android') -WorkDir $src
    $gradlew = Join-Path $androidDir 'gradlew.bat'
    Invoke-Step -File $gradlew -Arguments @('assembleSimDebug', 'assembleSimDebugAndroidTest', '--offline') -WorkDir $androidDir
    Invoke-Step -File $gradlew -Arguments @('-p', (Join-Path $src 'tools\sim-location'), 'assembleDebug', '--offline') -WorkDir $androidDir
    $apkSim = Join-Path $androidDir 'app\build\outputs\apk\simDebug\app-simDebug.apk'
    $apkLocation = Join-Path $src 'tools\sim-location\app\build\outputs\apk\debug\app-debug.apk'
    if (-not (Test-Path $apkSim) -or -not (Test-Path $apkLocation)) { throw 'Built APKs not found' }
    $python = Join-Path $serverDir '.venv\Scripts\python.exe'

    # Preflight: match both Xiaomi phones, install/verify APKs, grant & re-verify permissions.
    $preflightDir = Join-Path $run 'preflight'
    $pair = @(Get-SimDevicePair)
    foreach ($phone in $pair) {
        [void](Save-SimDeviceState $phone.Serial $phone.Role (Join-Path $run "state-$($phone.Role).json"))
    }
    $initial = @{ kind = 'restore-manifest'; directory = $run; complete = $false; pending = @($pair | Select-Object Role,Serial) }
    Write-SimJson (Join-Path $run 'restore-manifest.json') $initial
    Write-SimJson $journal $initial
    $armed = $true
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $src 'scripts\sim-device\preflight.ps1') -SimDir $preflightDir -ApkSim $apkSim -ApkLocation $apkLocation -Install -ExpectedSerialA $pair[0].Serial -ExpectedSerialB $pair[1].Serial -JsonOnly | Out-Null
    $preflightCode = $LASTEXITCODE
    $preflightJsonPath = Join-Path $preflightDir 'preflight.json'
    if (Test-Path $preflightJsonPath) {
        $summary.preflight = Get-Content -LiteralPath $preflightJsonPath -Encoding UTF8 -Raw | ConvertFrom-Json
    }
    if ($preflightCode -ne 0) { $overall = 2; throw 'Preflight blocked (see preflight.json)' }
    $lanIp = [string]$summary.preflight.host_lan_ip
    $deviceA = @($summary.preflight.devices | Where-Object { $_.role -eq 'A' })[0]
    $deviceB = @($summary.preflight.devices | Where-Object { $_.role -eq 'B' })[0]
    $serialA = [string]$deviceA.serial
    $serialB = [string]$deviceB.serial
    $baseUrl = "http://${lanIp}:18663"

    . (Join-Path $src 'scripts\sim-device\adb.ps1')
    . (Join-Path $src 'scripts\sim-device\restoration.ps1')

    $overall = 0
    $anyRestoreFailed = $false
    $anyNeedsFix = $false
    $anyBlocked = $false
    $anyInvalid = $false
    $scenarioSummaries = @()
    $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if (-not $nodeExe) { throw 'node.exe not found' }
    $runner = Join-Path $src 'client\tests\e2e\sim-device\device-runner.ts'

    foreach ($id in $ids) {
        $scenarioDir = Join-Path $run ("scenarios\" + $id)
        $dataDir = Join-Path $scenarioDir 'data'
        New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
        $dbPath = Join-Path $dataDir 'app.db'
        $adminPassword = [guid]::NewGuid().ToString('N')

        $stateA = Join-Path $scenarioDir 'state-A.json'
        $stateB = Join-Path $scenarioDir 'state-B.json'
        $backend = $null
        $nodeCode = 3
        $runnerResult = $null
        $errorText = ''
        try {
            $null = Save-SimDeviceState -Serial $serialA -Role 'A' -Path $stateA
            $null = Save-SimDeviceState -Serial $serialB -Role 'B' -Path $stateB
            $backend = Start-SimBackend -Python $python -ServerDir $serverDir -DataDir $dataDir -DbPath $dbPath -PublicBaseUrl $baseUrl -AdminPassword $adminPassword -LogPrefix (Join-Path $scenarioDir 'backend')
            if (-not (Wait-BackendHealth -Url "http://127.0.0.1:18663" -TimeoutSec 45)) {
                throw 'Backend did not become healthy'
            }
            foreach ($serial in @($serialA, $serialB)) {
                $lanProbe = Invoke-SimAdbShell -Serial $serial -Command "curl -s -m 5 '$baseUrl/health'" -AllowFail
                if ($lanProbe.ExitCode -ne 0 -or $lanProbe.Output -notmatch '"status":"ok"') {
                    throw "Device $serial cannot reach LAN backend $baseUrl; check TCP 18663 and LAN isolation"
                }
            }
            $env:VITE_TARGET = 'web'
            $env:VITE_API_PROXY_TARGET = 'http://127.0.0.1:18663'
            $env:SIM_SCENARIO_DIR = $scenarioDir
            $env:SIM_DB_PATH = $dbPath
            $env:SIM_SERVER_URL = $baseUrl
            $env:SIM_SERIAL_A = $serialA
            $env:SIM_SERIAL_B = $serialB
            $env:SIM_PYTHON = $python
            $env:SIM_ADMIN_PASSWORD = $adminPassword
            $env:SIM_RUN_ID = ($runId + '-' + $id)
            $env:SIM_COMMIT = $commit
            $env:SIM_COVERAGE_SCRIPT = (Join-Path $src 'scripts\sim-device\track_coverage.py')
            $env:PYTHONUTF8 = '1'
            $env:PYTHONDONTWRITEBYTECODE = '1'
            Push-Location $clientDir
            try {
                & $nodeExe $runner $id $Mode
                $nodeCode = $LASTEXITCODE
            } finally {
                Pop-Location
            }
        } catch {
            $errorText = $_.Exception.Message
            if ($nodeCode -eq 3) { $nodeCode = 2 }
        } finally {
            if ($null -ne $backend) {
                try {
                    if (-not $backend.HasExited) {
                        & taskkill /PID $backend.Id /T /F | Out-Null
                    }
                } catch {}
            }
            $recovery = Restore-SimPair $scenarioDir $pair
        }

        $resultPath = Join-Path $scenarioDir 'result.json'
        if (Test-Path -LiteralPath $resultPath) {
            try { $runnerResult = Get-Content -LiteralPath $resultPath -Encoding UTF8 -Raw | ConvertFrom-Json } catch { $runnerResult = $null }
        }
        $restoreOk = $recovery.complete
        $status = 'INVALID_EVIDENCE'
        if ($runnerResult) {
            $codes = @('PASS','NEEDS_FIX','BLOCKED_ENV','INVALID_EVIDENCE')
            if ($nodeCode -in 0,1,2,3 -and $codes[$nodeCode] -eq $runnerResult.status -and
                $runnerResult.commit -eq $commit -and $runnerResult.scenario -eq $id -and
                $runnerResult.mode -eq $Mode -and $runnerResult.run_id -eq $env:SIM_RUN_ID) {
                $status = [string]$runnerResult.status
            }
        }
        elseif ($nodeCode -eq 2) { $status = 'BLOCKED_ENV' }
        if (-not $restoreOk) {
            $status = 'RESTORE_FAILED'
            $anyRestoreFailed = $true
            $summary.restore_complete = $false
        }
        if ($status -eq 'NEEDS_FIX') { $anyNeedsFix = $true }
        elseif ($status -eq 'BLOCKED_ENV') { $anyBlocked = $true }
        elseif ($status -eq 'INVALID_EVIDENCE') { $anyInvalid = $true }

        $entry = [ordered]@{
            scenario = $id
            mode = $Mode
            status = $status
            passed = $(if ($runnerResult) { [int]$runnerResult.passed } else { 0 })
            failed = $(if ($status -eq 'PASS') { 0 } else { [Math]::Max(1, [int]$runnerResult.failed) })
            skipped = $(if ($runnerResult) { [int]$runnerResult.skipped } else { 0 })
            assertion_ids = $(if ($runnerResult) { @($runnerResult.assertion_ids) } else { @() })
            duration_s = $(if ($runnerResult) { $runnerResult.duration_s } else { 0 })
            evidence = $scenarioDir
            error = $(if ($runnerResult -and $runnerResult.error) { [string]$runnerResult.error } elseif ($errorText) { $errorText } else { $null })
            restore_ok = $restoreOk
            restore_blockers = @($recovery.pending)
        }
        $scenarioSummaries += [pscustomobject]$entry
        $summary.scenarios = $scenarioSummaries
        Write-Summary -ExitCode 4
        Write-Host ("{0} {1} passed={2} failed={3} duration_s={4} restore={5}" -f $id, $status, $entry.passed, $entry.failed, $entry.duration_s, $restoreOk)
        if (-not $restoreOk) { break }
    }

    if ($anyRestoreFailed) { $overall = 4 }
    elseif ($anyNeedsFix) { $overall = 1 }
    elseif ($anyBlocked) { $overall = 2 }
    elseif ($anyInvalid) { $overall = 3 }
    else { $overall = 0 }
} catch {
    $msg = $_.Exception.Message
    $summary | Add-Member -NotePropertyName error -NotePropertyValue $msg -Force
    if ($overall -eq 0 -or $overall -eq 2) { $overall = 2 }
    Write-Host "Run blocked: $msg"
} finally {
    if ($armed) {
        try {
            $finalRestore = Restore-SimPair $run $pair $journal
            if (-not $finalRestore.complete) { throw 'Original device state not restored' }
        } catch {
            $summary.restore_complete = $false
            $summary['restore_error'] = $_.Exception.Message
            $overall = 4
        }
    }
    if ($lease) { $lease.Dispose() }
    Write-Summary -ExitCode $overall
}
exit $overall
