<#
.SYNOPSIS
  Orienteering Windows 一键部署：检测并安装运行时、安装依赖、建库、构建网页、启动服务并打开浏览器。

.DESCRIPTION
  面向私人分发的本地部署。默认不覆盖既有 .env 与 server/data；重复运行自动跳过已完成步骤。
  真实密钥仅来自本机 .env / client/.env.local，本脚本本身不含任何密钥。

.PARAMETER Port
  后端服务端口，默认 8000。

.PARAMETER ToolsDir
  便携工具安装目录，默认 %LOCALAPPDATA%\Orienteering\tools。

.PARAMETER DataDir
  覆盖数据目录（数据库、照片、产物）；默认取 .env 中的 DATA_DIR。

.PARAMETER PublicBaseUrl
  覆盖 PUBLIC_BASE_URL。配置留空时优先使用非回环请求主机，否则探测局域网 IPv4，失败时回退到请求主机。请用手机试扫，必要时显式指定可访问的地址。

.PARAMETER ForceRebuild
  即使 dist-web 已存在也强制重新构建网页。

.PARAMETER SkipWebBuild
  跳过网页构建（要求 dist-web 已存在）。

.PARAMETER NoBrowser
  不自动打开浏览器（用于无头验证）。

.PARAMETER StrictClean
  重置 PATH，强制走运行时自动安装分支（仅用于干净环境验证）。
#>

[CmdletBinding()]
param(
    [int]$Port = 8000,
    [string]$ToolsDir = (Join-Path $env:LOCALAPPDATA 'Orienteering\tools'),
    [string]$DataDir = '',
    [string]$PublicBaseUrl = '',
    [switch]$ForceRebuild,
    [switch]$SkipWebBuild,
    [switch]$NoBrowser,
    [switch]$StrictClean
)

$ErrorActionPreference = 'Stop'

# 控制台统一 UTF-8，避免中文路径与日志在默认代码页下乱码
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 脚本位于 <root>\scripts\windows-deploy\，向上两级即包/仓库根
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir '..\..')).Path

function Write-Step($msg) { Write-Host ''; Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "    [OK] $msg" -ForegroundColor Green }
function Write-Warn2($msg){ Write-Host "    [!]  $msg" -ForegroundColor Yellow }
function Write-Fail($msg) { Write-Host "    [X]  $msg" -ForegroundColor Red }

function Fail($msg, $hint) {
    Write-Fail $msg
    if ($hint) { Write-Host "        提示：$hint" -ForegroundColor Yellow }
    Write-Host ''
    Write-Host '部署未完成。请根据上方原因修正后重新运行本脚本（已完成的步骤会自动跳过）。' -ForegroundColor Yellow
    exit 1
}

# 运行原生命令：实时输出，遇到非零退出码才抛错（避免 stderr 被当作终止错误）
function Run($cmd, $argList) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $cmd @argList 2>&1 | ForEach-Object { Write-Host ("$_") }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    if ($code -ne 0) { throw "$cmd 退出码 $code，请查看上方输出。" }
}

function Get-Out($cmd, $argList) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $cmd @argList 2>&1 | ForEach-Object { "$_" }
    } finally {
        $ErrorActionPreference = $prev
    }
    return ($out -join "`n").Trim()
}

function Test-Command($name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }

function Get-MajorVersion([string]$raw) {
    if (-not $raw) { return $null }
    $v = $raw.Trim().TrimStart('vV')
    try { return [version]$v } catch { return $null }
}

function Add-PathFront([string]$dir) {
    if ($dir -and (Test-Path $dir)) { $env:PATH = "$dir;$env:PATH" }
}

# 严格干净模式：重置 PATH，强制验证运行时自动安装分支
if ($StrictClean) {
    $minimal = @(
        "$env:SystemRoot\System32",
        "$env:SystemRoot",
        "$env:SystemRoot\System32\Wbem",
        "$env:SystemRoot\System32\WindowsPowerShell\v1.0",
        (Join-Path $env:USERPROFILE '.local\bin')
    )
    $env:PATH = ($minimal -join ';')
    Write-Warn2 'StrictClean：已重置 PATH，将强制走运行时自动安装分支。'
}

Write-Host ''
Write-Host '========================================' -ForegroundColor White
Write-Host '  Orienteering 一键部署（Windows）' -ForegroundColor White
Write-Host '========================================' -ForegroundColor White
Write-Host "    包/仓库根目录：$RepoRoot"
Write-Host "    服务端口：$Port"
Write-Host ''

# ---------- Step 1：运行时检测与安装 ----------
Write-Step '[1/6] 检测/安装运行环境（uv / Python / Node.js / pnpm）'

# uv
if (-not (Test-Command 'uv')) {
    Write-Host '    未找到 uv，正在安装到用户目录（无需管理员权限）...'
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://astral.sh/uv/install.ps1 | iex' 2>&1 | ForEach-Object { Write-Host ("$_") }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    if ($code -ne 0) { Fail 'uv 安装失败。' '请检查网络后重试；也可手动从 https://docs.astral.sh/uv/ 安装后重跑。' }
    Add-PathFront (Join-Path $env:USERPROFILE '.local\bin')
    if (-not (Test-Command 'uv')) { Fail '安装后仍找不到 uv。' '重开终端或确认 ~/.local/bin 在 PATH 中。' }
}
Write-Ok ("uv " + (Get-Out 'uv' @('--version')))

# Node.js >= 20
$needNode = $true
if (Test-Command 'node') {
    $nv = Get-MajorVersion (Get-Out 'node' @('--version'))
    if ($nv -and $nv.Major -ge 20) { $needNode = $false; Write-Ok ("Node.js " + (Get-Out 'node' @('--version'))) }
}
$nodeHome = Join-Path $ToolsDir 'node'
if ($needNode -and (Test-Path (Join-Path $nodeHome 'node.exe'))) {
    # 已安装过便携版时直接复用，跳过重复下载与解压
    Add-PathFront $nodeHome
    if (Test-Command 'node') {
        $nv = Get-MajorVersion (Get-Out 'node' @('--version'))
        if ($nv -and $nv.Major -ge 20) {
            $needNode = $false
            Write-Ok ("Node.js " + (Get-Out 'node' @('--version')) + "（复用便携版）")
        }
    }
}
if ($needNode) {
    Write-Host '    未找到 Node.js >= 20，正在安装便携版到工具目录（无需管理员权限）...'
    if (-not (Test-Path $ToolsDir)) { New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null }
    $nodeVer = 'v20.18.1'
    try {
        $idx = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -UseBasicParsing -TimeoutSec 30
        $pick = $idx | Where-Object { $_.version -like 'v20.*' -and $_.lts } | Select-Object -First 1
        if ($pick) { $nodeVer = $pick.version }
    } catch { Write-Warn2 "获取 Node 版本列表失败，回退到 $nodeVer" }
    $nodeZip = Join-Path $ToolsDir "node-$nodeVer-win-x64.zip"
    $nodeUrl = "https://nodejs.org/dist/$nodeVer/node-$nodeVer-win-x64.zip"
    $nodeExtract = Join-Path $ToolsDir "node-$nodeVer-win-x64"
    try {
        if (-not (Test-Path $nodeExtract)) {
            Write-Host "    下载 $nodeUrl ..."
            Invoke-WebRequest -Uri $nodeUrl -OutFile $nodeZip -UseBasicParsing -TimeoutSec 300
        }
        if (Test-Path $nodeHome) { Remove-Item -Recurse -Force $nodeHome }
        Expand-Archive -Path $nodeZip -DestinationPath $ToolsDir -Force
        Move-Item -Path $nodeExtract -Destination $nodeHome -Force
    } catch {
        Fail "Node.js 安装失败：$($_.Exception.Message)" '请检查网络/磁盘空间后重试。'
    }
    Add-PathFront $nodeHome
    if (-not (Test-Command 'node')) { Fail 'Node.js 安装后仍不可用。' '' }
    Write-Ok ("Node.js " + (Get-Out 'node' @('--version')) + "（便携版）")
}

# pnpm >= 11
$needPnpm = $true
if (Test-Command 'pnpm') {
    $pv = Get-MajorVersion (Get-Out 'pnpm' @('--version'))
    if ($pv -and $pv.Major -ge 11) { $needPnpm = $false; Write-Ok ("pnpm " + (Get-Out 'pnpm' @('--version'))) }
}
if ($needPnpm) {
    # 显式指定 npm 全局目录到工具目录，确保无需管理员权限且不污染主机既有配置
    $npmGlobal = Join-Path $ToolsDir 'npm-global'
    if (-not (Test-Path $npmGlobal)) { New-Item -ItemType Directory -Force -Path $npmGlobal | Out-Null }
    $env:NPM_CONFIG_PREFIX = $npmGlobal
    Write-Host '    未找到 pnpm >= 11，正在通过 npm 安装到工具目录...'
    try {
        Run 'npm' @('install', '-g', 'pnpm@12.28.0')
    } catch { Fail ("pnpm 安装失败：" + $_.Exception.Message) '确认 Node/npm 可用且网络正常。' }
    Add-PathFront $npmGlobal
    if (-not (Test-Command 'pnpm')) { Fail 'pnpm 安装后仍不可用。' "pnpm 目录：$npmGlobal" }
    Write-Ok ("pnpm " + (Get-Out 'pnpm' @('--version')))
}

# ---------- Step 2：后端依赖（uv sync 会自动安装匹配版本的 Python） ----------
Write-Step '[2/6] 安装后端依赖（uv sync）'
try {
    Push-Location (Join-Path $RepoRoot 'server')
    Run 'uv' @('sync', '--frozen')
    Pop-Location
} catch {
    Pop-Location
    Fail ("后端依赖安装失败：" + $_.Exception.Message) '常见为网络问题，重试即可；uv 会自动下载所需 Python。'
}
try {
    Push-Location (Join-Path $RepoRoot 'server')
    $pyVer = Get-Out 'uv' @('run','python','--version')
    Pop-Location
    Write-Ok ("Python " + ($pyVer -replace '^Python\s*','') + "（uv 托管）")
} catch { Pop-Location; Write-Warn2 '无法读取 Python 版本（不影响后续步骤）' }

# ---------- Step 3：前端依赖 ----------
Write-Step '[3/6] 安装前端依赖（pnpm install）'
try {
    Push-Location (Join-Path $RepoRoot 'client')
    Run 'pnpm' @('install', '--frozen-lockfile')
    Pop-Location
} catch {
    Pop-Location
    Fail ("前端依赖安装失败：" + $_.Exception.Message) '常见为网络问题，重试即可。'
}
Write-Ok '前端依赖就绪'

# ---------- Step 4：本地配置 ----------
Write-Step '[4/6] 检查本地配置（.env）'
$envFile = Join-Path $RepoRoot '.env'
if (-not (Test-Path $envFile)) {
    $example = Join-Path $RepoRoot '.env.example'
    if (Test-Path $example) {
        Copy-Item $example $envFile
        Write-Warn2 '未找到 .env，已从 .env.example 生成。默认占位配置下地图功能不可用，请编辑 .env 填入高德 Key 与管理员口令。'
    } else {
        Fail '缺少 .env 且无 .env.example。' ''
    }
} else {
    Write-Ok '已存在 .env（保留不覆盖）'
}

# 若 client/.env.local 缺失但根 .env 含 VITE_ 变量，则生成，确保构建能取到前端 Key
$clientEnvLocal = Join-Path $RepoRoot 'client\.env.local'
if (-not (Test-Path $clientEnvLocal)) {
    $viteLines = @()
    foreach ($line in (Get-Content $envFile)) {
        if ($line -match '^\s*(VITE_[A-Z0-9_]+)\s*=') { $viteLines += $line }
    }
    if ($viteLines.Count -gt 0) {
        Set-Content -Path $clientEnvLocal -Value $viteLines -Encoding UTF8
        Write-Ok '已从根 .env 生成 client/.env.local（前端构建用，含高德 Web 端 Key）'
    } else {
        Write-Warn2 '根 .env 未配置 VITE_AMAP_JS_KEY，构建出的网页地图选点将提示缺少 Key。如需地图功能请在 .env 中配置。'
    }
} else {
    Write-Ok '已存在 client/.env.local（保留不覆盖）'
}

# ---------- Step 5：构建网页 ----------
$distIndex = Join-Path $RepoRoot 'client\dist-web\index.html'
if ($SkipWebBuild) {
    Write-Step '[5/6] 跳过网页构建（-SkipWebBuild）'
    if (-not (Test-Path $distIndex)) { Fail '跳过构建但 client/dist-web 不存在。' '去掉 -SkipWebBuild 或先构建。' }
    Write-Ok '复用现有 client/dist-web'
} elseif ((-not (Test-Path $distIndex)) -or $ForceRebuild) {
    Write-Step '[5/6] 构建网页（pnpm build:web）'
    try {
        Push-Location (Join-Path $RepoRoot 'client')
        Run 'pnpm' @('build:web')
        Pop-Location
    } catch {
        Pop-Location
        Fail ("网页构建失败：" + $_.Exception.Message) '确认 client/.env.local 中高德 Key 已配置，或查看上方报错。'
    }
    if (-not (Test-Path $distIndex)) { Fail '构建完成但未找到 dist-web/index.html。' '' }
    Write-Ok '网页构建完成'
} else {
    Write-Step '[5/6] 网页已构建，跳过（加 -ForceRebuild 可强制重建）'
    Write-Ok '复用现有 client/dist-web'
}

# ---------- Step 6：数据库初始化/迁移 ----------
Write-Step '[6/6] 初始化/迁移数据库（alembic upgrade head）'
if ($DataDir) { $env:DATA_DIR = $DataDir }
if ($PublicBaseUrl) { $env:PUBLIC_BASE_URL = $PublicBaseUrl }
try {
    Push-Location (Join-Path $RepoRoot 'server')
    Run 'uv' @('run','alembic','upgrade','head')
    Pop-Location
} catch {
    Pop-Location
    Fail ("数据库迁移失败：" + $_.Exception.Message) '不会删除既有数据，可重试。'
}
Write-Ok '数据库就绪（既有数据未被覆盖）'

# ---------- 启动服务并自动打开浏览器 ----------
$url = "http://127.0.0.1:$Port/"
Write-Host ''
Write-Host "启动服务：$url" -ForegroundColor White
Write-Host '（关闭本窗口即停止服务。首次启动需联网；若弹出防火墙提示请允许专用网络访问。）' -ForegroundColor DarkGray
Write-Host ''

if (-not $NoBrowser) {
    $openJob = Start-Job -ArgumentList $Port -ScriptBlock {
        param($p)
        $healthUrl = "http://127.0.0.1:$p/health"
        $deadline = (Get-Date).AddSeconds(120)
        $up = $false
        do {
            Start-Sleep -Seconds 2
            try {
                $r = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 2
                if ($r.StatusCode -eq 200) { $up = $true; break }
            } catch { }
        } while ((Get-Date) -lt $deadline)
        if ($up) { Start-Process "http://127.0.0.1:$p/" }
    } | Out-Null
}

try {
    Push-Location (Join-Path $RepoRoot 'server')
    Run 'uv' @('run','uvicorn','app.main:app','--host','127.0.0.1','--port',"$Port")
    Pop-Location
} catch {
    Pop-Location
    Fail ("服务启动失败：" + $_.Exception.Message) "端口 $Port 是否被占用？可用 -Port 指定其他端口。"
}
