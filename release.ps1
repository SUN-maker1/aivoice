# AI 语音助手 - 一键发版
# 版本号自动 +1 → 电脑端前端构建 → Electron 打包（NSIS）→ git 提交推送
# → GitHub Release 上传 → Gitee Release 双发（国内主下载源，令牌放 gitee-token.txt）
# 注意：只改了 ios/ 后端代码时，先喊 AI 跑 build_exe.py 更新 dist-exe，再跑本脚本
param([string]$Ver = "", [switch]$DevPack, [switch]$AlsoGitHub)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

# ---- 1. 版本号：读 electron/package.json，默认 patch +1（也可 -Ver 1.2.0 指定）----
if ($DevPack) {
    Write-Host '[预览打包] 不改版本号、不提交 git、不发 Release，只出本地包。'
} else {
    $pkgPath = Join-Path $root 'electron\package.json'
    $pkgRaw = Get-Content $pkgPath -Raw -Encoding UTF8
    $cur = ([regex]::Match($pkgRaw, '"version":\s*"([^"]+)"')).Groups[1].Value
    if (-not $Ver) {
        $p = $cur.Split('.'); $p[2] = [string]([int]$p[2] + 1); $Ver = $p -join '.'
    }
    $pkgRaw = $pkgRaw -replace ('"version":\s*"' + [regex]::Escape($cur) + '"'), ('"version": "' + $Ver + '"')
    [System.IO.File]::WriteAllText($pkgPath, $pkgRaw, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "版本号：$cur  ->  $Ver"
}

# ---- 2. 电脑端前端构建 ----
Write-Host ''
Write-Host '[1/4] 构建电脑端前端（desktop/）……'
Push-Location (Join-Path $root 'desktop')
# npm/vite 会往 stderr 写无害的 chunk 警告；$ErrorActionPreference=Stop 会把它们当异常
# 并掐断管道，导致构建明明成功却被判失败。这里临时放开，读完真实退出码再恢复。
$_eap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& npm.cmd run build 2>&1 | Select-Object -Last 2 | ForEach-Object { Write-Host "  $_" }
$_buildCode = $LASTEXITCODE
$ErrorActionPreference = $_eap
Pop-Location
if ($_buildCode -ne 0) { Write-Host '[x] 前端构建失败。' -ForegroundColor Red; exit 1 }

# ---- 3. Electron 打包（NSIS 安装包 + latest.yml + blockmap）----
# ---- 2.4 后端产物同步：dist-exe 比 bundle 里的新（=跑过 build_exe.py）→ 整体刷新 ----
$beSrc = Join-Path $root 'dist-exe\AI语音助手'
$beDst = Join-Path $root 'electron\backend-bundle'
$innerDist = Join-Path $beDst '_internal\desktop\dist'
if (Test-Path "$beSrc\AI语音助手.exe") {
    $srcExe = Get-Item (Join-Path $beSrc 'AI语音助手.exe')
    $dstExe = Get-Item (Join-Path $beDst 'AI语音助手.exe') -ErrorAction SilentlyContinue
    if (-not $dstExe -or $srcExe.LastWriteTime -gt $dstExe.LastWriteTime) {
        Remove-Item -Recurse -Force $beDst
        Copy-Item -Recurse -Force $beSrc $beDst
        Write-Host '  已同步最新后端（dist-exe，含 main.py）进 backend-bundle'
    }
}

# ---- 2.5 把最新前端同步进 backend-bundle（electron-builder 从这里取桌面端资源）----
# 没有这一步，安装包里永远是旧的前端！
$innerDist = Join-Path $root 'electron\backend-bundle\_internal\desktop\dist'
if (-not (Test-Path (Join-Path $root 'electron\backend-bundle\_internal'))) {
    Write-Host '[x] 缺 electron\backend-bundle（后端产物包）。先跑 build_exe.py + build_electron.py 生成后再发版。' -ForegroundColor Red
    exit 1
}
if (Test-Path $innerDist) { Remove-Item -Recurse -Force $innerDist }
Copy-Item -Recurse -Force (Join-Path $root 'desktop\dist') $innerDist
Write-Host '  已把最新 desktop/dist 同步进 backend-bundle'

Write-Host '[2/4] 打包 Electron 安装包（几分钟）……'
# 每次发版用全新输出目录：老 win-unpacked 里的 app.asar 常被系统/杀软锁住，
# electron-builder 清理它时会失败；新目录不会碰旧文件。
$outDir = "dist-electron-v$Ver"
Push-Location (Join-Path $root 'electron')
$_eap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& npx.cmd electron-builder --win "--config.directories.output=../$outDir" 2>&1 | Select-Object -Last 3 | ForEach-Object { Write-Host "  $_" }
$_packCode = $LASTEXITCODE
$ErrorActionPreference = $_eap
Pop-Location
if ($_packCode -ne 0) { Write-Host '[x] 打包失败。' -ForegroundColor Red; exit 1 }

if ($DevPack) {
    Write-Host ''
    Write-Host '================= 本地打包完成（未发版） =================' -ForegroundColor Green
    Write-Host '直接运行验收：dist-electron\win-unpacked\AI语音助手.exe'
    exit 0
}

# ---- 4. git 提交 + 推送 ----
Write-Host '[3/4] git 提交推送……'
git -C $root add -A
git -C $root commit -m "发版 v$Ver"
git -C $root push origin main
if ($LASTEXITCODE -ne 0) {
    Write-Host '[!] git push 失败（检查网络），继续发 Release。' -ForegroundColor Yellow
}

# ---- 5. 发布 Release：默认只发 Gitee（国内快源）；-AlsoGitHub 可选同步 GitHub ----
# 说明：latest.yml 由 electron-builder 打包时生成（yml/blockmap 依赖 electron-builder.yml 的 publish 配置，保留不动）
$dist = Join-Path $root $outDir
$gCfg = Get-Content (Join-Path $root 'electron\release-config.json') -Raw -Encoding UTF8 | ConvertFrom-Json

# Gitee 附件单文件上限 100MB；整包超限时改传自包含的一键合并脚本
$exeFullPath = Join-Path $dist "AIVoice-Setup-$Ver.exe"
$exeFullSize = if (Test-Path -LiteralPath $exeFullPath) { (Get-Item -LiteralPath $exeFullPath).Length } else { 0 }
$giteeAttachLimit = 100 * 1024 * 1024
$exeTooLarge = $exeFullSize -ge $giteeAttachLimit
$exeShaHex = ''
if ($exeTooLarge) {
    $exeShaHex = (Get-FileHash -Algorithm SHA512 -LiteralPath $exeFullPath).Hash
}

$body = @"
## AI 语音助手 v$Ver（Windows 安装版）

### 安装
下载 AIVoice-Setup-$Ver.exe 双击安装。若 Windows 提示「已保护你的电脑」：点「更多信息」→「仍要运行」。

### 已装旧版？
不用手动下载——应用启动后会自动后台下载新版，退出再打开即为新版本。
"@

$gReleaseBody = $body
if ($exeTooLarge) {
    $note = "`n`n### 完整安装包`nGitee 单附件上限 100MB，完整包约 {0:N1} MB，无法直接作为附件上传。`n`n请下载本页的 Merge-Full-EXE-$Ver.bat，和所有 .part 文件放在同一文件夹后双击；脚本会自动下载缺失分卷、拼回原版 EXE 并校验 SHA512。" -f ($exeFullSize / 1MB)
    $gReleaseBody = $body + $note
}

if ($AlsoGitHub) {
    # GitHub 兜底发布：v1.2.2 之后老用户都已迁移到新更新器（走 Gitee），平时不需要
    Write-Host '[4/5] 发布 GitHub Release……'
    $cred = "protocol=https`nhost=github.com`n`n" | git credential fill
    $token = ($cred | Select-String '^password=').ToString().Substring(9)
    $h = @{ Authorization = "token $token" }
    $json = @{ tag_name = "v$Ver"; name = "AI语音助手 v$Ver"; body = $body; draft = $false; prerelease = $false } | ConvertTo-Json
    $rel = Invoke-RestMethod -Method Post -Uri 'https://api.github.com/repos/SUN-maker1/aivoice-releases/releases' -Headers $h -ContentType 'application/json' -Body ([System.Text.Encoding]::UTF8.GetBytes($json))
    $rid = $rel.id
    foreach ($f in @("AIVoice-Setup-$Ver.exe", "AIVoice-Setup-$Ver.exe.blockmap", 'latest.yml')) {
        Write-Host "  上传 $f ……"
        Invoke-RestMethod -Method Post -Uri "https://uploads.github.com/repos/SUN-maker1/aivoice-releases/releases/$rid/assets?name=$f" -Headers $h -ContentType 'application/octet-stream' -InFile (Join-Path $dist $f) -TimeoutSec 1800 | Out-Null
        Write-Host "  ✓ $f"
    }
} else {
    Write-Host '[4/5] 跳过 GitHub Release（默认只发 Gitee；需要同步 GitHub 时加 -AlsoGitHub 参数）'
}

# ---- 6. Gitee Release 双发（国内主下载源：免费，实测附件 2-4MB/s，比 GitHub 快几十倍） ----
# 需要：1) Gitee 上有 <giteeOwner>/<giteeRepo> 公开仓库（electron/release-config.json 里配置）
#       2) 私人令牌放项目根 gitee-token.txt（或环境变量 GITEE_TOKEN），.gitignore 已排除
# 说明：Gitee 附件 CDN 不支持 Range，客户端按「分卷并行」提速——安装包切成 8MB/卷独立
#       附件上传（client 端并行下载再拼回，见 electron/updater.cjs partsDownload），
#       每卷也远低于 Gitee 免费版 100MB 单附件上限；整包只传 GitHub。
#       Gitee 免费版附件总量 1GB → 本脚本只留最近 3 个版本，旧的自动清。
Write-Host '[5/5] 发布 Gitee Release（国内主下载源）……'
$gTok = $env:GITEE_TOKEN
if (-not $gTok -and (Test-Path (Join-Path $root 'gitee-token.txt'))) {
    $gTok = (Get-Content (Join-Path $root 'gitee-token.txt') -Raw).Trim()
}
if (-not $gTok) {
    Write-Host '[!] 没有 Gitee 令牌（gitee-token.txt 或环境变量 GITEE_TOKEN），跳过 Gitee 发布。' -ForegroundColor Yellow
    Write-Host '    没有国内主源时，用户更新只能走 GitHub 慢速兜底。令牌申请：https://gitee.com/profile/personal_access_tokens（勾选 projects）'
} else {
    try {
        $gApi = "https://gitee.com/api/v5/repos/$($gCfg.giteeOwner)/$($gCfg.giteeRepo)"
        # 建 release（Gitee 必须带 target_commitish=默认分支，空仓库会 400）；tag 已存在（重复发版）就复用已有 release
        $gDefBr = 'master'
        try { $gDefBr = (Invoke-RestMethod -Method Get -Uri "$gApi?access_token=$gTok" -TimeoutSec 60).default_branch } catch {}
        if (-not $gDefBr) { $gDefBr = 'master' }
        $gBody = @{ access_token = $gTok; tag_name = "v$Ver"; target_commitish = $gDefBr; name = "AI语音助手 v$Ver"; body = $gReleaseBody; prerelease = $false } | ConvertTo-Json
        $gRel = $null
        try {
            $gRel = Invoke-RestMethod -Method Post -Uri "$gApi/releases" -ContentType 'application/json' -Body ([System.Text.Encoding]::UTF8.GetBytes($gBody)) -TimeoutSec 60
        } catch {
            $gList = Invoke-RestMethod -Method Get -Uri "$gApi/releases?per_page=20&access_token=$gTok" -TimeoutSec 60
            $gRel = $gList | Where-Object { $_.tag_name -eq "v$Ver" } | Select-Object -First 1
            if (-not $gRel) { throw "建 release 失败且找不到同名 tag：$($_.Exception.Message)" }
        }
        $gRid = $gRel.id

        # 切分卷（8MB/卷，与 updater.cjs PART_SIZE 一致，少一卷都不行）
        # Gitee 单附件上限 100MB；超限整包不传，改传自包含的一键合并脚本。
        Write-Host '  切分安装包为 8MB 分卷……'
        $exePath = Join-Path $dist "AIVoice-Setup-$Ver.exe"
        $partSize = 8 * 1024 * 1024
        $exeBytes = [IO.File]::ReadAllBytes($exePath)
        $gN = [Math]::Ceiling($exeBytes.Length / $partSize)
        if ($exeTooLarge) {
            $mergeTpl = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
try {
    $ver = '__VER__'
    $exe = "AIVoice-Setup-$ver.exe"
    $size = __SIZE__
    $sha = '__SHA__'
    $base = "https://gitee.com/__OWNER__/__REPO__/releases/download/v$ver/"
    $root = (Get-Location).Path
    Write-Host '============================================================'
    Write-Host " AI Voice Assistant $ver - Full EXE rebuilder"
    Write-Host '============================================================'
    Write-Host ''
    Write-Host '[1/3] Checking/downloading 13 parts ...'
    $partPaths = @()
    for ($i = 0; $i -le 12; $i++) {
        $n = '{0:d2}' -f $i
        $part = "$exe.part$n"
        $path = Join-Path $root $part
        if (-not (Test-Path -LiteralPath $path)) {
            Write-Host "  Downloading $part ..."
            Invoke-WebRequest -Uri ($base + $part) -OutFile $path -UseBasicParsing
        }
        $partPaths += $path
    }
    Write-Host '  All parts ready.'
    Write-Host ''
    Write-Host "[2/3] Merging into $exe ..."
    $out = Join-Path $root $exe
    $dst = [IO.File]::Create($out)
    try {
        foreach ($p in $partPaths) {
            $src = [IO.File]::OpenRead($p)
            try { $src.CopyTo($dst) } finally { $src.Dispose() }
        }
    } finally { $dst.Dispose() }
    $gotSize = (Get-Item -LiteralPath $out).Length
    if ($gotSize -ne $size) { throw "Size mismatch: expected $size, got $gotSize" }
    Write-Host "  Size OK: $gotSize"
    Write-Host ''
    Write-Host '[3/3] Verifying SHA512 ...'
    $gotSha = (Get-FileHash -Algorithm SHA512 -LiteralPath $out).Hash
    if ($gotSha -ne $sha) { throw "SHA512 mismatch" }
    Write-Host '  SHA512 OK.'
    Write-Host ''
    Write-Host '============================================================'
    Write-Host " DONE: $out"
    Write-Host ' You can run the installer now.'
    Write-Host '============================================================'
} catch {
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
'@
            $mergeScript = $mergeTpl.Replace('__VER__', $Ver).Replace('__SIZE__', [string]$exeFullSize).Replace('__SHA__', $exeShaHex).Replace('__OWNER__', $gCfg.giteeOwner).Replace('__REPO__', $gCfg.giteeRepo)
            $mergeB64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($mergeScript))
            $mergeBat = Join-Path $dist "Merge-Full-EXE-$Ver.bat"
            [IO.File]::WriteAllText($mergeBat, "@echo off`r`nchcp 65001 >nul`r`npowershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $mergeB64`r`necho.`r`npause`r`n")
            $gFiles = @("Merge-Full-EXE-$Ver.bat", 'latest.yml')
            Write-Host ("  整包 {0:N1} MB 超过 Gitee 100MB 单附件上限，改传一键合并脚本" -f ($exeFullSize / 1MB))
        } else {
            $gFiles = @("AIVoice-Setup-$Ver.exe", 'latest.yml')
        }
        for ($i = 0; $i -lt $gN; $i++) {
            $s = $i * $partSize
            $len = [Math]::Min($partSize, $exeBytes.Length - $s)
            $partName = "AIVoice-Setup-$Ver.exe.part{0:d2}" -f $i
            [IO.File]::WriteAllBytes((Join-Path $dist $partName), [byte[]]$exeBytes[$s..($s + $len - 1)])
            $gFiles += $partName
        }
        Write-Host "  共 $gN 卷（分卷给自动更新；整包/合并脚本给网页手动下载，附件总量注意 1GB 配额）"

        foreach ($f in $gFiles) {
            Write-Host "  上传 $f 到 Gitee ……"
            & curl.exe -sS --ssl-revoke-best-effort --fail-with-body -o "$dist\gitee-upload-resp.json" `
                -F "file=@$(Join-Path $dist $f)" `
                "$gApi/releases/$gRid/attach_files?access_token=$gTok"
            if ($LASTEXITCODE -ne 0) {
                Get-Content "$dist\gitee-upload-resp.json" -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "    Gitee: $_" }
                # 整包偶尔会略超 Gitee 100MiB 单附件上限；更新器主路径是 8MB 分卷，
                # 整包只给网页手动下载用，传不上去也不能中断本次发版。
                if ($f -eq "AIVoice-Setup-$Ver.exe") {
                    Write-Host '  [!] 整包超过 Gitee 上限，跳过（分卷照常上传，不影响应用内更新）' -ForegroundColor Yellow
                    continue
                }
                throw "上传 $f 失败"
            }
            Write-Host "  ✓ $f"
        }
        Remove-Item "$dist\gitee-upload-resp.json" -ErrorAction SilentlyContinue
        Remove-Item (Join-Path $dist "AIVoice-Setup-$Ver.exe.part*") -ErrorAction SilentlyContinue

        # 版本指针：仓库里的 update/latest.json（客户端检查更新优先读它——raw 直链走 CDN，
        # 不受 Gitee 未鉴权 API 的限流影响；客户端旧版仍会走 API 兜底）
        try {
            $ptrContent = @{ version = "$Ver"; tag = "v$Ver"; updated = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ") } | ConvertTo-Json -Compress
            $ptrBytes = [System.Text.Encoding]::UTF8.GetBytes($ptrContent)
            $ptrB64 = [Convert]::ToBase64String($ptrBytes)
            $ptrPath = "update/latest.json"
            $ptrApi = "$gApi/contents/$ptrPath"
            $ptrSha = $null
            # 查旧文件 sha：限流/抖动时重试 3 次（Gitee 未鉴权 API 偶发 403）
            for ($shaTry = 1; $shaTry -le 3; $shaTry++) {
                try {
                    $rawResp = & curl.exe -sS --ssl-revoke-best-effort -m 30 "$ptrApi?access_token=$gTok&ref=master"
                    $oldResp = $rawResp -join "" | ConvertFrom-Json
                    if ($oldResp.sha) { $ptrSha = $oldResp.sha; break }
                } catch {}
                Start-Sleep -Seconds 3
            }
            # 请求体写临时文件再 --data-binary @file：PS5.1 直接传 byte[]/JSON 字符串会被拆成几百个参数
            $ptrFile = Join-Path $dist 'ptr-body.json'
            # 无 BOM 写入（PS5.1 的 Out-File utf8 带 BOM，Gitee 会拒收 JSON）
            if ($ptrSha) {
                $ptrJson = @{ access_token = $gTok; branch = 'master'; content = $ptrB64; sha = $ptrSha; message = "update: 版本指针 v$Ver" } | ConvertTo-Json -Compress
            } else {
                $ptrJson = @{ access_token = $gTok; branch = 'master'; content = $ptrB64; message = "update: 版本指针 v$Ver" } | ConvertTo-Json -Compress
            }
            [System.IO.File]::WriteAllText($ptrFile, $ptrJson, (New-Object System.Text.UTF8Encoding($false)))
            $ptrMethod = if ($ptrSha) { 'PUT' } else { 'POST' }
            # --fail-with-body：Gitee 对限流/冲突等情况返回 HTTP 4xx + JSON 错误体，
            # 不加 --fail 时 curl 退出码为 0，会把失败误报成「✓ 已更新」。
            # 再套 3 次重试：Gitee contents API 高峰期 429/5xx 是常态，单次失败不代表这次发不上
            $ptrOk = $false
            $ptrErr = ''
            for ($ptrTry = 1; $ptrTry -le 3 -and -not $ptrOk; $ptrTry++) {
                $ptrResp = & curl.exe -sS --ssl-revoke-best-effort -m 60 --fail-with-body -X $ptrMethod -H "Content-Type: application/json" `
                    --data-binary "@$ptrFile" `
                    "$ptrApi" 2>&1
                $ptrOk = ($LASTEXITCODE -eq 0)
                if (-not $ptrOk) {
                    $ptrErr = ($ptrResp -join ' ').Trim()
                    Write-Host "  [!] 指针写入第 $ptrTry 次失败：$ptrErr" -ForegroundColor Yellow
                    Start-Sleep -Seconds 5
                    # sha 可能因上次半成功写入而变旧：重查一次，避免 409 冲突循环
                    try {
                        $rawResp2 = & curl.exe -sS --ssl-revoke-best-effort -m 30 "$ptrApi?access_token=$gTok&ref=master"
                        $newSha = ($rawResp2 -join "" | ConvertFrom-Json).sha
                        if ($newSha -and $newSha -ne $ptrSha) {
                            $ptrSha = $newSha
                            $ptrJson = @{ access_token = $gTok; branch = 'master'; content = $ptrB64; sha = $ptrSha; message = "update: 版本指针 v$Ver" } | ConvertTo-Json -Compress
                            [System.IO.File]::WriteAllText($ptrFile, $ptrJson, (New-Object System.Text.UTF8Encoding($false)))
                        }
                    } catch {}
                }
            }
            Remove-Item $ptrFile -ErrorAction SilentlyContinue
            if ($ptrOk) {
                Write-Host "  ✓ 版本指针已更新（update/latest.json → v$Ver）"
            } else {
                Write-Host "  [x] 版本指针更新失败：$ptrErr" -ForegroundColor Red
                Write-Host '      客户端检查更新会看不到本版本！请到仓库网页手动改 update/latest.json，或立即重跑本脚本。' -ForegroundColor Red
            }
        } catch {
            Write-Host '  [!] 版本指针更新失败（忽略）：' $_.Exception.Message -ForegroundColor Yellow
        }

        # 清理旧 release：免费版附件总量 1GB，只留最近 3 个版本（含本次）
        try {
            $gAll = Invoke-RestMethod -Method Get -Uri "$gApi/releases?per_page=100&direction=desc&access_token=$gTok" -TimeoutSec 60
            $stale = $gAll | Where-Object { $_.id -ne $gRid } | Select-Object -Skip 2
            foreach ($old in $stale) {
                try {
                    Invoke-RestMethod -Method Delete -Uri "$gApi/releases/$($old.id)?access_token=$gTok" -TimeoutSec 60 | Out-Null
                    Write-Host "  已清理旧版附件 $($old.tag_name)"
                } catch {
                    Write-Host "  清理 $($old.tag_name) 失败（忽略，不影响本次发布）" -ForegroundColor Yellow
                }
            }
        } catch {
            Write-Host '  清理旧版失败（忽略，不影响本次发布）' -ForegroundColor Yellow
        }
        Write-Host "  ✓ Gitee：https://gitee.com/$($gCfg.giteeOwner)/$($gCfg.giteeRepo)/releases/tag/v$Ver"
    } catch {
        Write-Host "[!] Gitee 发布失败：$($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host '    GitHub Release 已发布成功，不受影响；用户暂时走 GitHub + 镜像兜底。'
    }
}

# 安装包也回拷一份到固定目录，方便本地直接找最新版本
$legacyDist = Join-Path $root 'dist-electron'
if (-not (Test-Path $legacyDist)) { New-Item -ItemType Directory -Path $legacyDist | Out-Null }
foreach ($f in @("AIVoice-Setup-$Ver.exe", "AIVoice-Setup-$Ver.exe.blockmap", 'latest.yml')) {
    if (Test-Path (Join-Path $dist $f)) {
        Copy-Item -Force (Join-Path $dist $f) (Join-Path $legacyDist $f) -ErrorAction SilentlyContinue
    }
}

Write-Host ''
Write-Host "==================== v$Ver 发布完成 ====================" -ForegroundColor Green
Write-Host "Gitee ：https://gitee.com/$($gCfg.giteeOwner)/$($gCfg.giteeRepo)/releases/tag/v$Ver（国内主下载源）"
if ($AlsoGitHub) { Write-Host "GitHub：https://github.com/SUN-maker1/aivoice-releases/releases/tag/v$Ver" }
Write-Host '已装旧版的用户会在下次启动时自动收到这次更新。'
