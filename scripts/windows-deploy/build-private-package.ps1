<#
.SYNOPSIS
  在本机生成含真实高德配置的 Orienteering 私人部署包。

.DESCRIPTION
  从本机 .env 读取真实配置，写入输出包的 .env 与 client/.env.local。
  本脚本本身不含任何密钥；生成的包仅存本机指定目录，禁止提交 Git 或放入公开源码包。
  开源源码发布请使用不含 .env 的源码快照，保留 .env.example 占位配置。

.PARAMETER SourceRepo
  源仓库根目录，默认取本脚本所在仓库根。

.PARAMETER EnvFile
  本机含真实配置的 .env 路径，默认 <SourceRepo>\.env。

.PARAMETER OutputDir
  私人包输出目录，默认 %LOCALAPPDATA%\Orienteering\private-package。

.PARAMETER Zip
  额外将输出目录打包为同名 .zip 并打印 SHA256，便于转发。
#>

[CmdletBinding()]
param(
    [string]$SourceRepo = '',
    [string]$EnvFile = '',
    [string]$OutputDir = '',
    [switch]$Zip
)

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $SourceRepo) { $SourceRepo = (Resolve-Path (Join-Path $ScriptDir '..\..')).Path }
if (-not $OutputDir) { $OutputDir = Join-Path $env:LOCALAPPDATA 'Orienteering\private-package' }
if (-not $EnvFile) { $EnvFile = Join-Path $SourceRepo '.env' }

function Read-EnvFile($path) {
    $h = @{}
    if (-not (Test-Path $path)) { return $h }
    foreach ($line in (Get-Content $path)) {
        if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
            $h[$matches[1]] = $matches[2].Trim()
        }
    }
    return $h
}

Write-Host ''
Write-Host '========================================' -ForegroundColor White
Write-Host '  生成 Orienteering 私人部署包' -ForegroundColor White
Write-Host '========================================' -ForegroundColor White
Write-Host "  源仓库：$SourceRepo"
Write-Host "  配置文件：$EnvFile"
Write-Host "  输出目录：$OutputDir"
Write-Host ''

# 读取并校验必要配置（只检查存在性，绝不打印密钥值）
$cfg = Read-EnvFile $EnvFile
$required = @('AMAP_WEB_SERVICE_KEY', 'VITE_AMAP_JS_KEY', 'VITE_AMAP_SECURITY_CODE', 'ADMIN_PASSWORD')
$missing = @()
foreach ($k in $required) { if (-not $cfg[$k]) { $missing += $k } }
if ($missing.Count -gt 0) {
    Write-Host ("缺少必要配置：" + ($missing -join ', ')) -ForegroundColor Red
    Write-Host "请在 $EnvFile 中配置后重试。" -ForegroundColor Yellow
    exit 1
}
Write-Host ("已读取本机配置（共 " + $cfg.Count + " 项，密钥值不显示）") -ForegroundColor Green

# 准备输出目录（重建，避免混入旧产物）
if (Test-Path $OutputDir) { Remove-Item -Recurse -Force $OutputDir }
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

# 复制源码：排除版本库、构建产物、本地秘密与内部协作记录
$excludeDirs = @(
    '.git', '.agents', '.trae', '.codex-attachments',
    'node_modules', '.venv', '__pycache__', '.pytest_cache',
    'server/data', 'client/dist', 'client/dist-web', 'client/dist-mobile',
    'docs/handoffs'
)
# 内部协作记录按文件名精确排除（与所在目录无关），避免私有包携带任务表与协作说明
$internalFiles = @(
    'TASKS.xlsx', 'TASKS.csv', 'AGENTS.md', 'PLAYBOOK.md', 'MASTER_CONSOLE_STATE.md'
)
$excludeFiles = @('.git', '.env', '.env.local', '.env.*.local', '*.pyc', '*.tsbuildinfo', '.app_secret_key') + $internalFiles

Write-Host '复制源码...'
$rcLog = Join-Path $env:TEMP ('orienteering-robocopy-' + [guid]::NewGuid().ToString('N') + '.log')
$rcArgs = @($SourceRepo, $OutputDir, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1', "/LOG:$rcLog")
foreach ($d in $excludeDirs) { $rcArgs += @('/XD', (Join-Path $SourceRepo $d)) }
foreach ($f in $excludeFiles) { $rcArgs += @('/XF', $f) }

$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    & robocopy @rcArgs | Out-Null
    $rc = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $prev
}
if ($rc -ge 8) {
    Write-Host "源码复制失败（robocopy 退出码 $rc），日志：$rcLog" -ForegroundColor Red
    exit 1
}
Remove-Item $rcLog -ErrorAction SilentlyContinue
Write-Host '源码复制完成' -ForegroundColor Green

# 写入根 .env：复用本机真实值，DATA_DIR 与 PUBLIC_BASE_URL 适配朋友本机
$envLines = @(
    '# 由私人部署包生成本地写入；含真实高德配置，禁止提交 Git 或公开。',
    '',
    "AMAP_WEB_SERVICE_KEY=$($cfg['AMAP_WEB_SERVICE_KEY'])",
    "VITE_AMAP_JS_KEY=$($cfg['VITE_AMAP_JS_KEY'])",
    "VITE_AMAP_SECURITY_CODE=$($cfg['VITE_AMAP_SECURITY_CODE'])",
    "ADMIN_PASSWORD=$($cfg['ADMIN_PASSWORD'])",
    "PUBLIC_BASE_URL=$($cfg['PUBLIC_BASE_URL'])",
    'DATA_DIR=server/data'
)
Set-Content -Path (Join-Path $OutputDir '.env') -Value $envLines -Encoding UTF8

# 写入 client/.env.local（Vite 构建时读取 VITE_ 变量）
$clientEnvDir = Join-Path $OutputDir 'client'
if (-not (Test-Path $clientEnvDir)) { New-Item -ItemType Directory -Force -Path $clientEnvDir | Out-Null }
$clientLines = @(
    '# 由私人部署包生成本地写入；含真实高德 Web 端 Key，禁止提交 Git 或公开。',
    '',
    "VITE_AMAP_JS_KEY=$($cfg['VITE_AMAP_JS_KEY'])",
    "VITE_AMAP_SECURITY_CODE=$($cfg['VITE_AMAP_SECURITY_CODE'])"
)
Set-Content -Path (Join-Path $OutputDir 'client\.env.local') -Value $clientLines -Encoding UTF8

# 放置根目录双击入口
$launcherSrc = Join-Path $SourceRepo 'scripts\windows-deploy\launcher.cmd'
if (Test-Path $launcherSrc) {
    Copy-Item $launcherSrc (Join-Path $OutputDir '启动.cmd') -Force
    Write-Host '已放置根目录启动入口 启动.cmd' -ForegroundColor Green
} else {
    Write-Host '未找到 launcher.cmd，跳过根入口放置' -ForegroundColor Yellow
}

# 输出 .gitignore 提醒：朋友若用 Git 管理，确保密钥不被提交
$giPath = Join-Path $OutputDir '.gitignore'
if (Test-Path $giPath) {
    $gi = Get-Content $giPath -Raw
    if ($gi -notmatch '(?m)^\.env$') { Set-Content -Path $giPath -Value ($gi + "`r`n.env`r`nclient/.env.local`r`n") -Encoding UTF8 }
}

Write-Host ''
Write-Host '私人部署包生成完成：' -ForegroundColor Green
$fileCount = (Get-ChildItem -Recurse -File $OutputDir | Measure-Object).Count
Write-Host "  目录：$OutputDir"
Write-Host "  文件数：$fileCount"
Write-Host ''
Write-Host '说明：' -ForegroundColor Yellow
Write-Host '  - 该包含真实高德配置，仅限转交给信任的朋友私人使用，禁止提交 Git 或放入公开源码包。'
Write-Host '  - 朋友解压后双击 启动.cmd，首次运行需联网（下载运行时与依赖），可能弹出防火墙/权限提示。'
Write-Host '  - 既有 .env 与 server/data 默认不被覆盖；关闭部署窗口即停止服务。'
Write-Host '  - 开源源码发布请使用不含 .env 的源码快照，高德配置保留 .env.example 占位。'

if ($Zip) {
    $zipPath = "$OutputDir.zip"
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    Write-Host ''
    Write-Host "打包 zip：$zipPath ..."
    Compress-Archive -Path (Join-Path $OutputDir '*') -DestinationPath $zipPath -Force
    $hash = (Get-FileHash $zipPath -Algorithm SHA256).Hash
    Write-Host "  SHA256：$hash" -ForegroundColor Green
}
