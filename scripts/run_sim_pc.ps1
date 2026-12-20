[CmdletBinding()]
param(
    [string]$Scenario = 'S01,S02,S03,S04,S05,S06',
    [string]$RuntimeDir = "$env:USERPROFILE/.codex/tmp/orienteering-sim/pc/$([guid]::NewGuid().ToString('N'))",
    [string]$Commit = ''
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/..").Path
$run = [IO.Path]::GetFullPath($RuntimeDir)
$startedAt = (Get-Date).ToString('o')
$commit = ''
$exitCode = 2
$phase = 'pre'
$writable = $false

function Write-PcEnvelope {
    param([int]$Code)
    if (-not $writable -or -not (Test-Path -LiteralPath $run)) { return }
    $finishedAt = (Get-Date).ToString('o')
    $envelope = [ordered]@{
        schema_version = 1
        kind = 'sim-pc-run'
        run_id = (Split-Path -Leaf $run)
        commit = $commit
        mode = 'PC'
        release_eligible = $false
        scenario = $Scenario
        started_at = $startedAt
        generated_at = $finishedAt
        completed_at = $finishedAt
        exit_code = $Code
        report_path = 'pc.json'
    }
    $json = $envelope | ConvertTo-Json -Depth 8
    [IO.File]::WriteAllText((Join-Path $run 'pc-run.json'), $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

try {
    if ($Commit) {
        if ($Commit -notmatch '^[0-9a-f]{40}$') { throw 'Commit must be a full 40-character SHA' }
        & git -C $root cat-file -e ($Commit + '^{commit}') 2>$null
        if ($LASTEXITCODE -ne 0) { throw "Commit not found in repository: $Commit" }
        $commit = $Commit
    } else {
        if (git -C $root status --porcelain) {
            Write-Host 'Use a clean commit'
            exit 2
        }
        $commit = (git -C $root rev-parse HEAD).Trim()
    }
    if ($run.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $run)) {
        Write-Host 'Use a new external runtime'
        exit 2
    }
    New-Item -ItemType Directory $run | Out-Null
    $writable = $true
    $src = "$run/src"
    $phase = 'build'
    git clone --quiet --local --no-hardlinks --no-checkout $root $src
    if ($LASTEXITCODE) { throw 'git clone failed' }
    git -C $src checkout --detach --quiet $commit
    if ($LASTEXITCODE -or (git -C $src rev-parse HEAD) -ne $commit) { throw 'git checkout failed' }
    Push-Location $src
    try {
        uv sync --directory server --frozen
        if ($LASTEXITCODE) { throw 'uv sync failed' }
        pnpm --dir client install --frozen-lockfile --prefer-offline
        if ($LASTEXITCODE) { throw 'pnpm install failed' }
        foreach ($target in 'web','mobile') {
            pnpm --dir client run "build:$target"
            if ($LASTEXITCODE) { throw "build:$target failed" }
        }
        $phase = 'run'
        & server/.venv/Scripts/python.exe -B server/tests/heavy/sim_pc/coordinator.py $run $Scenario
        $raw = $LASTEXITCODE
        if ($raw -in 0, 1, 2, 3) { $exitCode = $raw } else { $exitCode = 3 }
    } finally { Pop-Location }
} catch {
    Write-Host ("SIM-PC run failed: " + $_.Exception.Message)
    if ($phase -eq 'run') { $exitCode = 3 } else { $exitCode = 2 }
} finally {
    try { Write-PcEnvelope -Code $exitCode } catch { Write-Host ("pc-run.json write failed: " + $_.Exception.Message) }
}
exit $exitCode
