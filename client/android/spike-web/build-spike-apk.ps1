param(
    [switch]$SyncOnly
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$androidDir = Split-Path -Parent $scriptDir
$clientDir = Split-Path -Parent $androidDir
$spikeIndex = Join-Path $scriptDir 'index.html'
$distMobileDir = Join-Path $clientDir 'dist-mobile'
$distIndex = Join-Path $distMobileDir 'index.html'

if (-not (Test-Path $spikeIndex)) {
    throw "Spike page not found: $spikeIndex"
}

Write-Host "[M0-2] Staging spike verification page -> $distIndex"
New-Item -ItemType Directory -Force -Path $distMobileDir | Out-Null
Copy-Item -Force $spikeIndex $distIndex

Write-Host "[M0-2] Running Capacitor Android sync (regenerates assets/public and capacitor.settings.gradle)..."
Push-Location $clientDir
try {
    pnpm exec cap sync android
    if ($LASTEXITCODE -ne 0) {
        throw "cap sync android failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
}

if ($SyncOnly) {
    Write-Host "[M0-2] Sync completed (-SyncOnly specified)."
    exit 0
}

if (-not $env:JAVA_HOME) {
    $jdkCandidates = @(
        "$env:USERPROFILE\.jdks\ms-21.0.10",
        "C:\Program Files\Android\Android Studio\jbr",
        "E:\Program Files\Android Studio\jbr"
    )
    foreach ($candidate in $jdkCandidates) {
        if (Test-Path (Join-Path $candidate 'bin\java.exe')) {
            $env:JAVA_HOME = $candidate
            break
        }
    }
}

if (-not $env:ANDROID_HOME -and -not $env:ANDROID_SDK_ROOT) {
    $defaultSdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
    if (Test-Path $defaultSdk) {
        $env:ANDROID_HOME = $defaultSdk
    }
}

if (-not $env:JAVA_HOME) {
    throw "JAVA_HOME is not set and no local JDK was detected. Please set JAVA_HOME (JDK 17 or 21) and re-run."
}
if (-not $env:ANDROID_HOME -and -not $env:ANDROID_SDK_ROOT) {
    throw "ANDROID_HOME / ANDROID_SDK_ROOT is not set and default Android SDK was not found."
}

Write-Host "[M0-2] Building debug APK and running Android unit tests..."
Write-Host "       JAVA_HOME    = $env:JAVA_HOME"
Write-Host "       ANDROID_HOME = $($env:ANDROID_HOME)"

Push-Location $androidDir
try {
    .\gradlew.bat testDebugUnitTest assembleDebug --no-daemon
    if ($LASTEXITCODE -ne 0) {
        throw "Gradle build failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
}

$apkPath = Join-Path $androidDir 'app\build\outputs\apk\debug\app-debug.apk'
Write-Host "[M0-2] Build succeeded! APK: $apkPath"
