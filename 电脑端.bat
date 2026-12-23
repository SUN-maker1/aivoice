@echo off
chcp 65001 >nul
cd /d "%~dp0"

if exist "%~dp0ios\tools\node\node.exe" (
  set "NODE=%~dp0ios\tools\node\node.exe"
  set "NPM=%~dp0ios\tools\node\npm.cmd"
) else (
  set "NODE=node"
  set "NPM=npm"
)

if not exist "server\dist\server.cjs" (
  echo [构建] 缺少后端产物，正在构建 server……
  pushd server
  call "%NPM%" run build
  popd
)
if not exist "server\dist\server.cjs" (
  echo [X] 后端产物缺失：请在 server 目录手动执行 npm run build 后重试。
  pause
  exit /b 1
)
if not exist "desktop\dist\index.html" echo [警告] 缺少电脑端界面 desktop\dist，界面会回退手机版（在 desktop 目录执行 npm run build 可构建）。
if not exist "ios\web\dist\index.html" echo [警告] 缺少手机端界面 ios\web\dist，手机端网页不可用（在 ios\web 目录执行 npm run build 可构建）。

echo ================================================================
echo   AI 语音助手 · 电脑端（TS 后端版）
echo   - 服务监听 0.0.0.0:8080，数据目录 ios\（电脑/手机共用同一份）
echo   - 浏览器自动打开电脑端界面；手机在侧栏「手机连接」扫码关联
echo   - 手机局域网直连地址见日志（默认 http://电脑IP:8080）
echo   - 关闭本窗口即退出服务（8443 回源 / 8444 HTTPS 按配置自动拉起）
echo ================================================================
echo.

"%NODE%" server\dist\cli.cjs --port 8080 --data "%~dp0ios" --desktop-dist "%~dp0desktop\dist" --web-dist "%~dp0ios\web\dist" --market-dir "%~dp0ios\market" --open

if errorlevel 1 pause
