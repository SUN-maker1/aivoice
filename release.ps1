# AI 语音助手 - 一键发版
# 版本号自动 +1 → 电脑端前端构建 → Electron 打包（NSIS）→ git 提交推送 → GitHub Release 上传
# 注意：只改了 ios/ 后端代码时，先喊 AI 跑 build_exe.py 更新 dist-exe，再跑本脚本
param([string]$Ver = "", [switch]$DevPack)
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
& cmd /c "npm.cmd run build 2>&1" | Select-Object -Last 2 | ForEach-Object { Write-Host "  $_" }
Pop-Location
if ($LASTEXITCODE -ne 0) { Write-Host '[x] 前端构建失败。' -ForegroundColor Red; exit 1 }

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
Push-Location (Join-Path $root 'electron')
& cmd /c "npx.cmd electron-builder --win 2>&1" | Select-Object -Last 3 | ForEach-Object { Write-Host "  $_" }
Pop-Location
if ($LASTEXITCODE -ne 0) { Write-Host '[x] 打包失败。' -ForegroundColor Red; exit 1 }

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

# ---- 5. GitHub Release + 上传三件套 ----
Write-Host '[4/4] 发布 GitHub Release……'
$cred = "protocol=https`nhost=github.com`n`n" | git credential fill
$token = ($cred | Select-String '^password=').ToString().Substring(9)
$h = @{ Authorization = "token $token" }

$body = @"
## AI 语音助手 v$Ver（Windows 安装版）

### 安装
下载 AIVoice-Setup-$Ver.exe 双击安装。若 Windows 提示「已保护你的电脑」：点「更多信息」→「仍要运行」。

### 已装旧版？
不用手动下载——应用启动后会自动后台下载新版，退出再打开即为新版本。
"@
$json = @{ tag_name = "v$Ver"; name = "AI语音助手 v$Ver"; body = $body; draft = $false; prerelease = $false } | ConvertTo-Json
$rel = Invoke-RestMethod -Method Post -Uri 'https://api.github.com/repos/SUN-maker1/aivoice-releases/releases' -Headers $h -ContentType 'application/json' -Body ([System.Text.Encoding]::UTF8.GetBytes($json))
$rid = $rel.id

$dist = Join-Path $root 'dist-electron'

# 前端轻量更新包：version.txt 写入版本号后整体压缩（约 3MB，弱网也能秒更界面）
$verFile = Join-Path $root 'desktop\dist\version.txt'
Set-Content -Path $verFile -Value $Ver -Encoding Ascii
Compress-Archive -Path (Join-Path $root 'desktop\dist\*') -DestinationPath (Join-Path $dist 'desktop-dist.zip') -Force
Remove-Item $verFile -ErrorAction SilentlyContinue
foreach ($f in @("AIVoice-Setup-$Ver.exe", "AIVoice-Setup-$Ver.exe.blockmap", 'latest.yml', 'desktop-dist.zip')) {
    Write-Host "  上传 $f ……"
    Invoke-RestMethod -Method Post -Uri "https://uploads.github.com/repos/SUN-maker1/aivoice-releases/releases/$rid/assets?name=$f" -Headers $h -ContentType 'application/octet-stream' -InFile (Join-Path $dist $f) -TimeoutSec 1800 | Out-Null
    Write-Host "  ✓ $f"
}

Write-Host ''
Write-Host "==================== v$Ver 发布完成 ====================" -ForegroundColor Green
Write-Host "下载页：https://github.com/SUN-maker1/aivoice-releases/releases/tag/v$Ver"
Write-Host '已装旧版的用户会在下次启动时自动收到这次更新。'
