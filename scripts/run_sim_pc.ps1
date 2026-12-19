[CmdletBinding()]
param([string]$Scenario = 'S01,S02,S03,S04,S05,S06',
      [string]$RuntimeDir = "$env:USERPROFILE/.codex/tmp/orienteering-sim/pc/$([guid]::NewGuid().ToString('N'))")
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/..").Path
if (git -C $root status --porcelain) { throw 'Use a clean commit' }
$commit = git -C $root rev-parse HEAD
$run = [IO.Path]::GetFullPath($RuntimeDir)
if ($run.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or (Test-Path $run)) { throw 'Use a new external runtime' }
New-Item -ItemType Directory $run | Out-Null
$src = "$run/src"
git clone --quiet --local --no-hardlinks --no-checkout $root $src
if ($LASTEXITCODE) { exit 2 }
git -C $src checkout --detach --quiet $commit
if ($LASTEXITCODE -or (git -C $src rev-parse HEAD) -ne $commit) { exit 2 }
Push-Location $src
try {
    uv sync --directory server --frozen
    if ($LASTEXITCODE) { exit 2 }
    pnpm --dir client install --frozen-lockfile --prefer-offline
    if ($LASTEXITCODE) { exit 2 }
    foreach ($target in 'web','mobile') {
        pnpm --dir client run "build:$target"
        if ($LASTEXITCODE) { exit 2 }
    }
    & server/.venv/Scripts/python.exe -B server/tests/heavy/sim_pc/coordinator.py $run $Scenario
    exit $LASTEXITCODE
} finally { Pop-Location }
