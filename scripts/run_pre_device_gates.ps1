#requires -Version 5.1
<#
.SYNOPSIS
统一运行 V2 真机回归前自动化门禁 G01–G31（P7）。

.DESCRIPTION
按 docs/testing/v2-gates.md 的实测映射逐 Gate 执行，并生成包含 commit、环境版本、
逐 Gate 通过数、耗时、性能阈值与实测值的汇总报告（Markdown + JSON）。

严格放行规则：
- 任一已选 Gate 的任一步骤退出码非 0 → 整体退出码 1；
- 任一已选 Gate 的强制集 skipped != 0（pytest skipped / vitest pending+todo /
  playwright skipped / Gradle skipped）→ 整体退出码 1；
- 任一步骤未产出可解析结果（测试步骤 total <= 0）→ 整体退出码 1。

所有测试与构建产物统一写入隔离运行根（默认系统临时目录），不污染工作树。

.PARAMETER Gates
可选，仅运行指定 Gate（如 -Gates G27,G28,G31）用于聚焦排查；默认运行全部 31 项。

.PARAMETER RuntimeDir
隔离运行根，默认 %TEMP%\orienteering-pre-device-gates。

.PARAMETER ReportDir
汇总报告输出目录，默认与 RuntimeDir 相同。

.EXAMPLE
pwsh -File scripts/run_pre_device_gates.ps1
powershell -ExecutionPolicy Bypass -File scripts/run_pre_device_gates.ps1 -Gates G27,G28,G31
#>
[CmdletBinding()]
param(
    [string[]]$Gates = @(),
    [string]$RuntimeDir = '',
    [string]$ReportDir = '',
    [string]$RepoRoot = ''
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
} else {
    $RepoRoot = [IO.Path]::GetFullPath($RepoRoot)
}
if (-not (Test-Path -LiteralPath $RepoRoot)) { throw "RepoRoot not found: $RepoRoot" }
$ServerDir = Join-Path $RepoRoot 'server'
$ClientDir = Join-Path $RepoRoot 'client'
$AndroidDir = Join-Path $ClientDir 'android'
$SchemaFile = Join-Path $ClientDir 'src\shared\api\schema.d.ts'

if (-not $RuntimeDir) {
    if ($env:PRE_DEVICE_GATES_RUNTIME_DIR) { $RuntimeDir = $env:PRE_DEVICE_GATES_RUNTIME_DIR }
    else { $RuntimeDir = Join-Path ([System.IO.Path]::GetTempPath()) 'orienteering-pre-device-gates' }
}
if (-not $ReportDir) { $ReportDir = $RuntimeDir }

$MetricsDir = Join-Path $RuntimeDir 'metrics'
$PytestDir = Join-Path $RuntimeDir 'pytest'
$VitestDir = Join-Path $RuntimeDir 'vitest'
$LogDir = Join-Path $RuntimeDir 'logs'
$SchemaDir = Join-Path $RuntimeDir 'schema'
$E2eDir = Join-Path $RuntimeDir 'e2e'
$PyCacheDir = Join-Path $RuntimeDir 'pycache'
foreach ($dir in @($RuntimeDir, $ReportDir, $MetricsDir, $PytestDir, $VitestDir, $LogDir, $SchemaDir, $E2eDir, $PyCacheDir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

# ---------------------------------------------------------------------------
# Tool resolution
# ---------------------------------------------------------------------------
function Resolve-Executable {
    param([string]$Name, [string]$Fallback)
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    if ($Fallback) { return $Fallback }
    return $Name
}

$PythonExe = Join-Path $ServerDir '.venv\Scripts\python.exe'
$HasVenv = Test-Path $PythonExe
$UvExe = Resolve-Executable -Name 'uv.exe' -Fallback 'uv'
if (-not $HasVenv) {
    $PythonExe = $UvExe
}

function Get-PythonArgs {
    param([string[]]$Arguments)
    if ($HasVenv) { return $Arguments }
    return @('run', '--directory', $ServerDir, 'python') + $Arguments
}

function Resolve-PnpmExecutable {
    $exe = Get-Command 'pnpm.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($exe -and $exe.Source) { return $exe.Source }
    $cmd = Get-Command 'pnpm.cmd' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) {
        $dir = Split-Path $cmd.Source -Parent
        $candidate = Join-Path $dir 'node_modules\pnpm\pnpm.exe'
        if (Test-Path $candidate) { return $candidate }
        return $cmd.Source
    }
    return 'pnpm'
}
$PnpmExe = Resolve-PnpmExecutable

function Resolve-JavaHome {
    if ($env:JAVA_HOME -and (Test-Path (Join-Path $env:JAVA_HOME 'bin\java.exe'))) { return $env:JAVA_HOME }
    $jdkRoot = Join-Path $env:USERPROFILE '.jdks'
    if (Test-Path $jdkRoot) {
        $candidates = Get-ChildItem $jdkRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
        foreach ($candidate in $candidates) {
            if (Test-Path (Join-Path $candidate.FullName 'bin\java.exe')) { return $candidate.FullName }
        }
    }
    return ''
}

$JavaHome = Resolve-JavaHome

function Resolve-AndroidHome {
    if ($env:ANDROID_HOME) { return $env:ANDROID_HOME }
    if ($env:ANDROID_SDK_ROOT) { return $env:ANDROID_SDK_ROOT }
    $local = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
    if (Test-Path $local) { return $local }
    return ''
}
$AndroidHome = Resolve-AndroidHome

# ---------------------------------------------------------------------------
# Process runner
# ---------------------------------------------------------------------------
function Quote-Arg {
    param([string]$Arg)
    if ($null -eq $Arg) { return '""' }
    if ($Arg.Length -eq 0) { return '""' }
    if ($Arg -notmatch '[\s"]') { return $Arg }
    $escaped = $Arg -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

function Invoke-Process {
    param(
        [string]$FilePath,
        [string[]]$ArgumentList = @(),
        [hashtable]$Environment = @{},
        [string]$WorkingDirectory = $RepoRoot
    )
    $joined = ($ArgumentList | ForEach-Object { Quote-Arg $_ }) -join ' '
    if ($FilePath -match '\.(cmd|bat)$') {
        $inner = (Quote-Arg $FilePath) + ' ' + $joined
        $FilePath = $env:ComSpec
        $joined = '/d /s /c "' + $inner + '"'
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = $joined
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    foreach ($key in $Environment.Keys) {
        $psi.EnvironmentVariables[[string]$key] = [string]$Environment[$key]
    }
    $started = Get-Date
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    [void]$process.Start()
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    $stdout = $stdoutTask.Result
    $stderr = $stderrTask.Result
    $elapsed = ((Get-Date) - $started).TotalSeconds
    return [pscustomobject]@{
        ExitCode = $process.ExitCode
        StdOut = $stdout
        StdErr = $stderr
        Duration = [math]::Round($elapsed, 2)
    }
}

function Save-Log {
    param([string]$Name, [pscustomobject]$Result)
    $safeName = ($Name -replace '[^A-Za-z0-9_.-]', '_')
    $logPath = Join-Path $LogDir ($safeName + '.log')
    $text = "EXIT=$($Result.ExitCode)`r`n--- STDOUT ---`r`n$($Result.StdOut)`r`n--- STDERR ---`r`n$($Result.StdErr)`r`n"
    [System.IO.File]::WriteAllText($logPath, $text, (New-Object System.Text.UTF8Encoding($false)))
    return $logPath
}

function Get-OutputTail {
    param([pscustomobject]$Result, [int]$Lines = 25)
    $text = ($Result.StdOut + "`n" + $Result.StdErr).Trim()
    if (-not $text) { return '' }
    $allLines = $text -split "`r?`n"
    if ($allLines.Count -le $Lines) { return ($allLines -join "`n") }
    return (($allLines | Select-Object -Last $Lines) -join "`n")
}

# ---------------------------------------------------------------------------
# Environment banner
# ---------------------------------------------------------------------------
function Get-GitOutput {
    param([string[]]$Arguments)
    $result = Invoke-Process -FilePath 'git' -ArgumentList $Arguments -WorkingDirectory $RepoRoot
    if ($result.ExitCode -ne 0) { return '' }
    return $result.StdOut.Trim()
}

$Commit = Get-GitOutput -Arguments @('rev-parse', 'HEAD')
$Branch = Get-GitOutput -Arguments @('rev-parse', '--abbrev-ref', 'HEAD')
$StatusText = Get-GitOutput -Arguments @('status', '--porcelain')
$DirtyFiles = @()
if ($StatusText) { $DirtyFiles = @($StatusText -split "`r?`n" | Where-Object { $_ -ne '' }) }

$VersionResult = Invoke-Process -FilePath $PythonExe -ArgumentList (Get-PythonArgs -Arguments @('--version'))
$PythonVersion = ($VersionResult.StdOut + $VersionResult.StdErr).Trim()
$SqliteVersionResult = Invoke-Process -FilePath $PythonExe -ArgumentList (Get-PythonArgs -Arguments @('-c', 'import sqlite3; print(sqlite3.sqlite_version)'))
$SqliteVersion = $SqliteVersionResult.StdOut.Trim()
$NodeVersion = (Invoke-Process -FilePath 'node.exe' -ArgumentList @('--version')).StdOut.Trim()
$PnpmVersion = (Invoke-Process -FilePath $PnpmExe -ArgumentList @('--version')).StdOut.Trim()
$JavaVersion = ''
if ($JavaHome) { $JavaVersion = (Invoke-Process -FilePath (Join-Path $JavaHome 'bin\java.exe') -ArgumentList @('-version')).StdErr.Split("`n")[0].Trim() }
$CpuInfo = ''
$RamInfo = ''
try {
    $cpu = Get-CimInstance Win32_Processor -ErrorAction Stop | Select-Object -First 1
    $CpuInfo = ($cpu.Name).Trim()
    $ram = Get-CimInstance Win32_ComputerSystem -ErrorAction Stop
    $RamInfo = ('{0:N1}' -f ($ram.TotalPhysicalMemory / 1GB)) + ' GB'
} catch { }

$EnvironmentInfo = [ordered]@{
    commit = $Commit
    branch = $Branch
    working_tree_dirty_files = $DirtyFiles.Count
    os = [System.Environment]::OSVersion.VersionString
    powershell = $PSVersionTable.PSVersion.ToString()
    python = $PythonVersion
    sqlite = $SqliteVersion
    node = $NodeVersion
    pnpm = $PnpmVersion
    java = $JavaVersion
    android_sdk = $AndroidHome
    cpu = $CpuInfo
    ram = $RamInfo
    runtime_dir = $RuntimeDir
}

# ---------------------------------------------------------------------------
# Base environment for isolated gates
# ---------------------------------------------------------------------------
$BaseEnv = @{
    'PYTHONDONTWRITEBYTECODE' = '1'
    'PYTHONPYCACHEPREFIX' = $PyCacheDir
    'PYTHONUTF8' = '1'
    'PYTHONIOENCODING' = 'utf-8'
    'PRE_DEVICE_GATES_METRICS_DIR' = $MetricsDir
    'PRE_DEVICE_GATES_RUNTIME_DIR' = $RuntimeDir
}
if ($JavaHome) {
    $BaseEnv['JAVA_HOME'] = $JavaHome
    $BaseEnv['PATH'] = (Join-Path $JavaHome 'bin') + ';' + $env:Path
}
if ($AndroidHome) {
    $BaseEnv['ANDROID_HOME'] = $AndroidHome
    $BaseEnv['ANDROID_SDK_ROOT'] = $AndroidHome
}

# ---------------------------------------------------------------------------
# Step executors
# ---------------------------------------------------------------------------
function Invoke-PytestStep {
    param([hashtable]$Gate, [hashtable]$Step)
    if (-not $HasVenv) {
        $sync = Invoke-Process -FilePath $UvExe -ArgumentList @('sync', '--directory', $ServerDir, '--frozen') -Environment $BaseEnv
        if ($sync.ExitCode -ne 0) {
            $logPath = Save-Log -Name ("$($Gate.id)-$($Step.name)") -Result $sync
            return [pscustomobject]@{ name = $Step.name; kind = 'pytest'; passed = $false; exit_code = $sync.ExitCode; total = 0; passed_count = 0; failed_count = 0; skipped_count = 0; duration = $sync.Duration; log = $logPath; note = 'uv sync 失败'; tail = Get-OutputTail $sync }
        }
        $venvPython = Join-Path $ServerDir '.venv\Scripts\python.exe'
        if (-not (Test-Path $venvPython)) {
            $logPath = Save-Log -Name ("$($Gate.id)-$($Step.name)") -Result $sync
            return [pscustomobject]@{ name = $Step.name; kind = 'pytest'; passed = $false; exit_code = 1; total = 0; passed_count = 0; failed_count = 1; skipped_count = 0; duration = $sync.Duration; log = $logPath; note = 'uv sync 后未找到虚拟环境 Python'; tail = $venvPython }
        }
        $script:PythonExe = $venvPython
        $script:HasVenv = $true
    }
    $junit = Join-Path $PytestDir ("$($Gate.id)-" + (($Step.name -replace '[^A-Za-z0-9_.-]', '_')) + '.xml')
    if (Test-Path $junit) { Remove-Item -Force $junit }
    $args = @('-m', 'pytest', '-q', '-p', 'no:cacheprovider', "--junitxml=$junit") + @($Step.selection)
    $result = Invoke-Process -FilePath $PythonExe -ArgumentList (Get-PythonArgs -Arguments $args) -Environment $BaseEnv -WorkingDirectory $ServerDir
    $logPath = Save-Log -Name ("$($Gate.id)-$($Step.name)") -Result $result
    $total = 0; $failed = 0; $errors = 0; $skipped = 0
    if (Test-Path $junit) {
        try {
            [xml]$doc = Get-Content -Path $junit -Raw -Encoding UTF8
            $suites = @()
            if ($doc.testsuites -and $doc.testsuites.testsuite) { $suites = @($doc.testsuites.testsuite) }
            elseif ($doc.testsuite) { $suites = @($doc.testsuite) }
            foreach ($suite in $suites) {
                $total += [int]$suite.GetAttribute('tests')
                $failed += [int]$suite.GetAttribute('failures')
                $errors += [int]$suite.GetAttribute('errors')
                $skipped += [int]$suite.GetAttribute('skipped')
            }
        } catch { }
    }
    $failedTotal = $failed + $errors
    $passedCount = $total - $failedTotal - $skipped
    if ($passedCount -lt 0) { $passedCount = 0 }
    $ok = ($result.ExitCode -eq 0) -and ($skipped -eq 0) -and ($total -gt 0) -and ($failedTotal -eq 0)
    return [pscustomobject]@{
        name = $Step.name
        kind = 'pytest'
        passed = $ok
        exit_code = $result.ExitCode
        total = $total
        passed_count = $passedCount
        failed_count = $failedTotal
        skipped_count = $skipped
        duration = $result.Duration
        log = $logPath
        note = $Step.note
        tail = if ($ok) { '' } else { Get-OutputTail $result }
    }
}

function Invoke-VitestStep {
    param([hashtable]$Gate, [hashtable]$Step)
    $jsonPath = Join-Path $VitestDir ("$($Gate.id)-" + (($Step.name -replace '[^A-Za-z0-9_.-]', '_')) + '.json')
    if (Test-Path $jsonPath) { Remove-Item -Force $jsonPath }
    $args = @('--dir', $ClientDir, 'exec', 'vitest', 'run', '--reporter=json', "--outputFile=$jsonPath") + @($Step.files)
    $result = Invoke-Process -FilePath $PnpmExe -ArgumentList $args -Environment $BaseEnv -WorkingDirectory $ClientDir
    $logPath = Save-Log -Name ("$($Gate.id)-$($Step.name)") -Result $result
    $total = 0; $passedCount = 0; $failedCount = 0; $skipped = 0
    if (Test-Path $jsonPath) {
        try {
            $json = Get-Content -Path $jsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $total = [int]$json.numTotalTests
            $passedCount = [int]$json.numPassedTests
            $failedCount = [int]$json.numFailedTests
            $skipped = [int]$json.numPendingTests + [int]$json.numTodoTests
        } catch { }
    }
    $ok = ($result.ExitCode -eq 0) -and ($skipped -eq 0) -and ($total -gt 0) -and ($failedCount -eq 0)
    return [pscustomobject]@{
        name = $Step.name
        kind = 'vitest'
        passed = $ok
        exit_code = $result.ExitCode
        total = $total
        passed_count = $passedCount
        failed_count = $failedCount
        skipped_count = $skipped
        duration = $result.Duration
        log = $logPath
        note = $Step.note
        tail = if ($ok) { '' } else { Get-OutputTail $result }
    }
}

function Invoke-PlaywrightStep {
    param([hashtable]$Gate, [hashtable]$Step)
    $reportJson = Join-Path $MetricsDir 'g31.json'
    if (Test-Path $reportJson) { Remove-Item -Force $reportJson }
    if (Test-Path $E2eDir) { Remove-Item -Recurse -Force $E2eDir -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $E2eDir | Out-Null
    $envMap = @{}
    foreach ($key in $BaseEnv.Keys) { $envMap[$key] = $BaseEnv[$key] }
    $backendPort = if ($env:E2E_BACKEND_PORT) { $env:E2E_BACKEND_PORT } else { '18543' }
    $frontendPort = if ($env:E2E_FRONTEND_PORT) { $env:E2E_FRONTEND_PORT } else { '15543' }
    $envMap['V2_E2E_RUNTIME_DIR'] = $E2eDir
    $envMap['E2E_BACKEND_PORT'] = $backendPort
    $envMap['E2E_FRONTEND_PORT'] = $frontendPort
    $envMap['E2E_JSON_REPORT'] = $reportJson
    $args = @('--dir', $ClientDir, 'exec', 'playwright', 'test', '-c', 'tests/e2e/playwright.config.ts', @($Step.specs))
    $result = Invoke-Process -FilePath $PnpmExe -ArgumentList $args -Environment $envMap -WorkingDirectory $ClientDir
    $logPath = Save-Log -Name ("$($Gate.id)-$($Step.name)") -Result $result
    $total = 0; $passedCount = 0; $failedCount = 0; $skipped = 0
    if (Test-Path $reportJson) {
        try {
            $json = Get-Content -Path $reportJson -Raw -Encoding UTF8 | ConvertFrom-Json
            $stats = $json.stats
            $expected = [int]$stats.expected
            $unexpected = [int]$stats.unexpected
            $flaky = [int]$stats.flaky
            $skipped = [int]$stats.skipped
            $failedCount = $unexpected
            $passedCount = $expected + $flaky
            $total = $passedCount + $failedCount + $skipped
        } catch { }
    }
    $ok = ($result.ExitCode -eq 0) -and ($skipped -eq 0) -and ($total -gt 0) -and ($failedCount -eq 0)
    return [pscustomobject]@{
        name = $Step.name
        kind = 'playwright'
        passed = $ok
        exit_code = $result.ExitCode
        total = $total
        passed_count = $passedCount
        failed_count = $failedCount
        skipped_count = $skipped
        duration = $result.Duration
        log = $logPath
        note = $Step.note
        tail = if ($ok) { '' } else { Get-OutputTail $result }
    }
}

$script:AndroidPrepared = $false
function Ensure-AndroidWorkspace {
    $prereq = Join-Path $AndroidDir 'capacitor-cordova-android-plugins\cordova.variables.gradle'
    if (Test-Path $prereq) {
        $script:AndroidPrepared = $true
        return @{ ok = $true; log = ''; tail = '' }
    }
    if (-not $script:AndroidPrepared) {
        $tracked = @('client/android/app/capacitor.build.gradle', 'client/android/capacitor.settings.gradle')
        $dirtyBefore = @{}
        foreach ($rel in $tracked) {
            $status = Get-GitOutput -Arguments @('status', '--porcelain', '--', $rel)
            $dirtyBefore[$rel] = [bool]$status
        }
        $distMobile = Join-Path $ClientDir 'dist-mobile'
        if (-not (Test-Path $distMobile)) {
            [void](Invoke-Process -FilePath $PnpmExe -ArgumentList @('--dir', $ClientDir, 'run', 'build:mobile') -Environment $BaseEnv -WorkingDirectory $ClientDir)
        }
        $syncResult = Invoke-Process -FilePath $PnpmExe -ArgumentList @('--dir', $ClientDir, 'exec', 'cap', 'sync', 'android') -Environment $BaseEnv -WorkingDirectory $ClientDir
        $syncLog = Save-Log -Name 'android-cap-sync' -Result $syncResult
        foreach ($rel in $tracked) {
            if (-not $dirtyBefore[$rel]) {
                [void](Invoke-Process -FilePath 'git' -ArgumentList @('checkout', '--', $rel) -WorkingDirectory $RepoRoot)
            }
        }
        $script:AndroidPrepared = $true
        if (-not (Test-Path $prereq)) {
            return @{ ok = $false; log = $syncLog; tail = (Get-OutputTail $syncResult) }
        }
    }
    return @{ ok = $true; log = ''; tail = '' }
}

function Invoke-GradleStep {
    param([hashtable]$Gate, [hashtable]$Step)
    $gradlew = Join-Path $AndroidDir 'gradlew.bat'
    $prepared = Ensure-AndroidWorkspace
    if (-not $prepared.ok) {
        return [pscustomobject]@{
            name = $Step.name
            kind = 'gradle'
            passed = $false
            exit_code = 1
            total = 0
            passed_count = 0
            failed_count = 1
            skipped_count = 0
            duration = 0
            log = $prepared.log
            note = 'cap sync android 准备失败（缺少 capacitor-cordova-android-plugins）'
            tail = $prepared.tail
        }
    }
    $gradleArgs = @($Step.tasks) + @('--no-daemon', '--console=plain')
    if ($Step.run_tests) {
        $resultsDir = Join-Path $AndroidDir 'app\build\test-results\testDebugUnitTest'
        if (Test-Path $resultsDir) { Remove-Item -Recurse -Force $resultsDir -ErrorAction SilentlyContinue }
    }
    $result = Invoke-Process -FilePath $gradlew -ArgumentList $gradleArgs -Environment $BaseEnv -WorkingDirectory $AndroidDir
    $logPath = Save-Log -Name ("$($Gate.id)-$($Step.name)") -Result $result
    $total = 0; $passedCount = 0; $failedCount = 0; $skipped = 0
    if ($Step.run_tests) {
        $resultsDir = Join-Path $AndroidDir 'app\build\test-results\testDebugUnitTest'
        if (Test-Path $resultsDir) {
            foreach ($file in Get-ChildItem $resultsDir -Filter '*.xml' -ErrorAction SilentlyContinue) {
                try {
                    [xml]$doc = Get-Content -Path $file.FullName -Raw -Encoding UTF8
                    $suites = @()
                    if ($doc.testsuites -and $doc.testsuites.testsuite) { $suites = @($doc.testsuites.testsuite) }
                    elseif ($doc.testsuite) { $suites = @($doc.testsuite) }
                    foreach ($suite in $suites) {
                        $total += [int]$suite.GetAttribute('tests')
                        $failedCount += ([int]$suite.GetAttribute('failures') + [int]$suite.GetAttribute('errors'))
                        $skipped += [int]$suite.GetAttribute('skipped')
                    }
                } catch { }
            }
        }
        $passedCount = $total - $failedCount - $skipped
        if ($passedCount -lt 0) { $passedCount = 0 }
        $ok = ($result.ExitCode -eq 0) -and ($skipped -eq 0) -and ($total -gt 0) -and ($failedCount -eq 0)
    } else {
        $total = 1
        if ($result.ExitCode -eq 0) { $passedCount = 1; $failedCount = 0 } else { $passedCount = 0; $failedCount = 1 }
        $ok = ($result.ExitCode -eq 0)
    }
    return [pscustomobject]@{
        name = $Step.name
        kind = 'gradle'
        passed = $ok
        exit_code = $result.ExitCode
        total = $total
        passed_count = $passedCount
        failed_count = $failedCount
        skipped_count = $skipped
        duration = $result.Duration
        log = $logPath
        note = $Step.note
        tail = if ($ok) { '' } else { Get-OutputTail $result }
    }
}

function Invoke-CommandStep {
    param([hashtable]$Gate, [hashtable]$Step)
    $file = $Step.file
    $args = @($Step.args)
    if ($Step.use_python) {
        $file = $PythonExe
        $args = (Get-PythonArgs -Arguments $args)
    } elseif ($file -eq 'pnpm') {
        $file = $PnpmExe
    }
    $cwd = if ($Step.cwd) { $Step.cwd } else { $RepoRoot }
    $result = Invoke-Process -FilePath $file -ArgumentList $args -Environment $BaseEnv -WorkingDirectory $cwd
    $logPath = Save-Log -Name ("$($Gate.id)-$($Step.name)") -Result $result
    $ok = ($result.ExitCode -eq 0)
    return [pscustomobject]@{
        name = $Step.name
        kind = 'command'
        passed = $ok
        exit_code = $result.ExitCode
        total = 1
        passed_count = if ($ok) { 1 } else { 0 }
        failed_count = if ($ok) { 0 } else { 1 }
        skipped_count = 0
        duration = $result.Duration
        log = $logPath
        note = $Step.note
        tail = if ($ok) { '' } else { Get-OutputTail $result }
    }
}

function Invoke-SchemaDriftStep {
    param([hashtable]$Gate, [hashtable]$Step)
    $started = Get-Date
    $schemaRunDir = Join-Path $SchemaDir 'run'
    if (Test-Path $schemaRunDir) { Remove-Item -Recurse -Force $schemaRunDir -ErrorAction SilentlyContinue }
    $schemaDataDir = Join-Path $schemaRunDir 'data'
    New-Item -ItemType Directory -Force -Path $schemaDataDir | Out-Null
    $openapiPath = Join-Path $schemaRunDir 'openapi.json'
    $generatedPath = Join-Path $schemaRunDir 'schema.d.ts'
    $envMap = @{}
    foreach ($key in $BaseEnv.Keys) { $envMap[$key] = $BaseEnv[$key] }
    $envMap['DATA_DIR'] = $schemaDataDir
    $envMap['DATABASE_URL'] = 'sqlite:///' + (($schemaDataDir -replace '\\', '/') + '/app.db')
    $envMap['APP_SECRET_KEY'] = 'pre-device-gates-schema-probe-secret'
    $envMap['ADMIN_PASSWORD'] = 'pre-device-gates-admin'

    $exportScript = "import json; from app.main import create_app; app=create_app(); open(r'$openapiPath','w',encoding='utf-8').write(json.dumps(app.openapi(), ensure_ascii=False))"
    $exportResult = Invoke-Process -FilePath $PythonExe -ArgumentList (Get-PythonArgs -Arguments @('-c', $exportScript)) -Environment $envMap -WorkingDirectory $ServerDir
    $logPath = Save-Log -Name ("$($Gate.id)-$($Step.name)-export") -Result $exportResult
    $ok = $false
    $note = ''
    $tail = ''
    $warnings = @()
    if ($exportResult.ExitCode -eq 0 -and (Test-Path $openapiPath)) {
        $genResult = Invoke-Process -FilePath $PnpmExe -ArgumentList @('--dir', $ClientDir, 'exec', 'openapi-typescript', $openapiPath, '-o', $generatedPath) -Environment $BaseEnv -WorkingDirectory $ClientDir
        $genLog = Save-Log -Name ("$($Gate.id)-$($Step.name)-generate") -Result $genResult
        if ($genResult.ExitCode -eq 0 -and (Test-Path $generatedPath) -and (Test-Path $SchemaFile)) {
            $expected = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($SchemaFile)).Replace("`r`n", "`n").Replace("`r", "`n")
            $actual = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($generatedPath)).Replace("`r`n", "`n").Replace("`r", "`n")
            $exact = [string]::Equals($expected, $actual, [System.StringComparison]::Ordinal)
            if ($exact) {
                $ok = $true
                $note = '重新生成与已提交 schema.d.ts 完全一致（零漂移）'
            } else {
                $note = '重新生成 schema.d.ts 与提交版本存在差异（阻断）'
                $diffs = Compare-Object ($expected -split "`n") ($actual -split "`n") | Select-Object -First 10
                $warnings += ('差异示例：' + (($diffs | ForEach-Object { $_.InputObject }) -join ' | '))
            }
        } else {
            $tail = Get-OutputTail $genResult
            $note = 'schema.d.ts 生成失败'
        }
    } else {
        $tail = Get-OutputTail $exportResult
        $note = 'OpenAPI 导出失败'
    }
    $elapsed = [math]::Round(((Get-Date) - $started).TotalSeconds, 2)
    return [pscustomobject]@{
        name = $Step.name
        kind = 'schema-drift'
        passed = $ok
        exit_code = if ($ok) { 0 } else { 1 }
        total = 1
        passed_count = if ($ok) { 1 } else { 0 }
        failed_count = if ($ok) { 0 } else { 1 }
        skipped_count = 0
        duration = $elapsed
        log = $logPath
        note = $note
        tail = $tail
        warnings = $warnings
    }
}

# ---------------------------------------------------------------------------
# Gate specifications (docs/testing/v2-gates.md 实测映射)
# ---------------------------------------------------------------------------
$gateSpecs = @(
    @{ id = 'G01'; title = 'SQLite 0008 迁移'; steps = @(
        @{ type = 'pytest'; name = '0008 迁移/回填/约束'; selection = @('tests/unit/test_v2_schema_migration.py', '-k', 'g01') }
    )},
    @{ id = 'G02'; title = '轨迹归属与索引'; steps = @(
        @{ type = 'pytest'; name = '轨迹归属/索引/级联'; selection = @('tests/unit/test_v2_schema_migration.py', '-k', 'g02') }
    )},
    @{ id = 'G03'; title = '双模式同榜混排'; steps = @(
        @{ type = 'pytest'; name = '后端混排同榜'; selection = @('tests/unit/test_v2_member_race_flow.py', '-k', 'g03') },
        @{ type = 'vitest'; name = '前端混排/筛选样式'; files = @('tests/unit/athlete-hub/memberJoinCredentials.test.tsx', 'tests/unit/web-history/historyView.test.tsx') }
    )},
    @{ id = 'G04'; title = '轻量模式隔离'; steps = @(
        @{ type = 'pytest'; name = '后端轻量隔离'; selection = @('tests/unit/test_v2_member_race_flow.py', 'tests/unit/test_v2_track_upload_pipeline.py', '-k', 'g04') },
        @{ type = 'vitest'; name = '前端轻量隔离'; files = @('tests/unit/race/trackRecorder.test.ts', 'tests/unit/exit/memberExitCleanup.test.ts', 'tests/unit/race/trackUploadQueue.test.ts') }
    )},
    @{ id = 'G05'; title = '账号与服务器隔离'; steps = @(
        @{ type = 'vitest'; name = '账号/服务器/历史缓存隔离'; files = @('tests/unit/athlete-hub/athleteSession.test.ts', 'tests/unit/athlete-hub/memberJoinCredentials.test.tsx', 'tests/unit/exit/memberExitCleanup.test.ts') }
    )},
    @{ id = 'G06'; title = '启动路由恢复'; steps = @(
        @{ type = 'vitest'; name = '路由恢复/启动降级'; files = @('tests/unit/exit/routesRecovery.test.tsx', 'tests/unit/athlete-hub/athleteHubPages.test.tsx') }
    )},
    @{ id = 'G07'; title = '退出与核验竞态'; steps = @(
        @{ type = 'pytest'; name = '后端 VERIFYING 竞态'; selection = @('tests/unit/test_v2_member_race_flow.py', '-k', 'g07') },
        @{ type = 'vitest'; name = '前端退出/核验边界'; files = @('tests/unit/exit/memberExitCleanup.test.ts', 'tests/unit/race/exitRun.test.ts') }
    )},
    @{ id = 'G08'; title = '单原子清理恢复'; steps = @(
        @{ type = 'vitest'; name = '单原子清理与崩溃恢复'; files = @('tests/unit/exit/memberExitCleanup.test.ts', 'tests/unit/race/exitRun.test.ts') }
    )},
    @{ id = 'G09'; title = '退出待发补发队列'; steps = @(
        @{ type = 'vitest'; name = '待发补发队列/退避/上限'; files = @('tests/unit/exit/exitNotifyQueue.test.ts', 'tests/unit/exit/exitNotifyScheduler.test.ts', 'tests/unit/exit/exitFlow.test.ts') }
    )},
    @{ id = 'G10'; title = '未关赛凭证规则'; steps = @(
        @{ type = 'vitest'; name = '未关赛确认/队员注销'; files = @('tests/unit/exit/memberExitCleanup.test.ts', 'tests/unit/athlete-hub/memberJoinCredentials.test.tsx') }
    )},
    @{ id = 'G11'; title = '换机接管与分段'; steps = @(
        @{ type = 'pytest'; name = '后端接管/分段状态'; selection = @('tests/unit/test_v2_member_race_flow.py', 'tests/unit/test_v2_track_upload_pipeline.py', '-k', 'g11') },
        @{ type = 'vitest'; name = '前端接管/分段上传'; files = @('tests/unit/race/trackSegments.test.ts', 'tests/unit/race/trackUploadQueue.test.ts', 'tests/unit/settings/takeoverEntryMode.test.ts') }
    )},
    @{ id = 'G12'; title = '72h 补传窗口'; steps = @(
        @{ type = 'pytest'; name = '72h 窗口与冻结成绩'; selection = @('tests/unit/test_v2_track_upload_pipeline.py::test_g12_grace_window_and_frozen_results') }
    )},
    @{ id = 'G13'; title = '训练资格与固定窗'; steps = @(
        @{ type = 'pytest'; name = '训练 prepare 资格/幂等/关闭'; selection = @('tests/unit/test_v2_training_backend.py::test_g13_g16_courses_prepare_fixed_window_and_mid_run_changes') }
    )},
    @{ id = 'G14'; title = '训练两步幂等'; steps = @(
        @{ type = 'pytest'; name = '训练 finish 幂等/冲突'; selection = @('tests/unit/test_v2_training_backend.py::test_g14_finish_idempotency_scoring_clock_anomaly_and_poster') }
    )},
    @{ id = 'G15'; title = '训练物理隔离'; steps = @(
        @{ type = 'pytest'; name = '10 次训练物理隔离'; selection = @('tests/unit/test_v2_training_backend.py::test_g15_physical_isolation_across_10_training_runs') }
    )},
    @{ id = 'G16'; title = '纸质图与零相机'; steps = @(
        @{ type = 'pytest'; name = '后端零原片/训练流程'; selection = @('tests/unit/test_v2_training_backend.py::test_g13_g16_courses_prepare_fixed_window_and_mid_run_changes', 'tests/unit/test_v2_track_upload_pipeline.py::test_g16_track_upload_writes_no_media_or_photo_files') },
        @{ type = 'vitest'; name = '前端纯纸质训练流程'; files = @('tests/unit/training/trainingDomain.test.ts', 'tests/unit/training/trainingPages.test.tsx') }
    )},
    @{ id = 'G17'; title = '原生服务状态机（PC+设备分层）'; note = '设备层启停、权限撤回与 D04 锁屏 5 分钟（300s）驻留由 SIM-DEVICE（SIM-GATE 统一放行）自动覆盖'; steps = @(
        @{ type = 'gradle'; name = 'Android 单测'; tasks = @('testDebugUnitTest'); run_tests = $true },
        @{ type = 'vitest'; name = '前端记录器/上传联动'; files = @('tests/unit/race/trackRecorder.test.ts', 'tests/unit/race/trackSegments.test.ts', 'tests/unit/race/trackUploadQueue.test.ts') }
    )},
    @{ id = 'G18'; title = '原生分段与受控重启（PC+设备分层）'; note = '设备层受控强杀/重启与最近任务重开由 SIM-DEVICE D05（SIM-GATE 统一放行）自动覆盖'; steps = @(
        @{ type = 'gradle'; name = 'Android 单测'; tasks = @('testDebugUnitTest'); run_tests = $true },
        @{ type = 'vitest'; name = '分段/清理/受控重启'; files = @('tests/unit/race/trackSegments.test.ts', 'tests/unit/race/trackUploadQueue.test.ts', 'tests/unit/settings/takeoverTrackRecording.test.ts', 'tests/unit/exit/trackExitCleanup.test.ts', 'tests/unit/exit/retainedTrackGc.test.ts') }
    )},
    @{ id = 'G19'; title = '媒体清理与时间注入'; steps = @(
        @{ type = 'pytest'; name = 'recover 清理/保护'; selection = @('tests/unit/test_v2_history_backend.py::test_recover_time_injection_cleans_orphans_and_protects_pictures') }
    )},
    @{ id = 'G20'; title = '鉴权五类凭证隔离'; steps = @(
        @{ type = 'pytest'; name = '五类令牌/仲裁轨迹隔离'; selection = @('tests/unit/test_v2_training_backend.py::test_g20_five_token_class_isolation', 'tests/unit/test_v2_coach_analysis_backend.py::test_g20_analysis_segments_and_arbitration_token_isolation') }
    )},
    @{ id = 'G21'; title = '登录双维度限流'; steps = @(
        @{ type = 'pytest'; name = '限流/凭证隔离/待核验计时'; selection = @('tests/unit/test_v2_athlete_backend.py::test_login_rate_limiter_unit_windows_and_lru', 'tests/unit/test_v2_athlete_backend.py::test_login_limited_before_scrypt_and_normalised_account', 'tests/unit/test_v2_athlete_backend.py::test_login_ip_limit_across_accounts', 'tests/unit/test_v2_athlete_backend.py::test_athlete_token_isolation_between_roles', 'tests/unit/test_v2_athlete_backend.py::test_athlete_run_detail_hides_pending_clock_duration', 'tests/unit/test_v2_athlete_backend.py::test_athlete_history_clock_review_projection_matches_admin_history') },
        @{ type = 'vitest'; name = '前端历史隐藏待核验时长'; files = @('tests/unit/web-athletes/athleteHistoryView.test.tsx') }
    )},
    @{ id = 'G22'; title = 'CSV 公式注入'; steps = @(
        @{ type = 'pytest'; name = 'CSV BOM/公式中和'; selection = @('tests/unit/test_v2_history_backend.py::test_history_csv_bom_and_formula_neutralising') }
    )},
    @{ id = 'G23'; title = 'gzip 载荷边界'; steps = @(
        @{ type = 'pytest'; name = '压缩边界/并发短写'; selection = @('tests/unit/test_v2_track_upload_pipeline.py::test_g23_limits_validation_and_concurrent_short_writes') },
        @{ type = 'vitest'; name = '前端分段边界'; files = @('tests/unit/race/trackSegments.test.ts', 'tests/unit/race/trackUploadQueue.test.ts') }
    )},
    @{ id = 'G24'; title = 'IMAGE 像素配准'; steps = @(
        @{ type = 'pytest'; name = 'IMAGE 相似/仿射/退化'; selection = @('tests/unit/test_v2_coach_analysis_backend.py::test_g24_image_registration_similarity_affine_and_degraded', 'tests/unit/test_v2_coach_analysis_backend.py::test_g24_north_up_non_square_similarity_and_rms_regression') }
    )},
    @{ id = 'G25'; title = '历史统计口径'; steps = @(
        @{ type = 'pytest'; name = '统计/补拍/分段口径'; selection = @('tests/unit/test_v2_history_backend.py::test_history_all_runs_control_stats_and_leg_stats', 'tests/unit/test_v2_history_backend.py::test_leg_stats_without_distance_keeps_zero_duration_samples') }
    )},
    @{ id = 'G26'; title = 'PNG 战报渲染'; steps = @(
        @{ type = 'pytest'; name = '战报 PNG/像素上限/热力缩略图'; selection = @('tests/unit/test_v2_history_backend.py::test_poster_png_rendering_and_no_media_writes', 'tests/unit/test_v2_history_backend.py::test_poster_empty_event_and_pixel_cap', 'tests/unit/test_v2_coach_analysis_backend.py::test_p6_poster_heat_thumbnail_is_compatible_and_bounded', 'tests/unit/test_v2_coach_analysis_backend.py::test_p6_poster_api_wires_race_only_track_heatmap') }
    )},
    @{ id = 'G27'; title = '50 人重型并发'; steps = @(
        @{ type = 'pytest'; name = '混排并发/强制关赛/72h 补传/10 次训练'; selection = @('tests/heavy/test_g27_mixed_concurrency.py') }
    )},
    @{ id = 'G28'; title = '90,000 点分析性能'; steps = @(
        @{ type = 'pytest'; name = '确定性查询数/内存/网格上界'; selection = @('tests/unit/test_v2_coach_analysis_backend.py::test_g28_analysis_90k_points_query_count_memory_and_grid_bounds', 'tests/unit/test_v2_coach_analysis_backend.py::test_g28_analysis_memory_is_bounded_across_owner_and_segment_counts') },
        @{ type = 'pytest'; name = '重型 3 次采样 p95 与 SQLite 原生内存探针'; selection = @('tests/heavy/test_g28_analysis_perf.py') }
    )},
    @{ id = 'G29'; title = '静态质量与契约零漂移'; steps = @(
        @{ type = 'command'; name = 'ruff check'; use_python = $true; args = @('-m', 'ruff', 'check', '.'); cwd = $ServerDir },
        @{ type = 'command'; name = 'oxlint'; file = 'pnpm'; args = @('--dir', $ClientDir, 'lint') },
        @{ type = 'command'; name = 'typecheck'; file = 'pnpm'; args = @('--dir', $ClientDir, 'typecheck') },
        @{ type = 'pytest'; name = 'OpenAPI 契约测试'; selection = @('tests/unit/test_openapi_contract.py') },
        @{ type = 'schema-drift'; name = 'schema.d.ts 零漂移' },
        @{ type = 'command'; name = 'Web 构建'; file = 'pnpm'; args = @('--dir', $ClientDir, 'build:web') },
        @{ type = 'command'; name = 'Mobile 构建'; file = 'pnpm'; args = @('--dir', $ClientDir, 'build:mobile') },
        @{ type = 'gradle'; name = 'assembleDebug'; tasks = @('assembleDebug'); run_tests = $false }
    )},
    @{ id = 'G30'; title = 'MapLibraryAsset 清理保护'; steps = @(
        @{ type = 'pytest'; name = '清理/重试/中断恢复/素材库保护'; selection = @('tests/unit/test_v2_history_backend.py::test_purge_media_ended_only_scoped_idempotent_and_protects_library', 'tests/unit/test_v2_history_backend.py::test_purge_media_reports_delete_failure_and_retry_completes', 'tests/unit/test_v2_history_backend.py::test_purge_media_recovers_after_interrupted_delete_before_commit', 'tests/unit/test_v2_history_backend.py::test_recover_time_injection_cleans_orphans_and_protects_pictures') }
    )},
    @{ id = 'G31'; title = 'Web 核心交互 E2E'; steps = @(
        @{ type = 'playwright'; name = '导入/筛选/开关/IMAGE 叠图/懒加载回放'; specs = @('tests/e2e/v2-pre-device-gates.spec.ts') }
    )}
)

$allIds = @($gateSpecs | ForEach-Object { $_.id })
if (-not $Gates -or $Gates.Count -eq 0) {
    $selectedIds = $allIds
} else {
    $selectedIds = @()
    foreach ($raw in $Gates) {
        foreach ($part in ($raw -split ',')) {
            $id = $part.Trim().ToUpperInvariant()
            if ($id) {
                if ($allIds -notcontains $id) {
                    Write-Host "未知 Gate：$id（允许值：$($allIds -join ', ')）"
                    exit 2
                }
                if ($selectedIds -notcontains $id) { $selectedIds += $id }
            }
        }
    }
}

# clean metrics from previous run for selected gates
foreach ($name in @('g27.json', 'g28.json', 'g31.json')) {
    $path = Join-Path $MetricsDir $name
    if (Test-Path $path) { Remove-Item -Force $path }
}

$startedAll = Get-Date
$gateResults = @()
$warningsAll = @()

foreach ($spec in $gateSpecs) {
    if ($selectedIds -notcontains $spec.id) { continue }
    $gateStopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $steps = @()
    $gateWarnings = @()
    foreach ($step in $spec.steps) {
        switch ($step.type) {
            'pytest' { $res = Invoke-PytestStep -Gate $spec -Step $step }
            'vitest' { $res = Invoke-VitestStep -Gate $spec -Step $step }
            'playwright' { $res = Invoke-PlaywrightStep -Gate $spec -Step $step }
            'gradle' { $res = Invoke-GradleStep -Gate $spec -Step $step }
            'command' { $res = Invoke-CommandStep -Gate $spec -Step $step }
            'schema-drift' { $res = Invoke-SchemaDriftStep -Gate $spec -Step $step }
            default { throw "Unsupported step type: $($step.type)" }
        }
        if ($res.PSObject.Properties['warnings']) {
            foreach ($w in $res.warnings) { $gateWarnings += $w }
        }
        $steps += $res
        $statusText = if ($res.passed) { 'PASS' } else { 'FAIL' }
        Write-Host ("[{0}] {1,-4} {2} :: {3} ({4}/{5} passed, skipped={6}, {7}s)" -f $statusText, $spec.id, $spec.title, $res.name, $res.passed_count, $res.total, $res.skipped_count, $res.duration)
        if (-not $res.passed -and $res.tail) {
            Write-Host ("       tail: " + (($res.tail -split "`n" | Select-Object -Last 8) -join "`n             "))
        }
    }
    $gateStopwatch.Stop()
    $total = 0; $passedCount = 0; $failedCount = 0; $skippedCount = 0
    foreach ($s in $steps) {
        $total += [int]$s.total
        $passedCount += [int]$s.passed_count
        $failedCount += [int]$s.failed_count
        $skippedCount += [int]$s.skipped_count
    }
    $gateOk = ($failedCount -eq 0) -and ($skippedCount -eq 0) -and ($total -gt 0) -and (@($steps | Where-Object { -not $_.passed }).Count -eq 0)

    $metricsData = $null
    $thresholds = $null
    $thresholdSummary = '—'
    if ($spec.id -eq 'G27') {
        $mPath = Join-Path $MetricsDir 'g27.json'
        if (Test-Path $mPath) {
            $metricsData = Get-Content $mPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $thresholds = $metricsData.thresholds
            $thresholdSummary = "runners=$($metricsData.runners)==50, corruptions=0, elapsed=$($metricsData.elapsed_s)s"
        }
    } elseif ($spec.id -eq 'G28') {
        $mPath = Join-Path $MetricsDir 'g28.json'
        if (Test-Path $mPath) {
            $metricsData = Get-Content $mPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $thresholds = $metricsData.thresholds
            $thresholdSummary = "p95=$($metricsData.p95_ms)ms < $($thresholds.p95_ms_max)ms; sqlite_peak=$($metricsData.native_peak_mb)MB < $($thresholds.sqlite_native_peak_mb_max)MB"
        }
    } elseif ($spec.id -eq 'G31') {
        $thresholdSummary = 'skipped == 0'
    }
    if ($gateWarnings.Count -gt 0) { $warningsAll += $gateWarnings }

    $gateResults += [pscustomobject]@{
        id = $spec.id
        title = $spec.title
        status = if ($gateOk) { 'PASS' } else { 'FAIL' }
        passed = $gateOk
        passed_count = $passedCount
        failed_count = $failedCount
        skipped_count = $skippedCount
        total = $total
        duration_s = [math]::Round($gateStopwatch.Elapsed.TotalSeconds, 2)
        thresholds = $thresholds
        threshold_summary = $thresholdSummary
        metrics = $metricsData
        note = $spec.note
        warnings = $gateWarnings
        steps = $steps
    }
}

$elapsedAll = [math]::Round(((Get-Date) - $startedAll).TotalSeconds, 2)
$failedGates = @($gateResults | Where-Object { -not $_.passed })
$totalTests = ($gateResults | Measure-Object -Property total -Sum).Sum
$totalPassed = ($gateResults | Measure-Object -Property passed_count -Sum).Sum
$totalSkipped = ($gateResults | Measure-Object -Property skipped_count -Sum).Sum
$overallOk = ($failedGates.Count -eq 0) -and ($totalSkipped -eq 0)

$summary = [ordered]@{
    generated_at = (Get-Date).ToString('o')
    commit = $Commit
    branch = $Branch
    gates_selected = $selectedIds
    gates_total = $selectedIds.Count
    gates_passed = @($gateResults | Where-Object { $_.passed }).Count
    gates_failed = $failedGates.Count
    passed_count = [int]$totalPassed
    failed_count = [int](($gateResults | Measure-Object -Property failed_count -Sum).Sum)
    skipped_count = [int]$totalSkipped
    duration_s = $elapsedAll
    exit_code = if ($overallOk) { 0 } else { 1 }
    strict_skipped_zero = ($totalSkipped -eq 0)
    environment = $EnvironmentInfo
    warnings = $warningsAll
}

$report = [ordered]@{
    schema_version = 1
    kind = 'pre-device-gates-report'
    runtime_dir = $RuntimeDir
    report_dir = $ReportDir
    repo_root = $RepoRoot
    summary = $summary
    gates = $gateResults
}
$jsonText = $report | ConvertTo-Json -Depth 12
$jsonPath = Join-Path $ReportDir 'pre-device-gates-report.json'
[System.IO.File]::WriteAllText($jsonPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))

function Format-MdCell {
    param($Value)
    if ($null -eq $Value) { return '—' }
    $text = [string]$Value
    return ($text -replace '\|', '\|' -replace "`r?`n", ' ')
}

$md = New-Object System.Text.StringBuilder
[void]$md.AppendLine('# V2 真机回归前自动化门禁汇总报告（G01–G31）')
[void]$md.AppendLine('')
[void]$md.AppendLine("- 生成时间：$($summary.generated_at)")
[void]$md.AppendLine("- 分支 / 提交：$Branch @ $Commit")
[void]$md.AppendLine("- 工作区未提交文件数：$($EnvironmentInfo.working_tree_dirty_files)")
[void]$md.AppendLine("- 环境：OS=$($EnvironmentInfo.os)｜PowerShell=$($EnvironmentInfo.powershell)｜Python=$($EnvironmentInfo.python)｜SQLite=$($EnvironmentInfo.sqlite)｜Node=$($EnvironmentInfo.node)｜pnpm=$($EnvironmentInfo.pnpm)｜Java=$($EnvironmentInfo.java)｜CPU=$($EnvironmentInfo.cpu)｜RAM=$($EnvironmentInfo.ram)")
[void]$md.AppendLine("- 运行隔离根：$RuntimeDir")
[void]$md.AppendLine("- 结论：$(if ($overallOk) { 'PASS（退出码 0，强制集 skipped==0）' } else { 'FAIL（阻断放行）' })｜Gate $($summary.gates_passed)/$($summary.gates_total) 通过｜通过数 $($summary.passed_count)/$($gateResults | Measure-Object -Property total -Sum | ForEach-Object { $_.Sum })｜skipped=$($summary.skipped_count)｜总耗时 $elapsedAll s")
[void]$md.AppendLine('')
[void]$md.AppendLine('## 逐 Gate 汇总')
[void]$md.AppendLine('')
[void]$md.AppendLine('| Gate | 验证项 | 状态 | 通过数 | 跳过 | 耗时(s) | 性能阈值与实测 | 说明 |')
[void]$md.AppendLine('| --- | --- | --- | --- | --- | --- | --- | --- |')
foreach ($g in $gateResults) {
    $noteParts = @()
    if ($g.note) { $noteParts += $g.note }
    if ($g.warnings.Count -gt 0) { $noteParts += ('警告：' + ($g.warnings -join '；')) }
    $noteText = if ($noteParts.Count -gt 0) { $noteParts -join '；' } else { '—' }
    [void]$md.AppendLine("| $($g.id) | $(Format-MdCell $g.title) | $($g.status) | $($g.passed_count)/$($g.total) | $($g.skipped_count) | $($g.duration_s) | $(Format-MdCell $g.threshold_summary) | $(Format-MdCell $noteText) |")
}
[void]$md.AppendLine('')
[void]$md.AppendLine('## 逐 Gate 步骤明细')
foreach ($g in $gateResults) {
    [void]$md.AppendLine('')
    [void]$md.AppendLine("### $($g.id) $($g.title) — $($g.status)（$($g.passed_count)/$($g.total)，耗时 $($g.duration_s)s）")
    foreach ($s in $g.steps) {
        [void]$md.AppendLine("- [$($s.kind)] $($s.name)：exit=$($s.exit_code)，$($s.passed_count)/$($s.total) passed，skipped=$($s.skipped_count)，耗时 $($s.duration)s$(if ($s.note) { '；' + $s.note } else { '' })")
        if ($s.tail) {
            [void]$md.AppendLine('  - 失败输出尾部：')
            [void]$md.AppendLine('```text')
            [void]$md.AppendLine($s.tail)
            [void]$md.AppendLine('```')
        }
    }
}
if ($warningsAll.Count -gt 0) {
    [void]$md.AppendLine('')
    [void]$md.AppendLine('## 告警与观察项')
    foreach ($w in $warningsAll) { [void]$md.AppendLine("- $w") }
}
$mdPath = Join-Path $ReportDir 'pre-device-gates-report.md'
[System.IO.File]::WriteAllText($mdPath, $md.ToString(), (New-Object System.Text.UTF8Encoding($false)))

Write-Host ''
Write-Host ("SUMMARY commit={0} branch={1} gates={2}/{3} passed={4} skipped={5} duration={6}s verdict={7}" -f $Commit, $Branch, $summary.gates_passed, $summary.gates_total, $summary.passed_count, $summary.skipped_count, $elapsedAll, $(if ($overallOk) { 'PASS' } else { 'FAIL' }))
Write-Host ("REPORT md={0}" -f $mdPath)
Write-Host ("REPORT json={0}" -f $jsonPath)
if ($warningsAll.Count -gt 0) {
    foreach ($w in $warningsAll) { Write-Host ("WARN " + $w) }
}
if ($overallOk) { exit 0 } else { exit 1 }
