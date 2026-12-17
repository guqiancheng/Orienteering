[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$RepositoryPath,

    [string]$WorktreePath,
    [string]$Branch,
    [string]$TemporaryCopyPath,
    [string]$EvidencePath,
    [string]$ExpectedHead,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string[]]$AllowedRoot,

    [string[]]$ApprovedIgnoredPath = @(),
    [string]$IntegrationRef = 'refs/heads/master',
    [switch]$Execute,
    [switch]$AsJson
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# 已注销目录和临时副本没有可靠的 Git 工作树元数据，必须提供外部证据。
# EvidencePath 指向 UTF-8 JSON，结构如下；entries 必须完整覆盖目标内容：
# {
#   "schema": "orienteering.cleanup-evidence.v1",
#   "kind": "orphaned-worktree" | "temporary-copy",
#   "repositoryCommonDir": "D:/repo/.git",
#   "targetPath": "D:/safe-target",
#   "expectedHead": "<40位commit，orphaned-worktree 必填>",
#   "inputs": ["<40位固定输入commit>"],
#   "entries": [
#     { "path": "dir", "type": "directory" },
#     { "path": "dir/file.txt", "type": "file", "sha256": "<64位SHA-256>" },
#     { "path": "link", "type": "link", "linkType": "Junction", "target": "D:/outside" }
#   ]
# }
# 证据文件须由独立盘点产生并放在目标之外；本脚本不会替当前内容自行签发证据。

$script:ResultWorktreePath = $WorktreePath
$script:ResultTemporaryCopyPath = $TemporaryCopyPath
$script:ResultBranch = $Branch

function Normalize-PathText {
    param([Parameter(Mandatory = $true)][string]$Path)

    if ($Path.IndexOfAny(@([char]0, [char]10, [char]13)) -ge 0) {
        throw '路径包含 NUL 或换行，无法可靠核对。'
    }
    $expanded = $Path
    if ($expanded.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
        $expanded = '\\' + $expanded.Substring(8)
    }
    elseif ($expanded.StartsWith('\\?\', [StringComparison]::OrdinalIgnoreCase)) {
        $expanded = $expanded.Substring(4)
    }
    $full = [IO.Path]::GetFullPath($expanded)
    $root = [IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) {
        $full = $full.TrimEnd([char]'\', [char]'/')
    }
    return $full
}

function Test-PathEqual {
    param([string]$Left, [string]$Right)
    return [string]::Equals((Normalize-PathText $Left), (Normalize-PathText $Right), [StringComparison]::OrdinalIgnoreCase)
}

function Test-PathWithin {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Parent,
        [switch]$AllowEqual
    )
    $childPath = Normalize-PathText $Path
    $parentPath = Normalize-PathText $Parent
    if ($childPath.Equals($parentPath, [StringComparison]::OrdinalIgnoreCase)) {
        return [bool]$AllowEqual
    }
    $prefix = $parentPath.TrimEnd([char]'\') + '\'
    return $childPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
}

if (-not ('Orienteering.Cleanup.Native' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Orienteering.Cleanup
{
    public sealed class NativeEntry
    {
        public string FullPath;
        public string Name;
        public uint Attributes;
    }

    public static class Native
    {
        private const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
        private const int ERROR_FILE_NOT_FOUND = 2;
        private const int ERROR_PATH_NOT_FOUND = 3;
        private const int ERROR_NO_MORE_FILES = 18;
        private const uint GENERIC_READ = 0x80000000;
        private const uint OPEN_EXISTING = 3;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WIN32_FIND_DATA
        {
            public uint dwFileAttributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
            public uint nFileSizeHigh;
            public uint nFileSizeLow;
            public uint dwReserved0;
            public uint dwReserved1;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string cFileName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
            public string cAlternateFileName;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFileAttributesW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool SetFileAttributesW(string path, uint attributes);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool DeleteFileW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool RemoveDirectoryW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr FindFirstFileW(string path, out WIN32_FIND_DATA data);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool FindNextFileW(IntPtr handle, out WIN32_FIND_DATA data);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool FindClose(IntPtr handle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(
            string path, uint access, uint share, IntPtr securityAttributes,
            uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

        private static string Extend(string path)
        {
            if (path.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase)) return path;
            if (path.StartsWith(@"\\", StringComparison.Ordinal)) return @"\\?\UNC\" + path.Substring(2);
            return @"\\?\" + path;
        }

        private static Win32Exception Error(string operation, string path)
        {
            int code = Marshal.GetLastWin32Error();
            return new Win32Exception(code, operation + " 失败：" + path + "；Win32=" + code + "（" + new Win32Exception(code).Message + "）");
        }

        public static bool TryGetAttributes(string path, out uint attributes)
        {
            attributes = GetFileAttributesW(Extend(path));
            if (attributes != INVALID_FILE_ATTRIBUTES) return true;
            int code = Marshal.GetLastWin32Error();
            if (code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND) return false;
            throw Error("读取属性", path);
        }

        public static NativeEntry[] Enumerate(string path)
        {
            WIN32_FIND_DATA data;
            IntPtr handle = FindFirstFileW(Extend(path.TrimEnd('\\')) + @"\*", out data);
            if (handle == new IntPtr(-1))
            {
                int code = Marshal.GetLastWin32Error();
                if (code == ERROR_FILE_NOT_FOUND) return new NativeEntry[0];
                throw Error("枚举目录", path);
            }
            var entries = new List<NativeEntry>();
            try
            {
                do
                {
                    if (data.cFileName != "." && data.cFileName != "..")
                    {
                        entries.Add(new NativeEntry
                        {
                            FullPath = path.TrimEnd('\\') + "\\" + data.cFileName,
                            Name = data.cFileName,
                            Attributes = data.dwFileAttributes
                        });
                    }
                }
                while (FindNextFileW(handle, out data));
                int nextError = Marshal.GetLastWin32Error();
                if (nextError != ERROR_NO_MORE_FILES) throw Error("枚举目录", path);
            }
            finally { FindClose(handle); }
            return entries.ToArray();
        }

        public static FileStream OpenExclusive(string path)
        {
            SafeFileHandle handle = CreateFileW(Extend(path), GENERIC_READ, 0, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            if (handle.IsInvalid)
            {
                int code = Marshal.GetLastWin32Error();
                handle.Dispose();
                throw new Win32Exception(code, "文件被占用或不可读：" + path + "；Win32=" + code + "（" + new Win32Exception(code).Message + "）");
            }
            return new FileStream(handle, FileAccess.Read, 4096, false);
        }

        private static void DeleteFile(string path, uint attributes)
        {
            // 删除本身即可发现占用（DeleteFileW 返回 Win32=32/5），不再预先独占打开以减少大目录 I/O。
            if ((attributes & (uint)FileAttributes.ReadOnly) != 0)
            {
                if (!SetFileAttributesW(Extend(path), attributes & ~(uint)FileAttributes.ReadOnly)) throw Error("清除只读属性", path);
            }
            if (!DeleteFileW(Extend(path))) throw Error("删除文件", path);
        }

        private static void DeleteLink(string path, uint attributes)
        {
            if ((attributes & (uint)FileAttributes.Directory) != 0)
            {
                if (!RemoveDirectoryW(Extend(path))) throw Error("删除目录链接本身", path);
            }
            else
            {
                if (!DeleteFileW(Extend(path))) throw Error("删除文件链接本身", path);
            }
        }

        public static void DeleteTree(string path)
        {
            uint attributes;
            if (!TryGetAttributes(path, out attributes)) return;
            if ((attributes & (uint)FileAttributes.ReparsePoint) != 0)
            {
                DeleteLink(path, attributes);
                return;
            }
            if ((attributes & (uint)FileAttributes.Directory) == 0)
            {
                DeleteFile(path, attributes);
                return;
            }
            foreach (NativeEntry entry in Enumerate(path))
            {
                if ((entry.Attributes & (uint)FileAttributes.ReparsePoint) != 0) DeleteLink(entry.FullPath, entry.Attributes);
                else if ((entry.Attributes & (uint)FileAttributes.Directory) != 0) DeleteTree(entry.FullPath);
                else DeleteFile(entry.FullPath, entry.Attributes);
            }
            if (!RemoveDirectoryW(Extend(path))) throw Error("删除目录", path);
        }
    }
}
'@
}

function Get-NativeAttributes {
    param([Parameter(Mandatory = $true)][string]$Path)
    [uint32]$attributes = 0
    $exists = [Orienteering.Cleanup.Native]::TryGetAttributes((Normalize-PathText $Path), [ref]$attributes)
    if (-not $exists) { return $null }
    return [IO.FileAttributes]$attributes
}

function Test-NativeExists {
    param([string]$Path)
    return $null -ne (Get-NativeAttributes $Path)
}

function Invoke-Git {
    param(
        [Parameter(Mandatory = $true)][string]$StartPath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    $oldIndex = $env:GIT_INDEX_FILE
    $oldErrorPreference = $ErrorActionPreference
    $env:GIT_INDEX_FILE = $null
    $ErrorActionPreference = 'Continue'
    try {
        $output = @(& git -C $StartPath @Arguments 2>&1 | ForEach-Object { $_.ToString() })
        $code = $LASTEXITCODE
    }
    finally {
        $env:GIT_INDEX_FILE = $oldIndex
        $ErrorActionPreference = $oldErrorPreference
    }
    return [pscustomobject]@{ ExitCode = $code; Output = $output }
}

function Invoke-GitChecked {
    param(
        [Parameter(Mandatory = $true)][string]$StartPath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    $result = Invoke-Git -StartPath $StartPath -Arguments $Arguments
    if ($result.ExitCode -ne 0) {
        throw "git $($Arguments -join ' ') 失败：$($result.Output -join [Environment]::NewLine)"
    }
    return $result.Output
}

function Resolve-Commit {
    param([string]$StartPath, [string]$Reference)
    $output = Invoke-GitChecked -StartPath $StartPath -Arguments @('rev-parse', '--verify', "$Reference^{commit}")
    return ($output | Select-Object -First 1).Trim().ToLowerInvariant()
}

function Test-Ancestor {
    param([string]$StartPath, [string]$Ancestor, [string]$Descendant)
    $result = Invoke-Git -StartPath $StartPath -Arguments @('merge-base', '--is-ancestor', $Ancestor, $Descendant)
    if ($result.ExitCode -eq 0) { return $true }
    if ($result.ExitCode -eq 1) { return $false }
    throw "无法核对祖先关系：$($result.Output -join [Environment]::NewLine)"
}

function Get-Worktrees {
    param([Parameter(Mandatory = $true)][hashtable]$Repository)
    $lines = Invoke-GitChecked -StartPath $Repository.Root -Arguments @('worktree', 'list', '--porcelain')
    $items = New-Object Collections.Generic.List[object]
    $current = $null
    foreach ($line in @($lines)) {
        if ($line.StartsWith('worktree ')) {
            if ($null -ne $current) { $items.Add([pscustomobject]$current) }
            $current = @{
                Path = Normalize-PathText ($line.Substring(9))
                Head = $null
                Branch = $null
                Bare = $false
                Detached = $false
            }
        }
        elseif ($null -ne $current -and $line.StartsWith('HEAD ')) { $current.Head = $line.Substring(5).Trim().ToLowerInvariant() }
        elseif ($null -ne $current -and $line.StartsWith('branch ')) { $current.Branch = $line.Substring(7).Trim() }
        elseif ($null -ne $current -and $line -eq 'bare') { $current.Bare = $true }
        elseif ($null -ne $current -and $line -eq 'detached') { $current.Detached = $true }
    }
    if ($null -ne $current) { $items.Add([pscustomobject]$current) }
    return $items.ToArray()
}

function Resolve-Repository {
    param([Parameter(Mandatory = $true)][string]$StartPath)
    $rootLine = Invoke-GitChecked -StartPath $StartPath -Arguments @('rev-parse', '--path-format=absolute', '--show-toplevel') | Select-Object -First 1
    $commonLine = Invoke-GitChecked -StartPath $StartPath -Arguments @('rev-parse', '--path-format=absolute', '--git-common-dir') | Select-Object -First 1
    $root = Normalize-PathText $rootLine
    $common = Normalize-PathText $commonLine
    $worktrees = Get-Worktrees -Repository @{ Root = $root; CommonDir = $common }
    $main = @($worktrees | Where-Object { $_.Bare -or (Test-PathEqual $_.Path $root) -and $_.Path -eq $worktrees[0].Path }) | Select-Object -First 1
    if ($null -eq $main) { $main = $worktrees[0] }
    return @{ Root = $root; CommonDir = $common; Worktrees = $worktrees; MainRoot = $main.Path }
}

function Assert-SafeTarget {
    param(
        [Parameter(Mandatory = $true)][string]$Target,
        [Parameter(Mandatory = $true)][hashtable]$Repository,
        [Parameter(Mandatory = $true)][string[]]$Roots
    )
    $targetPath = Normalize-PathText $Target
    if ($targetPath -eq [IO.Path]::GetPathRoot($targetPath)) { throw "拒绝文件系统根目录：$targetPath" }
    $matchedRoot = $null
    foreach ($rootValue in $Roots) {
        $root = Normalize-PathText $rootValue
        if ($root -eq [IO.Path]::GetPathRoot($root)) { throw "允许根目录不得是文件系统根目录：$root" }
        if (-not (Test-NativeExists $root)) { throw "允许根目录不存在：$root" }
        $rootAttributes = Get-NativeAttributes $root
        if (-not ($rootAttributes -band [IO.FileAttributes]::Directory) -or ($rootAttributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "允许根目录必须是真实目录且不得为链接：$root"
        }
        if (Test-PathWithin -Path $targetPath -Parent $root) {
            if (Test-PathEqual $targetPath $root) { throw "拒绝删除允许根目录本身：$targetPath" }
            $matchedRoot = $root
            break
        }
    }
    if ($null -eq $matchedRoot) { throw "目标越过全部允许根目录：$targetPath" }
    if (Test-PathEqual $targetPath $Repository.MainRoot) { throw "拒绝清理主目录：$targetPath" }

    $probeRoots = @($PSScriptRoot, (Get-Location).ProviderPath)
    foreach ($probe in $probeRoots) {
        try {
            $currentRoot = Invoke-GitChecked -StartPath $probe -Arguments @('rev-parse', '--path-format=absolute', '--show-toplevel') | Select-Object -First 1
            Write-Verbose "核对当前工作树：probe=$probe；root=$currentRoot；target=$targetPath"
            if (Test-PathWithin -Path $currentRoot -Parent $targetPath -AllowEqual) { throw "拒绝清理当前执行工作树或其祖先：$targetPath" }
            if (Test-PathWithin -Path $targetPath -Parent $currentRoot -AllowEqual) { throw "拒绝清理当前执行工作树内部路径：$targetPath" }
        }
        catch {
            if ($_.Exception.Message -like '拒绝清理*') { throw }
        }
    }

    $cursor = $targetPath
    while (Test-PathWithin -Path $cursor -Parent $matchedRoot -AllowEqual) {
        if (Test-NativeExists $cursor) {
            $attributes = Get-NativeAttributes $cursor
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw "目标或其允许根内祖先为链接，无法确认边界：$cursor" }
        }
        if (Test-PathEqual $cursor $matchedRoot) { break }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }

    foreach ($registered in $Repository.Worktrees) {
        if (Test-PathEqual $registered.Path $targetPath) { continue }
        if ((Test-PathWithin -Path $targetPath -Parent $registered.Path) -or (Test-PathWithin -Path $registered.Path -Parent $targetPath)) {
            throw "目标与主目录或其他注册工作树重叠，拒绝清理：$($registered.Path)"
        }
    }
    return $targetPath
}

function Normalize-RelativePath {
    param([Parameter(Mandatory = $true)][string]$Path)
    if ($Path.StartsWith('"')) { throw "不支持带引号转义的状态路径：$Path" }
    $value = $Path.Replace('/', '\').TrimEnd([char]'\')
    if ([string]::IsNullOrWhiteSpace($value) -or [IO.Path]::IsPathRooted($value)) { throw "非法相对路径：$Path" }
    $parts = $value.Split([char]'\')
    if ($parts -contains '' -or $parts -contains '.' -or $parts -contains '..') { throw "相对路径含空段或跳转：$Path" }
    return ($parts -join '/')
}

function Assert-WorktreeClean {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$ApprovedIgnored
    )
    $approved = @($ApprovedIgnored | ForEach-Object { Normalize-RelativePath $_ })
    if ($approved -contains '.git') { throw '不得批准忽略 .git。' }
    $lines = Invoke-GitChecked -StartPath $Path -Arguments @('-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching')
    foreach ($line in @($lines)) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line.Length -lt 4) { throw "无法解析 Git 状态：$line" }
        $status = $line.Substring(0, 2)
        $statusPath = $line.Substring(3)
        if ($status -ne '!!') { throw "工作树存在未提交、未跟踪或无法归属的改动：$line" }
        $relative = Normalize-RelativePath $statusPath
        $allowed = $false
        foreach ($approvedPath in $approved) {
            if ($relative.Equals($approvedPath, [StringComparison]::OrdinalIgnoreCase) -or
                $relative.StartsWith($approvedPath + '/', [StringComparison]::OrdinalIgnoreCase)) {
                $allowed = $true
                break
            }
        }
        if (-not $allowed) { throw "存在未明确批准清理的忽略内容：$relative" }
    }
}

function Assert-TreeAccessible {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [AllowEmptyCollection()][string[]]$SkippedRelativePaths = @()
    )
    # 已逐项批准的忽略目录（如 node_modules、.venv）不逐文件独占打开；删除阶段仍逐项处理并拒绝链接目标。
    $rootPath = Normalize-PathText $Root
    $skipped = @($SkippedRelativePaths | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $pending = New-Object Collections.Generic.Stack[string]
    $pending.Push($rootPath)
    while ($pending.Count -gt 0) {
        $directory = $pending.Pop()
        foreach ($entry in [Orienteering.Cleanup.Native]::Enumerate($directory)) {
            $attributes = [IO.FileAttributes]$entry.Attributes
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            $relative = $entry.FullPath.Substring($rootPath.Length).TrimStart([char]'\').Replace('\', '/')
            $isSkipped = $false
            foreach ($skip in $skipped) {
                if ($relative.Equals($skip, [StringComparison]::OrdinalIgnoreCase) -or
                    $relative.StartsWith($skip + '/', [StringComparison]::OrdinalIgnoreCase)) {
                    $isSkipped = $true
                    break
                }
            }
            if ($isSkipped) { continue }
            if ($attributes -band [IO.FileAttributes]::Directory) {
                $pending.Push($entry.FullPath)
            }
            else {
                $stream = [Orienteering.Cleanup.Native]::OpenExclusive($entry.FullPath)
                $stream.Dispose()
            }
        }
    }
}

function Get-FileSha256 {
    param([Parameter(Mandatory = $true)][string]$Path)
    $stream = [Orienteering.Cleanup.Native]::OpenExclusive((Normalize-PathText $Path))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose(); $stream.Dispose() }
}

function Get-LinkDescription {
    param([Parameter(Mandatory = $true)][string]$Path)
    $item = Get-Item -LiteralPath $Path -Force
    $target = @($item.Target) | Select-Object -First 1
    if ($null -eq $target -or [string]::IsNullOrWhiteSpace([string]$target)) {
        throw "无法可靠读取链接目标：$Path"
    }
    $targetText = [string]$target
    if ([IO.Path]::IsPathRooted($targetText)) { $targetText = Normalize-PathText $targetText }
    return [pscustomobject]@{ LinkType = [string]$item.LinkType; Target = $targetText }
}

function Get-ContentManifest {
    param([Parameter(Mandatory = $true)][string]$Root)
    $rootPath = Normalize-PathText $Root
    $entries = New-Object Collections.Generic.List[object]
    $pending = New-Object Collections.Generic.Stack[string]
    $pending.Push($rootPath)
    while ($pending.Count -gt 0) {
        $directory = $pending.Pop()
        foreach ($entry in [Orienteering.Cleanup.Native]::Enumerate($directory)) {
            $relative = $entry.FullPath.Substring($rootPath.Length).TrimStart([char]'\').Replace('\', '/')
            $attributes = [IO.FileAttributes]$entry.Attributes
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
                $link = Get-LinkDescription $entry.FullPath
                $entries.Add([pscustomobject]@{ path = $relative; type = 'link'; linkType = $link.LinkType; target = $link.Target; sha256 = $null })
            }
            elseif ($attributes -band [IO.FileAttributes]::Directory) {
                $entries.Add([pscustomobject]@{ path = $relative; type = 'directory'; linkType = $null; target = $null; sha256 = $null })
                $pending.Push($entry.FullPath)
            }
            else {
                $entries.Add([pscustomobject]@{ path = $relative; type = 'file'; linkType = $null; target = $null; sha256 = Get-FileSha256 $entry.FullPath })
            }
        }
    }
    return @($entries | Sort-Object path)
}

function Read-Evidence {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$ExpectedKind,
        [Parameter(Mandatory = $true)][string]$Target,
        [Parameter(Mandatory = $true)][hashtable]$Repository,
        [string]$RequiredHead
    )
    $evidenceFile = Normalize-PathText $Path
    if (Test-PathWithin -Path $evidenceFile -Parent $Target) { throw '证据文件必须位于清理目标之外。' }
    if (-not (Test-NativeExists $evidenceFile)) { throw "证据文件不存在：$evidenceFile" }
    $evidenceHash = Get-FileSha256 $evidenceFile
    $evidence = Get-Content -LiteralPath $evidenceFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($evidence.schema -ne 'orienteering.cleanup-evidence.v1') { throw '证据 schema 不匹配。' }
    if ($evidence.kind -ne $ExpectedKind) { throw "证据类型应为 $ExpectedKind。" }
    if (-not (Test-PathEqual ([string]$evidence.repositoryCommonDir) $Repository.CommonDir)) { throw '证据仓库 common git dir 不匹配。' }
    if (-not (Test-PathEqual ([string]$evidence.targetPath) $Target)) { throw '证据目标路径不匹配。' }
    $inputs = @($evidence.inputs)
    if ($inputs.Count -eq 0) { throw '证据必须列出至少一个固定输入 commit。' }
    foreach ($inputCommit in $inputs) {
        if ([string]$inputCommit -notmatch '^[0-9a-fA-F]{40}$') { throw "固定输入不是完整 commit：$inputCommit" }
        [void](Resolve-Commit -StartPath $Repository.Root -Reference ([string]$inputCommit))
    }
    if ($ExpectedKind -eq 'orphaned-worktree') {
        if ([string]$RequiredHead -notmatch '^[0-9a-fA-F]{40}$') { throw '已注销工作树必须通过 ExpectedHead 指定完整 commit。' }
        if ([string]$evidence.expectedHead -notmatch '^[0-9a-fA-F]{40}$' -or
            -not [string]::Equals([string]$evidence.expectedHead, $RequiredHead, [StringComparison]::OrdinalIgnoreCase)) {
            throw '证据 expectedHead 与命令行 ExpectedHead 不一致。'
        }
        if ($inputs -notcontains $RequiredHead) { throw '证据 inputs 必须包含 expectedHead。' }
    }
    return @{ Data = $evidence; Hash = $evidenceHash; File = $evidenceFile }
}

function Assert-EvidenceContent {
    param([Parameter(Mandatory = $true)][hashtable]$Evidence, [Parameter(Mandatory = $true)][string]$Target)
    $expected = @($Evidence.Data.entries)
    # 证据与实际清单只建立一次索引后比对，避免上万条目时逐条线性查找（O(n^2)）。
    # 校验内容与失败报告语义保持原样，缺条目按证据原顺序报告。
    $expectedIndex = @{}
    $expectedOrder = New-Object Collections.Generic.List[string]
    foreach ($entry in $expected) {
        $relative = Normalize-RelativePath ([string]$entry.path)
        if ([string]$entry.path -cne $relative) { throw "证据路径必须使用规范 '/' 相对路径：$($entry.path)" }
        if ($expectedIndex.ContainsKey($relative)) { throw "证据路径重复：$relative" }
        if ($entry.type -notin @('file', 'directory', 'link')) { throw "证据条目类型无效：$relative" }
        if ($entry.type -eq 'file' -and [string]$entry.sha256 -notmatch '^[0-9a-fA-F]{64}$') { throw "文件证据缺少 SHA-256：$relative" }
        if ($entry.type -eq 'link' -and ([string]::IsNullOrWhiteSpace([string]$entry.target) -or [string]::IsNullOrWhiteSpace([string]$entry.linkType))) {
            throw "链接证据缺少类型或目标：$relative"
        }
        $expectedIndex[$relative] = $entry
        $expectedOrder.Add($relative)
    }
    $actual = @(Get-ContentManifest -Root $Target)
    $actualIndex = @{}
    foreach ($entry in $actual) { $actualIndex[$entry.path] = $entry }
    foreach ($relative in $expectedOrder) {
        if (-not $actualIndex.ContainsKey($relative)) { throw "目标缺少证据条目：$relative" }
    }
    foreach ($entry in $actual) {
        $wanted = $expectedIndex[$entry.path]
        if ($null -eq $wanted) { throw "目标存在证据外内容：$($entry.path)" }
        if ([string]$wanted.type -ne [string]$entry.type) { throw "条目类型与证据不一致：$($entry.path)" }
        if ($entry.type -eq 'file' -and -not [string]::Equals([string]$wanted.sha256, [string]$entry.sha256, [StringComparison]::OrdinalIgnoreCase)) {
            throw "文件内容与证据不一致：$($entry.path)"
        }
        if ($entry.type -eq 'link') {
            $targetMatches = [string]::Equals([string]$wanted.target, [string]$entry.target, [StringComparison]::OrdinalIgnoreCase)
            if ([IO.Path]::IsPathRooted([string]$wanted.target) -and [IO.Path]::IsPathRooted([string]$entry.target)) {
                $targetMatches = Test-PathEqual ([string]$wanted.target) ([string]$entry.target)
            }
            if (-not $targetMatches -or [string]$wanted.linkType -ne [string]$entry.linkType) { throw "链接与证据不一致：$($entry.path)" }
        }
    }
}

function Get-BranchName {
    param([string]$Name)
    if ([string]::IsNullOrWhiteSpace($Name)) { return $null }
    if ($Name.StartsWith('refs/heads/')) { $full = $Name }
    else { $full = 'refs/heads/' + $Name }
    [void](Invoke-GitChecked -StartPath $script:RepositoryForValidation.Root -Arguments @('check-ref-format', $full))
    return $full
}

function New-Plan {
    param([Parameter(Mandatory = $true)][hashtable]$Repository)
    $script:RepositoryForValidation = $Repository
    $integration = Get-BranchName $IntegrationRef
    if ($null -eq $integration) { throw 'IntegrationRef 必须是本地分支。' }
    $integrationCommit = Resolve-Commit -StartPath $Repository.Root -Reference $integration
    $mainEntry = @($Repository.Worktrees | Where-Object { Test-PathEqual $_.Path $Repository.MainRoot }) | Select-Object -First 1
    if ($null -eq $mainEntry -or $mainEntry.Branch -ne $integration) {
        throw "主目录必须检出集成分支 $integration，避免 branch -d 使用错误 HEAD。"
    }
    $branchName = Get-BranchName $Branch
    if ($null -ne $branchName -and $branchName -eq $integration) { throw '不得清理集成分支。' }
    if ($WorktreePath -and $TemporaryCopyPath) { throw 'WorktreePath 与 TemporaryCopyPath 不得同时指定。' }
    if (-not $WorktreePath -and -not $TemporaryCopyPath -and -not $branchName) { throw '至少指定工作树、临时副本或分支之一。' }
    if ($TemporaryCopyPath -and $ExpectedHead) { throw '临时副本使用证据 inputs，不接受 ExpectedHead。' }

    $branchCommit = $null
    if ($branchName) {
        $branchResult = Invoke-Git -StartPath $Repository.Root -Arguments @('rev-parse', '--verify', "$branchName`^{commit}")
        if ($branchResult.ExitCode -eq 0) { $branchCommit = ($branchResult.Output | Select-Object -First 1).Trim().ToLowerInvariant() }
        elseif ($branchResult.ExitCode -ne 128) { throw "无法读取分支：$($branchResult.Output -join ' ')" }
    }
    if ($branchCommit) {
        if (-not (Test-Ancestor -StartPath $Repository.Root -Ancestor $branchCommit -Descendant $integrationCommit)) {
            throw "拒绝删除未合并分支：$branchName"
        }
        foreach ($registered in $Repository.Worktrees) {
            if ($registered.Branch -eq $branchName -and (-not $WorktreePath -or -not (Test-PathEqual $registered.Path $WorktreePath))) {
                throw "分支仍由其他工作树检出：$($registered.Path)"
            }
        }
    }

    $plan = @{
        Repository = $Repository
        Integration = $integration
        IntegrationCommit = $integrationCommit
        BranchName = $branchName
        BranchCommit = $branchCommit
        Kind = $null
        Target = $null
        PhysicalExists = $false
        Registered = $false
        RegisteredHead = $null
        RegisteredBranch = $null
        RegistrationGitDir = $null
        Evidence = $null
    }

    if ($WorktreePath) {
        $target = Assert-SafeTarget -Target $WorktreePath -Repository $Repository -Roots $AllowedRoot
        $plan.Target = $target
        $plan.PhysicalExists = Test-NativeExists $target
        $registration = @($Repository.Worktrees | Where-Object { Test-PathEqual $_.Path $target }) | Select-Object -First 1
        if ($plan.PhysicalExists) {
            $attributes = Get-NativeAttributes $target
            if (-not ($attributes -band [IO.FileAttributes]::Directory)) { throw '工作树目标不是目录。' }
            if ($registration) {
                $plan.Kind = 'registered-worktree'
                $plan.Registered = $true
                $plan.RegisteredHead = $registration.Head
                $plan.RegisteredBranch = $registration.Branch
                if ($registration.Bare -or $registration.Detached -or -not $registration.Branch -or $registration.Head -notmatch '^[0-9a-f]{40}$') {
                    throw '仅支持有本地分支且 HEAD 明确的已注册工作树。'
                }
                if ($EvidencePath -or $ExpectedHead) { throw '已注册工作树应由 Git 核实，不接受目录证据或 ExpectedHead。' }
                if (-not (Test-Ancestor -StartPath $Repository.Root -Ancestor $registration.Head -Descendant $integrationCommit)) {
                    throw '拒绝清理 HEAD 未合并的工作树。'
                }
                $registeredBranchCommit = Resolve-Commit -StartPath $Repository.Root -Reference $registration.Branch
                if ($registeredBranchCommit -ne $registration.Head) { throw '工作树 HEAD 与注册分支不一致。' }
                if ($branchName -and $branchName -ne $registration.Branch) { throw 'Branch 参数与工作树注册分支不一致。' }
                $gitDirLine = Invoke-GitChecked -StartPath $target -Arguments @('rev-parse', '--path-format=absolute', '--git-dir') | Select-Object -First 1
                $gitDir = Normalize-PathText $gitDirLine
                $worktreeAdminRoot = Join-Path $Repository.CommonDir 'worktrees'
                if (-not (Test-PathEqual ([IO.Path]::GetDirectoryName($gitDir)) $worktreeAdminRoot)) {
                    throw 'worktree 管理目录不是 common git dir/worktrees 的直接子目录。'
                }
                $adminAttributes = Get-NativeAttributes $gitDir
                if ($null -eq $adminAttributes -or -not ($adminAttributes -band [IO.FileAttributes]::Directory) -or ($adminAttributes -band [IO.FileAttributes]::ReparsePoint)) {
                    throw 'worktree 管理目录缺失、不是真实目录或包含根链接，无法可靠注销。'
                }
                $plan.RegistrationGitDir = $gitDir
                $approvedForScan = @($ApprovedIgnoredPath | ForEach-Object { Normalize-RelativePath $_ })
                Assert-WorktreeClean -Path $target -ApprovedIgnored $ApprovedIgnoredPath
                Assert-TreeAccessible -Root $target -SkippedRelativePaths $approvedForScan
                Assert-TreeAccessible -Root $gitDir
            }
            else {
                $plan.Kind = 'orphaned-worktree'
                if (-not $EvidencePath) { throw '已注销但仍存在的目录必须提供 EvidencePath。' }
                $plan.Evidence = Read-Evidence -Path $EvidencePath -ExpectedKind 'orphaned-worktree' -Target $target -Repository $Repository -RequiredHead $ExpectedHead
                $head = Resolve-Commit -StartPath $Repository.Root -Reference $ExpectedHead
                if (-not (Test-Ancestor -StartPath $Repository.Root -Ancestor $head -Descendant $integrationCommit)) {
                    throw '已注销目录的 expectedHead 尚未合并。'
                }
                if ($branchCommit -and $branchCommit -ne $head) { throw '现存分支与已注销目录 expectedHead 不一致。' }
                Assert-EvidenceContent -Evidence $plan.Evidence -Target $target
            }
        }
        elseif ($registration) {
            throw '注册仍存在但物理目录已缺失；为避免误清理其他注册项，请先人工核对。'
        }
        else {
            $plan.Kind = 'absent-worktree'
            # 保留原参数以便同一命令重复执行；目标不存在时没有内容可删除。
        }
    }
    elseif ($TemporaryCopyPath) {
        $target = Assert-SafeTarget -Target $TemporaryCopyPath -Repository $Repository -Roots $AllowedRoot
        $plan.Target = $target
        $plan.Kind = 'temporary-copy'
        $plan.PhysicalExists = Test-NativeExists $target
        if (@($Repository.Worktrees | Where-Object { Test-PathEqual $_.Path $target }).Count -gt 0) {
            throw '注册工作树不得按临时副本清理。'
        }
        if ($plan.PhysicalExists) {
            if (-not $EvidencePath) { throw '临时副本必须提供 EvidencePath。' }
            $plan.Evidence = Read-Evidence -Path $EvidencePath -ExpectedKind 'temporary-copy' -Target $target -Repository $Repository
            Assert-EvidenceContent -Evidence $plan.Evidence -Target $target
        }
    }
    elseif ($EvidencePath -or $ExpectedHead) {
        throw '没有目录目标时不接受 EvidencePath 或 ExpectedHead。'
    }
    return $plan
}

function Get-PlanIdentity {
    param([Parameter(Mandatory = $true)][hashtable]$Plan)
    $evidenceHash = $null
    if ($Plan.Evidence) { $evidenceHash = $Plan.Evidence.Hash }
    return @(
        $Plan.Kind, $Plan.Target, $Plan.PhysicalExists, $Plan.Registered, $Plan.RegisteredHead,
        $Plan.RegisteredBranch, $Plan.RegistrationGitDir, $Plan.BranchName, $Plan.BranchCommit,
        $Plan.IntegrationCommit, $evidenceHash
    ) -join '|'
}

function New-Result {
    param([string]$Mode)
    return [pscustomobject][ordered]@{
        Mode = $Mode
        Success = $true
        PhysicalStatus = 'NotRequested'
        RegistrationStatus = 'NotRequested'
        BranchStatus = 'NotRequested'
        WorktreePath = $script:ResultWorktreePath
        TemporaryCopyPath = $script:ResultTemporaryCopyPath
        Branch = $script:ResultBranch
        Errors = @()
    }
}

function Add-ResultError {
    param([Parameter(Mandatory = $true)][psobject]$Result, [Parameter(Mandatory = $true)][string]$Message)
    $Result.Success = $false
    $Result.Errors = @($Result.Errors) + $Message
}

function Set-ReadyStates {
    param([psobject]$Result, [hashtable]$Plan)
    if ($Plan.Target) {
        $Result.PhysicalStatus = if ($Plan.PhysicalExists) { 'Ready' } else { 'Absent' }
        if ($Plan.Kind -in @('registered-worktree', 'orphaned-worktree', 'absent-worktree')) {
            $Result.RegistrationStatus = if ($Plan.Registered) { 'Ready' } else { 'Absent' }
        }
    }
    if ($Plan.BranchName) { $Result.BranchStatus = if ($Plan.BranchCommit) { 'Ready' } else { 'Absent' } }
}

function Update-FinalStates {
    param([psobject]$Result, [hashtable]$Plan)
    if ($Plan.Target) { $Result.PhysicalStatus = if (Test-NativeExists $Plan.Target) { 'Present' } else { 'Absent' } }
    if ($Plan.Kind -in @('registered-worktree', 'orphaned-worktree', 'absent-worktree')) {
        $refreshed = Get-Worktrees -Repository $Plan.Repository
        $registered = @($refreshed | Where-Object { Test-PathEqual $_.Path $Plan.Target }).Count -gt 0
        $Result.RegistrationStatus = if ($registered) { 'Registered' } else { 'Absent' }
    }
    if ($Plan.BranchName) {
        $branch = Invoke-Git -StartPath $Plan.Repository.Root -Arguments @('show-ref', '--verify', '--quiet', $Plan.BranchName)
        if ($branch.ExitCode -eq 0) { $Result.BranchStatus = 'Present' }
        elseif ($branch.ExitCode -eq 1) { $Result.BranchStatus = 'Absent' }
        else {
            $Result.BranchStatus = 'Unknown'
            Add-ResultError -Result $Result -Message "无法复核分支最终状态：$($branch.Output -join ' ')"
        }
    }
}

$result = New-Result -Mode $(if ($Execute) { 'Execute' } else { 'Precheck' })
try {
    $repository = Resolve-Repository -StartPath $RepositoryPath
    $initialPlan = New-Plan -Repository $repository
    Set-ReadyStates -Result $result -Plan $initialPlan
    if ($Execute) {
        # 执行前从 Git、证据和文件系统重新构造计划，并核对全部固定身份。
        $repository = Resolve-Repository -StartPath $RepositoryPath
        $currentPlan = New-Plan -Repository $repository
        if ((Get-PlanIdentity $initialPlan) -cne (Get-PlanIdentity $currentPlan)) {
            throw '预检后关键条件发生变化，已停止执行。'
        }
        if ($currentPlan.PhysicalExists) {
            try {
                if (Test-NativeExists $currentPlan.Target) {
                    $attributes = Get-NativeAttributes $currentPlan.Target
                    if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw '执行前目标根变为链接。' }
                    [Orienteering.Cleanup.Native]::DeleteTree($currentPlan.Target)
                }
                $result.PhysicalStatus = 'Absent'
            }
            catch {
                Add-ResultError -Result $result -Message $_.Exception.Message
            }
        }
        if ($result.Success -and $currentPlan.Registered) {
            try {
                $latestRegistration = @(Get-Worktrees -Repository $repository | Where-Object { Test-PathEqual $_.Path $currentPlan.Target }) | Select-Object -First 1
                if ($null -eq $latestRegistration -or $latestRegistration.Head -ne $currentPlan.RegisteredHead -or $latestRegistration.Branch -ne $currentPlan.RegisteredBranch) {
                    throw '物理目录删除后 worktree 注册身份发生变化，停止注销。'
                }
                if (Test-NativeExists $currentPlan.Target) { throw '物理目录仍存在，停止注销。' }
                [Orienteering.Cleanup.Native]::DeleteTree($currentPlan.RegistrationGitDir)
            }
            catch {
                Add-ResultError -Result $result -Message $_.Exception.Message
            }
        }
        if ($result.Success -and $currentPlan.BranchCommit) {
            try {
                $latestBranchCommit = Resolve-Commit -StartPath $repository.Root -Reference $currentPlan.BranchName
                $latestIntegration = Resolve-Commit -StartPath $repository.Root -Reference $currentPlan.Integration
                if ($latestBranchCommit -ne $currentPlan.BranchCommit -or $latestIntegration -ne $currentPlan.IntegrationCommit) {
                    throw '删除分支前 commit 身份发生变化。'
                }
                if (-not (Test-Ancestor -StartPath $repository.Root -Ancestor $latestBranchCommit -Descendant $latestIntegration)) {
                    throw '删除分支前祖先校验失败。'
                }
                $stillCheckedOut = @(Get-Worktrees -Repository $repository | Where-Object { $_.Branch -eq $currentPlan.BranchName })
                if ($stillCheckedOut.Count -gt 0) { throw '删除分支前发现其仍被工作树检出。' }
                $shortBranch = $currentPlan.BranchName.Substring('refs/heads/'.Length)
                [void](Invoke-GitChecked -StartPath $repository.MainRoot -Arguments @('branch', '-d', '--', $shortBranch))
            }
            catch {
                Add-ResultError -Result $result -Message $_.Exception.Message
            }
        }
        Update-FinalStates -Result $result -Plan $currentPlan
        if ($result.Success) {
            if ($result.PhysicalStatus -in @('Present', 'Unknown') -or $result.RegistrationStatus -in @('Registered', 'Unknown') -or $result.BranchStatus -in @('Present', 'Unknown')) {
                Add-ResultError -Result $result -Message '执行后复核发现目标仍存在。'
            }
        }
    }
}
catch {
    Write-Debug $_.ScriptStackTrace
    Add-ResultError -Result $result -Message $_.Exception.Message
    if ($Execute) {
        $requestedTarget = $script:ResultWorktreePath
        if (-not $requestedTarget) { $requestedTarget = $script:ResultTemporaryCopyPath }
        if ($requestedTarget) {
            try { $result.PhysicalStatus = if (Test-NativeExists $requestedTarget) { 'Present' } else { 'Absent' } }
            catch { $result.PhysicalStatus = 'Unknown' }
        }
        if ($script:ResultWorktreePath) {
            try {
                $finalRepository = Resolve-Repository -StartPath $RepositoryPath
                $registered = @($finalRepository.Worktrees | Where-Object { Test-PathEqual $_.Path $script:ResultWorktreePath }).Count -gt 0
                $result.RegistrationStatus = if ($registered) { 'Registered' } else { 'Absent' }
            }
            catch { $result.RegistrationStatus = 'Unknown' }
        }
        if ($script:ResultBranch) {
            try {
                $fullBranch = $script:ResultBranch
                if (-not $fullBranch.StartsWith('refs/heads/')) { $fullBranch = 'refs/heads/' + $fullBranch }
                $finalBranch = Invoke-Git -StartPath $RepositoryPath -Arguments @('show-ref', '--verify', '--quiet', $fullBranch)
                if ($finalBranch.ExitCode -eq 0) { $result.BranchStatus = 'Present' }
                elseif ($finalBranch.ExitCode -eq 1) { $result.BranchStatus = 'Absent' }
                else { $result.BranchStatus = 'Unknown' }
            }
            catch { $result.BranchStatus = 'Unknown' }
        }
    }
}

if ($AsJson) { $result | ConvertTo-Json -Depth 6 }
else { $result }
