param(
    [ValidateRange(1, 20)][int]$Repeat = 1,
    [ValidateSet('chromium', 'msedge', 'chrome')][string]$Browser = 'chromium',
    [switch]$MixedOnly,
    [switch]$Full
)

$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'test_race_flow.ps1') @PSBoundParameters
exit $LASTEXITCODE
