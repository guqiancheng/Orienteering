param(
    [ValidateRange(1, 20)][int]$Repeat = 1,
    [ValidateSet('chromium', 'msedge', 'chrome')][string]$Browser = 'chromium',
    [switch]$MixedOnly,
    [switch]$Full
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$head = (git -C $root rev-parse --short HEAD 2>$null)
$dirty = (git -C $root status --porcelain 2>$null)
Write-Host ("Target commit: {0}{1}" -f $head, $(if ($dirty) { " (dirty working tree)" } else { " (clean)" }))
$runtime = Join-Path ([IO.Path]::GetTempPath()) ("orienteering-race-" + [guid]::NewGuid().ToString('N'))
$envOverrides = @{
    DATA_DIR = Join-Path $runtime 'startup'
    DATABASE_URL = 'sqlite:///' + (Join-Path $runtime 'startup/app.db').Replace('\', '/')
    APP_SECRET_KEY = [guid]::NewGuid().ToString('N')
    AMAP_WEB_SERVICE_KEY = ' '
    VITE_AMAP_JS_KEY = ' '
    VITE_AMAP_SECURITY_CODE = ' '
    VITE_API_BASE_URL = ' '
    RACE_BROWSER_CHANNEL = $Browser
    RACE_FULL = $(if ($Full) { '1' } else { '' })
    PYTHONUTF8 = '1'
    PYTHONDONTWRITEBYTECODE = '1'
}
$previous = @{}
New-Item -Path $runtime -ItemType Directory | Out-Null
Push-Location (Join-Path $root 'server')
try {
    foreach ($name in $envOverrides.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $envOverrides[$name], 'Process')
    }

    $targets = if ($MixedOnly) {
        @('tests/heavy/test_race_flow.py', '-k', 'not normal')
    } else {
        @('tests/heavy/test_e2e_flow.py', 'tests/heavy/test_race_flow.py')
    }
    for ($round = 1; $round -le $Repeat; $round++) {
        Write-Host "Race flow $round/$Repeat"
        $prevErrorAction = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            uv run --locked python -m pytest -q -s -p no:cacheprovider --basetemp (Join-Path $runtime "round-$round") @targets
            $exitCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevErrorAction
        }
        if ($exitCode -ne 0) { throw "Race flow failed in round $round (exit $exitCode)." }
    }
} finally {
    Pop-Location
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
    $resolved = (Resolve-Path -LiteralPath $runtime -ErrorAction SilentlyContinue).Path
    if ($resolved -eq $runtime) {
        try {
            [IO.Directory]::Delete($resolved, $true)
        } catch {
            Write-Warning "Failed to remove temporary directory ${resolved}: $_"
        }
    }
}
