# AI 语音助手 - 配置导入（在新电脑上运行）
# 由「2-导入配置.bat」调用：把 _数据同步 里的配置、会话、知识库恢复到本机数据目录
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$sync = Join-Path $root '_数据同步'

# ---- 数据目录：AIVOICE_DATA 环境变量优先，其次 %APPDATA%\AIVoice
$data = $env:AIVOICE_DATA
if (-not $data) { $data = Join-Path $env:APPDATA 'AIVoice' }

if (-not (Test-Path (Join-Path $sync 'config.json'))) {
    Write-Host ''
    Write-Host '[x] 本程序文件夹里没有 _数据同步\config.json。' -ForegroundColor Red
    Write-Host '    请先在旧电脑上运行「1-导出配置.bat」并 git push，然后在本机 git pull。'
    exit 1
}

# ---- 程序运行中导入，配置会被服务端覆盖回去：先检测进程 ----
$running = Get-Process | Where-Object { $_.ProcessName -match 'AI语音助手|electron' }
if ($running) {
    Write-Host ''
    Write-Host '[!] 检测到「AI 语音助手」正在运行，请先完全关闭程序再导入。' -ForegroundColor Yellow
    exit 1
}

if (-not (Test-Path $data)) { New-Item -ItemType Directory -Force -Path $data | Out-Null }

# ---- 导入前把现有配置备份一份（带时间戳），方便反悔 ----
$cfg = Join-Path $data 'config.json'
if (Test-Path $cfg) {
    $bak = Join-Path $data ('config.json.导入前备份-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Copy-Item -Force $cfg $bak
    Write-Host "已把原有配置备份为：$(Split-Path -Leaf $bak)"
    Write-Host ''
}

Write-Host "导入来源：$sync"
Write-Host "恢复到  ：$data"
Write-Host ''
Write-Host '正在复制……'

Copy-Item -Force (Join-Path $sync 'config.json') $data
Copy-Item -Force (Join-Path $sync 'sessions.db*') $data -ErrorAction SilentlyContinue
Copy-Item -Force (Join-Path $sync 'kb.db*') $data -ErrorAction SilentlyContinue
foreach ($d in 'mcp_files', 'webview') {
    $src = Join-Path $sync $d
    if (Test-Path $src) {
        robocopy $src (Join-Path $data $d) /E /NFL /NDL /NJH /NJS | Out-Null
        if ($LASTEXITCODE -ge 8) { Write-Host "[x] 复制 $d 失败。" -ForegroundColor Red; exit 1 }
    }
}

Write-Host ''
Write-Host '============================ 导入完成 ============================' -ForegroundColor Green
Write-Host '已恢复：config.json（API key、模型、口令）、sessions.db（会话）、'
Write-Host '        kb.db（知识库）等。HTTPS 证书不用管，启动后会按本机'
Write-Host '        IP 自动重新生成。'
Write-Host '=================================================================='
Write-Host ''
Write-Host '提醒：'
Write-Host ' 1. 手机端不用重新配对，口令在 config.json 里，没变。'
Write-Host ' 2. 若 MCP 的 files 工具报错，去设置里把路径改成本机路径'
Write-Host '    （旧配置里写的是旧电脑的 C:\Users\GT029604\...）。'
if (Test-Path (Join-Path $root 'config.json')) {
    Write-Host ' 3. 检测到本文件夹的 config.json（源码模式的数据就在本文件夹）：'
    Write-Host '    若你用「电脑端.bat」启动，读的就是本文件夹的 config.json，'
    Write-Host '    需要的话把 _数据同步\config.json 手动覆盖过来。'
}
