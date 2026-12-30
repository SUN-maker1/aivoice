# SCODE 一键发版：
# 版本号 +1 → 质量检查 → 构建 server/desktop/ios-web → NSIS → GitHub 源码与 tag
# → Gitee 安装包分卷 + 一键下载合并 BAT + latest.yml（全部核验通过）→ update/latest.json 指针
# 常用：双击 3-发布新版.bat；或 powershell -File release.ps1 -Ver 1.2.53 / -DevPack / -AlsoGitHub / -Resume
[CmdletBinding()]
param(
  [string]$Ver = "",
  [switch]$DevPack,
  [switch]$AlsoGitHub,
  [switch]$SkipChecks,
  [switch]$Resume
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$OutputEncoding = [Text.Encoding]::UTF8
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = $PSScriptRoot
$electronDir = Join-Path $root 'electron'
$electronPkgPath = Join-Path $electronDir 'package.json'
$gCfg = Get-Content (Join-Path $electronDir 'release-config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$gOwner = [string]$gCfg.giteeOwner
$gRepo = [string]$gCfg.giteeRepo
$gApi = "https://gitee.com/api/v5/repos/$gOwner/$gRepo"

$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$nodeDir = Join-Path $root 'ios\tools\node'
if (Test-Path (Join-Path $nodeDir 'node.exe')) { $env:PATH = "$nodeDir;$env:PATH" }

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

function Get-GitOutput([string[]]$Arguments) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & git -C $root @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  if ($code -ne 0) { throw "git $($Arguments -join ' ') 失败：$($out | Out-String)" }
  return ($out | Out-String).Trim()
}

function Invoke-Git([string[]]$Arguments, [string]$Label) {
  $code = Invoke-Native -Label $Label -Cwd $root -Exe 'git' -Arguments (@('-C', $root) + $Arguments) -AllowFail
  if ($code -ne 0) { throw "$Label 失败（git 退出码 $code）" }
}

function Get-PkgVersion {
  $raw = [IO.File]::ReadAllText($electronPkgPath)
  $m = [regex]::Match($raw, '"version"\s*:\s*"([^"]+)"')
  if (-not $m.Success) { throw 'electron/package.json 里找不到 version 字段' }
  return $m.Groups[1].Value
}

function Set-PkgVersion([string]$NewVer) {
  $raw = [IO.File]::ReadAllText($electronPkgPath)
  $cur = Get-PkgVersion
  $next = $raw -replace ('"version"\s*:\s*"' + [regex]::Escape($cur) + '"'), ('"version": "' + $NewVer + '"')
  [IO.File]::WriteAllText($electronPkgPath, $next, (New-Object System.Text.UTF8Encoding($false)))
}

function Get-Sha512Base64([string]$Path) {
  $hex = (Get-FileHash -Algorithm SHA512 -LiteralPath $Path).Hash
  $bytes = New-Object byte[] ($hex.Length / 2)
  for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16) }
  return [Convert]::ToBase64String($bytes)
}

function Get-GiteeToken {
  $tok = [string]$env:GITEE_TOKEN
  $tokFile = Join-Path $root 'gitee-token.txt'
  if (-not $tok -and (Test-Path -LiteralPath $tokFile)) { $tok = [IO.File]::ReadAllText($tokFile).Trim() }
  if (-not $tok) { throw '缺少 Gitee 令牌：请设置环境变量 GITEE_TOKEN，或在项目根目录放 gitee-token.txt（勾选 projects 权限）' }
  return $tok
}

$branch = Get-GitOutput @('rev-parse', '--abbrev-ref', 'HEAD')
if ($branch -ne 'main') { throw "当前分支是 $branch，请切到 main 再发版" }
$originUrl = Get-GitOutput @('remote', 'get-url', 'origin')
if (-not $originUrl) { throw '没有配置 origin 远程仓库（GitHub 源码仓）' }
Get-GitOutput @('ls-remote', 'origin', 'refs/heads/main') | Out-Null

$curVer = Get-PkgVersion
if ($DevPack) {
  $Ver = $curVer
  $outDir = "dist-electron-dev-$Ver"
  Write-Host "[本地打包预览] 版本 $Ver 保持不变，不提交 git、不发 Release。"
} elseif ($Resume) {
  if (-not $Ver) { $Ver = $curVer }
  $outDir = "dist-electron-v$Ver"
  Write-Host "[续传恢复模式] 跳过改版本号、构建与 git 提交，直接核验并发布 $outDir 到 Gitee。"
} else {
  if (-not $Ver) {
    $p = $curVer.Split('.')
    $Ver = "$($p[0]).$($p[1]).$([int]$p[2] + 1)"
  }
  if ($Ver -notmatch '^\d+\.\d+\.\d+$') { throw "版本号格式不正确：$Ver（应为 x.y.z）" }
  $outDir = "dist-electron-v$Ver"
  Get-GitOutput @('fetch', 'origin', 'main', '--quiet') | Out-Null
  $behind = Get-GitOutput @('rev-list', '--count', 'HEAD..origin/main')
  if ([int]$behind -gt 0) { throw "origin/main 有 $behind 个本地尚未合并的提交，请先 git pull 合并后再发版" }
  $remoteTag = Get-GitOutput @('ls-remote', '--tags', 'origin', "refs/tags/v$Ver")
  if ($remoteTag) { throw "GitHub 已存在标签 v$Ver，请换一个版本号（或用 -Resume -Ver $Ver 续传已打包目录）" }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & git -C $root rev-parse -q --verify "refs/tags/v$Ver" 2>&1 | Out-Null
  $localTagExists = ($LASTEXITCODE -eq 0)
  $ErrorActionPreference = $prev
  if ($localTagExists) { throw "本地已存在标签 v$Ver，请换版本号或先清理旧标签" }
}

$gTok = ''
$gDefaultBranch = 'master'
if (-not $DevPack) {
  $gTok = Get-GiteeToken
  Write-Host '正在预检 Gitee 令牌与仓库权限……'
  try {
    $null = Invoke-RestMethod -Method Get -Uri "https://gitee.com/api/v5/user?access_token=$gTok" -TimeoutSec 30
    $gRepoInfo = Invoke-RestMethod -Method Get -Uri "${gApi}?access_token=$gTok" -TimeoutSec 30
    if ($gRepoInfo.default_branch) { $gDefaultBranch = [string]$gRepoInfo.default_branch }
  } catch {
    throw "Gitee 令牌无效、已过期或无法访问 $gOwner/$gRepo：$($_.Exception.Message)"
  }
}

$npm = 'npm.cmd'
if (-not $DevPack -and -not $Resume) {
  Set-PkgVersion $Ver
  Write-Host "版本号：$curVer -> $Ver"
}

if (-not $Resume) {
  if (-not $SkipChecks) {
    Invoke-Native '检查 server TypeScript 类型' (Join-Path $root 'server') $npm @('run', 'typecheck') | Out-Null
    Invoke-Native '运行 desktop 单元测试' (Join-Path $root 'desktop') $npm @('test') | Out-Null
    Invoke-Native '运行手机端单元测试' (Join-Path $root 'ios\web') $npm @('test') | Out-Null
  }
  Invoke-Native '构建 TS 后端 server（server.cjs + cli.cjs）' (Join-Path $root 'server') $npm @('run', 'build') | Out-Null
  Invoke-Native '构建电脑端前端 desktop' (Join-Path $root 'desktop') $npm @('run', 'build') | Out-Null
  Invoke-Native '构建手机端前端 ios/web' (Join-Path $root 'ios\web') $npm @('run', 'build') | Out-Null

  Write-Host ''
  Write-Host "==> 打包 Electron NSIS 安装包（输出 $outDir）……" -ForegroundColor Cyan
  $builder = Join-Path $electronDir 'node_modules\.bin\electron-builder.cmd'
  if (-not (Test-Path -LiteralPath $builder)) { throw '未找到 electron-builder，请先运行 源码环境安装.bat 安装依赖' }
  Invoke-Native 'electron-builder --win nsis' $electronDir $builder @('--win', "--config.directories.output=../$outDir") | Out-Null
}

$dist = Join-Path $root $outDir
$exeName = "AIVoice-Setup-$Ver.exe"
$exePath = Join-Path $dist $exeName
$ymlPath = Join-Path $dist 'latest.yml'
$blockmapPath = Join-Path $dist "$exeName.blockmap"
foreach ($f in @($exePath, $ymlPath, $blockmapPath)) {
  if (-not (Test-Path -LiteralPath $f)) { throw "打包产物缺失：$f" }
}
$shaB64 = Get-Sha512Base64 $exePath
$ymlText = [IO.File]::ReadAllText($ymlPath)
if (-not $ymlText.Contains("version: $Ver")) { throw "latest.yml 的 version 不是 $Ver，请检查打包输出目录" }
if (-not $ymlText.Contains($shaB64)) { throw 'latest.yml 中的 SHA512 与实际安装包不一致，终止发版' }
Write-Host ("安装包校验通过：{0:N1} MB，SHA512={1}" -f ((Get-Item -LiteralPath $exePath).Length / 1MB), $shaB64.Substring(0, 16) + '…')

if ($DevPack) {
  Write-Host ''
  Write-Host '================= 本地打包完成（未提交、未发版） =================' -ForegroundColor Green
  Write-Host "免安装直接运行：$dist\win-unpacked\SCODE.exe"
  Write-Host "安装包文件：    $exePath"
  exit 0
}

function Ensure-SourceTag([string]$TagName) {
  $remote = Get-GitOutput @('ls-remote', '--tags', 'origin', "refs/tags/$TagName")
  if ($remote) { Write-Host "  GitHub 远端标签 $TagName 已存在"; return }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & git -C $root rev-parse -q --verify "refs/tags/$TagName" 2>&1 | Out-Null
  $localExists = ($LASTEXITCODE -eq 0)
  $ErrorActionPreference = $prev
  if (-not $localExists) { Invoke-Git @('tag', '-a', $TagName, '-m', $TagName) "创建标签 $TagName" }
  Invoke-Git @('push', 'origin', "refs/tags/$TagName") "推送 GitHub 源码标签 $TagName"
}

if (-not $Resume) {
  # 全量暂存（gitignore 自动排除本机数据/密钥/验证产物）：新目录、根目录新脚本、新模块都不会因固定清单漏传
  Invoke-Git @('add', '-A') '全量暂存项目源码与构建产物（自动包含所有新增文件）'
  $excludeLocalRe = '(^|/)(gitee-token\.txt|config\.json|sessions\.db|kb\.db|workbuddy_relay_secret\.json)$|(^|/)certs/|^ios/ws_backups/|^ios/_数据同步/|^server/dist/|(^|/)_tmp_[^/]+$'
  $preStaged = @((Get-GitOutput @('diff', '--cached', '--name-only', '--diff-filter=ACMR')) -split "`n" | Where-Object { $_ })
  $toUnstage = @($preStaged | Where-Object { $_ -match $excludeLocalRe })
  for ($u = 0; $u -lt $toUnstage.Count; $u += 50) {
    $uEnd = [Math]::Min($u + 49, $toUnstage.Count - 1)
    Invoke-Git (@('reset', '-q', 'HEAD', '--') + $toUnstage[$u..$uEnd]) '取消暂存用户数据/本机备份/临时调试文件'
  }
  $staged = @((Get-GitOutput @('diff', '--cached', '--name-only', '--diff-filter=ACMR')) -split "`n" | Where-Object { $_ })
  $bad = @($staged | Where-Object {
    $_ -eq 'gitee-token.txt' -or
    $_ -eq 'workbuddy_relay_secret.json' -or
    $_ -match '(^|/)(config\.json|sessions\.db|kb\.db)$' -or
    $_ -match '(^|/)certs/' -or
    $_.StartsWith('ios/ws_backups/') -or
    $_.StartsWith('ios/_数据同步/')
  })
  if ($bad.Count -gt 0) { throw "安全拦截：暂存区包含用户数据/密钥文件，已中止：$($bad -join ', ')" }

  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & git -C $root diff --cached --quiet 2>&1 | Out-Null
  $hasStaged = ($LASTEXITCODE -ne 0)
  $ErrorActionPreference = $prev
  if ($hasStaged) { Invoke-Git @('commit', '-m', "发版 v$Ver") "提交 v$Ver 源码" }
  Invoke-Git @('push', 'origin', 'main') '推送源码到 GitHub（origin main）'
  Ensure-SourceTag "v$Ver"
} else {
  Ensure-SourceTag "v$Ver"
}

$notesFile = Join-Path $root 'update\notes.md'
if (Test-Path -LiteralPath $notesFile) {
  $notesText = [IO.File]::ReadAllText($notesFile, [System.Text.Encoding]::UTF8)
} else {
  $notesText = "## AI 语音助手 v$Ver`n`n- 本次版本优化与问题修复（详见提交记录）"
}
$dlBase = "https://gitee.com/$gOwner/$gRepo/releases/download/v$Ver"
$mergeBatName = "Download-Full-EXE-$Ver.bat"
$guide = @"

### 新电脑安装（三选一，无需安装 Node 或 Python）

1. **直接下载安装包**（本页有 `AIVoice-Setup-$Ver.exe` 附件时最简单）：[点击下载安装包]($dlBase/$exeName)
2. **一键下载安装脚本（推荐兜底）**：[下载 $mergeBatName]($dlBase/$mergeBatName) 后双击。它会自动从 Gitee 拉齐全部 8MB 分卷、合并、校验 SHA512 并启动安装向导。
3. 应用内自动更新：已安装旧版的电脑会在启动后自动检测本版本。

> Windows 若提示「已保护你的电脑」，点「更多信息」→「仍要运行」。首次打开在「设置」里填写模型运营商与 API Key。
> 注意：列表里的 `v$Ver.zip` / `v$Ver.tar.gz` 是 Gitee 自动生成的**源码压缩包**，装机请下载上面的 `.exe` 或一键安装脚本，不要下源码包。
"@
$releaseBody = $notesText + "`n" + $guide

Add-Type -AssemblyName System.Net.Http
$httpClient = New-Object System.Net.Http.HttpClient
$httpClient.Timeout = [TimeSpan]::FromMinutes(30)
try {
  $httpClient.DefaultRequestHeaders.UserAgent.ParseAdd('aivoice-release/1.0')

  function Get-AttachList {
    $list = Invoke-RestMethod -Method Get -Uri "$gApi/releases/$script:gRid/attach_files?per_page=100&access_token=$gTok" -TimeoutSec 60
    return @($list)
  }

  function Upload-GiteeAttachment([string]$LocalPath) {
    $name = [IO.Path]::GetFileName($LocalPath)
    $len = [int64](Get-Item -LiteralPath $LocalPath).Length
    $existing = @($script:existingAttachments | Where-Object { $_.name -eq $name } | Select-Object -First 1)
    if ($existing.Count -gt 0) {
      if ([int64]$existing[0].size -eq $len) {
        Write-Host "  已存在同名同大小附件，跳过：$name"
        return
      }
      Write-Host "  同名旧附件大小不同，先删除旧附件再传：$name" -ForegroundColor Yellow
      $null = Invoke-RestMethod -Method Delete -Uri "$gApi/releases/$script:gRid/attach_files/$($existing[0].id)?access_token=$gTok" -TimeoutSec 60
    }

    $uri = "$gApi/releases/$script:gRid/attach_files?access_token=$gTok"
    $lastErr = ''
    for ($attempt = 1; $attempt -le 3; $attempt++) {
      $content = New-Object System.Net.Http.MultipartFormDataContent
      try {
        $fileBytes = [IO.File]::ReadAllBytes($LocalPath)
        $bc = New-Object System.Net.Http.ByteArrayContent(,$fileBytes)
        $cd = New-Object System.Net.Http.Headers.ContentDispositionHeaderValue('form-data')
        $cd.Name = '"file"'
        $cd.FileName = '"' + $name + '"'
        $bc.Headers.ContentDisposition = $cd
        $bc.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse('application/octet-stream')
        $content.Add($bc)
        $resp = $httpClient.PostAsync($uri, $content).GetAwaiter().GetResult()
        $txt = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        if ($resp.IsSuccessStatusCode) {
          $obj = $txt | ConvertFrom-Json
          $script:existingAttachments = @($script:existingAttachments | Where-Object { $_.name -ne $name }) + @($obj)
          Write-Host "  ✓ 上传成功 $name（$([Math]::Round($len / 1MB, 1)) MB）"
          return
        }
        $lastErr = "HTTP $([int]$resp.StatusCode) $txt"
      } catch {
        $lastErr = $_.Exception.Message
      } finally {
        $content.Dispose()
      }
      Write-Host "  [!] $name 第 $attempt 次上传失败：$lastErr" -ForegroundColor Yellow
      Start-Sleep -Seconds (3 * $attempt)
    }
    throw "上传附件 $name 连续 3 次失败：$lastErr"
  }

  $gDefaultBranch = 'master'
  $gRepoNow = Invoke-RestMethod -Method Get -Uri "${gApi}?access_token=$gTok" -TimeoutSec 30
  if ($gRepoNow.default_branch) { $gDefaultBranch = [string]$gRepoNow.default_branch }
  if ($gDefaultBranch -ne 'master') {
    Write-Host "[!] Gitee 默认分支是 $gDefaultBranch，但客户端指针读取固定用 master 分支。" -ForegroundColor Yellow
  }

  Write-Host ''
  Write-Host "[1/4] 创建或获取 Gitee Release v$Ver……"
  $gCreateBody = @{
    access_token = $gTok
    tag_name = "v$Ver"
    target_commitish = $gDefaultBranch
    name = "AI语音助手 v$Ver"
    body = $releaseBody
    prerelease = $false
  } | ConvertTo-Json
  $gRel = $null
  try {
    $gRel = Invoke-RestMethod -Method Post -Uri "$gApi/releases" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($gCreateBody)) -TimeoutSec 60
  } catch {
    $gList = @(Invoke-RestMethod -Method Get -Uri "$gApi/releases?per_page=50&access_token=$gTok" -TimeoutSec 60)
    $gRel = $gList | Where-Object { $_.tag_name -eq "v$Ver" } | Select-Object -First 1
    if (-not $gRel) { throw "创建 Gitee Release v$Ver 失败：$($_.Exception.Message)" }
  }
  $script:gRid = $gRel.id
  $script:existingAttachments = @(Get-AttachList)
  Write-Host "  Gitee Release ID：$script:gRid"

  try {
    $patchPayload = @{ access_token = $gTok; tag_name = "v$Ver"; name = "AI语音助手 v$Ver"; body = $releaseBody; target_commitish = $gDefaultBranch } | ConvertTo-Json
    $patchReq = New-Object System.Net.Http.HttpRequestMessage((New-Object System.Net.Http.HttpMethod('PATCH')), "$gApi/releases/$script:gRid")
    try {
      $patchReq.Content = New-Object System.Net.Http.StringContent($patchPayload, [Text.Encoding]::UTF8, 'application/json')
      $patchResp = $httpClient.SendAsync($patchReq).GetAwaiter().GetResult()
      if (-not $patchResp.IsSuccessStatusCode) { Write-Host "  [!] Release 说明文字更新未成功（不影响附件），HTTP $([int]$patchResp.StatusCode)" -ForegroundColor Yellow }
    } finally { $patchReq.Dispose() }
  } catch { Write-Host "  [!] Release 说明文字更新异常（不影响附件）：$($_.Exception.Message)" -ForegroundColor Yellow }

  Write-Host "[2/4] 切分 8MB 分卷并生成一键下载合并脚本……"
  Get-ChildItem -LiteralPath $dist -Filter "$exeName.part*" -ErrorAction SilentlyContinue | Remove-Item -Force
  $partSize = 8 * 1024 * 1024
  $exeBytes = [IO.File]::ReadAllBytes($exePath)
  $partCount = [int][Math]::Ceiling($exeBytes.Length / $partSize)
  if ($partCount -lt 1 -or $partCount -gt 99) { throw "分卷数量异常：$partCount" }
  $partPaths = @()
  for ($i = 0; $i -lt $partCount; $i++) {
    $s = $i * $partSize
    $len = [int][Math]::Min($partSize, $exeBytes.Length - $s)
    $partName = "$exeName.part{0:d2}" -f $i
    $partPath = Join-Path $dist $partName
    $buf = New-Object byte[] $len
    [Array]::Copy($exeBytes, $s, $buf, 0, $len)
    [IO.File]::WriteAllBytes($partPath, $buf)
    $partPaths += $partPath
  }

  $exeFullSize = $exeBytes.Length
  $exeShaHex = (Get-FileHash -Algorithm SHA512 -LiteralPath $exePath).Hash.ToLowerInvariant()
  $mergeTpl = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ver = '__VER__'
$exe = "AIVoice-Setup-$ver.exe"
$size = [int64]__SIZE__
$sha = '__SHA__'
$partCount = __PARTS__
$partSize = 8388608
$base = "https://gitee.com/__OWNER__/__REPO__/releases/download/v$ver/"
$work = Join-Path $env:TEMP ("aivoice-installer-" + $ver)
New-Item -ItemType Directory -Force -Path $work | Out-Null
Write-Host "============================================================"
Write-Host " SCODE / AI Voice v$ver installer downloader"
Write-Host "============================================================"
$paths = @()
for ($i = 0; $i -lt $partCount; $i++) {
  $name = $exe + '.part' + $i.ToString('00')
  $p = Join-Path $work $name
  $paths += $p
  $expected = [Math]::Min($partSize, $size - [int64]$i * $partSize)
  if ((Test-Path -LiteralPath $p) -and ((Get-Item -LiteralPath $p).Length -eq $expected)) {
    Write-Host "  [$($i+1)/$partCount] $name already downloaded"
    continue
  }
  Write-Host "  [$($i+1)/$partCount] Downloading $name ..."
  Invoke-WebRequest -Uri ($base + $name) -OutFile $p -UseBasicParsing -TimeoutSec 1800
  if ((Get-Item -LiteralPath $p).Length -ne $expected) { throw "Part size mismatch: $name" }
}
Write-Host "Merging into $exe ..."
$out = Join-Path $work $exe
$dst = [IO.File]::Create($out)
try {
  foreach ($p in $paths) {
    $src = [IO.File]::OpenRead($p)
    try { $src.CopyTo($dst) } finally { $src.Dispose() }
  }
} finally { $dst.Dispose() }
if ((Get-Item -LiteralPath $out).Length -ne $size) { throw 'Merged size mismatch' }
Write-Host "Verifying SHA512 ..."
$got = (Get-FileHash -Algorithm SHA512 -LiteralPath $out).Hash.ToLowerInvariant()
if ($got -ne $sha) { throw 'SHA512 verification failed' }
foreach ($p in $paths) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
Write-Host "Verified OK. Starting installer: $out" -ForegroundColor Green
Start-Process -FilePath $out
'@
  $mergePs = $mergeTpl.Replace('__VER__', $Ver).Replace('__SIZE__', [string]$exeFullSize).Replace('__SHA__', $exeShaHex).Replace('__PARTS__', [string]$partCount).Replace('__OWNER__', $gOwner).Replace('__REPO__', $gRepo)
  $mergeB64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($mergePs))
  $mergeBatPath = Join-Path $dist $mergeBatName
  [IO.File]::WriteAllText($mergeBatPath, "@echo off`r`nchcp 65001 >nul`r`npowershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $mergeB64`r`nif errorlevel 1 pause`r`n", (New-Object System.Text.UTF8Encoding($false)))

  Write-Host "[3/4] 上传并逐个核验 Gitee 附件……"
  Upload-GiteeAttachment $ymlPath
  foreach ($pp in $partPaths) { Upload-GiteeAttachment $pp }
  Upload-GiteeAttachment $mergeBatPath

  $wholeLimit = 100 * 1024 * 1024
  if ($exeFullSize -lt $wholeLimit) {
    try { Upload-GiteeAttachment $exePath } catch {
      Write-Host "  [!] 整包上传失败（分卷与一键安装脚本已传，不影响装机和自动更新）：$($_.Exception.Message)" -ForegroundColor Yellow
    }
  } else {
    Write-Host ("  整包 {0:N1} MB 超过 100MiB，跳过整包附件，使用一键安装脚本。" -f ($exeFullSize / 1MB)) -ForegroundColor Yellow
  }

  $finalAttachments = @(Get-AttachList)
  $required = @(@($ymlPath, $mergeBatPath) + $partPaths)
  $missing = @()
  foreach ($req in $required) {
    $rn = [IO.Path]::GetFileName($req)
    $rl = [int64](Get-Item -LiteralPath $req).Length
    $hit = @($finalAttachments | Where-Object { $_.name -eq $rn -and [int64]$_.size -eq $rl } | Select-Object -First 1)
    if ($hit.Count -eq 0) { $missing += $rn }
  }
  if ($missing.Count -gt 0) {
    throw "Gitee 附件核验未通过，绝不更新版本指针（缺失或大小不符）：$($missing -join ', ')"
  }
  Write-Host "  必需附件全部在线核验通过（latest.yml + $partCount 个分卷 + 一键安装脚本）。"

  Write-Host "[4/4] 更新 update/latest.json 版本指针并读回验证……"
  $now = [DateTime]::UtcNow
  $ptrContent = @{ version = $Ver; tag = "v$Ver"; updated = $now.ToString('yyyy-MM-ddTHH:mm:ssZ'); date = $now.ToString('yyyy-MM-dd'); notes = $releaseBody } | ConvertTo-Json -Compress
  $ptrB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($ptrContent))
  $ptrApi = "$gApi/contents/update/latest.json"
  $ptrSha = $null
  try {
    $curPtr = Invoke-RestMethod -Method Get -Uri "${ptrApi}?ref=$gDefaultBranch&access_token=$gTok&_t=$($now.Ticks)" -TimeoutSec 30
    if ($curPtr.sha) { $ptrSha = [string]$curPtr.sha }
  } catch {}

  $ptrOk = $false
  $ptrErr = ''
  for ($try = 1; $try -le 3 -and -not $ptrOk; $try++) {
    $payload = @{ access_token = $gTok; branch = $gDefaultBranch; content = $ptrB64; message = "update: 版本指针 v$Ver" }
    if ($ptrSha) { $payload.sha = $ptrSha }
    try {
      $method = if ($ptrSha) { 'PUT' } else { 'POST' }
      Invoke-RestMethod -Method $method -Uri $ptrApi -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress))) -TimeoutSec 60 | Out-Null
      $verifyPtr = Invoke-RestMethod -Method Get -Uri "${ptrApi}?ref=$gDefaultBranch&access_token=$gTok&_t=$([DateTime]::UtcNow.Ticks)" -TimeoutSec 30
      $decoded = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(([string]$verifyPtr.content -replace '\s', ''))) | ConvertFrom-Json
      if ([string]$decoded.version -eq $Ver) { $ptrOk = $true } else { $ptrErr = "读回版本为 $($decoded.version)，预期 $Ver" }
    } catch {
      $ptrErr = $_.Exception.Message
      try {
        $freshPtr = Invoke-RestMethod -Method Get -Uri "${ptrApi}?ref=$gDefaultBranch&access_token=$gTok&_t=$([DateTime]::UtcNow.Ticks)" -TimeoutSec 30
        if ($freshPtr.sha) { $ptrSha = [string]$freshPtr.sha }
      } catch {}
    }
    if (-not $ptrOk) { Start-Sleep -Seconds 3 }
  }
  if (-not $ptrOk) { throw "版本指针更新/验证失败：$ptrErr（安装包附件已在 Gitee，但客户端暂时看不到新版）" }
  Write-Host "  ✓ 版本指针已验证指向 v$Ver"
} finally {
  $httpClient.Dispose()
}

if ($AlsoGitHub) {
  Write-Host ''
  Write-Host '==> 同步发布 GitHub Release 二进制附件到 aivoice-releases……'
  $cred = "protocol=https`nhost=github.com`n`n" | git credential fill 2>$null
  $pwLine = @($cred) | Where-Object { "$_" -like 'password=*' } | Select-Object -First 1
  if (-not $pwLine) { throw '无法从 git credential 获取 GitHub token，GitHub Release 未发布（Gitee 与源码已发布）' }
  $ghTok = ([string]$pwLine).Substring(9)
  $ghHeaders = @{ Authorization = "token $ghTok"; 'User-Agent' = 'aivoice-release' }
  $ghRepo = [string]$gCfg.githubOwner + '/' + [string]$gCfg.githubRepo
  $ghBase = "https://api.github.com/repos/$ghRepo"
  $ghRel = $null
  try { $ghRel = Invoke-RestMethod -Method Get -Uri "$ghBase/releases/tags/v$Ver" -Headers $ghHeaders -TimeoutSec 30 } catch {}
  if (-not $ghRel) {
    $ghBody = @{ tag_name = "v$Ver"; name = "AI语音助手 v$Ver"; body = $releaseBody; draft = $false; prerelease = $false } | ConvertTo-Json
    $ghRel = Invoke-RestMethod -Method Post -Uri "$ghBase/releases" -Headers $ghHeaders -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($ghBody)) -TimeoutSec 60
  }
  foreach ($f in @($exeName, "$exeName.blockmap", 'latest.yml')) {
    $oldAsset = @($ghRel.assets) | Where-Object { $_.name -eq $f } | Select-Object -First 1
    if ($oldAsset) { Invoke-RestMethod -Method Delete -Uri "$ghBase/releases/assets/$($oldAsset.id)" -Headers $ghHeaders -TimeoutSec 60 | Out-Null }
    Write-Host "  上传 GitHub Release $f ……"
    Invoke-RestMethod -Method Post -Uri "https://uploads.github.com/repos/$ghRepo/releases/$($ghRel.id)/assets?name=$f" -Headers $ghHeaders -ContentType 'application/octet-stream' -InFile (Join-Path $dist $f) -TimeoutSec 1800 | Out-Null
  }
  Write-Host "  ✓ GitHub Release：https://github.com/$ghRepo/releases/tag/v$Ver"
}

try {
  Write-Host ''
  Write-Host '==> 清理 Gitee 多余旧版本（保留本次 + 最近 2 个带完整分卷的可用版本）……'
  $gAll = @(Invoke-RestMethod -Method Get -Uri "$gApi/releases?per_page=100&access_token=$gTok" -TimeoutSec 60 | Sort-Object -Property id -Descending)
  $keepIds = @($gRid)
  foreach ($r in $gAll) {
    if ([int64]$r.id -eq [int64]$gRid) { continue }
    $assetNames = @($r.assets | ForEach-Object { $_.name })
    $tagVerOnly = ([string]$r.tag_name) -replace '^v', ''
    if (($assetNames -contains "AIVoice-Setup-$tagVerOnly.exe.part00") -and $keepIds.Count -lt 3) {
      $keepIds += [int64]$r.id
    }
  }
  foreach ($old in $gAll) {
    if ($keepIds -contains [int64]$old.id) { continue }
    try {
      Invoke-RestMethod -Method Delete -Uri "$gApi/releases/$($old.id)?access_token=$gTok" -TimeoutSec 60 | Out-Null
      Write-Host "  已清理旧 Release $($old.tag_name)"
    } catch {
      Write-Host "  [!] 清理 $($old.tag_name) 失败（不影响本次发布）：$($_.Exception.Message)" -ForegroundColor Yellow
    }
  }
} catch {
  Write-Host "  [!] 清理旧版本失败（不影响本次发布）：$($_.Exception.Message)" -ForegroundColor Yellow
}

$legacyDist = Join-Path $root 'dist-electron'
New-Item -ItemType Directory -Force -Path $legacyDist | Out-Null
foreach ($f in @($exeName, "$exeName.blockmap", 'latest.yml')) {
  Copy-Item -Force (Join-Path $dist $f) (Join-Path $legacyDist $f)
}
Get-ChildItem -LiteralPath $dist -Filter "$exeName.part*" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

Write-Host ''
Write-Host "==================== v$Ver 发布完成（已核验） ====================" -ForegroundColor Green
Write-Host "Gitee 安装包与更新：https://gitee.com/$gOwner/$gRepo/releases/tag/v$Ver"
Write-Host "GitHub 源码：        $originUrl (main + tag v$Ver)"
Write-Host "新电脑直接安装：     优先下 AIVoice-Setup-$Ver.exe，或下 $mergeBatName 一键下载合并安装。"
