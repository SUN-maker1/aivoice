# AI 语音助手 - 配置导出（在配好的电脑上运行）
# 由「1-导出配置.bat」调用：把数据目录的核心文件复制到程序文件夹的 _数据同步
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$sync = Join-Path $root '_数据同步'

# ---- 数据目录：AIVOICE_DATA 环境变量优先，其次 %APPDATA%\AIVoice，
# ---- 两者都没有 config.json 时退回 ios 文件夹（源码模式的数据在那）
$data = $env:AIVOICE_DATA
if (-not $data) { $data = Join-Path $env:APPDATA 'AIVoice' }
if (-not (Test-Path (Join-Path $data 'config.json')) -and
    (Test-Path (Join-Path $root 'config.json'))) {
    $data = $root
}

if (-not (Test-Path (Join-Path $data 'config.json'))) {
    Write-Host ''
    Write-Host '[x] 没找到任何 config.json，看过了：' -ForegroundColor Red
    Write-Host "    1. $env:APPDATA\AIVoice"
    if ($env:AIVOICE_DATA) { Write-Host "    2. AIVOICE_DATA=$($env:AIVOICE_DATA)" }
    Write-Host "    3. $root（本文件夹，源码模式的数据目录）"
    Write-Host '    这台电脑上还没有配置可导出。'
    exit 1
}

# ---- 程序运行中导出，数据库可能拷到写一半的状态：先检测进程 ----
$running = Get-Process | Where-Object { $_.ProcessName -match 'AI语音助手|electron' }
if ($running) {
    Write-Host ''
    Write-Host '[!] 检测到「AI 语音助手」正在运行，请先关闭程序窗口再导出，' -ForegroundColor Yellow
    Write-Host '    否则 sessions.db / kb.db 可能拷到写一半的状态。'
    exit 1
}

New-Item -ItemType Directory -Force -Path $sync | Out-Null

Write-Host "数据来源：$data"
Write-Host "导出到  ：$sync"
Write-Host ''
Write-Host '正在复制……'

Copy-Item -Force (Join-Path $data 'config.json') $sync
Copy-Item -Force (Join-Path $data 'sessions.db*') $sync -ErrorAction SilentlyContinue
Copy-Item -Force (Join-Path $data 'kb.db*') $sync -ErrorAction SilentlyContinue
foreach ($d in 'mcp_files', 'webview') {
    $src = Join-Path $data $d
    if (Test-Path $src) {
        robocopy $src (Join-Path $sync $d) /E /NFL /NDL /NJH /NJS | Out-Null
        if ($LASTEXITCODE -ge 8) { Write-Host "[x] 复制 $d 失败。" -ForegroundColor Red; exit 1 }
    }
}

Write-Host ''
Write-Host '============================ 导出完成 ============================' -ForegroundColor Green
Get-ChildItem $sync | ForEach-Object {
    if ($_.PSIsContainer) { Write-Host ("    " + $_.Name + "\") }
    else { Write-Host ("    {0}  ({1:N0} 字节)" -f $_.Name, $_.Length) }
}
Write-Host '=================================================================='
Write-Host ''
Write-Host '下一步：在 ios 文件夹里 git add + commit + push；'
Write-Host '另一台电脑 git pull 后，双击「2-导入配置.bat」即可恢复全部配置、会话和知识库。'
Write-Host ''
Write-Host '提醒：'
Write-Host ' - _数据同步 会随 git 推送：仓库务必保持私有，别推到公开仓库、别发给陌生人；'
Write-Host ' - 开发阶段结束后，删掉两个 bat、两个 ps1 和 _数据同步 文件夹。'
