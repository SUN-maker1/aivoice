# SCODE 源码环境一键安装：准备 Node 22、安装四端依赖、构建后端与双前端
[CmdletBinding()]
param([switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$OutputEncoding = [Text.Encoding]::UTF8
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = $PSScriptRoot
$nodeVer = '22.22.2'
$nodeDir = Join-Path $root 'ios\tools\node'

$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$env:npm_config_registry = 'https://registry.npmmirror.com'
$env:npm_config_replace_registry_host = 'always'
$env:npm_config_disturl = 'https://npmmirror.com/mirrors/node/'

function Invoke-Native {
  param([string]$Label, [string]$Cwd, [string]$Exe, [string[]]$Arguments, [switch]$AllowFail)
  Write-Host ''
  Write-Host "==> $Label" -ForegroundColor Cyan
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    Push-Location $Cwd
    try {
      & $Exe @Arguments 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { Write-Host ("  " + $_.Exception.Message) } else { Write-Host ("  " + $_) } }
      $code = $LASTEXITCODE
    } finally { Pop-Location }
  } finally { $ErrorActionPreference = $prev }
  if ($code -ne 0 -and -not $AllowFail) { throw "$Label 失败（退出码 $code）" }
  return $code
}

function Get-NodeMajor([string]$Exe) {
  try { return [int](& $Exe -p 'process.versions.node.split(".")[0]').Trim() } catch { return 0 }
}

$chosenNode = $null
if (Test-Path (Join-Path $nodeDir 'node.exe')) {
  $cand = Join-Path $nodeDir 'node.exe'
  if ((Get-NodeMajor $cand) -ge 22) { $chosenNode = $cand }
}
if (-not $chosenNode) {
  $sysNode = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($sysNode -and (Get-NodeMajor $sysNode.Source) -ge 22) { $chosenNode = $sysNode.Source }
}

if (-not $chosenNode) {
  Write-Host "未找到 Node 22+，正在从 npmmirror 下载便携版 Node $nodeVer（无需管理员权限）……"
  $toolsDir = Join-Path $root 'ios\tools'
  New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
  $zip = Join-Path $env:TEMP "aivoice-node-$nodeVer-win-x64.zip"
  $expand = Join-Path $env:TEMP ("aivoice-node-extract-" + [guid]::NewGuid().ToString('N'))
  Invoke-WebRequest -Uri "https://registry.npmmirror.com/-/binary/node/v$nodeVer/node-v$nodeVer-win-x64.zip" -OutFile $zip -UseBasicParsing -TimeoutSec 600
  Expand-Archive -Path $zip -DestinationPath $expand -Force
  $srcDir = Join-Path $expand "node-v$nodeVer-win-x64"
  if (-not (Test-Path (Join-Path $srcDir 'node.exe'))) { throw '便携 Node 解压后未找到 node.exe' }
  if (Test-Path $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force }
  Move-Item -LiteralPath $srcDir -Destination $nodeDir
  Remove-Item -LiteralPath $expand -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
  $chosenNode = Join-Path $nodeDir 'node.exe'
}

$portableDir = Split-Path $chosenNode -Parent
$env:PATH = "$portableDir;$env:PATH"
$npm = Join-Path $portableDir 'npm.cmd'
if (-not (Test-Path $npm)) { $npm = 'npm.cmd' }
Write-Host ("Node 版本：" + (& $chosenNode -v) + "，npm 目录：" + $portableDir)

foreach ($dir in @('server', 'desktop', 'ios\web', 'electron')) {
  $cwd = Join-Path $root $dir
  $ciCode = Invoke-Native "安装依赖 $dir（npm ci）" $cwd $npm @('ci', '--no-audit', '--no-fund') -AllowFail
  if ($ciCode -ne 0) {
    Write-Host "npm ci 未通过（可能是 lock 与 package.json 有差异），改用 npm install 重试 $dir……" -ForegroundColor Yellow
    Invoke-Native "安装依赖 $dir（npm install）" $cwd $npm @('install', '--no-audit', '--no-fund') | Out-Null
  }
}

if (-not $SkipBuild) {
  Invoke-Native '构建 TS 后端 server' (Join-Path $root 'server') $npm @('run', 'build') | Out-Null
  Invoke-Native '构建电脑端前端 desktop' (Join-Path $root 'desktop') $npm @('run', 'build') | Out-Null
  Invoke-Native '构建手机端前端 ios/web' (Join-Path $root 'ios\web') $npm @('run', 'build') | Out-Null
}

Write-Host ''
Write-Host '================ 源码环境准备完成 ================' -ForegroundColor Green
Write-Host '浏览器运行电脑端（端口 8080）：双击 电脑端.bat'
Write-Host '原生 Electron 窗口调试：      双击 桌面调试.bat'
Write-Host '正式打包安装版（不发版）：    双击 打包预览.bat'
Write-Host '正式发布并上传：              双击 3-发布新版.bat（需 gitee-token.txt 或 GITEE_TOKEN）'
